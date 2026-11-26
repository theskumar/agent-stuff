"""Shared voice cache, trim and frame quantize for gateway_tts.py and tts.py. Stdlib only.

Not run directly. Each engine calls run(...) with a synth(text, instructions, dest_wav) function.

Cache: <out>/.cache/<id>-<hash>.wav is the raw engine output, <hash> = sha256 of
(engine, model, voice, text, instructions). An edited line gets a new hash and a new cache file;
the old file stays as the backup. A sidecar <id>-<hash>.json records what was voiced.
Every run rebuilds <out>/<id>.wav from the cache: silence trimmed, a short natural pad kept,
padded to a whole number of video frames, 48 kHz mono 16-bit. Trim settings never re-voice.

Env: FPS (30), TRIM_HEAD (0.06 s of original audio kept before speech), TRIM_TAIL (0.12 s after).
Flags: --dry-run (print what would be voiced, no calls), --revoice id[,id...]|all (voice again even
if cached or adopted; the previous file is kept as .cache/<id>-<hash>.prev-<time>.wav).
"""
import hashlib, json, math, os, re, shutil, subprocess, sys, time, wave
from array import array
from concurrent.futures import ThreadPoolExecutor

SR = 48000
FPS = int(os.environ.get("FPS", "30"))
HEAD = float(os.environ.get("TRIM_HEAD", "0.06"))
TAIL = float(os.environ.get("TRIM_TAIL", "0.12"))
FADE = 0.004  # short fade at the cut points, in case the pad is not pure silence


def parse_args(argv, usage):
    pos, revoice, dry = [], set(), False
    i = 0
    while i < len(argv):
        a = argv[i]
        if a == "--dry-run":
            dry = True
        elif a == "--revoice":
            i += 1
            revoice |= set(x for x in argv[i].split(",") if x)
        elif a.startswith("--revoice="):
            revoice |= set(x for x in a.split("=", 1)[1].split(",") if x)
        elif a in ("-h", "--help") or a.startswith("--"):
            sys.exit(usage)
        else:
            pos.append(a)
        i += 1
    if not pos:
        sys.exit(usage)
    return pos[0], (pos[1] if len(pos) > 1 else "narration/wav"), revoice, dry


def load_lines(path):
    lines = json.load(open(path))
    seen = set()
    for ln in lines:
        if not ln.get("id") or not ln.get("text"):
            sys.exit(f"{path}: every line needs id and text: {ln}")
        if ln["id"] in seen:
            sys.exit(f"{path}: duplicate id {ln['id']}")
        seen.add(ln["id"])
    return lines


def sig_hash(engine, model, voice, text, instructions):
    sig = json.dumps([engine, model, voice, text, instructions or ""], ensure_ascii=False)
    return hashlib.sha256(sig.encode()).hexdigest()[:12]


def has_record(cache, lid):
    pat = re.compile(r"^" + re.escape(lid) + r"-[0-9a-f]{12}(\.prev-[0-9-]+)?\.wav$")
    return any(pat.match(f) for f in os.listdir(cache))


# ---------- audio (pure Python, so the engines stay runnable with plain python3) ----------

