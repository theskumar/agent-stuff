#!/usr/bin/env python3
"""Narration via Vercel AI Gateway -> Google Gemini TTS, with a content-keyed voice cache.

Usage: python3 gateway_tts.py lines.json [out_dir=narration/wav] [--dry-run] [--revoice id[,id...]|all]
lines.json: [{"id": "s01", "text": "spoken", "caption": "shown (optional)", "instructions": "optional style"}]
Writes <out_dir>/<id>.wav (48 kHz mono, silence trimmed, whole frames at FPS) and <out_dir>/durations.json.
Raw API audio is cached in <out_dir>/.cache/<id>-<hash>.wav, keyed by (engine, model, voice, text, instructions):
only new or edited lines cost an API call. A legacy <id>.wav with no cache record is adopted, not re-voiced.
Key: macOS keychain item 'vercel-ai-gateway' (never printed).
Env: TTS_MODEL (google/gemini-3.8-flash-tts), TTS_VOICE (Kore), TTS_STYLE (default instructions),
FPS (30), TRIM_HEAD (0.06), TRIM_TAIL (0.12). Changing model, voice or style re-voices every line: --dry-run first.
"""
import base64, json, os, subprocess, sys, urllib.error, urllib.request

sys.dont_write_bytecode = True  # keep the skill folder clean
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import voicecache  # noqa: E402

MODEL = os.environ.get("TTS_MODEL", "google/gemini-3.8-flash-tts")
VOICE = os.environ.get("TTS_VOICE", "Kore")
STYLE = os.environ.get("TTS_STYLE", "Warm, clear product-demo narrator. Confident, unhurried, lightly upbeat.")
URL = "https://ai-gateway.vercel.sh/v4/ai/speech-model"
_KEY = None


def key():
    global _KEY
    if _KEY is None:
        _KEY = subprocess.check_output(
            ["security", "find-generic-password", "-a", os.environ["USER"], "-s", "vercel-ai-gateway", "-w"],
            text=True).strip()
    return _KEY


def synth(text, instructions, dest):
    k = key()
    req = urllib.request.Request(URL, method="POST", data=json.dumps({
        "text": text, "voice": VOICE, "outputFormat": "wav", "instructions": instructions,
    }).encode(), headers={
        "Authorization": f"Bearer {k}", "Content-Type": "application/json",
        "ai-gateway-protocol-version": "0.0.1", "ai-gateway-auth-method": "api-key",
        "ai-speech-model-specification-version": "4", "ai-model-id": MODEL,
    })
    try:
        with urllib.request.urlopen(req, timeout=120) as r:
            audio = base64.b64decode(json.load(r)["audio"])
    except urllib.error.HTTPError as e:
        sys.exit(f"gateway HTTP {e.code}: {e.read()[:300].decode(errors='replace').replace(k, '[key]')}")
    open(dest, "wb").write(audio)


if __name__ == "__main__":
    lines_path, out, revoice, dry = voicecache.parse_args(sys.argv[1:], __doc__)
    voicecache.run(lines_path, out, revoice, dry, "gateway", MODEL, VOICE, synth, default_instructions=STYLE)
