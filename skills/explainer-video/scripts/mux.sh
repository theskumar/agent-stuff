#!/usr/bin/env bash
# Usage: mux.sh <workers> <out.mp4> [music.wav]     (run from the work dir; call this file in the skill, mix.py sits next to it)
# Concats seg0..seg<workers-1>.mp4 + mixed.wav + captions.srt. mixed.wav comes from mix.py (always, also without music):
# voice normalized so the mix hits LUFS, music held BED_DB under the voice while it speaks, true peak under TP.
# Env: LUFS (-16 slides/Slack/phone, -14 social), BED_DB (-20), TP (-1), MIX_ARGS (extra mix.py flags, e.g. "--hold 2").
# Never pass -shortest: the subtitle track ends early and would cut the video.
set -euo pipefail
W=$1; OUT=$2; MUSIC=${3:-}
HERE="$(cd "$(dirname "$0")" && pwd)"
UV=$(command -v uv || ls "$HOME/.local/bin/uv" "$HOME/.cargo/bin/uv" /opt/homebrew/bin/uv 2>/dev/null | head -1 || true)
[ -n "$UV" ] || { echo "uv not found (looked in PATH, ~/.local/bin, ~/.cargo/bin)" >&2; exit 1; }
if [ -e "seg$W.mp4" ]; then echo "WARNING: seg$W.mp4 exists (stale, from a run with more workers?). It is NOT included." >&2; fi
: > segs.txt; for ((k=0;k<W;k++)); do echo "file 'seg$k.mp4'" >> segs.txt; done
if [ -n "$MUSIC" ]; then
  "$UV" run -q "$HERE/mix.py" narration.wav mixed.wav --music "$MUSIC" --lufs "${LUFS:--16}" --bed-db "${BED_DB:--20}" --tp "${TP:--1}" ${MIX_ARGS:-}
else
  "$UV" run -q "$HERE/mix.py" narration.wav mixed.wav --lufs "${LUFS:--16}" --tp "${TP:--1}" ${MIX_ARGS:-}
fi
ffmpeg -y -v error -f concat -safe 0 -i segs.txt -i mixed.wav -i captions.srt -map 0:v -map 1:a -map 2 -c:v copy -c:a aac -b:a 192k -c:s mov_text -metadata:s:s:0 language=eng -movflags +faststart "$OUT"
ffprobe -v error -show_entries stream=codec_type,duration -of csv=p=0 "$OUT"
V=$(ffprobe -v error -select_streams v:0 -show_entries stream=duration -of csv=p=0 "$OUT"); A=$(ffprobe -v error -select_streams a:0 -show_entries stream=duration -of csv=p=0 "$OUT")
awk -v v="$V" -v a="$A" 'BEGIN{d=v-a; if(d<0)d=-d; printf "video %.3fs audio %.3fs: %s\n", v, a, (d<=0.05?"match":"MISMATCH (timeline.json changed after the render? re-render)")}'
ffmpeg -hide_banner -nostats -i "$OUT" -af ebur128=peak=true:framelog=quiet -f null - 2>&1 | grep -E "^ *(I|LRA|Peak):" || true
