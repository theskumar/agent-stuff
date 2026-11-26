#!/usr/bin/env python3
"""Timeline bridge: voice line WAVs (+ optional word timings) -> timeline the HTML scenes and render read.

Usage: python3 timeline.py [--scenes scenes.json] [--lines narration/lines.json] [--wav narration/wav]
                           [--words narration/words.json] [--capfix capfix.json] [--chunk] [--no-words]
  scenes.json: [["sceneId", ["lineId", ...]], ...]   lines.json: [{"id", "text", "caption"?}]
  words.json: from align.py (used when it exists). capfix.json: [["spoken", "shown"], ...] (used when it exists).
Writes to the current dir: timeline.json, timeline.js (const TIMELINE=...;), narration.wav (48 kHz stereo),
captions.srt, transcript.md (every word's absolute start time, for writing cues).
timeline.json: {"T": {scene, id, "id:end", "id.k" (sentence k start), "END"}, "caps": [[start, end, text]],
  "total", "L": {id: spoken text}, "scenes": [[sceneId, start, end]] (end = next scene start or total),
  "W": {id: [[word, start, end]]} (only with words.json)}. All times absolute seconds; starts sit on frames.
Timing (env or flag): LEAD 2.6 (title card hold before the first line), GAP 0.32 (between lines),
SCENE_GAP 0.85 (extra before a new scene), TAIL 3.2 (after the last line), FPS 30.
--chunk: word-paced captions (max 6 words / 38 chars) for lines whose caption matches the spoken words
after capfix; other lines keep one caption per sentence.
"""
import argparse, hashlib, json, math, os, re, subprocess, sys, wave
from array import array

SR = 48000
EST_HEAD, EST_TAIL = 0.06, 0.14  # where speech sits inside a trimmed line WAV (see voicecache.py)


def env(name, default):
    return float(os.environ.get(name, default))


def split_sentences(s):
    return [p.strip() for p in re.split(r'(?<=[.?!])\s+(?=[A-Z“"])', s) if p.strip()]


def norm(w):
    return re.sub(r"[^a-z0-9]+", "", w.lower().replace("’", "'"))


def capfix_text(s, fixes):
    for spoken, shown in sorted(fixes, key=lambda p: -len(p[0])):
        s = re.sub(r"(?i)(?<!\w)" + re.escape(spoken) + r"(?!\w)", lambda _m: shown, s)
    return s


# adapted from petergyang/video-explainer (MIT)
def apply_fixes(words, fixes):
    """Merge spoken phrases into their shown form on timed words: [w, a, b] lists."""
    words = [list(w) for w in words]
    for wrong, right in sorted(fixes, key=lambda p: -len(p[0])):
        target = [norm(t) for t in wrong.split()]
        i = 0
        while i <= len(words) - len(target):
            seg = words[i:i + len(target)]
            if [norm(w[0]) for w in seg] == target:
                tail = re.search(r"[,.!?;:]*$", seg[-1][0]).group(0)
                words[i:i + len(target)] = [[right + tail, seg[0][1], seg[-1][2]]]
            i += 1
    return words


# adapted from petergyang/video-explainer (MIT)
def caption_chunks(words, fps, max_words=6, max_chars=38):
    """words: [[shownWord, start, end]] absolute. Returns [[start, end, text]]."""
    chunks, cur = [], []
    for i, w in enumerate(words):
        cur.append(w)
        nxt = words[i + 1] if i + 1 < len(words) else None
        chars = sum(len(x[0]) + 1 for x in cur)
        punct = w[0].rstrip("”\"’'")[-1:] in ".,!?;:"
        gap = nxt[1] - w[2] if nxt else 9
        if nxt is None or len(cur) >= max_words or punct or gap >= 0.16 or chars + len(nxt[0]) > max_chars:
            text = re.sub(r"[,;:.]$", "", " ".join(x[0] for x in cur))
            start = max(0.0, cur[0][1] - 2 / fps)
            if chunks and chunks[-1][1] > start:
                chunks[-1][1] = start
            chunks.append([start, cur[-1][2] + 0.06, text])
            cur = []
    return chunks


def read_line_pcm(path):
    with wave.open(path) as w:
        if (w.getframerate(), w.getnchannels(), w.getsampwidth()) == (SR, 1, 2):
            a = array("h")
            a.frombytes(w.readframes(w.getnframes()))
            return a
    raw = subprocess.run(["ffmpeg", "-v", "error", "-i", path, "-ac", "1", "-ar", str(SR), "-f", "s16le", "-"],
                         capture_output=True, check=True).stdout
    a = array("h")
    a.frombytes(raw)
    return a


