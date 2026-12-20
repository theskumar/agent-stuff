/**
 * Shared store for the schedule extension, its CLI and its launchd runner.
 *
 * Plain Node (no pi imports): the CLI runs this file directly with Node's
 * type stripping, and the extension loads it through jiti.
 *
 * Layout under ~/.pi/agent/schedule (override: PI_SCHEDULE_DIR):
 *   jobs/<id>.json        job definitions (tool, /schedule, CLI write these)
 *   state/<id>.json       runtime state (runner writes these)
 *   claims/<id>/<slot>    exclusive per-slot claims, so a slot fires once
 *   runs.jsonl            append-only run history
 *   presence/<sid>.json   terminal sessions that deliver their own jobs
 *   output/               transcripts of headless fallback runs
 *   daemon.json           runner heartbeat
 *   config.json           optional settings (see ScheduleConfig)
 */

import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Schedule } from "./when.ts";

export const ROOT =
  process.env.PI_SCHEDULE_DIR || path.join(os.homedir(), ".pi", "agent", "schedule");

export const PATHS = {
  root: ROOT,
  jobs: path.join(ROOT, "jobs"),
  state: path.join(ROOT, "state"),
  claims: path.join(ROOT, "claims"),
  presence: path.join(ROOT, "presence"),
  output: path.join(ROOT, "output"),
  runs: path.join(ROOT, "runs.jsonl"),
  daemon: path.join(ROOT, "daemon.json"),
  config: path.join(ROOT, "config.json"),
  lock: path.join(ROOT, "tick.lock"),
};

export const MAX_ACTIVE_JOBS = 50;
export const MAX_PROMPT_CHARS = 8000;
/** A terminal session counts as live while its presence file is this fresh. */
export const PRESENCE_TTL_MS = 60_000;
/** The runner is considered down when its heartbeat is older than this. */
export const DAEMON_STALE_MS = 3 * 60_000;
/** Recurring jobs that post into a conversation expire after this by default. */
export const SESSION_RECURRING_TTL_MS = 7 * 86_400_000;
/** Recurring polls with a check (watch until X) expire after this by default. */
export const CHECK_RECURRING_TTL_MS = 14 * 86_400_000;

export type JobStatus = "active" | "paused" | "done";
export type CheckWhen = "success" | "failure" | "changed";

export interface JobTarget {
  /**
   * "new": fresh session per fire in cwd. "session": post into an existing pi conversation.
   * "pocket": deliver into a Pi Pocket conversation through its inbox (see pocket.ts).
   */
  type: "new" | "session" | "pocket";
  cwd: string;
  model?: string;
  thinking?: string;
  sessionId?: string;
  sessionFile?: string;
  /** pocket: the conversation id, and the person Pi works for on the delivery (default: the owner). */
  conversationId?: number;
  by?: string;
  /** pocket: delivery key prefix (each fire adds its slot) and the `[via …]` label. */
  key?: string;
  via?: string;
}

export interface JobCheck {
  command: string;
  when: CheckWhen;
  timeoutSec?: number;
}

export interface Job {
  v: 1;
  id: string;
  name: string;
  /** "prompt" runs an agent turn; "remind" only sends a notification. */
  kind: "prompt" | "remind";
  prompt: string;
  schedule: Schedule;
  target: JobTarget;
  check?: JobCheck;
  status: JobStatus;
  createdAt: number;
  updatedAt: number;
  /** Slots at or before this never fire: creation, schedule edit, or resume time. */
  since: number;
  until?: number;
  maxRuns?: number;
  origin?: { via: "tool" | "command" | "cli"; sessionId?: string; host?: string };
  doneAt?: number;
  doneReason?: string;
}

export interface JobState {
  lastSlot?: number;
  lastFiredAt?: number;
  runs: number;
  skips: number;
  lastStatus?: string;
  lastSessionId?: string;
  lastCheckAt?: number;
  lastCheckHash?: string;
  lastCheckOutput?: string;
  /** Consecutive check errors (timeouts) on the current slot; retried a few times. */
  checkErrors?: number;
  /** pid of a detached headless run, so the next slot waits for it. */
  headlessPid?: number;
  lastError?: string;
}

