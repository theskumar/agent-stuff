#!/usr/bin/env bash
set -euo pipefail

REPO_DIR="$(cd "$(dirname "$0")" && pwd)"

link() {
  local src="$1" dst="$2"
  mkdir -p "$(dirname "$dst")"
  if [ -L "$dst" ]; then
    rm "$dst"
  elif [ -e "$dst" ]; then
    echo "SKIP (exists, not symlink): $dst"
    return
  fi
  ln -s "$src" "$dst"
  echo "  $dst -> $src"
}

echo "==> Skills → ~/.agents/skills/"
for skill in "$REPO_DIR"/skills/*/; do
  name="$(basename "$skill")"
  link "$skill" "$HOME/.agents/skills/$name"
done

echo "==> Themes → ~/.pi/agent/themes/"
for theme in "$REPO_DIR"/themes/*.json; do
  name="$(basename "$theme")"
  link "$theme" "$HOME/.pi/agent/themes/$name"
done

echo "==> Extensions → ~/.pi/agent/extensions/"
for ext in "$REPO_DIR"/extensions/*.ts; do
  name="$(basename "$ext")"
  link "$ext" "$HOME/.pi/agent/extensions/$name"
done
# Directory extensions (folder with index.ts)
for ext in "$REPO_DIR"/extensions/*/; do
  [ -f "$ext/index.ts" ] || continue
  name="$(basename "$ext")"
  link "${ext%/}" "$HOME/.pi/agent/extensions/$name"
done

echo "==> Pi Pocket drop-ins → ~/.pi-pocket/extensions/"
# Only where Pi Pocket is set up. A new drop-in starts off: turn it on in Pi Pocket's Menu → Extensions.
POCKET_EXT="${PI_POCKET_DIR:-$HOME/.pi-pocket}/extensions"
if [ -d "$POCKET_EXT" ]; then
  link "$REPO_DIR/extensions/watch/pocket.ts" "$POCKET_EXT/watch.ts"
fi

echo "==> Prompts → ~/.pi/agent/prompts/"
for prompt in "$REPO_DIR"/prompts/*.md; do
  name="$(basename "$prompt")"
  # handoff.md is Claude-only; pi uses the handoff.ts extension instead
  # (symlinking both would register /handoff twice in pi).
  [ "$name" = "handoff.md" ] && continue
  link "$prompt" "$HOME/.pi/agent/prompts/$name"
done

echo "==> Global AGENTS.md → ~/.pi/agent/AGENTS.md"
link "$REPO_DIR/agent/AGENTS.md" "$HOME/.pi/agent/AGENTS.md"

echo "==> Skills → ~/.claude/skills/ (Claude Code)"
# Skills that should be available in both pi and Claude Code
CC_SKILLS=(commit github slack librarian uv summarize mermaid sentry notion pr codemagic unslop technical-writing html-report youtube-transcript writing-for-agents statechart)
for name in "${CC_SKILLS[@]}"; do
  link "$HOME/.agents/skills/$name" "$HOME/.claude/skills/$name"
done

echo "==> Skills → ~/.pi/agent/skills/ (pi agent)"
PI_SKILLS=(google-workspace librarian mermaid notion sentry codemagic youtube-transcript)
for name in "${PI_SKILLS[@]}"; do
  link "$HOME/.agents/skills/$name" "$HOME/.pi/agent/skills/$name"
done

echo "==> Commands → ~/.local/bin/"
for cmd in "$REPO_DIR"/bin/*; do
  [ -x "$cmd" ] || continue
  link "$cmd" "$HOME/.local/bin/$(basename "$cmd")"
done
# Skill scripts exposed as short commands (command=path under skills/).
SKILL_CMDS=(
  slack=slack/scripts/slack.mjs
  notion=notion/scripts/notion.js
  gemini-web=gemini-web/scripts/gemini.mjs
)
for entry in "${SKILL_CMDS[@]}"; do
  link "$REPO_DIR/skills/${entry#*=}" "$HOME/.local/bin/${entry%%=*}"
done

echo "==> Output styles → ~/.claude/output-styles/ (Claude Code)"
for style in "$REPO_DIR"/output-styles/*.md; do
  name="$(basename "$style")"
  # SOURCES.md is documentation, not a selectable output style.
  [ "$name" = "SOURCES.md" ] && continue
  link "$style" "$HOME/.claude/output-styles/$name"
done

echo "==> Claude commands"
# security/audit → reuse prompts/security-audit.md
link "$REPO_DIR/prompts/security-audit.md" "$HOME/.claude/commands/security/audit.md"
# Prompts portable to Claude Code (filename becomes the slash command).
# Excluded: commit.md (uses pi-specific !{cmd} inline-bash syntax),
# implement.md (needs the pi-only subagent tool).
CC_PROMPTS=(
  amazon-search
  summarize-url
  create_idea_compass
  create_micro_summary
  create_user_story
  edit-article
  extract_wisdom
  handoff
  to-questionnaire
)
for name in "${CC_PROMPTS[@]}"; do
  link "$REPO_DIR/prompts/$name.md" "$HOME/.claude/commands/$name.md"
done

echo "==> Pruning dead symlinks"
# Only links this script made (they point into the repo or ~/.agents/skills).
# `! -exec test -e` instead of GNU-only `-xtype l`, so this works on macOS.
# ~/.claude/skills/synced belongs to Claude Desktop; leave it alone.
{ find "$HOME/.pi/agent" "$HOME/.agents" "$HOME/.claude" "$HOME/.local/bin" "$POCKET_EXT" \
       -path "$HOME/.claude/skills/synced" -prune -o \
       -type l ! -exec test -e {} \; -print 2>/dev/null || true; } |
  while IFS= read -r dead; do
    case "$(readlink "$dead")" in
      "$REPO_DIR"/* | "$HOME/.agents/skills"/*) rm "$dead" && echo "  pruned $dead" ;;
    esac
  done

echo "Done."
