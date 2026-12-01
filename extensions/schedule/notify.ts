/**
 * Notifications for reminders and headless runs.
 *
 * Channels (config.json "notify"):
 *   piweb  push to every browser/phone subscribed in pi-web, signed with
 *          pi-web's own VAPID keys (~/.pi/agent/web-push.json) and its bundled
 *          web-push module, so no extra install and no new subscription.
 *   macos  terminal-notifier when installed (click opens pi-web), else osascript.
 *   moshi  Moshi iOS push via webhook (MOSHI_API_TOKEN or ~/.config/moshi/device-token).
 */

import { execFile } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { readJson } from "./core.ts";

const execFileAsync = promisify(execFile);

export interface Note {
  title: string;
  body: string;
  /** pi-web path such as "/?session=<id>"; the phone resolves it against pi-web's origin. */
  url?: string;
  /** Same tag replaces an earlier notification instead of stacking. */
  tag?: string;
}

export interface NotifyResult {
  sent: string[];
  errors: string[];
}

/** First executable named bin on PATH. */
export function which(bin: string): string | undefined {
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, bin);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {}
  }
  return undefined;
}

interface PushState {
  vapidKeys?: { publicKey: string; privateKey: string };
  subscriptions?: Array<{ endpoint: string; keys: { p256dh: string; auth: string } }>;
}

interface WebPushModule {
  sendNotification(
    subscription: { endpoint: string; keys: { p256dh: string; auth: string } },
    payload: string,
    options: Record<string, unknown>,
  ): Promise<unknown>;
}

/** Load web-push from the installed pi-web package (bin/pi-web.js -> package root). */
function loadWebPush(): WebPushModule {
  const roots: string[] = [];
  if (process.env.PI_WEB_PACKAGE_DIR) roots.push(process.env.PI_WEB_PACKAGE_DIR);
  const bin = which("pi-web");
  if (bin) {
    try {
      roots.push(path.resolve(path.dirname(fs.realpathSync(bin)), ".."));
    } catch {}
  }
  for (const root of roots) {
    try {
      return createRequire(path.join(root, "package.json"))("web-push") as WebPushModule;
    } catch {}
  }
  throw new Error("web-push module not found (is @agegr/pi-web installed globally?)");
}

async function viaPiWeb(note: Note): Promise<void> {
  const state = readJson<PushState>(path.join(os.homedir(), ".pi", "agent", "web-push.json"));
  const keys = state?.vapidKeys;
  const subscriptions = state?.subscriptions ?? [];
  if (!keys || subscriptions.length === 0) throw new Error("no pi-web push subscriptions");
  const webpush = loadWebPush();
  const payload = JSON.stringify({
    title: note.title,
    body: note.body || " ",
    url: note.url || "/",
    ...(note.tag ? { tag: note.tag } : {}),
  });
  const subject = process.env.PI_WEB_PUSH_SUBJECT?.trim() || "https://github.com/agegr/pi-web";
  let delivered = 0;
  const failures: string[] = [];
  for (const subscription of subscriptions) {
    try {
      await webpush.sendNotification(
        { endpoint: subscription.endpoint, keys: subscription.keys },
        payload,
        {
          vapidDetails: { subject, publicKey: keys.publicKey, privateKey: keys.privateKey },
          TTL: 86_400,
          urgency: "high",
          timeout: 10_000,
        },
      );
      delivered++;
    } catch (error) {
      const status = (error as { statusCode?: number }).statusCode;
      failures.push(status ? `HTTP ${status}` : String(error));
    }
  }
  if (delivered === 0) throw new Error(`push failed: ${failures.join(", ")}`);
}

/** terminal-notifier reads a leading "-" or "[" as an option or list; pad it. */
const safeText = (text: string) => (/^[-[(]/.test(text) ? `\u200b${text}` : text);

async function viaMac(note: Note, clickUrl?: string): Promise<void> {
  if (process.platform !== "darwin") throw new Error("not macOS");
  const notifier = which("terminal-notifier");
  if (notifier) {
    const args = ["-title", safeText(note.title), "-message", safeText(note.body || " ")];
    args.push("-group", note.tag || "pi-schedule", "-sound", "default");
    if (clickUrl) args.push("-open", clickUrl);
    try {
      await execFileAsync(notifier, args, { timeout: 10_000 });
      return;
    } catch {
      // Notifications may be off for terminal-notifier; osascript posts as Script Editor.
    }
  }
  // argv keeps the text out of the AppleScript source: no quoting or injection.
  await execFileAsync(
    "osascript",
    [
      "-e",
      "on run argv",
      "-e",
      'display notification (item 2 of argv) with title (item 1 of argv) sound name "default"',
      "-e",
      "end run",
      note.title,
      note.body || " ",
    ],
    { timeout: 10_000 },
  );
}

async function viaMoshi(note: Note): Promise<void> {
  let token = process.env.MOSHI_API_TOKEN;
  if (!token) {
    try {
      token = fs.readFileSync(path.join(os.homedir(), ".config", "moshi", "device-token"), "utf8");
    } catch {}
  }
  token = token?.trim();
  if (!token) throw new Error("no Moshi token");
  const response = await fetch("https://api.getmoshi.app/api/webhook", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token, title: note.title, message: note.body }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(`Moshi HTTP ${response.status}`);
}

/** Send on each channel; one failing channel never blocks the others. */
export async function sendNotification(
  note: Note,
  channels: string[],
  piWebUrl?: string,
): Promise<NotifyResult> {
  const result: NotifyResult = { sent: [], errors: [] };
  const clickUrl = piWebUrl ? piWebUrl + (note.url || "/") : undefined;
  for (const channel of channels) {
    try {
      if (channel === "piweb") await viaPiWeb(note);
      else if (channel === "macos") await viaMac(note, clickUrl);
      else if (channel === "moshi") await viaMoshi(note);
      else throw new Error("unknown channel");
      result.sent.push(channel);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      result.errors.push(`${channel}: ${message}`);
    }
  }
  return result;
}
