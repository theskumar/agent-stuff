# /// script
# requires-python = ">=3.10"
# dependencies = ["numpy"]
# ///
"""Loudness-targeted mix: voice-led, music bed held under the voice while it speaks, true peak limited.

Usage: uv run mix.py narration.wav out.wav [--music bed.wav] [--lufs -16] [--bed-db -20] [--tp -1]
                     [--lift-db 10] [--hold 1.0] [--music-start 0] [--fade-out 1.5]
  --lufs      integrated target for the whole mix: -16 slides/Slack/phone, -14 social
  --bed-db    music loudness under the voice while it speaks, in LU relative to the voice (-20)
  --lift-db   how far the music rises in the intro, outro and pauses longer than about 1 s (10)
  --hold      pauses shorter than this (s) keep the bed down. Scene gaps are about 1.4 s, so the default
              lets the bed swell briefly between scenes; use --hold 2 to keep it down for the whole talk
  --tp        true-peak ceiling in dBTP (-1); limiting runs 4x oversampled
  --music-start  seconds into the bed to start from (0)
Output length = narration length (the bed is cut and faded out; a short bed fades out early, with a warning).
Without --music the voice alone is normalized and limited. Prints measured I, TP and the music-under-voice level.
"""
import argparse, re, subprocess, sys

import numpy as np

SR = 48000
HOP = 0.01