export type RunStatus =
  | "fired"
  | "skipped"
  | "failed"
  | "notified"
  | "finished"
  | "cancelled"
  | "created"
  | "updated"
  | "paused"
  | "resumed";

export interface RunRecord {
  ts: number;
  jobId: string;
  name?: string;
  slot?: number;
  status: RunStatus;
  via?: "pi-web" | "tui" | "headless" | "notify" | "pocket";
  sessionId?: string;
  detail?: string;
}

export interface ScheduleConfig {
  /** Channels for reminders and headless results: "piweb", "macos", "moshi". */
  notify: string[];
  /** Default model (provider/id) for target=new runs; unset = pi-web's default. */
  defaultModel?: string;
  defaultThinking?: string;
  /** Override pi-web's base URL (default: discovered from ~/.pi/agent/pi-web-run). */
  piWebUrl?: string;
  /** Override Pi Pocket's base URL (default: discovered from ~/.pi-pocket/launcher-running.json). */
  pocketUrl?: string;
  /** Run with headless "pi -p" when pi-web is unreachable. */
  headlessFallback: boolean;
  /** Kill a headless run after this many minutes. */
  headlessTimeoutMin: number;
  /** Compact a cold conversation before a scheduled prompt (see cold-compact.ts). */
  coldCompact?: { idleMin?: number; minTokens?: number; typed?: boolean };
}

const DEFAULT_CONFIG: ScheduleConfig = {
  notify: ["piweb", "macos"],
  headlessFallback: true,
  headlessTimeoutMin: 30,
};

const ID_RE = /^[a-z][a-z0-9]{5}$/;

export function isJobId(value: unknown): value is string {
  return typeof value === "string" && ID_RE.test(value);
}

export function ensureDirs(): void {
  for (const dir of [PATHS.root, PATHS.jobs, PATHS.state, PATHS.claims, PATHS.presence]) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
}

/** Write via temp file + rename so readers never see a half-written file. */
export function writeJsonAtomic(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

export function readJson<T>(file: string): T | undefined {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as T;
  } catch {
    return undefined;
  }
}

export function loadConfig(): ScheduleConfig {
  const raw = readJson<Partial<ScheduleConfig>>(PATHS.config) ?? {};
  return {
    ...DEFAULT_CONFIG,
    ...raw,
    notify: Array.isArray(raw.notify) ? raw.notify : DEFAULT_CONFIG.notify,
  };
}

/** Six characters, letter first, so an id never reads as a number or a time. */
export function newJobId(): string {
  const letters = "abcdefghijklmnopqrstuvwxyz";
  const alphabet = `${letters}0123456789`;
  for (let attempt = 0; attempt < 50; attempt++) {
    const bytes = randomBytes(6);
    let id = letters[bytes[0] % letters.length];
    for (let i = 1; i < 6; i++) id += alphabet[bytes[i] % alphabet.length];
    if (!fs.existsSync(jobFile(id))) return id;
  }
  throw new Error("could not allocate a job id");
}

const jobFile = (id: string) => path.join(PATHS.jobs, `${id}.json`);
const stateFile = (id: string) => path.join(PATHS.state, `${id}.json`);

export function readJob(id: string): Job | undefined {
  if (!isJobId(id)) return undefined;
  const job = readJson<Job>(jobFile(id));
  return job && job.id === id ? job : undefined;
}

export function writeJob(job: Job): void {
  if (!isJobId(job.id)) throw new Error(`invalid job id: ${job.id}`);
  writeJsonAtomic(jobFile(job.id), job);
}

export function listJobs(): Job[] {
  let names: string[];
  try {
    names = fs.readdirSync(PATHS.jobs);
  } catch {
    return [];
  }
  const jobs: Job[] = [];
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    const job = readJob(name.slice(0, -5));
    if (job) jobs.push(job);
  }
  return jobs.sort((a, b) => a.createdAt - b.createdAt);
}