def srt_time(s):
    ms = int(round(s * 1000))
    return f"{ms // 3600000:02}:{ms // 60000 % 60:02}:{ms // 1000 % 60:02},{ms % 1000:03}"


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--scenes", default="scenes.json")
    ap.add_argument("--lines", default="narration/lines.json")
    ap.add_argument("--wav", default="narration/wav")
    ap.add_argument("--words", default="narration/words.json")
    ap.add_argument("--capfix", default=os.environ.get("CAPFIX", "capfix.json"))
    ap.add_argument("--no-words", action="store_true", help="ignore words.json (character-share estimates)")
    ap.add_argument("--chunk", action="store_true", help="word-paced captions where the caption matches the words")
    ap.add_argument("--lead", type=float, default=env("LEAD", 2.6))
    ap.add_argument("--gap", type=float, default=env("GAP", 0.32))
    ap.add_argument("--scene-gap", type=float, default=env("SCENE_GAP", 0.85))
    ap.add_argument("--tail", type=float, default=env("TAIL", 3.2))
    ap.add_argument("--fps", type=int, default=int(env("FPS", 30)))
    a = ap.parse_args()
    fps, spf = a.fps, SR // a.fps
    q = lambda sec: round(sec * fps) / fps  # quantize to a frame
    r = lambda sec: round(sec, 4)

    scenes = json.load(open(a.scenes))
    lines = {ln["id"]: ln for ln in json.load(open(a.lines))}
    fixes = [tuple(x) for x in json.load(open(a.capfix))] if os.path.exists(a.capfix) else []
    words_db = {}
    if not a.no_words and os.path.exists(a.words):
        words_db = json.load(open(a.words)).get("lines", {})
    else:
        print(f"WARNING: no {a.words}: sentence cues, captions and @word cues use character-share estimates "
              f"(run align.py for word timings)")

    T, caps, W, L, spans, placed, stale, est_caps, chunked = {}, [], {}, {}, [], [], [], [], []
    f = round(a.lead * fps)
    for si, (scene, ids) in enumerate(scenes):
        if si > 0:
            f += round(a.scene_gap * fps)
        T[scene] = r(f / fps)
        spans.append([scene, T[scene]])
        for lid in ids:
            if lid not in lines:
                sys.exit(f"scenes.json names {lid}, which is not in {a.lines}")
            ln = lines[lid]
            text = ln["text"]
            caption = ln.get("caption") or capfix_text(text, fixes)
            if not os.path.exists(os.path.join(a.wav, lid + ".wav")):
                sys.exit(f"missing {a.wav}/{lid}.wav: run gateway_tts.py or tts.py first")
            pcm = read_line_pcm(os.path.join(a.wav, lid + ".wav"))
            nfr = math.ceil(len(pcm) / spf)
            if len(pcm) % spf:
                print(f"note: {lid}.wav is not a whole number of frames; rerun the TTS script to trim and pad it")
            t0, d = f / fps, nfr / fps
            T[lid], L[lid] = r(t0), text
            placed.append((pcm, f * spf))

            # word times for this line (absolute), if aligned and still current
            wd, tw = words_db.get(lid), None
            if wd:
                sha = hashlib.sha256(open(os.path.join(a.wav, lid + ".wav"), "rb").read()).hexdigest()[:12]
                if wd.get("wav") == sha and [w[0] for w in wd["words"]] == text.split():
                    tw = [[w[0], r(t0 + w[1]), r(t0 + w[2]), w[3] if len(w) > 3 else "m"] for w in wd["words"]]
                    W[lid] = [w[:3] for w in tw]
                else:
                    stale.append(lid)

            # sentence starts
            spoken = split_sentences(text)
            starts, acc, tot, idx = [], 0, sum(len(x) for x in spoken), 0
            for k, sx in enumerate(spoken):
                if tw:
                    st = tw[idx][1]
                else:
                    st = t0 + EST_HEAD + (d - EST_HEAD - EST_TAIL) * acc / tot
                starts.append(st)
                T[f"{lid}.{k}"] = r(q(st))
                acc += len(sx)
                idx += len(sx.split())
            end = t0 + d

            # captions
            line_caps = None
            if a.chunk and tw:
                fixed = apply_fixes([w[:3] for w in tw], fixes)
                ctoks = caption.split()
                if [norm(w[0]) for w in fixed if norm(w[0])] == [norm(c) for c in ctoks if norm(c)] \
                        and len(fixed) == len(ctoks):
                    line_caps = caption_chunks([[c, w[1], w[2]] for c, w in zip(ctoks, fixed)], fps)
                    chunked.append(lid)
                else:
                    est_caps.append(lid)
            if line_caps is None:
                shown = split_sentences(caption)
                if len(shown) == len(spoken):
                    cs = [max(t0, st - (2 / fps if tw else 0)) for st in starts]
                else:
                    shown, cs = [caption], [t0]
                    if not a.chunk and len(spoken) > 1:
                        est_caps.append(lid)
                line_caps = [[cs[k], (cs[k + 1] - 0.05) if k + 1 < len(cs) else end, c] for k, c in enumerate(shown)]
            caps += [[r(q(s)), r(q(e)), c] for s, e, c in line_caps]

            f += nfr
            T[lid + ":end"] = r(f / fps)
            f += round(a.gap * fps)
    f_end = f - round(a.gap * fps) + round(a.tail * fps)
    total = math.floor(f_end / fps * 10000 - 0.5) / 10000  # just under, so render.mjs ceil(total*FPS) == f_end
    T["END"] = total
    spans = [[s, t, (spans[i + 1][1] if i + 1 < len(spans) else total)] for i, (s, t) in enumerate(spans)]

    tl = {"T": T, "caps": caps, "total": total, "L": L, "scenes": spans}
    if W:
        tl["W"] = W
    json.dump(tl, open("timeline.json", "w"), indent=0, ensure_ascii=False)
    open("timeline.js", "w").write("const TIMELINE=" + json.dumps(tl, ensure_ascii=False) + ";\n")

    # narration.wav: every line placed sample-exact on its start frame, 48 kHz stereo
    mono = array("h", bytes(2 * f_end * spf))
    for pcm, at in placed:
        mono[at:at + len(pcm)] = pcm
    stereo = array("h", bytes(4 * len(mono)))
    stereo[0::2] = mono
    stereo[1::2] = mono
    with wave.open("narration.wav", "wb") as w:
        w.setnchannels(2)
        w.setsampwidth(2)
        w.setframerate(SR)
        w.writeframes(stereo.tobytes())

    open("captions.srt", "w").write("\n".join(f"{k + 1}\n{srt_time(s)} --> {srt_time(e)}\n{c}\n"
                                              for k, (s, e, c) in enumerate(caps)))
    write_transcript(scenes, lines, T, W, words_db, total, fps)

    print(f"total {total}s ({f_end} frames @ {fps}), {len(L)} lines, {len(caps)} captions, "
          f"word timings for {len(W)}/{len(L)} lines")
    print("scenes:", {s: t for s, t, _ in spans})
    if stale:
        print(f"WARNING: words.json is stale for {', '.join(stale)} (audio or text changed): estimates used. "
              f"Rerun align.py.")
    if a.chunk:
        rest = [i for i in L if i not in chunked]
        print(f"word-paced captions: {len(chunked)} lines" + (f"; sentence captions for {', '.join(rest)} "
              f"(caption does not match the spoken words after capfix, or no word timings)" if rest else ""))
    elif est_caps:
        print(f"note: one caption for the whole line (caption and text have different sentence counts): "
              f"{', '.join(est_caps)}")


