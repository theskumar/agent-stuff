# HTML scenes pipeline

`lines.json` + `scenes.json` → voice → word alignment → `timeline.js` → HTML scenes cued to words → Chrome frames → mix and mux.

## Setup

- Work dir: copy `assets/template.html` → `index.html`, `assets/lines.example.json` → `narration/lines.json`, `assets/scenes.example.json` → `scenes.json`, and `package.json`. Run `npm i`: playwright-core drives the installed Chrome (`channel: 'chrome'`) with no browser download.
- Run `bash scripts/doctor.sh` from the work dir and fix every MISSING line before the first build.
- Run the skill's scripts from the work dir. Scripts with a `# /// script` header run with `uv run`, the rest with `python3`. Each one's header holds its usage and flags.
- `uvx`/`uv` may be missing from the agent shell PATH. Look in `~/.cargo/bin` and `~/.local/bin` before you decide it isn't installed.
- macOS ships bash 3.2, which has no `declare -A`. Loop over a TSV with `while IFS=$'\t' read`.

## Steps

1. Script: `narration/lines.json` and `scenes.json` (`[["sceneId", ["lineId", ...]], ...]`). One line is about one idea.
2. Voice: `gateway_tts.py` (Gemini) or `tts.py` (free edge-tts) write trimmed, frame-aligned `narration/wav/<id>.wav`. Details: `services.md`.
3. Align: `uv run scripts/align.py narration/lines.json narration/wav` writes `narration/words.json` with local parakeet-mlx. The first run downloads about 2.5 GB.
4. Timeline: `python3 scripts/timeline.py` writes `timeline.js`/`.json`, `narration.wav`, `captions.srt` and `transcript.md`. Read `transcript.md` for every word's time. `capfix.json` (`[["slash review","/review"]]`) turns spoken forms back into written ones in captions.
5. Scenes: mark scenes with `data-scene` and cue elements with `data-in` / `data-out`: `id`, `id.k` (sentence k), `id@word`, `id@word#2`, each with an optional `+/-sec`. Land a reveal just before its word (`steps1@checker-0.1`). The full cue grammar is in the template's header comment.
6. Check: `node shot.mjs <t...>`, then `uv run scripts/sheet.py`, and view the contact sheet. Fix every WARN `shot.mjs` prints (`missing`, `noword`, `est` = estimated without word timings) before you render.
7. Render: `rm -f seg*.mp4; node render.mjs 4` (about 1/3 of realtime with 4–5 workers).
8. Music: `music_el.py`, or `uv run scripts/music.py` for a synthesized bed with no licensing.
9. Mux: `scripts/mux.sh 4 out.mp4 [bed.wav]` mixes to the loudness target (`services.md`), adds soft captions and checks that video and audio lengths match.
10. Images (optional): `python3 scripts/imggen.py "prompt" out.png ref1.png,ref2.jpg 1024x1024`.

## Gotchas (verified)

- Never use `-shortest` in the mux: the subtitle track ends about 2 s early and cuts the video and audio to match.
- Stale `segN.mp4` files from a run with more workers get concatenated into the output. Delete `seg*.mp4` before every render.
- Use `display=block` for webfonts and await `document.fonts.ready`, or early frames render in the fallback font.
- An idle float animation needs `composite:'add'`, or it overrides the pop-in transform.
- Put images in a fixed box with `object-fit:contain`, so an asset swap with a new aspect ratio can't overflow cards.
- Keep exact wording in HTML, not in generated images, so text edits stay cheap and correct.

## Cheap rebuilds

- Text change: rerun voice (only edited lines cost a call), align and timeline in that order, then render and mux. A timeline written after the render makes `mux.sh` report a length MISMATCH.
- Shorter cut: trim `lines.json` and `scenes.json`, delete the matching scenes, then voice, align, timeline, render and mux. A music bed cut for the longer version needs a new start offset (`services.md`).
- Asset swap with the same filenames: render only, then remux with the old audio: `ffmpeg -f concat -i segs.txt -i old.mp4 -map 0:v -map 1:a -map 1:s -c copy`.
- Music only: run `music.py` or `music_el.py`, then `mux.sh`. The frames are reused.

## Image generation

- `imggen.py` uses the Codex CLI login (`~/.codex/auth.json` via `codex login`). Other tools' OpenAI tokens can expire while Codex's is still valid.
- The endpoint is undocumented. If it breaks, fall back to the OpenAI Images API with an API key.
- For brand characters, pass the official art as reference images and say "keep the character identical; only add the prop".
- Ask for a transparent background with "no ground or drop shadow". A light floor shadow looks wrong on dark scenes.
- Check that "transparent" art really has alpha before you place it: composite it on a dark background. Brand PNGs can carry an opaque white box.
- Generate in parallel, then compare all the results on one contact sheet before you use any.
- Brand assets: `fueled-branding` skill.