/** Resolve a full id or a unique prefix (ids are short, people type prefixes). */
export function resolveJob(idOrPrefix: string): Job | undefined {
  const needle = idOrPrefix.trim().replace(/^#/, "").toLowerCase();
  if (!needle || !/^[a-z0-9]+$/.test(needle)) return undefined;
  const exact = readJob(needle);
  if (exact) return exact;
  const matches = listJobs().filter((job) => job.id.startsWith(needle));
  return matches.length === 1 ? matches[0] : undefined;
}

export function deleteJob(id: string): void {
  if (!isJobId(id)) return;
  fs.rmSync(jobFile(id), { force: true });
  fs.rmSync(stateFile(id), { force: true });
  fs.rmSync(path.join(PATHS.claims, id), { recursive: true, force: true });
}

export function readState(id: string): JobState {
  return readJson<JobState>(stateFile(id)) ?? { runs: 0, skips: 0 };
}

export function writeState(id: string, state: JobState): void {
  if (!isJobId(id)) throw new Error(`invalid job id: ${id}`);
  writeJsonAtomic(stateFile(id), state);
}

/**
 * Claim one slot of one job. Exclusive create makes this safe across the
 * launchd runner, terminal sessions and manual CLI ticks: only one caller
 * gets true for a given (job, slot).
 */
export function claimSlot(id: string, slot: number): boolean {
  if (!isJobId(id)) return false;
  const dir = path.join(PATHS.claims, id);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    const fd = fs.openSync(path.join(dir, String(Math.trunc(slot))), "wx", 0o600);
    fs.writeSync(fd, `${process.pid} ${Date.now()}\n`);
    fs.closeSync(fd);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  }
}

export function appendRun(record: RunRecord): void {
  fs.mkdirSync(PATHS.root, { recursive: true, mode: 0o700 });
  fs.appendFileSync(PATHS.runs, `${JSON.stringify(record)}\n`, { mode: 0o600 });
}

export function readRuns(jobId?: string, limit = 20): RunRecord[] {
  let text: string;
  try {
    text = fs.readFileSync(PATHS.runs, "utf8");
  } catch {
    return [];
  }
  const out: RunRecord[] = [];
  const lines = text.split("\n");
  for (let i = lines.length - 1; i >= 0 && out.length < limit; i--) {
    const line = lines[i]?.trim();
    if (!line) continue;
    try {
      const record = JSON.parse(line) as RunRecord;
      if (!jobId || record.jobId === jobId) out.push(record);
    } catch {
      // A torn line from a crash is skipped, not fatal.
    }
  }
  return out.reverse();
}

// ---------------------------------------------------------------------------
// Presence: terminal sessions announce themselves so the runner leaves their
// conversation jobs to them (pi-web would otherwise open the same session
// file a second time).
// ---------------------------------------------------------------------------

export interface Presence {
  sessionId: string;
  pid: number;
  cwd: string;
  ts: number;
}

const presenceFile = (sessionId: string) =>
  path.join(PATHS.presence, `${sessionId.replace(/[^A-Za-z0-9._-]/g, "_")}.json`);

export function writePresence(presence: Presence): void {
  writeJsonAtomic(presenceFile(presence.sessionId), presence);
}

export function removePresence(sessionId: string, pid = process.pid): void {
  const file = presenceFile(sessionId);
  const current = readJson<Presence>(file);
  if (current && current.pid !== pid) return;
  fs.rmSync(file, { force: true });
}

export function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function presenceLive(sessionId: string, now = Date.now()): Presence | undefined {
  const presence = readJson<Presence>(presenceFile(sessionId));
  if (!presence) return undefined;
  if (now - presence.ts > PRESENCE_TTL_MS || !pidAlive(presence.pid)) return undefined;
  return presence;
}

// ---------------------------------------------------------------------------
// Runner heartbeat and tick lock
// ---------------------------------------------------------------------------

