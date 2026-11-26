#!/usr/bin/env python3
"""Narration via free edge-tts voices. Same contract and cache as gateway_tts.py.

Usage: python3 tts.py lines.json [out_dir=narration/wav] [--dry-run] [--revoice id[,id...]|all]
lines.json: [{"id", "text", "caption"?}]  ("instructions" is ignored: edge-tts has no style prompt)
Writes <out_dir>/<id>.wav (48 kHz mono, silence trimmed, whole frames at FPS) and <out_dir>/durations.json.
Raw audio is cached in <out_dir>/.cache/<id>-<hash>.wav keyed by (engine, voice, text, rate).
Env: VOICE (en-US-AvaMultilingualNeural), RATE (+6%), FPS (30), TRIM_HEAD (0.06), TRIM_TAIL (0.12), TTS_WORKERS (6).
Needs uvx (edge-tts runs via `uvx edge-tts`) and ffmpeg.
"""
import os, shutil, subprocess, sys, tempfile

sys.dont_write_bytecode = True  # keep the skill folder clean
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import voicecache  # noqa: E402

VOICE = os.environ.get("VOICE", "en-US-AvaMultilingualNeural")
RATE = os.environ.get("RATE", "+6%")
UVX = shutil.which("uvx") or next((p for p in (os.path.expanduser("~/.local/bin/uvx"), os.path.expanduser("~/.cargo/bin/uvx"))
                                   if os.path.exists(p)), "uvx")


def synth(text, _instructions, dest):
    with tempfile.TemporaryDirectory() as tmp:
        mp3 = os.path.join(tmp, "line.mp3")
        subprocess.run([UVX, "edge-tts", "--voice", VOICE, f"--rate={RATE}", f"--text={text}", "--write-media", mp3],
                       check=True, capture_output=True)
        subprocess.run(["ffmpeg", "-v", "error", "-y", "-i", mp3, "-c:a", "pcm_s16le", "-f", "wav", dest], check=True)


if __name__ == "__main__":
    lines_path, out, revoice, dry = voicecache.parse_args(sys.argv[1:], __doc__)
    voicecache.run(lines_path, out, revoice, dry, "edge-tts", "edge-tts", VOICE, synth,
                   default_instructions=f"rate={RATE}", workers=int(os.environ.get("TTS_WORKERS", "6")), line_instructions=False)