def write_transcript(scenes, lines, T, W, words_db, total, fps):
    out = ["# Transcript", "",
           f"Total {total}s at {fps} fps. Times are absolute seconds. Cue any element with "
           f'`data-in="id"`, `"id.k"` (sentence k), `"id@word"`, `"id@word#2"` (2nd occurrence), plus `+0.2`/`-0.1`.',
           "Words marked ~ are estimates (no word timing, or the ASR missed the word).", ""]
    for scene, ids in scenes:
        out.append(f"## {scene}  [{T[scene]:.2f}]")
        out.append("")
        for lid in ids:
            ln = lines[lid]
            out.append(f"### {lid}  [{T[lid]:.2f} - {T[lid + ':end']:.2f}]")
            out.append(ln["text"])
            if ln.get("caption") and ln["caption"] != ln["text"]:
                out.append(f"(caption: {ln['caption']})")
            k = 0
            while f"{lid}.{k}" in T:
                k += 1
            out.append("Sentences: " + "  ".join(f"{lid}.{j}={T[f'{lid}.{j}']:.2f}" for j in range(k)))
            if lid in W:
                hows = [w[3] if len(w) > 3 else "m" for w in words_db[lid]["words"]]
                out.append("Words: " + " ".join(f"{w}({'~' if h == 'i' else ''}{s:.2f})"
                                                for (w, s, _), h in zip(W[lid], hows)))
            else:
                out.append("Words: (no word timings; @word cues are estimated)")
            out.append("")
    open("transcript.md", "w").write("\n".join(out))


if __name__ == "__main__":
    main()
