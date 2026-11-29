---
disable-model-invocation: true
name: gemini-web
description: Use the user's Gemini (gemini.google.com, Fueled Workspace Pro) from the terminal for Deep Research reports and model-picked prompts.
---

# Gemini web

`gemini-web` (this skill's `scripts/gemini.mjs`) drives gemini.google.com in a dedicated Chrome profile, signed in to the user's Fueled Workspace account, on CDP port 9223. It is separate from the web-browser skill's Chrome on 9222, so both can run at once. Each command opens its own tab and closes it at the end, so separate commands can run in parallel.

The account is a Workspace "Work • Pro" seat. Chats stay inside Fueled's Workspace and are not used for training, so work material is fine to send.

## Pick the model and tool

| Task | Command |
|---|---|
| Quick fact, rewrite, summary, format conversion | `gemini-web ask -m hydrogen "<prompt>"` |
| Analysis, comparison, critique, a long document | `gemini-web ask -m neon -f doc.pdf "<prompt>"` |
| Code review, architecture, a hard multi-step problem | `gemini-web ask -m carbon -t high "<prompt>"` |
| A cited multi-source report on a topic | `gemini-web research "<prompt>"` |
| Answer grounded in fresh web results | `gemini-web ask -m neon --tool search "<prompt>"` |

- **Thinking level** (`-t low|medium|high`) applies to the selected model. Use `high` only for hard reasoning, because it is slower and uses more quota.
- **Long input**: attach files with `-f` (repeatable; PDF, docs, code, CSV) or pipe text with `-`. The context window is 1M tokens.
- **Follow-up**: pass `--chat <id|url>` from the previous output to continue in the same conversation.
- **Media tools** (`--tool image|video|music|canvas`) run, but only the reply text comes back. Give the user the chat URL to see the media.

## Deep Research

Reports take 5 to 60 minutes. The account allows 5 per 4 hours, so use it for questions that need many sources, not for one quick fact.

1. Write a rich prompt: the scope, the questions to answer, the time frame, the region, and "include data with sources".
2. Start it without blocking: `gemini-web research --no-wait "<prompt>"`. It approves the research plan automatically and prints the plan and the chat URL.
3. Collect the report: `gemini-web get <chat> --wait` polls every minute and prints the report as markdown when it is done. `get <chat>` without `--wait` prints the status once.

Exit code 2 means the research is still running. Exit code 3 means the profile is signed out.

## Reading the output

- The first lines are `chat: <url>` and, for `ask`, `model: <name>` (for `get`, `status:`). The reply follows as markdown, copied through Gemini's own Copy button, so tables and code blocks survive. Research reports are converted from the report panel instead and end with a `## Sources used` list; inline `[n]` markers can be off by one from that list. `--json` prints `{url, model|status, text}` instead.
- Treat the reply as a source to check, not a fact: Gemini can be wrong. Keep its citations when you pass findings on.

## Setup and failures

- **Signed out** (exit 3): ask the user to sign in, then run `gemini-web login`. It opens Google sign-in in the Gemini Chrome and returns once Gemini loads signed in.
- **Stop Chrome** with `gemini-web stop`, never by killing the process. Killing it can lose a fresh login before Chrome writes it to disk.
- **UI drift**: the script finds controls by their accessible names (`Open mode picker`, `Upload & tools`, the `@` menu's `Deep research`, `Start research`, `Send message`). When a step times out, run `gemini-web eval '<js>'` (helpers on `window.__g`) or take a look with the web-browser skill (`BROWSER_DEBUG_PORT=9223 .../ax.js state`), then fix the selector in `scripts/gemini.mjs`.
