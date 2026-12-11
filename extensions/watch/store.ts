/**
 * Watch records on disk: one JSON file per watch under ~/.pi/agent/watch (WATCH_HOME overrides, for tests).
 * Poll (from the schedule runner) and ack (from the agent) both take a per-watch lock, so neither loses
 * the other's write.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Ref, WatchEvent } from "./types.ts";

export const ROOT = process.env.WATCH_HOME || path.join(os.homedir(), ".pi", "agent", "watch");
/** Seen-id memory per watch; old ids fall off once a source's cursor has moved past them. */
const MAX_SEEN = 3000;

export interface WatchTarget {
  ref: Ref;
  state?: unknown;
  /** True once the first poll has set the baseline. */
  primed?: boolean;
  lastPollAt?: number;
  lastError?: string;
  errors?: number;
}

export interface PendingEvent extends WatchEvent {
  /** Label of the target it came from (bundles watch several). */
  from: string;
}

export interface WatchOpts {
  self: boolean;
  bots: boolean;
  /** End the watch after the first delivered event from someone else. */
  untilReply: boolean;
  every: string;
}

export interface Watch {
  v: 1;
  id: string;
  name: string;
  createdAt: number;
  /** Events at or before this are never reported. */
  since: number;
  until?: number;
  targets: WatchTarget[];
  opts: WatchOpts;
  /** Schedule job that polls this watch. */
  jobId?: string;
  /** active: polling. ended: finished, waiting for the agent to ack the last events. done: stopped. */
  status: "active" | "ended" | "done";
  ended?: string;
  seen: string[];
  pending: PendingEvent[];
  /** Last time the pending batch triggered the agent; cleared on ack. Drives the re-fire backoff. */
  fired?: { at: number; count: number; size: number };
}

export function newId(): string {
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
  for (;;) {
    const bytes = crypto.randomBytes(5);
    const id = `w${[...bytes].map((b) => alphabet[b % alphabet.length]).join("")}`;
    if (!fs.existsSync(file(id))) return id;
  }
}

function file(id: string): string {
  return path.join(ROOT, `${id}.json`);
}

export function read(id: string): Watch | undefined {
  try {
    return JSON.parse(fs.readFileSync(file(id), "utf8")) as Watch;
  } catch {
    return undefined;
  }
}

export function write(watch: Watch): void {
  fs.mkdirSync(ROOT, { recursive: true });
  watch.seen = watch.seen.slice(-MAX_SEEN);
  const tmp = `${file(watch.id)}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(watch, null, 2)}\n`);
  fs.renameSync(tmp, file(watch.id));
}

export function list(): Watch[] {
  if (!fs.existsSync(ROOT)) return [];
  return fs
    .readdirSync(ROOT)
    .filter((name) => /^w[a-z0-9]{5}\.json$/.test(name))
    .map((name) => read(name.slice(0, -5)))
    .filter((w): w is Watch => Boolean(w))
    .sort((a, b) => a.createdAt - b.createdAt);
}

/** Find by id, id prefix, or a unique part of the name. */
export function resolve(query: string, includeDone = true): Watch {
  const all = list().filter((w) => includeDone || w.status !== "done");
  const exact = all.find((w) => w.id === query);
  if (exact) return exact;
  const hits = all.filter(
    (w) => w.id.startsWith(query) || w.name.toLowerCase().includes(query.toLowerCase()),
  );
  if (hits.length === 1) return hits[0];
  if (hits.length === 0) throw new Error(`No watch matches "${query}". Run: watch list`);
  throw new Error(`"${query}" matches ${hits.length} watches: ${hits.map((w) => w.id).join(", ")}`);
}

/** Run fn holding the watch's lock (a directory; stale after 2 minutes). */
export async function withLock<T>(id: string, fn: () => Promise<T>): Promise<T> {
  fs.mkdirSync(ROOT, { recursive: true });
  const lock = path.join(ROOT, `${id}.lock`);
  const deadline = Date.now() + 150_000;
  for (;;) {
    try {
      fs.mkdirSync(lock);
      break;
    } catch {
      try {
        if (Date.now() - fs.statSync(lock).mtimeMs > 120_000) {
          fs.rmSync(lock, { recursive: true, force: true });
          continue;
        }
      } catch {}
      if (Date.now() > deadline) throw new Error(`watch ${id} is locked`);
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  try {
    return await fn();
  } finally {
    fs.rmSync(lock, { recursive: true, force: true });
  }
}
