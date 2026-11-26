#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.10"
# dependencies = ["numpy", "pillow>=10.1"]
# ///
"""QA gate for a rendered explainer video. Prints PASS/WARN/FAIL per check, writes report.md and frame sheets.

Usage: uv run qa.py video.mp4 [--timeline timeline.json] [--lufs -16] [--tol 1] [--tp -1] [--size 1920x1080]
                   [--fps 30] [--banned words.txt] [--skip ocr,redbar,motion,cuts,sheets] [--caption-band 0.16] [--out DIR]

Checks: streams (size, fps, audio, A/V length within one frame, soft subtitles), black frames, loudness,
motion liveliness (camera moves do not count), hard cuts away from scene/line starts, banned words (OCR, needs
--banned), red error bars. Artefacts go to --out (default _work/qa/<video-stem>/): report.md, contact.jpg,
cuts-N.jpg (frames around every scene start and flagged cut), privacy.jpg and still.jpg when relevant.
Exit code 1 if any check FAILs. The timeline defaults to timeline.json in the current dir or next to out/.
"""
# Stream, black-frame, loudness and motion checks adapted from petergyang/video-explainer
# (MIT, Copyright (c) 2026 Peter Yang), scripts/qa.py.
import argparse, json, math, os, re, shutil, subprocess, sys
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageFont

HERE = Path(__file__).resolve().parent

# Motion liveliness. Frames are sampled at 2 fps, 160x90 grey, with the caption band and progress bar cut off.
# An interval is "live" when the change left after removing a global camera move (affine fit) is >= LIVE.
# Calibrated on rosey-remember-design-v2 (33% live, longest still 6.5 s) against synthetic 20 s slides:
# captions only 0%, 6 px/s pan 0% (residual <= 0.23), 1.00->1.06 zoom 0% (residual <= 0.18).
MOTION_FPS, MOTION_W, MOTION_H = 2.0, 160, 90
LIVE = 0.30            # mean grey diff (0..255) per 0.5 s after camera compensation
RAW_SKIP = 0.08        # raw diff below this is still; skip the affine fit
STILL_WARN, STILL_FAIL = 8.0, 12.0   # seconds without live motion
RATIO_WARN, RATIO_FAIL = 0.20, 0.10  # share of live intervals (videos >= 8 s)
CUT_SCORE, CUT_WINDOW = 0.08, 0.8    # ffmpeg scene score, seconds from a scene or line start


@dataclass
class Check:
    name: str
    status: str  # PASS, WARN, FAIL, SKIP
    detail: str


def run(cmd, **kw):
    return subprocess.run(cmd, capture_output=True, text=True, **kw)


def fmt_t(t):
    return f"{int(t // 60)}:{t % 60:05.2f}"


# ---------- timeline ----------

def find_timeline(video, explicit):
    if explicit:
        return Path(explicit)
    for p in (Path.cwd() / "timeline.json", Path(video).resolve().parent / "timeline.json",
              Path(video).resolve().parent.parent / "timeline.json"):
        if p.is_file():
            return p
    return None


def load_timeline(path, total):
    """-> {"scenes": [(id, start, end)], "beats": {line_or_sentence_id: t}, "total": s}. Supports timeline.json
    with a "scenes" list, or derives scenes from scenes.json ([[scene, [lineId, ...]], ...]) next to it."""
    d = json.loads(Path(path).read_text())
    T = d["T"]
    end = T.get("END", d.get("total", total))
    if d.get("scenes"):
        scenes = [(str(s), float(a), float(b)) for s, a, b in d["scenes"]]
    else:
        sj = Path(path).parent / "scenes.json"
        groups = json.loads(sj.read_text()) if sj.is_file() else []
        starts = sorted((T.get(name, T.get(lines[0], 0.0) if lines else 0.0), name) for name, lines in groups)
        scenes = [(n, s, starts[i + 1][0] if i + 1 < len(starts) else end) for i, (s, n) in enumerate(starts)]
        if scenes and scenes[0][1] > 0.05:  # lead-in title card that scenes.json does not list
            lead = next((k for k, v in T.items() if v == 0 and k not in dict(groups)), "intro")
            scenes.insert(0, (lead, 0.0, scenes[0][1]))
    scene_ids = {s for s, _, _ in scenes}
    beats = {k: float(v) for k, v in T.items() if k != "END" and ":" not in k and k not in scene_ids and v > 0}
    return {"scenes": scenes, "beats": beats, "total": float(d.get("total", end))}


