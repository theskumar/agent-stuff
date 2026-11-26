# /// script
# requires-python = ">=3.10,<3.14"
# dependencies = ["parakeet-mlx", "numpy"]
# ///
"""Word timings for every voice line: local ASR (parakeet-mlx, Apple Silicon) mapped onto the script's words.

Usage: uv run align.py lines.json narration/wav [narration/words.json]
Reads <wav_dir>/<id>.wav (run gateway_tts.py or tts.py first). Writes words.json:
  {"model": ..., "lines": {id: {"wav": sha, "asr": "what the ASR heard", "matched": 0.95,
                                "words": [[scriptWord, start, end, how], ...]}}}
Times are seconds from the start of the line WAV. Words keep the author's spelling and punctuation.
how: "m" matched the ASR word, "s" substituted (ASR heard another spelling, e.g. Rosie for Rosey, or
a different word split), "i" interpolated between neighbours (ASR missed it). Treat "i" times as estimates.
ASR results are cached per WAV content hash in <wav_dir>/.cache/asr-*.json, so reruns are free.
Env: ALIGN_MODEL (mlx-community/parakeet-tdt-0.6b-v2, English, about 2.5 GB download on first run).
"""
import difflib, hashlib, json, os, re, subprocess, sys, time, wave

import numpy as np

MODEL = os.environ.get("ALIGN_MODEL", "mlx-community/parakeet-tdt-0.6b-v2")
HEAD, TAIL = 0.06, 0.12  # trim pads from voicecache.py: speech starts about HEAD into each line WAV
_model = None


def norm(w):
    return re.sub(r"[^a-z0-9]+", "", w.lower().replace("’", "'"))


def read_wav_mono(path, sr=16000):
    raw = subprocess.run(["ffmpeg", "-v", "error", "-i", path, "-ac", "1", "-ar", str(sr), "-f", "s16le", "-"],
                         capture_output=True, check=True).stdout
    return np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768.0, sr


# adapted from petergyang/video-explainer (MIT)
def energy_db(pcm, sr, hop_s=0.01):
    hop = max(1, int(sr * hop_s))
    n = len(pcm) // hop
    if n == 0:
        return np.array([-90.0])
    rms = np.sqrt(np.mean(pcm[: n * hop].reshape(n, hop) ** 2, axis=1) + 1e-12)
    return 20 * np.log10(rms + 1e-9)


# adapted from petergyang/video-explainer (MIT)
def silence_threshold(db):
    live = db[db > -85] if np.any(db > -85) else db
    floor, speech = np.percentile(live, 10), np.percentile(live, 90)
    return max(floor + 0.3 * (speech - floor), -55.0)


def snap_starts(words, db, thr, hop=0.01):
    """Parakeet times sit on an 80 ms grid. A word that starts after a pause starts at the energy onset:
    snap to a silence->speech transition within -0.10..+0.12 s that does not overlap the previous word."""
    on = np.where((db[1:] > thr) & (db[:-1] <= thr))[0] + 1
    prev_end = 0.0
    for w in words:
        near = [k * hop for k in on if -0.10 <= k * hop - w[1] <= 0.12 and k * hop >= prev_end - 0.02]
        if near:
            w[1] = round(min(near, key=lambda t: abs(t - w[1])), 3)
            w[2] = max(w[2], w[1] + 0.08)
        prev_end = w[2]
    return words


# adapted from petergyang/video-explainer (MIT)
def trim_ends(words, audio_path, hop=0.01):
    """End each word where speech energy actually drops, avoiding trailing dead air in word timings."""
    db = energy_db(*read_wav_mono(audio_path), hop_s=hop)
    thr = silence_threshold(db)
    snap_starts(words, db, thr, hop)
    for w in words:
        k = min(len(db) - 1, int(w[2] / hop))
        floor = int((w[1] + 0.08) / hop)
        while k > floor and db[k] < thr:
            k -= 1
        w[2] = round(min(w[2], max(w[1] + 0.08, k * hop + 0.05)), 3)
    return words


def asr_words(path):
    """[[word, start, end], ...] from parakeet tokens (a token with a leading space starts a new word)."""
    global _model
    if _model is None:
        try:
            from parakeet_mlx import from_pretrained
        except ImportError as e:
            sys.exit(f"parakeet-mlx is unavailable ({e}). It needs an Apple Silicon Mac. Without words.json, "
                     f"timeline.py falls back to character-share estimates.")
        t = time.time()
        _model = from_pretrained(MODEL)
        print(f"loaded {MODEL} in {time.time() - t:.1f}s", flush=True)
    res = _model.transcribe(path)
    words = []
    for s in res.sentences:
        new = True
        for tok in s.tokens:
            new = new or tok.text[:1].isspace()  # a bare " " token also starts a word
            txt = tok.text.strip()
            if not txt:
                continue
            if words and not new:
                words[-1][0] += txt
                if norm(txt):  # punctuation must not stretch the word end
                    words[-1][2] = tok.end
            else:
                words.append([txt, tok.start, tok.end])
            new = False
    words = [[w, round(a, 3), round(b, 3)] for w, a, b in words if norm(w)]
    return trim_ends(words, path), res.text.strip()