def read_pcm(path, start=0.0):
    raw = subprocess.run(["ffmpeg", "-v", "error", "-ss", f"{start:.3f}", "-i", path, "-vn", "-ac", "2", "-ar", str(SR),
                          "-f", "f32le", "-"], capture_output=True, check=True).stdout
    a = np.frombuffer(raw, dtype=np.float32)
    return a[: len(a) // 2 * 2].reshape(-1, 2).astype(np.float64)


# adapted from petergyang/video-explainer (MIT)
def measure(pcm, filt=None):
    """(integrated LUFS, true peak dBTP) via ffmpeg ebur128."""
    af = "ebur128=peak=true:framelog=quiet" if filt is None else filt + ",ebur128=peak=true:framelog=quiet"
    r = subprocess.run(["ffmpeg", "-hide_banner", "-nostats", "-f", "f32le", "-ar", str(SR), "-ac", "2", "-i", "-",
                        "-af", af, "-f", "null", "-"], input=pcm.astype(np.float32).tobytes(), capture_output=True)
    i = re.findall(rb"I:\s+(-?[\d.]+|-inf)\s+LUFS", r.stderr)
    p = re.findall(rb"Peak:\s+(-?[\d.]+|-inf)\s+dBFS", r.stderr)
    f = lambda m: float(m[-1]) if m and m[-1] != b"-inf" else -120.0
    return f(i), f(p)


def limit(pcm, ceiling_db):
    """True-peak style limiting: alimiter on a 4x oversampled signal, delay compensated."""
    lin = max(0.0625, 10 ** (ceiling_db / 20))
    r = subprocess.run(["ffmpeg", "-v", "error", "-f", "f32le", "-ar", str(SR), "-ac", "2", "-i", "-", "-af",
                        f"aresample={SR * 4},alimiter=limit={lin:.5f}:attack=2:release=60:level=false:latency=true,"
                        f"aresample={SR}", "-f", "f32le", "-"],
                       input=pcm.astype(np.float32).tobytes(), capture_output=True, check=True)
    out = np.frombuffer(r.stdout, dtype=np.float32).reshape(-1, 2).astype(np.float64)
    return np.vstack([out, np.zeros((max(0, len(pcm) - len(out)), 2))])[: len(pcm)]


def talk_mask(voice, hold=1.0):
    """1 per 10 ms hop where the voice speaks. Pauses shorter than `hold` count as speech (no pumping)."""
    h = int(HOP * SR)
    n = len(voice) // h
    mono = voice[: n * h].mean(axis=1).reshape(n, h)
    db = 10 * np.log10(np.mean(mono ** 2, axis=1) + 1e-12)
    live = db[db > -70]
    talk = db > ((np.percentile(live, 90) - 25) if len(live) else 0)
    idx = np.where(talk)[0]
    for a, b in zip(idx[:-1], idx[1:]):
        if 1 < b - a <= hold / HOP:
            talk[a:b] = True
    return talk


# adapted from petergyang/video-explainer (MIT) duck_curve
def duck_curve(talk, n, lift_db, pre=0.3, post=0.15, attack=0.08, release=0.4):
    """Bed gain per sample in dB: 0 while the voice speaks, +lift_db in the gaps. Ducks `pre` s before speech."""
    m = talk.astype(float)
    pre_h, post_h = int(pre / HOP), int(post / HOP)
    ext = m.copy()
    for k in np.where(np.diff(m) > 0)[0] + 1:  # look ahead: duck before the first word
        ext[max(0, k - pre_h):k] = 1
    for k in np.where(np.diff(m) < 0)[0] + 1:
        ext[k:k + post_h] = 1
    ka, kr = 1 - np.exp(-HOP / attack), 1 - np.exp(-HOP / release)
    g, level = np.empty(len(ext)), 0.0
    for i, t in enumerate(ext):
        level += (t - level) * (ka if t > level else kr)
        g[i] = level
    gain_db = lift_db * (1 - g)
    return np.interp(np.arange(n), (np.arange(len(g)) + 0.5) * HOP * SR, gain_db), ext.astype(bool)


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("narration")
    ap.add_argument("out")
    ap.add_argument("--music")
    ap.add_argument("--lufs", type=float, default=-16.0)
    ap.add_argument("--bed-db", type=float, default=-20.0)
    ap.add_argument("--lift-db", type=float, default=10.0)
    ap.add_argument("--hold", type=float, default=1.0)
    ap.add_argument("--tp", type=float, default=-1.0)
    ap.add_argument("--music-start", type=float, default=0.0)
    ap.add_argument("--fade-out", type=float, default=1.5)
    a = ap.parse_args()

    voice = read_pcm(a.narration)
    n = len(voice)
    v_i, _ = measure(voice)
    if v_i < -60:
        sys.exit(f"{a.narration}: no voice found (I = {v_i} LUFS)")
    talk = talk_mask(voice, a.hold)
    h = int(HOP * SR)
    talk_s = np.repeat(talk, h)[:n]
    talk_s = np.concatenate([talk_s, np.zeros(n - len(talk_s), bool)])

    bed = np.zeros_like(voice)
    if a.music:
        bed = read_pcm(a.music, a.music_start)
        if len(bed) < n - SR // 10:
            print(f"WARNING: the bed is {(n - len(bed)) / SR:.1f}s shorter than the narration; it fades out early "
                  f"(extend it: see services.md)")
        bed = bed[:n]
        fo = min(len(bed), int(a.fade_out * SR))
        bed[len(bed) - fo:] *= np.linspace(1, 0, fo)[:, None]
        fi = min(len(bed), int(0.3 * SR))
        bed[:fi] *= np.linspace(0, 1, fi)[:, None]
        bed = np.vstack([bed, np.zeros((n - len(bed), 2))])
        gain_db, _ = duck_curve(talk, n, a.lift_db)
        bed *= (10 ** (gain_db / 20))[:, None]
        b_talk, _ = measure(bed[talk_s])  # music loudness while the voice speaks
        if b_talk > -70:
            bed *= 10 ** ((v_i + a.bed_db - b_talk) / 20)

    mix = voice + bed
    gain, ceil = 0.0, a.tp - 0.3
    for _ in range(4):  # gain to target, limit, re-measure (limiting shaves a little loudness)
        out = limit(mix * 10 ** (gain / 20), ceil)
        m_i, m_tp = measure(out)
        if abs(m_i - a.lufs) <= 0.1 and m_tp <= a.tp:
            break
        gain += a.lufs - m_i
        if m_tp > a.tp:
            ceil -= m_tp - a.tp + 0.1
    else:
        print("note: did not settle within 4 passes; the values below are what was written")
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "f32le", "-ar", str(SR), "-ac", "2", "-i", "-",
                    "-c:a", "pcm_s16le", a.out], input=out.astype(np.float32).tobytes(), check=True)

    print(f"mix: I {m_i:.1f} LUFS (target {a.lufs}), TP {m_tp:.1f} dBTP (ceiling {a.tp}), gain {gain:+.1f} dB")
    if a.music:
        g = 10 ** (gain / 20)
        vt, _ = measure(voice[talk_s] * g)
        bt, _ = measure(bed[talk_s] * g)
        bg, _ = measure(bed[~talk_s] * g) if (~talk_s).sum() > SR else (float("nan"), 0)
        print(f"music under voice: {bt:.1f} LUFS vs voice {vt:.1f} LUFS ({bt - vt:+.1f} LU); "
              f"music in intro/outro/pauses: {bg:.1f} LUFS")


if __name__ == "__main__":
    main()