def scene_at(tl, t):
    if not tl:
        return ""
    return next((s for s, a, b in tl["scenes"] if a <= t < b), tl["scenes"][-1][0] if tl["scenes"] else "")


# ---------- measurements ----------

def probe(video):
    """Video, audio and subtitle streams; ignores the attached poster stream that finish.sh adds."""
    out = run(["ffprobe", "-v", "error", "-show_entries",
               "stream=index,codec_type,codec_name,width,height,r_frame_rate,duration:stream_disposition=attached_pic"
               ":format=duration", "-of", "json", video])
    info = json.loads(out.stdout or "{}")
    ss = info.get("streams", [])
    vids = [s for s in ss if s["codec_type"] == "video" and not s.get("disposition", {}).get("attached_pic")]
    fdur = float(info.get("format", {}).get("duration", 0) or 0)
    v = vids[0] if vids else None
    a = next((s for s in ss if s["codec_type"] == "audio"), None)
    subs = [s for s in ss if s["codec_type"] == "subtitle"]
    dur = lambda s: float(s.get("duration") or fdur) if s else 0.0
    return {"v": v, "a": a, "subs": subs, "vdur": dur(v), "adur": dur(a), "posters": len(ss) - len(vids) - len(subs) - (1 if a else 0)}


def check_streams(info, size, fps):
    v, a = info["v"], info["a"]
    if not v:
        return [Check("Streams", "FAIL", "no video stream")]
    num, den = (int(x) for x in v["r_frame_rate"].split("/"))
    rate = num / den
    W, H = (int(x) for x in size.lower().split("x"))
    out = [Check("Size and fps", "PASS" if (v["width"], v["height"]) == (W, H) and abs(rate - fps) < 0.01 else "FAIL",
                 f"{v['width']}x{v['height']} @ {rate:g} fps (want {W}x{H} @ {fps:g})")]
    if not a:
        out.append(Check("Audio", "FAIL", "no audio stream"))
    else:
        gap = info["vdur"] - info["adur"]
        ok = abs(gap) <= 1 / fps + 1e-3
        out.append(Check("A/V length", "PASS" if ok else "FAIL",
                         f"video {info['vdur']:.3f} s, audio {info['adur']:.3f} s, diff {gap:+.3f} s (max one frame {1 / fps:.3f})"))
    out.append(Check("Soft subtitles", "PASS" if info["subs"] else "WARN",
                     f"{len(info['subs'])} track(s) ({', '.join(s['codec_name'] for s in info['subs'])})" if info["subs"]
                     else "no subtitle track (did the last ffmpeg step map 0:s?)"))
    return out


def black_frames(video):
    err = run(["ffmpeg", "-hide_banner", "-nostats", "-i", video, "-map", "0:v:0", "-vf",
               "scale=480:-2,blackdetect=d=0.03:pix_th=0.08", "-an", "-f", "null", "-"]).stderr
    return [(float(s), float(e)) for s, e in re.findall(r"black_start:([\d.]+) black_end:([\d.]+)", err)]


def loudness(video):
    err = run(["ffmpeg", "-hide_banner", "-nostats", "-i", video, "-map", "0:a:0", "-af", "ebur128=peak=true",
               "-f", "null", "-"]).stderr
    i = re.findall(r"I:\s+(-?[\d.]+)\s+LUFS", err)
    tp = re.findall(r"Peak:\s+(-?inf|-?[\d.]+)\s+dBFS", err, re.I)
    return (float(i[-1]) if i else None), (float(tp[-1]) if tp else None)


