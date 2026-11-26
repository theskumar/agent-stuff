# Verifying a render without watching it

Run these before you show any version. Don't report a check you didn't run.

## QA gate first

`uv run scripts/check/qa.py out/<name>-vN.mp4 --banned _work/banned.txt` must exit 0. It checks size and fps, video against audio length, soft subtitles, black frames, loudness (`--lufs`, default −16), slide-like stretches (12 s or more with no content motion fails; camera pans and zooms over a still don't count), hard cuts away from scene or line starts, banned words on screen (OCR, inverted too, so white captions are read) and red error bars. Read `_work/qa/<name>-vN/report.md`, then view every cut sheet and the frame behind each WARN.

## What the gate can't judge

| Check | How |
|---|---|
| Layout and flow | pipeline contact sheets (fframes `strip`, HTML `sheet.py`), then full-size frames around every change |
| Banned words in a changed range | `scripts/check/ocr_scan.sh v.mp4 words.txt 3 <a>-<b>` (3 fps on just that range) |
| Captions match the script | compare the caption table with `lines.json` by script, line for line |
| Audio unchanged between versions | the PCM hash from `finish.sh`, or `ffmpeg -i v.mp4 -map 0:a:0 -f s16le - \| md5` |
| Frames unchanged outside the edit | numpy diff of rawvideo frames at chosen times. Expect a mean diff of about 0.2 next to changed frames (encoder noise) |
| Poster and thumbnail | `finish.sh` prints the streams, decode errors and a QuickLook thumbnail. Look at the thumbnail |

- Keep a known false-positive list for OCR (app text like "Copy failed", GitHub footers, a banned name inside a longer word) so hits don't need re-triage every round.
- Measure positions on a frame with `uv run scripts/check/grid.py frame.png out.png 50`.
- Judge small details on a sharp, full-size crop, never on a scaled-down sheet.
- Before you claim a check passed, read the output yourself, not the subagent's summary of it.
