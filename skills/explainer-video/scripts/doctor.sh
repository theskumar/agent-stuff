#!/bin/bash
# Check that this Mac has what the explainer-video skill needs. One line per item: ok, warn or MISSING plus the fix.
# Usage: bash doctor.sh        (run from the video work dir so the node_modules check means something)
# Exit 1 if anything required is missing. Never prints a secret: keychain items are checked without -w.
SKILL_DIR="$(cd "$(dirname "$0")/.." && pwd)"
missing=0
ok()   { printf 'ok       %-22s %s\n' "$1" "$2"; }
warn() { printf 'warn     %-22s %s\n' "$1" "$2"; }
miss() { printf 'MISSING  %-22s %s\n' "$1" "$2"; missing=1; }
tool() { # name, install command, what it is for
  if command -v "$1" >/dev/null 2>&1; then ok "$1" "$(command -v "$1")"; else miss "$1" "install: $2  ($3)"; fi
}

tool ffmpeg "brew install ffmpeg" "render, mux, checks"
tool ffprobe "brew install ffmpeg" "stream checks"
tool uv "brew install uv" "runs the Python helpers with their deps"
tool tesseract "brew install tesseract" "banned-word OCR"
tool magick "brew install imagemagick" "OCR of inverted captions"
if command -v node >/dev/null 2>&1; then
  major=$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)
  if [ "$major" -ge 20 ] 2>/dev/null; then ok node "$(node -v)"; else miss node "$(node -v) is too old, need 20 or newer: brew install node"; fi
else
  miss node "install: brew install node  (render.mjs, Playwright)"
fi
if [ -d "/Applications/Google Chrome.app" ] || [ -d "$HOME/Applications/Google Chrome.app" ]; then
  ok "Google Chrome" "Playwright uses channel:'chrome'"
else
  miss "Google Chrome" "install: brew install --cask google-chrome  (render.mjs uses channel:'chrome')"
fi

# Work dir: render.mjs imports playwright-core from the current dir.
if [ -d node_modules/playwright-core ]; then ok "playwright-core" "$PWD/node_modules"
else warn "playwright-core" "not in $PWD; fix: cp $SKILL_DIR/package.json . && npm i"; fi

# Keychain items: existence only (no -w, output discarded).
key() { # item, level (miss|warn), use
  if security find-generic-password -a "$USER" -s "$1" >/dev/null 2>&1; then ok "keychain $1" "present"
  else "$2" "keychain $1" "add: security add-generic-password -a \"\$USER\" -s $1 -w  ($3)"; fi
}
key vercel-ai-gateway miss "Gemini voice, hear.py"
key elevenlabs warn "music"

if [ -f "$HOME/.codex/auth.json" ]; then ok "codex login" "~/.codex/auth.json"
else warn "codex login" "run: codex login  (imggen.py)"; fi
if command -v tailscale >/dev/null 2>&1 || [ -x /Applications/Tailscale.app/Contents/MacOS/Tailscale ]; then ok tailscale "phone preview and review"
else warn tailscale "install: brew install --cask tailscale  (phone preview)"; fi
if ls -d "$HOME"/.cache/huggingface/hub/models--mlx-community--parakeet-tdt* >/dev/null 2>&1; then ok "parakeet model" "cached"
else warn "parakeet model" "not cached; the first align run downloads it"; fi

[ "$missing" = 0 ] && echo "ready" || echo "missing required items above"
exit "$missing"