def scene_hits(video):
    err = run(["ffmpeg", "-hide_banner", "-nostats", "-i", video, "-map", "0:v:0", "-vf",
               f"scale=480:-2,select='gt(scene,{CUT_SCORE})',metadata=print", "-an", "-f", "null", "-"]).stderr
    times = [float(x) for x in re.findall(r"pts_time:([\d.]+)", err)]
    scores = [float(x) for x in re.findall(r"scene_score=([\d.]+)", err)]
    return list(zip(times, scores))


# ---------- motion ----------

def grey_frames(video, keep_rows):
    raw = subprocess.run(["ffmpeg", "-v", "error", "-i", video, "-map", "0:v:0", "-vf",
                          f"fps={MOTION_FPS:g},scale={MOTION_W}:{MOTION_H}:flags=area", "-f", "rawvideo",
                          "-pix_fmt", "gray", "-"], capture_output=True).stdout
    n = len(raw) // (MOTION_W * MOTION_H)
    f = np.frombuffer(raw[:n * MOTION_W * MOTION_H], np.uint8).reshape(n, MOTION_H, MOTION_W)
    return f[:, :keep_rows, :].astype(np.float32)


def blur(img, passes=3):
    k = np.array([0.25, 0.5, 0.25], np.float32)
    for _ in range(passes):
        img = np.apply_along_axis(np.convolve, 1, img, k, "same")
        img = np.apply_along_axis(np.convolve, 0, img, k, "same")
    return img


def bilinear(img, x, y):
    h, w = img.shape
    x0 = np.clip(np.floor(x).astype(int), 0, w - 2)
    y0 = np.clip(np.floor(y).astype(int), 0, h - 2)
    fx, fy = x - x0, y - y0
    return (img[y0, x0] * (1 - fx) * (1 - fy) + img[y0, x0 + 1] * fx * (1 - fy)
            + img[y0 + 1, x0] * (1 - fx) * fy + img[y0 + 1, x0 + 1] * fx * fy)


def fit_affine(a, b, p, iters=10, margin=4):
    """Gauss-Newton (Lucas-Kanade) fit of a global affine warp taking a onto b. p = 6 params, returns p, residual."""
    h, w = a.shape
    yy, xx = np.mgrid[0:h, 0:w].astype(np.float32)
    X, Y = xx - w / 2, yy - h / 2
    gy, gx = np.gradient(a)
    inner = np.zeros_like(a, bool)
    inner[margin:-margin, margin:-margin] = True
    def warp(p):
        wx, wy = xx + p[0] + p[1] * X + p[2] * Y, yy + p[3] + p[4] * X + p[5] * Y
        valid = inner & (wx >= 0) & (wx <= w - 1) & (wy >= 0) & (wy <= h - 1)
        return wx, wy, valid, b - bilinear(a, wx, wy)

    for _ in range(iters):
        wx, wy, valid, r = warp(p)
        if valid.sum() < 100:
            return p, float("inf")
        gxw, gyw = bilinear(gx, wx, wy)[valid], bilinear(gy, wx, wy)[valid]
        Xv, Yv = X[valid], Y[valid]
        J = np.stack([gxw, gxw * Xv, gxw * Yv, gyw, gyw * Xv, gyw * Yv], -1)
        dp = np.linalg.solve(J.T @ J + 1e-3 * np.eye(6), J.T @ r[valid])
        p = p + dp
        if np.abs(dp).max() < 1e-3:
            break
    _, _, valid, r = warp(p)
    return p, (float(np.abs(r[valid]).mean()) if valid.sum() >= 100 else float("inf"))


