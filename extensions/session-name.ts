/**
 * Session Name Extension
 *
 * What it is:
 *   Two small things around pi's built-in session name (`/name`):
 *     1. `Ctrl+Shift+N` opens a prefilled, single-line rename dialog, so the
 *        name can be set or amended mid-session without retyping it.
 *     2. Mirrors the session name into the tmux window name, herdr tab
 *        label, or Rex tab name, so the tab says what the pane is actually
 *        working on.
 *
 *   The mirror listens on `session_info_changed`, so renames from any source
 *   sync: `/name`, this extension's shortcut, and the session selector's
 *   `Ctrl+R`. The backend is detected automatically, innermost first:
 *   herdr, then tmux, then Rex (a GUI terminal, so always the outermost).
 *
 *   Rex already shows pi's terminal title (`π - name - cwd`) in a tab nobody
 *   named, but a tab name hides it. Renaming the tab shows just the session
 *   name either way.
 *
 * Behavior:
 *   - No name → the window/tab is left alone. A fresh unnamed session never
 *     claims a window/tab you named by hand before launching pi.
 *   - Name set → `tmux rename-window` / `herdr tab rename` /
 *     `rex window rename` (tmux also disables that window's
 *     `automatic-rename`, so the label sticks).
 *   - Name cleared (submit an empty dialog) → tmux: `automatic-rename` back
 *     on; herdr and Rex: prior label restored (Rex: unnamed again if it was).
 *   - Quit → the pre-pi window/tab name and (tmux) `automatic-rename` state
 *     are restored. Session replacement (`new`/`resume`/`fork`/`reload`)
 *     skips the restore, since a `session_start` resync follows immediately.
 *   - Outside tmux, herdr, and Rex, the whole thing is inert.
 *
 * Common usage patterns:
 *   - `Ctrl+Shift+N` — set, amend, or clear the session name.
 *   - `Ctrl+Shift+N`, Enter — re-sync without touching the session.
 *   - `/name` — unchanged built-in; also syncs to tmux/herdr/Rex.
 */

import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { DynamicBorder, keyHint } from "@earendil-works/pi-coding-agent";
import type { Focusable } from "@earendil-works/pi-tui";
import { Container, Input, Spacer, Text, getKeybindings } from "@earendil-works/pi-tui";

// tmux window names show up in a narrow status bar and tmux does not truncate
// `#W` itself, so a long name would push the rest of the bar around.
const MAX_WINDOW_NAME = 20;

// =============================================================================
// Name-sync backend interface
// =============================================================================

function execError(result: { stderr?: string; stdout?: string }): string {
  return result.stderr?.trim() || result.stdout?.trim() || "unknown backend error";
}

