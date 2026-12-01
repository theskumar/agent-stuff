/**
 * Clove Guard Extension
 *
 * Blocks `git worktree add` in a bash call when the repo it targets is
 * managed by clove (https://clove.fast), and points the agent to the
 * `clove_new` tool or `clove new <branch> --json`, which gives a ready clone
 * with dependencies installed in about a second.
 *
 * clove's own pi extension (~/.pi/agent/extensions/clove.js, written by
 * `clove agents install`) only asks agents to use clove; this makes it stick.
 *
 * The target repo is the session cwd, moved by each `cd` before the git
 * call, then by `git -C <dir>`. `clove hook check` there decides; it runs
 * only when a command matches. Fails open: clove missing, slow or erroring
 * lets the command through. Repos clove doesn't manage are untouched.
 *
 * Toggle: PI_CLOVE_GUARD=0 pi disables it.
 */

import { homedir } from "node:os";
import { resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// `git ... worktree add` at the start of a shell segment.
const WORKTREE_ADD =
  /(?:^|\n|[;&|]{1,2}|\$\(|\(|\b(?:then|do|else)\s)\s*(?:\w+=\S*\s+)*git\b([^\n;&|]*?)\sworktree\s+add\b/;
const CD = /(?:^|\n|[;&|]{1,2}|\(|\b(?:then|do|else)\s)\s*cd\s+("[^"]*"|'[^']*'|[^\s;&|)]+)/g;

function expand(p: string, from: string): string {
  const bare = p.replace(/^["']|["']$/g, "");
  const home = bare.replace(/^~(?=\/|$)/, homedir()).replace(/^\$\{?HOME\}?(?=\/|$)/, homedir());
  return resolve(from, home);
}

/** Directory whose repo a `git worktree add` in `command` targets, or null if there is none. */
export function worktreeAddDir(command: string, cwd: string): string | null {
  const m = WORKTREE_ADD.exec(command);
  if (!m) return null;
  let dir = cwd;
  for (const cd of command.slice(0, m.index + 1).matchAll(CD)) dir = expand(cd[1], dir);
  const dashC = /(?:^|\s)-C\s+("[^"]*"|'[^']*'|\S+)/.exec(m[1]);
  return dashC ? expand(dashC[1], dir) : dir;
}

export default function (pi: ExtensionAPI) {
  if (/^(0|false|no|off)$/i.test(process.env.PI_CLOVE_GUARD ?? "")) return;

  pi.on("tool_call", async (event, ctx) => {
    if (event.toolName !== "bash") return;
    const command = typeof event.input?.command === "string" ? event.input.command : "";
    const dir = worktreeAddDir(command, ctx.cwd);
    if (!dir) return;

    let root = "";
    try {
      const res = await pi.exec("clove", ["hook", "check"], { cwd: dir, timeout: 3000 });
      const check = res.code === 0 ? JSON.parse(res.stdout) : null;
      if (check?.managed !== true) return;
      root = check.root ?? dir;
    } catch {
      return;
    }

    return {
      block: true,
      reason: [
        `[clove-guard] Blocked \`git worktree add\`: ${root} is managed by clove.`,
        "Make the worktree with the `clove_new` tool, or run",
        `  clove -C ${root} new <branch> [--base <ref>] --json`,
        `  clove -C ${root} new --detach --base <ref> --json   (no branch, e.g. to review a commit)`,
        "It prints the clone's path; work there, and `clove rm <name>` when done. Run `clove guide` for the rest.",
        "If clove can't do what you need, ask the user.",
      ].join("\n"),
    };
  });
}