def camera_residual(a, b):
    """Mean diff left after removing the best global pan/zoom/shear (two-level pyramid)."""
    a, b = blur(a), blur(b)
    half = lambda f: f[: f.shape[0] // 2 * 2, : f.shape[1] // 2 * 2].reshape(f.shape[0] // 2, 2, f.shape[1] // 2, 2).mean((1, 3))
    p, _ = fit_affine(half(a), half(b), np.zeros(6, np.float32), iters=6, margin=2)
    p = p * np.array([2, 1, 1, 2, 1, 1], np.float32)
    p, res = fit_affine(a, b, p, iters=6)
    return min(res, symmetric_residual(a, b, p), float(np.abs(b - a)[4:-4, 4:-4].mean()))


def symmetric_residual(a, b, p, margin=4):
    """Warp a and b each half way, so both carry the same interpolation blur. Without this a half-pixel pan
    (about 12 px/s at 1080p) leaves a residual that reads as live motion."""
    h, w = a.shape
    yy, xx = np.mgrid[0:h, 0:w].astype(np.float32)
    X, Y = xx - w / 2, yy - h / 2
    q = p / 2
    ax, ay = xx + q[0] + q[1] * X + q[2] * Y, yy + q[3] + q[4] * X + q[5] * Y
    bx, by = xx - q[0] - q[1] * X - q[2] * Y, yy - q[3] - q[4] * X - q[5] * Y
    valid = np.zeros_like(a, bool)
    valid[margin:-margin, margin:-margin] = True
    for x, y in ((ax, ay), (bx, by)):
        valid &= (x >= 0) & (x <= w - 1) & (y >= 0) & (y <= h - 1)
    if valid.sum() < 100:
        return float("inf")
    return float(np.abs(bilinear(b, bx, by) - bilinear(a, ax, ay))[valid].mean())


def motion_series(video, caption_band):
    keep = int(MOTION_H * (1 - max(caption_band, 0.02)))  # always drop the progress bar rows
    f = grey_frames(video, keep)
    if len(f) < 2:
        return np.array([]), np.array([])
    raw = np.abs(f[1:] - f[:-1]).mean(axis=(1, 2))
    res = raw.copy()
    for i in np.nonzero(raw >= RAW_SKIP)[0]:
        res[i] = camera_residual(f[i], f[i + 1])
    return raw, res


def longest_run(mask):
    best, start, cur = (0, 0), 0, 0
    for i, m in enumerate(mask):
        cur = cur + 1 if m else 0
        if cur == 1:
            start = i
        if cur > best[0]:
            best = (cur, start)
    return best[0] / MOTION_FPS, best[1] / MOTION_FPS


def evaluate_motion(raw, res, vdur, tl):
    if raw.size == 0:
        return Check("Motion", "PASS", f"short clip ({vdur:.2f} s)"), None
    live = res >= LIVE
    ratio = live.mean()
    still_s, still_at = longest_run(~live)
    camera = int(((raw >= LIVE) & ~live).sum())
    where = f" at {fmt_t(still_at)}-{fmt_t(still_at + still_s)}" + (f" ({scene_at(tl, still_at + 0.01)})" if tl else "")
    detail = (f"live {ratio:.0%} of 0.5 s steps ({int(live.sum())}/{live.size}, residual >= {LIVE:g}), "
              f"longest still {still_s:.1f} s{where}, camera-only steps {camera}")
    if still_s >= STILL_FAIL or (vdur >= 8 and ratio < RATIO_FAIL):
        status = "FAIL"
    elif still_s >= STILL_WARN or (vdur >= 8 and ratio < RATIO_WARN):
        status = "WARN"
    else:
        status = "PASS"
    return Check("Motion", status, detail), (still_at, still_s)


# ---------- cuts ----------

def classify_cuts(hits, tl):
    """-> (scene cuts, cuts at line/sentence starts, unexpected cuts); each [(t, score, label)]."""
    if not tl:
        return [], [], [(t, s, "") for t, s in hits]
    scene_starts = [(a, n) for n, a, _ in tl["scenes"] if a > 0]
    sc, beat, odd = [], [], []
    for t, s in hits:
        near = min(scene_starts, key=lambda x: abs(x[0] - t), default=None)
        if near and abs(near[0] - t) <= CUT_WINDOW:
            sc.append((t, s, near[1])); continue
        nb = min(tl["beats"].items(), key=lambda kv: abs(kv[1] - t), default=None)
        if nb and abs(nb[1] - t) <= CUT_WINDOW:
            beat.append((t, s, nb[0]))
        else:
            odd.append((t, s, scene_at(tl, t)))
    return sc, beat, odd


def check_cuts(hits, tl):
    sc, beat, odd = classify_cuts(hits, tl)
    lst = lambda xs: ", ".join(f"{fmt_t(t)} ({lab + ' ' if lab else ''}{s:.2f})" for t, s, lab in xs)
    if not tl:
        return Check("Hard cuts", "WARN" if hits else "PASS",
                     f"no timeline; {len(hits)} hit(s) > {CUT_SCORE}: {lst(odd)}" if hits else "no hits"), [t for t, _, _ in odd]
    parts = [f"{len(sc)} at scene starts"]
    if beat:
        parts.append(f"{len(beat)} at line starts, check frames: {lst(beat)}")
    if odd:
        parts.append(f"{len(odd)} unexpected: {lst(odd)}")
    status = "FAIL" if odd else "WARN" if beat else "PASS"
    return Check("Hard cuts", status, "; ".join(parts)), [t for t, _, _ in beat + odd]


# ---------- privacy ----------

def ocr_hits(video, banned):
    p = run(["bash", str(HERE / "ocr_scan.sh"), video, banned, "1"])
    hits = [ln for ln in p.stdout.splitlines() if re.match(r"^\d+(\.\d+)?s ", ln)]
    m = re.search(r"frames kept in (/tmp/ocr-\w+)", p.stdout)
    if m:
        shutil.rmtree(m.group(1), ignore_errors=True)
    if p.returncode != 0:
        return None, p.stderr.strip()[-300:]
    return hits, ""


def redbar_hits(video):
    p = run([sys.executable, str(HERE / "redbar.py"), video])
    m = re.search(r"frames (\d+) hits (\d+) first: (.*)", p.stdout)
    if not m:
        return None, (p.stderr or p.stdout).strip()[-300:]
    first = [float(t) for t in re.findall(r"\(([\d.]+),", m.group(3))]
    return (int(m.group(2)), first), ""


# ---------- sheets ----------

def font(size=18):
    try:
        return ImageFont.load_default(size=size)
    except TypeError:
        return ImageFont.load_default()


def frame_at(video, t, w=384, h=216):
    raw = subprocess.run(["ffmpeg", "-v", "error", "-ss", f"{max(0, t):.3f}", "-i", video, "-map", "0:v:0",
                          "-frames:v", "1", "-vf", f"scale={w}:{h}", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"],
                         capture_output=True).stdout
    if len(raw) < w * h * 3:
        return Image.new("RGB", (w, h), (60, 0, 60))
    return Image.frombytes("RGB", (w, h), raw[: w * h * 3])


def compose(rows, path, w=384, h=216, gap=4):
    """rows: [(row_label, [(img, label), ...])]. Labels go in a strip above each frame."""
    lab, cols = 26, max(len(r[1]) for r in rows)
    sheet = Image.new("RGB", (cols * (w + gap), len(rows) * (h + lab + gap)), (24, 24, 24))
    d, f = ImageDraw.Draw(sheet), font(17)
    for r, (row_label, cells) in enumerate(rows):
        y = r * (h + lab + gap)
        for c, (img, label) in enumerate(cells):
            x = c * (w + gap)
            sheet.paste(img, (x, y + lab))
            d.text((x + 4, y + 4), f"{row_label}  {label}" if c == 0 and row_label else label, fill=(255, 230, 120), font=f)
    sheet.save(path, quality=85)
    return path


def grab(pool, video, times):
    return list(pool.map(lambda t: frame_at(video, t), times))


def contact_sheet(video, vdur, out, cols=6, max_frames=48):
    step = max(1.0, math.ceil(vdur / max_frames))
    w, h = 320, 180
    raw = subprocess.run(["ffmpeg", "-v", "error", "-i", video, "-map", "0:v:0", "-vf",
                          f"fps=1/{step:g}:start_time=0,scale={w}:{h}", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"],
                         capture_output=True).stdout
    n = len(raw) // (w * h * 3)
    cells = [(Image.frombytes("RGB", (w, h), raw[i * w * h * 3:(i + 1) * w * h * 3]), fmt_t(i * step)) for i in range(n)]
    rows = [("", cells[i:i + cols]) for i in range(0, len(cells), cols)]
    return compose(rows, out / "contact.jpg", w, h) if rows else None


def cut_sheets(pool, video, tl, flagged, fps, out, per_page=6):
    """Five frames around every scene start and flagged cut: -0.5 s, -1 frame, 0, +1 frame, +0.5 s."""
    marks = [(a, f"scene {n}") for n, a, _ in (tl["scenes"] if tl else []) if a > 0]
    marks += [(t, "cut") for t in flagged]
    marks.sort()
    offs = [-0.5, -1 / fps, 0, 1 / fps, 0.5]
    rows = []
    for t, label in marks:
        imgs = grab(pool, video, [t + o for o in offs])
        rows.append((f"{label} {fmt_t(t)}", [(im, f"{o:+.2f}s") for im, o in zip(imgs, offs)]))
    return [compose(rows[i:i + per_page], out / f"cuts-{i // per_page + 1}.jpg")
            for i in range(0, len(rows), per_page)]


# ---------- main ----------

def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("video")
    ap.add_argument("--timeline")
    ap.add_argument("--lufs", type=float, default=-16)
    ap.add_argument("--tol", type=float, default=1)
    ap.add_argument("--tp", type=float, default=-1)
    ap.add_argument("--size", default="1920x1080")
    ap.add_argument("--fps", type=float, default=30)
    ap.add_argument("--banned")
    ap.add_argument("--skip", default="", help="comma list: ocr,redbar,motion,cuts,black,loudness,sheets")
    ap.add_argument("--caption-band", type=float, default=0.16, help="bottom share of the frame ignored by motion")
    ap.add_argument("--out")
    a = ap.parse_args()
    video = a.video
    if not os.path.isfile(video):
        sys.exit(f"no such video: {video}")
    skip = {s.strip() for s in a.skip.split(",") if s.strip()}
    out = Path(a.out or Path("_work/qa") / Path(video).stem)
    out.mkdir(parents=True, exist_ok=True)
    for old in out.glob("*.jpg"):
        old.unlink()

    info = probe(video)
    tl_path = find_timeline(video, a.timeline)
    tl = load_timeline(tl_path, info["vdur"]) if tl_path else None
    checks = check_streams(info, a.size, a.fps)
    if tl and abs(tl["total"] - info["vdur"]) > 1 / a.fps + 1e-3:
        checks.append(Check("Timeline length", "WARN", f"timeline {tl['total']:.3f} s vs video {info['vdur']:.3f} s"))

    with ThreadPoolExecutor(max_workers=8) as pool:
        todo = lambda name, fn, *args: None if name in skip else pool.submit(fn, *args)
        f_ocr = todo("ocr", ocr_hits, video, a.banned) if a.banned else None
        f_red = todo("redbar", redbar_hits, video)
        f_black = todo("black", black_frames, video)
        f_loud = todo("loudness", loudness, video) if info["a"] else None
        f_cuts = todo("cuts", scene_hits, video)
        f_motion = todo("motion", motion_series, video, a.caption_band)
        f_contact = todo("sheets", contact_sheet, video, info["vdur"], out)

        if f_black:
            bl = f_black.result()
            checks.append(Check("Black frames", "FAIL" if bl else "PASS",
                                ", ".join(f"{fmt_t(s)}-{fmt_t(e)}" for s, e in bl) or "none"))
        if f_loud:
            i, tp = f_loud.result()
            ok_i = i is not None and abs(i - a.lufs) <= a.tol
            ok_tp = tp is not None and tp <= a.tp
            checks.append(Check("Loudness", "PASS" if ok_i and ok_tp else "FAIL",
                                f"{i} LUFS (want {a.lufs:g} +/- {a.tol:g}), true peak {tp} dBTP (max {a.tp:g})"))
        still = None
        if f_motion:
            raw, res = f_motion.result()
            c, still = evaluate_motion(raw, res, info["vdur"], tl)
            checks.append(c)
        flagged = []
        if f_cuts:
            c, flagged = check_cuts(f_cuts.result(), tl)
            checks.append(c)
        privacy = []
        if a.banned and "ocr" not in skip:
            hits, err = f_ocr.result()
            if hits is None:
                checks.append(Check("Banned words (OCR)", "FAIL", f"ocr_scan.sh failed: {err}"))
            else:
                checks.append(Check("Banned words (OCR)", "FAIL" if hits else "PASS",
                                    f"{len(hits)} hit(s): " + "; ".join(hits[:8]) if hits else f"0 hits for {sum(1 for l in open(a.banned) if l.strip())} words"))
                privacy += [(float(h.split("s ", 1)[0]), "word " + h.split("s ", 1)[1].split(" | ")[0]) for h in hits[:6]]
        else:
            checks.append(Check("Banned words (OCR)", "SKIP", "pass --banned _work/banned.txt" if "ocr" not in skip else "skipped"))
        if f_red:
            r, err = f_red.result()
            if r is None:
                checks.append(Check("Red bars", "FAIL", f"redbar.py failed: {err}"))
            else:
                n, first = r
                checks.append(Check("Red bars", "FAIL" if n else "PASS",
                                    f"{n} frame(s), first at {', '.join(fmt_t(t) for t in first[:6])}" if n else "0 frames"))
                if first:
                    privacy.append((first[0], "red bar"))

        arts = []
        if "sheets" not in skip:
            if f_contact and f_contact.result():
                arts.append(("Contact sheet", "contact.jpg"))
            arts += [("Scene starts and flagged cuts", p.name) for p in cut_sheets(pool, video, tl, flagged, a.fps, out)]
            if privacy:
                imgs = grab(pool, video, [t for t, _ in privacy])
                compose([("", [(im, f"{fmt_t(t)} {lab}") for im, (t, lab) in zip(imgs, privacy)])], out / "privacy.jpg")
                arts.append(("Privacy hits", "privacy.jpg"))
            if still and still[1] >= STILL_WARN:
                t0, s = still
                ts = [t0, t0 + s / 3, t0 + 2 * s / 3, t0 + s]
                compose([(f"longest still {s:.1f} s", [(im, fmt_t(t)) for im, t in zip(grab(pool, video, ts), ts)])], out / "still.jpg")
                arts.append(("Longest still stretch", "still.jpg"))

    write_report(out, video, info, tl_path, checks, arts)
    fails = sum(c.status == "FAIL" for c in checks)
    sys.exit(1 if fails else 0)


def write_report(out, video, info, tl_path, checks, arts):
    fails, warns = sum(c.status == "FAIL" for c in checks), sum(c.status == "WARN" for c in checks)
    verdict = "FAIL" if fails else "PASS"
    head = (f"# QA: {Path(video).name}\n\n{info['vdur']:.2f} s, timeline: {tl_path or 'none'}\n\n"
            f"**{verdict}** ({fails} FAIL, {warns} WARN)\n")
    table = ["| Check | Result | Details |", "|---|---|---|"]
    table += [f"| {c.name} | {c.status} | {c.detail.replace('|', '/')} |" for c in checks]
    links = [f"- [{label}]({name})" for label, name in arts]
    text = head + "\n" + "\n".join(table) + "\n\n## Artefacts\n\n" + ("\n".join(links) or "none") + "\n"
    (out / "report.md").write_text(text)
    width = max(len(c.name) for c in checks)
    for c in checks:
        print(f"{c.status:4}  {c.name:<{width}}  {c.detail}")
    print(f"\n{verdict}: {fails} FAIL, {warns} WARN. Report: {out / 'report.md'}")


if __name__ == "__main__":
    main()