def spread(tokens, a, b):
    """Split [a, b] across tokens by character share."""
    wts = [max(2, len(t)) for t in tokens]
    tot, acc, out = sum(wts), 0, []
    for w in wts:
        s = a + (b - a) * acc / tot
        acc += w
        out.append([s, a + (b - a) * acc / tot])
    return out


def map_to_script(text, asr, dur):
    """Map ASR words onto the script words: difflib on normalized tokens, interpolate the gaps."""
    sw = text.split()
    sn, an = [norm(w) for w in sw], [norm(w[0]) for w in asr]
    times, how = [None] * len(sw), [""] * len(sw)
    for op, i1, i2, j1, j2 in difflib.SequenceMatcher(None, sn, an, autojunk=False).get_opcodes():
        if op == "equal" or (op == "replace" and i2 - i1 == j2 - j1):
            for k in range(i2 - i1):
                times[i1 + k] = [asr[j1 + k][1], asr[j1 + k][2]]
                how[i1 + k] = "m" if op == "equal" else "s"
        elif op == "replace":  # n script words heard as m ASR words: share the ASR span
            for k, ab in enumerate(spread(sw[i1:i2], asr[j1][1], asr[j2 - 1][2])):
                times[i1 + k], how[i1 + k] = ab, "s"
    i = 0
    while i < len(sw):  # interpolate words the ASR missed
        if times[i] is not None:
            i += 1
            continue
        j = i
        while j < len(sw) and times[j] is None:
            j += 1
        a = times[i - 1][1] if i > 0 else HEAD
        b = times[j][0] if j < len(sw) else max(a + 0.1, dur - TAIL)
        for k, ab in enumerate(spread(sw[i:j], a, max(a + 0.05 * (j - i), b))):
            times[i + k], how[i + k] = ab, "i"
        i = j
    words = [[w, round(t[0], 3), round(t[1], 3), h] for w, t, h in zip(sw, times, how)]
    return words, (how.count("m") / len(sw) if sw else 1.0)


def main():
    if len(sys.argv) < 3:
        sys.exit(__doc__)
    lines = json.load(open(sys.argv[1]))
    wav_dir = sys.argv[2]
    out = sys.argv[3] if len(sys.argv) > 3 else os.path.join(os.path.dirname(os.path.normpath(wav_dir)), "words.json")
    cache = os.path.join(wav_dir, ".cache")
    os.makedirs(cache, exist_ok=True)
    slug = re.sub(r"[^a-z0-9]+", "-", MODEL.lower()).strip("-") + "-v2"  # bump when word post-processing changes
    result, tot_m, tot_w = {}, 0, 0
    for ln in lines:
        path = os.path.join(wav_dir, ln["id"] + ".wav")
        if not os.path.exists(path):
            sys.exit(f"missing {path}: run gateway_tts.py or tts.py first")
        sha = hashlib.sha256(open(path, "rb").read()).hexdigest()[:12]
        cpath = os.path.join(cache, f"asr-{slug}-{sha}.json")
        t = time.time()
        if os.path.exists(cpath):
            c, src = json.load(open(cpath)), "cached"
        else:
            words, heard = asr_words(path)
            c, src = {"words": words, "text": heard}, "asr"
            json.dump(c, open(cpath, "w"), indent=0)
        with wave.open(path) as w:
            dur = w.getnframes() / w.getframerate()
        words, share = map_to_script(ln["text"], c["words"], dur)
        n = len(words)
        tot_m += round(share * n)
        tot_w += n
        result[ln["id"]] = {"wav": sha, "asr": c["text"], "matched": round(share, 3), "words": words}
        flag = "" if share >= 0.8 else "  <- check: heard " + json.dumps(c["text"])
        print(f"  {ln['id']:<8} {src:<6} {time.time() - t:5.2f}s  {share * 100:5.1f}% of {n} words matched{flag}")
    json.dump({"model": MODEL, "lines": result}, open(out, "w"), indent=1, ensure_ascii=False)
    print(f"wrote {out}: {tot_w} words, {tot_m / max(1, tot_w) * 100:.1f}% matched directly, model {MODEL}")


if __name__ == "__main__":
    main()