def read_pcm48(path):
    """Any audio file -> array('h') of 48 kHz mono samples (via ffmpeg)."""
    raw = subprocess.run(["ffmpeg", "-v", "error", "-i", path, "-vn", "-ac", "1", "-ar", str(SR), "-f", "s16le", "-"],
                         capture_output=True, check=True).stdout
    a = array("h")
    a.frombytes(raw[: len(raw) // 2 * 2])
    return a


def write_wav(path, pcm, sr=SR):
    tmp = path + ".tmp"
    with wave.open(tmp, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(sr)
        w.writeframes(pcm.tobytes())
    os.replace(tmp, path)


# adapted from petergyang/video-explainer (MIT)
def energy_db(pcm, sr, hop_s=0.01):
    hop = max(1, int(sr * hop_s))
    n = len(pcm) // hop
    if n == 0:
        return [-90.0]
    out = []
    for k in range(n):
        seg = pcm[k * hop:(k + 1) * hop]
        ms = sum(x * x for x in seg) / hop / 1073741824.0  # (32768 ** 2)
        out.append(10 * math.log10(ms + 1e-12))
    return out


def percentile(vals, q):
    s = sorted(vals)
    if not s:
        return -90.0
    pos = (len(s) - 1) * q / 100
    lo = int(pos)
    hi = min(lo + 1, len(s) - 1)
    return s[lo] + (s[hi] - s[lo]) * (pos - lo)


# adapted from petergyang/video-explainer (MIT)
def silence_threshold(db):
    """Adaptive threshold between the noise floor and typical speech level."""
    live = [d for d in db if d > -85] or db
    floor, speech = percentile(live, 10), percentile(live, 90)
    return max(floor + 0.3 * (speech - floor), -55.0)


# adapted from petergyang/video-explainer (MIT) trim_and_pad_scene
def trim_and_pad(pcm, sr=SR, fps=FPS, head=HEAD, tail=TAIL):
    """Trim silence, keep `head`/`tail` seconds of the original audio around speech (zero pad if the
    file has less), then zero pad to a whole number of frames. Returns (pcm, info)."""
    hop_s = 0.01
    hop = int(sr * hop_s)
    db = energy_db(pcm, sr, hop_s)
    thr = silence_threshold(db)
    active = [k for k, d in enumerate(db) if d > thr]
    if active:
        s0, s1 = active[0] * hop, min(len(pcm), (active[-1] + 1) * hop)
    else:
        s0, s1 = 0, len(pcm)
    i0, i1 = max(0, s0 - int(head * sr)), min(len(pcm), s1 + int(tail * sr))
    core = array("h", pcm[i0:i1])
    nf = min(int(FADE * sr), len(core) // 2)
    for j in range(nf):
        g = j / nf
        core[j] = int(core[j] * g)
        core[-1 - j] = int(core[-1 - j] * g)
    lead = int(head * sr) - (s0 - i0)
    trail = int(tail * sr) - (i1 - s1)
    out = array("h", bytes(2 * max(0, lead))) + core + array("h", bytes(2 * max(0, trail)))
    spf = sr // fps
    frames = max(1, math.ceil(len(out) / spf))
    out += array("h", bytes(2 * (frames * spf - len(out))))
    cut = [d for k, d in enumerate(db) if k * hop < i0 or (k + 1) * hop > i1]
    info = {"raw": len(pcm) / sr, "dur": frames / fps, "frames": frames, "thr": thr,
            "speech": percentile([d for d in db if d > -85] or db, 90),
            "cut_peak": max(cut) if cut else None, "cut_s": (len(pcm) - (i1 - i0)) / sr}
    return out, info


# ---------- the shared engine loop ----------

def run(lines_path, out, revoice, dry, engine, model, voice, synth, default_instructions="", workers=1,
        line_instructions=True):
    """synth(text, instructions, dest_wav) must write the raw engine output as a WAV to dest_wav.
    line_instructions=False: ignore per-line "instructions" (the engine has no style prompt)."""
    if FPS <= 0 or SR % FPS:
        sys.exit(f"FPS={FPS}: needs a whole number that divides {SR}")
    lines = load_lines(lines_path)
    cache = os.path.join(out, ".cache")
    os.makedirs(cache, exist_ok=True)
    stamp = time.strftime("%Y%m%d-%H%M%S")
    plan = []
    for ln in lines:
        lid, text = ln["id"], ln["text"]
        instr = (line_instructions and ln.get("instructions")) or default_instructions
        h = sig_hash(engine, model, voice, text, instr)
        raw = os.path.join(cache, f"{lid}-{h}.wav")
        final = os.path.join(out, lid + ".wav")
        force = "all" in revoice or lid in revoice
        if os.path.exists(raw) and not force:
            how = "cached"
        elif os.path.exists(final) and not has_record(cache, lid) and not force:
            how = "adopted"
        else:
            how = "voiced"
        plan.append((ln, instr, h, raw, final, how, force))
    todo = [p for p in plan if p[5] == "voiced"]
    print(f"{engine} {model} voice={voice}: {len(lines)} lines, {len(todo)} to voice"
          + (" (dry run, no calls)" if dry else ""))
    if dry:
        for ln, _, h, _, _, how, _ in plan:
            print(f"  {ln['id']:<8} {how:<8} {h}")
        return

    def meta(ln, instr, how):
        return {"id": ln["id"], "engine": engine, "model": model, "voice": voice, "text": ln["text"],
                "instructions": instr, "source": how, "at": stamp}

    calls = []

    def do(p):
        ln, instr, h, raw, final, how, force = p
        if how == "cached":
            return p
        if how == "adopted":
            shutil.copyfile(final, raw)
        elif how == "voiced":
            calls.append(ln["id"])
            if len(calls) > len(todo):  # never call the engine more often than the plan said
                sys.exit(f"BUG: engine call #{len(calls)} but only {len(todo)} planned; stopping")
            if force and os.path.exists(raw):
                os.replace(raw, raw[:-4] + f".prev-{stamp}.wav")
            if force and os.path.exists(final) and not has_record(cache, ln["id"]):
                shutil.copyfile(final, os.path.join(cache, f"{ln['id']}.legacy-{stamp}.wav"))
            tmp = raw + ".part.wav"
            synth(ln["text"], instr, tmp)
            os.replace(tmp, raw)
        json.dump(meta(ln, instr, how), open(raw[:-4] + ".json", "w"), indent=1, ensure_ascii=False)
        return p

    with ThreadPoolExecutor(max(1, workers)) as ex:
        done = list(ex.map(do, plan))

    durs, adopted = {}, []
    for ln, instr, h, raw, final, how, _ in done:
        pcm, info = trim_and_pad(read_pcm48(raw))
        write_wav(final, pcm)
        durs[ln["id"]] = round(info["dur"], 6)
        peak = "n/a" if info["cut_peak"] is None else f"{info['cut_peak']:.0f} dB"
        print(f"  {ln['id']:<8} {how:<8} {info['raw']:6.2f}s -> {info['dur']:6.3f}s "
              f"({info['frames']} frames @ {FPS}) cut {info['cut_s']:.2f}s, loudest cut {peak} vs speech {info['speech']:.0f} dB")
        if how == "adopted":
            adopted.append(ln["id"])
    json.dump(durs, open(os.path.join(out, "durations.json"), "w"), indent=1)
    print(f"engine calls this run: {len(calls)}")
    if adopted:
        print(f"WARNING: adopted {len(adopted)} existing WAV(s) with no cache record as the voice for the CURRENT text: "
              f"{', '.join(adopted)}.\n  If any of those lines was edited after it was voiced, re-voice it with "
              f"--revoice {adopted[0]}[,id...] (the old WAV is kept in {cache}).")
    print(f"wrote {len(durs)} WAVs + durations.json to {out}")
