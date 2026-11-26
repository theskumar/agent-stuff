# Fueled services for video

Keys live in the macOS keychain: `security find-generic-password -a "$USER" -s <item> -w`. Never print a key.

| Item | Use |
|---|---|
| `vercel-ai-gateway` | Gemini TTS, Gemini transcription |
| `elevenlabs` | music (the key needs **Music Generation: Access**; otherwise 401 `missing the permission music_generation`) |

The `gemini` item is not a Google API key, and gcloud Cloud TTS is disabled on the default projects. Use the gateway.

## Voice: `scripts/gateway_tts.py`

- Calls `POST https://ai-gateway.vercel.sh/v4/ai/speech-model` with model `google/gemini-3.8-flash-tts` and voice `Kore`. The OpenAI-style `/v1/audio/speech` returns 404. To find the route for another provider, read the `@ai-sdk/gateway` package (`npm pack`).
- The API returns WAV only (no mp3). The script keeps the raw take in `narration/wav/.cache/`, keyed by text, voice, model and style, and rebuilds every `<id>.wav` from it: silence trimmed, padded to whole frames, 48 kHz.
- Only new or edited lines cost a call; old takes stay in `.cache/`. Changing `TTS_MODEL`, `TTS_VOICE` or `TTS_STYLE` re-voices every line, so run `--dry-run` first. `--revoice <id>` forces one line.
- To use your own take for a line, delete `.cache/<id>-*` and put the WAV at `<id>.wav`; it is adopted on the next run. Otherwise the cache overwrites it.
- Pacing comes from the text and the `instructions` style prompt. A colon or dash makes a long pause. If a line sounds slow or "stretched", regenerate it without the punctuation and with "natural conversational pace, a little brisk, no pauses inside the sentence". Don't time-stretch the audio.
- The free fallback is edge-tts (`scripts/tts.py`), with the same contract and cache.

## Ear check: `scripts/hear.py`

- Transcribes each WAV with `google/gemini-3.5-flash` through `/v1/chat/completions`. Audio goes in as a `{"type":"file","file":{"file_data":"data:audio/wav;base64,…"}}` part; `input_audio` returns 400.
- Pass spellings that sound the same as `heard=written` (`rosie=rosey`).
- It caught "Rosey Remember" heard as "Rosin Remember" before a reviewer did. Read every DIFF.

## Music: `scripts/music_el.py`

- ElevenLabs `/v1/music` with `music_v2_5` and `force_instrumental: true`. It takes about 15 s per 155 s track.
- Make 2–3 variations from one prompt. Measure each one (integrated LUFS, loudness in the speech band, level over the last 8 s), and let the user choose by ear.
- Write the bed length into every build brief. A bed shorter than the cut forces tighter pauses or an extension.
- To extend a bed: fit a beat grid, find two bars that match (cross-correlation), repeat whole bars near the start with about 45 ms equal-gain crossfades (equal-power crossfades raise the level), and keep the seams off narration starts.
- Offset the bed so its own ending lands on the last frame: `MIX_ARGS="--music-start <bed length − cut length>" mux.sh ...`.
- Mix targets, set by `mux.sh` through `mix.py`: −16 LUFS integrated for slides, Slack and phone (env `LUFS=-14` for social), true peak below −1 dBTP, music 20 LU under the voice while it speaks. The swell between scenes is a guess: name it as a thing to listen for.

## Reading the brief and the reviews

- Meeting notes: Wispr Flow MCP `search_meetings`, then `get_meeting` with `view_transcript` (paginated).
- Slack threads: `slack` skill script, `slack.mjs thread <channel> <ts>` or `catchup <url>`. Subagents can't open Slack links, so paste the text into the brief.