export interface DaemonBeat {
  pid: number;
  ts: number;
  jobs: number;
  piWeb?: string;
}

export function writeBeat(beat: DaemonBeat): void {
  writeJsonAtomic(PATHS.daemon, beat);
}

export function readBeat(): DaemonBeat | undefined {
  return readJson<DaemonBeat>(PATHS.daemon);
}

export function daemonHealthy(now = Date.now()): boolean {
  const beat = readBeat();
  return Boolean(beat && now - beat.ts < DAEMON_STALE_MS);
}

/** Directory lock holding the owner's pid; a dead owner's (or very old) lock is taken over. */
export async function withLock<T>(fn: () => Promise<T>, staleMs = 30 * 60_000): Promise<T | null> {
  fs.mkdirSync(PATHS.root, { recursive: true, mode: 0o700 });
  const pidFile = path.join(PATHS.lock, "pid");
  const take = () => {
    fs.mkdirSync(PATHS.lock);
    fs.writeFileSync(pidFile, String(process.pid));
  };
  try {
    take();
  } catch {
    let stale = false;
    try {
      const owner = Number(fs.readFileSync(pidFile, "utf8"));
      stale = !pidAlive(owner) || Date.now() - fs.statSync(PATHS.lock).mtimeMs > staleMs;
    } catch {
      // No pid yet: either just created or left by a crash mid-create.
      try {
        stale = Date.now() - fs.statSync(PATHS.lock).mtimeMs > 60_000;
      } catch {
        stale = true;
      }
    }
    if (!stale) return null;
    fs.rmSync(PATHS.lock, { recursive: true, force: true });
    try {
      take();
    } catch {
      return null;
    }
  }
  try {
    return await fn();
  } finally {
    fs.rmSync(PATHS.lock, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// Housekeeping
// ---------------------------------------------------------------------------

const DAY = 86_400_000;

/** Drop old claims, finished jobs and old history so the store stays small. */
export function prune(now = Date.now()): void {
  for (const job of listJobs()) {
    if (job.status === "done" && job.doneAt && now - job.doneAt > 7 * DAY) deleteJob(job.id);
  }
  try {
    for (const name of fs.readdirSync(PATHS.state)) {
      if (name.endsWith(".json") && !readJob(name.slice(0, -5))) {
        fs.rmSync(path.join(PATHS.state, name), { force: true });
      }
    }
  } catch {}
  let claimDirs: string[] = [];
  try {
    claimDirs = fs.readdirSync(PATHS.claims);
  } catch {}
  for (const id of claimDirs) {
    const dir = path.join(PATHS.claims, id);
    if (!readJob(id)) {
      fs.rmSync(dir, { recursive: true, force: true });
      continue;
    }
    for (const slot of fs.readdirSync(dir)) {
      if (now - Number(slot) > 14 * DAY) fs.rmSync(path.join(dir, slot), { force: true });
    }
  }
  try {
    const stat = fs.statSync(PATHS.runs);
    if (stat.size > 2 * 1024 * 1024) {
      const lines = fs.readFileSync(PATHS.runs, "utf8").split("\n");
      const keep = lines.slice(Math.floor(lines.length / 2)).join("\n");
      const tmp = `${PATHS.runs}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, keep, { mode: 0o600 });
      fs.renameSync(tmp, PATHS.runs);
    }
  } catch {}
  try {
    for (const name of fs.readdirSync(PATHS.output)) {
      const file = path.join(PATHS.output, name);
      if (now - fs.statSync(file).mtimeMs > 30 * DAY) fs.rmSync(file, { force: true });
    }
  } catch {}
}

/** Expand ~ and resolve against base. */
export function resolvePath(input: string, base: string): string {
  const expanded = input.startsWith("~") ? path.join(os.homedir(), input.slice(1)) : input;
  return path.resolve(base, expanded);
}

/** Collapse whitespace and cut to max characters with an ellipsis. */
export function truncate(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}