/** `#` is a format escape in tmux status strings; drop it rather than render garbage. */
function formatWindowName(name: string): string {
  const clean = name.replace(/#/g, "").replace(/\s+/g, " ").trim();
  if (clean.length <= MAX_WINDOW_NAME) return clean;
  return `${clean.slice(0, MAX_WINDOW_NAME - 1)}…`;
}

/** Common contract for syncing the session name to a multiplexer label. */
interface NameSyncBackend {
  /** Return true if this backend is active in the current environment. */
  available(): boolean;
  /** Set the window/tab label to `name`. */
  setName(pi: ExtensionAPI, name: string): Promise<{ ok: boolean; error?: string }>;
  /** Clear the label (restore automatic naming or prior label). */
  clearName(pi: ExtensionAPI): Promise<{ ok: boolean; error?: string }>;
  /** Restore the pre-pi label state on quit. */
  restore(pi: ExtensionAPI): Promise<void>;
}

// =============================================================================
// tmux backend
// =============================================================================

type TmuxWindowState = {
  name: string;
  automaticRename: boolean;
};

let tmuxPriorState: TmuxWindowState | null = null;

function tmuxPane(): string | undefined {
  if (!process.env.TMUX) return undefined;
  return process.env.TMUX_PANE || undefined;
}

async function captureTmuxState(pi: ExtensionAPI, pane: string): Promise<void> {
  if (tmuxPriorState) return;
  const result = await pi.exec("tmux", [
    "display-message",
    "-p",
    "-t",
    pane,
    "#{window_name}|#{automatic-rename}",
  ]);
  if (result.code !== 0) return;
  const [name, automatic] = result.stdout.trim().split("|");
  if (name === undefined) return;
  tmuxPriorState = { name, automaticRename: automatic === "1" };
}

const tmuxBackend: NameSyncBackend = {
  available() {
    return !!tmuxPane();
  },
  async setName(pi, name) {
    const pane = tmuxPane();
    if (!pane) return { ok: false, error: "No tmux pane" };
    await captureTmuxState(pi, pane);
    const result = await pi.exec("tmux", ["rename-window", "-t", pane, formatWindowName(name)]);
    if (result.code !== 0)
      return { ok: false, error: `Failed to rename tmux window: ${execError(result)}` };
    return { ok: true };
  },
  async clearName(pi) {
    const pane = tmuxPane();
    if (!pane) return { ok: false, error: "No tmux pane" };
    const result = await pi.exec("tmux", ["setw", "-t", pane, "automatic-rename", "on"]);
    if (result.code !== 0)
      return { ok: false, error: `Failed to release tmux window name: ${execError(result)}` };
    return { ok: true };
  },
  async restore(pi) {
    const pane = tmuxPane();
    const prior = tmuxPriorState;
    if (!pane || !prior) return;
    tmuxPriorState = null;
    if (prior.automaticRename) {
      await pi.exec("tmux", ["setw", "-t", pane, "automatic-rename", "on"]);
      return;
    }
    await pi.exec("tmux", ["rename-window", "-t", pane, prior.name]);
  },
};

// =============================================================================
// herdr backend
// =============================================================================

let herdrPriorLabel: string | null = null;

function herdrTabId(): string | undefined {
  if (process.env.HERDR_ENV !== "1") return undefined;
  return process.env.HERDR_TAB_ID || undefined;
}

async function captureHerdrLabel(pi: ExtensionAPI, tabId: string): Promise<void> {
  if (herdrPriorLabel !== null) return;
  const result = await pi.exec("herdr", ["tab", "get", tabId], { timeout: 10_000 });
  if (result.code !== 0) return;
  try {
    const parsed = JSON.parse(result.stdout) as {
      result?: { tab?: { label?: string } };
    };
    herdrPriorLabel = parsed.result?.tab?.label ?? "";
  } catch {
    // JSON parse failed; leave prior as null so we do not attempt a restore.
  }
}

const herdrBackend: NameSyncBackend = {
  available() {
    return !!herdrTabId();
  },
  async setName(pi, name) {
    const tabId = herdrTabId();
    if (!tabId) return { ok: false, error: "No herdr tab" };
    await captureHerdrLabel(pi, tabId);
    const label = name.replace(/\s+/g, " ").trim().slice(0, MAX_WINDOW_NAME);
    const result = await pi.exec("herdr", ["tab", "rename", tabId, label], { timeout: 10_000 });
    if (result.code !== 0)
      return { ok: false, error: `Failed to rename herdr tab: ${execError(result)}` };
    return { ok: true };
  },
  async clearName(pi) {
    const tabId = herdrTabId();
    if (!tabId) return { ok: false, error: "No herdr tab" };
    // Restore the prior label so the tab does not keep a stale name.
    const label = herdrPriorLabel ?? "";
    const result = await pi.exec("herdr", ["tab", "rename", tabId, label], { timeout: 10_000 });
    if (result.code !== 0)
      return { ok: false, error: `Failed to restore herdr tab label: ${execError(result)}` };
    return { ok: true };
  },
  async restore(pi) {
    const tabId = herdrTabId();
    const prior = herdrPriorLabel;
    if (!tabId || prior === null) return;
    herdrPriorLabel = null;
    await pi.exec("herdr", ["tab", "rename", tabId, prior], { timeout: 10_000 });
  },
};

// =============================================================================
// Rex backend
// =============================================================================

// A Rex "window" is a tab. Rex labels an unnamed tab `Window <last 8 chars of
// its id>`; renaming it to "" returns it to that unnamed state, where the tab
// shows the program's own terminal title again.
type RexTab = { session: string; windowId: string; label: string };

let rexPriorTab: RexTab | null = null;

function rexPane(): { session: string; block: string } | undefined {
  const session = process.env.REX_SESSION;
  const block = process.env.REX_BLOCK;
  if (!session || !block) return undefined;
  return { session, block };
}

/** Rex puts its CLI on PATH in its panes; `REX_BIN_DIR` names the same directory. */
function rexBin(): string {
  const dir = process.env.REX_BIN_DIR;
  return dir ? `${dir}/rex` : "rex";
}

async function rexJson<T>(pi: ExtensionAPI, args: string[]): Promise<T | undefined> {
  const result = await pi.exec(rexBin(), [...args, "--json"], { timeout: 10_000 });
  if (result.code !== 0) return undefined;
  try {
    return JSON.parse(result.stdout) as T;
  } catch {
    return undefined;
  }
}

/** The tab holding pi's pane. Looked up every time, since a pane can move to another tab. */
async function currentRexTab(
  pi: ExtensionAPI,
  pane: { session: string; block: string },
): Promise<RexTab | undefined> {
  const block = await rexJson<{ block?: { window_id?: string } }>(pi, [
    "block",
    "inspect",
    "-s",
    pane.session,
    pane.block,
  ]);
  const windowId = block?.block?.window_id;
  if (!windowId) return undefined;
  const tab = await rexJson<{ label?: string }>(pi, [
    "window",
    "inspect",
    "-s",
    pane.session,
    windowId,
  ]);
  if (tab?.label === undefined) return undefined;
  return { session: pane.session, windowId, label: tab.label };
}

/** The label that puts a tab back the way pi found it: unnamed again, or its old name. */
function priorRexLabel(tab: RexTab): string {
  return tab.label === `Window ${tab.windowId.slice(-8)}` ? "" : tab.label;
}

function renameRexTab(pi: ExtensionAPI, tab: RexTab, label: string) {
  return pi.exec(rexBin(), ["window", "rename", "-s", tab.session, "--", tab.windowId, label], {
    timeout: 10_000,
  });
}

const rexBackend: NameSyncBackend = {
  available() {
    return !!rexPane();
  },
  async setName(pi, name) {
    const pane = rexPane();
    if (!pane) return { ok: false, error: "No Rex pane" };
    const tab = await currentRexTab(pi, pane);
    if (!tab) return { ok: false, error: "Failed to find the Rex tab for this pane" };
    if (!rexPriorTab) rexPriorTab = tab;
    const result = await renameRexTab(pi, tab, name.replace(/\s+/g, " ").trim());
    if (result.code !== 0)
      return { ok: false, error: `Failed to rename Rex tab: ${execError(result)}` };
    return { ok: true };
  },
  async clearName(pi) {
    // pi never renamed the tab, so there is nothing to undo.
    const prior = rexPriorTab;
    if (!prior) return { ok: true };
    const result = await renameRexTab(pi, prior, priorRexLabel(prior));
    if (result.code !== 0)
      return { ok: false, error: `Failed to restore Rex tab name: ${execError(result)}` };
    return { ok: true };
  },
  async restore(pi) {
    const prior = rexPriorTab;
    if (!prior) return;
    rexPriorTab = null;
    await renameRexTab(pi, prior, priorRexLabel(prior));
  },
};

// =============================================================================
// Backend detection and unified sync
// =============================================================================

/**
 * Pick the innermost multiplexer: herdr or tmux running inside a Rex pane owns
 * the label nearest pi, and Rex is a GUI terminal, so it is always outermost.
 */
function detectBackend(): NameSyncBackend | undefined {
  if (herdrBackend.available()) return herdrBackend;
  if (tmuxBackend.available()) return tmuxBackend;
  if (rexBackend.available()) return rexBackend;
  return undefined;
}

/**
 * Push `name` (or, when undefined, "no name") to the active backend.
 * Errors are reported only for user-initiated renames; background syncs stay quiet.
 */
async function syncWindowName(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  name: string | undefined,
  opts: { notifyOnError: boolean },
): Promise<void> {
  // Only a terminal session owns the pane it runs in. Pi Web sessions run in its
  // server, which would rename whichever pane or tab launched pi-web. The same
  // check keeps subagents, which inherit REX_BLOCK, off their parent's tab.
  if (ctx.mode !== "tui") return;
  const backend = detectBackend();
  if (!backend) return;

  const windowName = name ? name.trim() : "";
  const result = windowName ? await backend.setName(pi, windowName) : await backend.clearName(pi);

  if (!result.ok && result.error && opts.notifyOnError && ctx.hasUI) {
    ctx.ui.notify(result.error, "error");
  }
}

async function restoreWindowName(pi: ExtensionAPI): Promise<void> {
  const backend = detectBackend();
  if (!backend) return;
  await backend.restore(pi);
}

// =============================================================================
// Rename dialog
// =============================================================================

class PrefilledInput extends Input {
  constructor(value: string) {
    super();
    this.setValue(value);
    // setValue() clamps the cursor to its previous position (0), leaving the
    // caret before the prefilled text. `cursor` is private in the types only.
    (this as unknown as { cursor: number }).cursor = value.length;
  }
}

/**
 * Single-line prefilled input, modelled on pi's ExtensionInputComponent.
 * `ctx.ui.input()` ignores its placeholder argument and cannot prefill, which
 * is exactly what amending an existing name needs.
 */
class SessionNameDialog extends Container implements Focusable {
  private readonly input: Input;
  private _focused = false;

  get focused(): boolean {
    return this._focused;
  }

  set focused(value: boolean) {
    this._focused = value;
    this.input.focused = value;
  }

  constructor(
    theme: Theme,
    title: string,
    initialValue: string,
    private readonly onSubmit: (value: string) => void,
    private readonly onCancel: () => void,
  ) {
    super();
    this.input = new PrefilledInput(initialValue);

    this.addChild(new DynamicBorder());
    this.addChild(new Spacer(1));
    this.addChild(new Text(theme.fg("accent", title), 1, 0));
    this.addChild(new Spacer(1));
    this.addChild(this.input);
    this.addChild(new Spacer(1));
    this.addChild(
      new Text(
        `${keyHint("tui.select.confirm", "submit")}  ${keyHint("tui.select.cancel", "cancel")}  ${theme.fg("dim", "empty clears the name")}`,
        1,
        0,
      ),
    );
    this.addChild(new Spacer(1));
    this.addChild(new DynamicBorder());
  }

  handleInput(keyData: string): void {
    const kb = getKeybindings();
    if (kb.matches(keyData, "tui.select.confirm") || keyData === "\n") {
      this.onSubmit(this.input.getValue());
    } else if (kb.matches(keyData, "tui.select.cancel")) {
      this.onCancel();
    } else {
      this.input.handleInput(keyData);
    }
  }
}

/** Returns undefined when cancelled. */
async function promptForName(ctx: ExtensionContext, current: string): Promise<string | undefined> {
  if (ctx.mode !== "tui") {
    // RPC dialogs cannot prefill; the title carries the current name instead.
    const title = current ? `Session name (current: ${current})` : "Session name";
    return ctx.ui.input(title);
  }

  return ctx.ui.custom<string | undefined>(
    (_tui, theme, _keybindings, done) =>
      new SessionNameDialog(
        theme,
        "Session name",
        current,
        (value) => done(value),
        () => done(undefined),
      ),
  );
}

// =============================================================================
// Extension Export
// =============================================================================

export default function (pi: ExtensionAPI): void {
  pi.registerShortcut("ctrl+shift+n", {
    description: "Set session name",
    handler: async (ctx) => {
      if (!ctx.hasUI) return;

      const current = pi.getSessionName() ?? "";
      const value = await promptForName(ctx, current);
      if (value === undefined) return;

      const next = value.trim();
      if (next === current) {
        // No session entry for a no-op edit, but still re-push the label so the
        // dialog doubles as a manual re-sync when the window drifted.
        await syncWindowName(pi, ctx, next || undefined, { notifyOnError: true });
        return;
      }

      // Fires session_info_changed, which drives the label sync below.
      pi.setSessionName(next);
      ctx.ui.notify(
        next ? `Session name set: ${pi.getSessionName() ?? next}` : "Session name cleared",
        "info",
      );
    },
  });

  pi.on("session_info_changed", async (event, ctx) => {
    await syncWindowName(pi, ctx, event.name, { notifyOnError: true });
  });

  pi.on("session_start", async (_event, ctx) => {
    const name = pi.getSessionName();
    if (!name) return;
    await syncWindowName(pi, ctx, name, { notifyOnError: false });
  });

  pi.on("session_shutdown", async (event, ctx) => {
    // new/resume/fork/reload replace the session in-process; a session_start
    // resync follows, so restoring here would only flicker the status bar.
    if (event.reason !== "quit" || ctx.mode !== "tui") return;
    await restoreWindowName(pi);
  });
}
