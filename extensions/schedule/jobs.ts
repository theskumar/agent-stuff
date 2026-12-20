/**
 * Job building, validation and formatting shared by the tool, /schedule and
 * the CLI. Pure apart from reading the store for limits and ids.
 */

import fs from "node:fs";
import * as core from "./core.ts";
import type { CheckWhen, Job, JobState } from "./core.ts";
import {
  type Schedule,
  describeSchedule,
  dueSlot,
  formatDuration,
  formatLocal,
  nextSlots,
  parseAt,
  parseCron,
  parseDuration,
} from "./when.ts";

export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
export const CHECK_WHEN: CheckWhen[] = ["success", "failure", "changed"];

/** First line of every scheduled prompt; the extension recognises runs by it. */
export const SCHEDULED_RE = /^\[scheduled · job ([a-z][a-z0-9]{5})\b/;

export interface JobInput {
  kind?: "prompt" | "remind";
  prompt?: string;
  name?: string;
  in?: string;
  at?: string;
  every?: string;
  cron?: string;
  /** Empty string clears. */
  until?: string;
  /** 0 clears. */
  maxRuns?: number;
  /** "pocket" needs BuildContext.pocket (CLI and watch only; the tool never offers it). */
  target?: "new" | "session" | "pocket";
  cwd?: string;
  /** provider/id; empty string clears. */
  model?: string;
  /** Empty string clears. */
  thinking?: string;
  /** Shell command; empty string clears. */
  check?: string;
  checkWhen?: CheckWhen;
}

export interface BuildContext {
  now: number;
  /** Caller's working directory: default cwd and base for relative paths. */
  cwd: string;
  /** Caller's conversation, needed for target "session". */
  sessionId?: string;
  sessionFile?: string;
  /** Whether this host can receive scheduled prompts into the current conversation. */
  canTargetSession: boolean;
  origin: Job["origin"];
  /** Pi Pocket conversation for target "pocket": delivered through the watch drop-in's inbox route. */
  pocket?: { conversationId: number; by?: string; key?: string; via?: string };
}

const present = (value: string | undefined): value is string => Boolean(value?.trim());

/** The schedule named by in/at/every/cron, or null when none is given. Throws on bad input. */
export function parseTiming(input: JobInput, now: number): Schedule | null {
  const given = [input.in, input.at, input.every, input.cron].filter(present);
  if (given.length === 0) return null;
  if (given.length > 1) throw new Error("Give exactly one of in, at, every or cron.");
  if (present(input.in)) {
    const ms = parseDuration(input.in.trim().replace(/^in\s+/i, ""));
    if (!ms) throw new Error(`Could not read in "${input.in}". Use 20m, 1h30m or 2d.`);
    return { type: "once", at: now + ms };
  }
  if (present(input.at)) {
    const at = parseAt(input.at.trim(), now);
    if (at === null) {
      throw new Error(
        `Could not read at "${input.at}". Use 15:00, 3pm, tomorrow 9:00, fri 17:30 or 2026-11-25 15:00.`,
      );
    }
    if (at < now - 60_000) throw new Error(`"${input.at}" is in the past.`);
    return { type: "once", at };
  }
  if (present(input.every)) {
    const text = input.every
      .trim()
      .replace(/^every\s+/i, "")
      .toLowerCase();
    const alias: Record<string, string> = { hourly: "1h", daily: "1d", weekly: "1w" };
    const ms = parseDuration(alias[text] ?? text);
    if (!ms) throw new Error(`Could not read every "${input.every}". Use 30m, 2h or 1d.`);
    if (ms < 60_000) throw new Error("The shortest interval is 1m.");
    return { type: "every", ms, start: now };
  }
  const expr = (input.cron ?? "").trim();
  parseCron(expr);
  return { type: "cron", expr };
}

function checkModel(model: string): string {
  const value = model.trim();
  if (!/^[^/\s]+\/\S+$/.test(value)) {
    throw new Error(
      `model must be provider/id, e.g. claude-bridge/claude-sonnet-5-5 (got "${model}").`,
    );
  }
  return value;
}

function checkThinking(level: string): string {
  const value = level.trim().toLowerCase();
  if (!THINKING_LEVELS.includes(value)) {
    throw new Error(`thinking must be one of ${THINKING_LEVELS.join(", ")}.`);
  }
  return value;
}

function checkCwd(input: string, base: string): string {
  const cwd = core.resolvePath(input, base);
  let isDir = false;
  try {
    isDir = fs.statSync(cwd).isDirectory();
  } catch {}
  if (!isDir) throw new Error(`cwd does not exist: ${cwd}`);
  return cwd;
}

function checkPrompt(prompt: string): string {
  const value = prompt.trim();
  if (!value) throw new Error("prompt is required.");
  if (value.length > core.MAX_PROMPT_CHARS) {
    throw new Error(`prompt is too long (max ${core.MAX_PROMPT_CHARS} characters).`);
  }
  return value;
}

function parseUntil(text: string, now: number): number {
  const at = parseAt(text.trim(), now);
  if (at === null) throw new Error(`Could not read until "${text}".`);
  if (at <= now) throw new Error(`until "${text}" is in the past.`);
  return at;
}

/** Build a new job from tool, command or CLI input. Throws with a message meant for the caller. */
export function buildJob(input: JobInput, bc: BuildContext): Job {
  const { now } = bc;
  const schedule = parseTiming(input, now);
  if (!schedule) throw new Error("Give one timing field: in, at, every or cron.");
  const kind = input.kind ?? "prompt";
  const prompt = checkPrompt(input.prompt ?? "");
  const recurring = schedule.type !== "once";

  let targetType = input.target ?? (kind === "prompt" && !recurring ? "session" : "new");
  if (kind === "prompt" && targetType === "session" && (!bc.canTargetSession || !bc.sessionId)) {
    if (input.target === "session") {
      throw new Error('This host cannot post into the current conversation; use target "new".');
    }
    targetType = "new";
  }
  const sessionTarget = kind === "prompt" && targetType === "session";
  const pocketTarget = kind === "prompt" && targetType === "pocket";
  if (
    pocketTarget &&
    !(Number.isSafeInteger(bc.pocket?.conversationId) && bc.pocket!.conversationId > 0)
  ) {
    throw new Error("target pocket needs a Pi Pocket conversation id.");
  }

  const active = core.listJobs().filter((job) => job.status === "active").length;
  if (active >= core.MAX_ACTIVE_JOBS) {
    throw new Error(
      `Already ${active} active jobs (max ${core.MAX_ACTIVE_JOBS}). Cancel some first.`,
    );
  }

  // Forgotten loops and polls end on their own; an explicit until overrides.
  let until: number | undefined;
  if (present(input.until)) until = parseUntil(input.until, now);
  else if ((sessionTarget || pocketTarget) && recurring)
    until = now + core.SESSION_RECURRING_TTL_MS;
  else if (present(input.check) && recurring) until = now + core.CHECK_RECURRING_TTL_MS;

  // Validate model and thinking even when a conversation target ignores them.
  const model = present(input.model) ? checkModel(input.model) : undefined;
  const thinking = present(input.thinking) ? checkThinking(input.thinking) : undefined;

  const job: Job = {
    v: 1,
    id: core.newJobId(),
    name: input.name?.trim() || core.truncate(prompt, 48),
    kind,
    prompt,
    schedule,
    target: {
      type: sessionTarget ? "session" : pocketTarget ? "pocket" : "new",
      cwd: checkCwd(input.cwd ?? bc.cwd, bc.cwd),
      ...(model && !sessionTarget && !pocketTarget ? { model } : {}),
      ...(thinking && !sessionTarget && !pocketTarget ? { thinking } : {}),
      ...(sessionTarget ? { sessionId: bc.sessionId, sessionFile: bc.sessionFile } : {}),
      ...(pocketTarget ? pocketFields(bc.pocket!) : {}),
    },
    ...(present(input.check)
      ? { check: { command: input.check.trim(), when: input.checkWhen ?? "success" } }
      : {}),
    status: "active",
    createdAt: now,
    updatedAt: now,
    since: now,
    ...(until !== undefined ? { until } : {}),
    ...(input.maxRuns ? { maxRuns: input.maxRuns } : {}),
    origin: bc.origin,
  };
  if (job.schedule.type === "once" && job.maxRuns) job.maxRuns = undefined;
  return job;
}

function pocketFields(pocket: NonNullable<BuildContext["pocket"]>): Partial<Job["target"]> {
  return {
    conversationId: pocket.conversationId,
    ...(pocket.by ? { by: pocket.by } : {}),
    ...(pocket.key ? { key: pocket.key } : {}),
    ...(pocket.via ? { via: pocket.via } : {}),
  };
}

/** Apply an update in place semantics (returns a new object). Timing changes restart the slot clock. */
export function applyUpdate(job: Job, input: JobInput, bc: BuildContext): Job {
  const { now } = bc;
  const next: Job = structuredClone(job);
  const schedule = parseTiming(input, now);
  if (schedule) {
    next.schedule = schedule;
    next.since = now;
  }
  // New timing revives a finished job; so does a new until or max_runs on a recurring one.
  const extends_ =
    next.schedule.type !== "once" && (present(input.until) || (input.maxRuns ?? 0) > 0);
  if (next.status === "done" && (schedule || extends_)) {
    next.status = "active";
    next.since = now;
    next.doneAt = undefined;
    next.doneReason = undefined;
  }
  if (input.prompt !== undefined) next.prompt = checkPrompt(input.prompt);
  if (present(input.name)) next.name = input.name.trim();
  if (input.kind) next.kind = input.kind;
  if (input.target === "pocket") {
    if (!bc.pocket) throw new Error("target pocket needs a Pi Pocket conversation id.");
    next.target = { type: "pocket", cwd: next.target.cwd, ...pocketFields(bc.pocket) };
  } else if (input.target === "session") {
    if (!bc.canTargetSession || !bc.sessionId) {
      throw new Error('This host cannot post into the current conversation; use target "new".');
    }
    next.target = { type: "session", cwd: next.target.cwd, sessionId: bc.sessionId };
    if (bc.sessionFile) next.target.sessionFile = bc.sessionFile;
    if (next.schedule.type !== "once" && next.until === undefined && !present(input.until)) {
      next.until = now + core.SESSION_RECURRING_TTL_MS;
    }
  } else if (input.target === "new") {
    next.target = { type: "new", cwd: next.target.cwd };
    if (job.target.model) next.target.model = job.target.model;
    if (job.target.thinking) next.target.thinking = job.target.thinking;
  }
  if (input.cwd !== undefined) next.target.cwd = checkCwd(input.cwd, bc.cwd);
  if (input.model !== undefined) {
    if (present(input.model)) next.target.model = checkModel(input.model);
    else next.target.model = undefined;
  }
  if (input.thinking !== undefined) {
    if (present(input.thinking)) next.target.thinking = checkThinking(input.thinking);
    else next.target.thinking = undefined;
  }
  if (input.check !== undefined) {
    if (present(input.check)) {
      next.check = {
        command: input.check.trim(),
        when: input.checkWhen ?? next.check?.when ?? "success",
      };
    } else next.check = undefined;
  } else if (input.checkWhen && next.check) {
    next.check.when = input.checkWhen;
  }
  if (input.until !== undefined) {
    if (present(input.until)) next.until = parseUntil(input.until, now);
    else next.until = undefined;
  }
  if (input.maxRuns !== undefined) {
    if (input.maxRuns > 0) next.maxRuns = input.maxRuns;
    else next.maxRuns = undefined;
  }
  next.updatedAt = now;
  return next;
}

/** Slots at or before the floor never fire. One-shots ignore "since" so a resume still sends them. */
export function floorFor(job: Job, state: JobState): number {
  const last = state.lastSlot ?? Number.NEGATIVE_INFINITY;
  return job.schedule.type === "once" ? last : Math.max(job.since, last);
}

/** When the job fires next: now if a slot is due, else the next slot, else undefined. */
export function nextFire(job: Job, state: JobState, now: number): number | undefined {
  if (job.status !== "active") return undefined;
  const floor = floorFor(job, state);
  if (dueSlot(job.schedule, floor, now) !== null) return now;
  const [next] = nextSlots(job.schedule, Math.max(now, Number.isFinite(floor) ? floor : now), 1);
  if (next === undefined || (job.until !== undefined && next > job.until)) return undefined;
  return next;
}

/** Upcoming fire times for confirmations. */
export function upcoming(job: Job, now: number, count = 3): number[] {
  const slots = nextSlots(job.schedule, Math.max(now, job.since), count);
  return job.until === undefined ? slots : slots.filter((slot) => slot <= job.until!);
}

function targetLabel(job: Job): string {
  if (job.kind === "remind") return "notification";
  if (job.target.type === "session") return "this conversation";
  if (job.target.type === "pocket") return `Pi Pocket conversation ${job.target.conversationId}`;
  const bits = [`new session in ${tildify(job.target.cwd)}`];
  if (job.target.model) bits.push(job.target.model);
  if (job.target.thinking) bits.push(`thinking ${job.target.thinking}`);
  return bits.join(", ");
}

export function tildify(file: string): string {
  const home = process.env.HOME;
  return home && file.startsWith(home) ? `~${file.slice(home.length)}` : file;
}

/** One line per job for lists. */
export function jobLine(job: Job, state: JobState, now: number): string {
  const next = nextFire(job, state, now);
  const bits = [
    job.id,
    job.status === "active"
      ? undefined
      : `[${job.status}${job.doneReason ? `: ${job.doneReason}` : ""}]`,
    `"${job.name}"`,
    describeSchedule(job.schedule),
    next === undefined ? undefined : next <= now ? "due now" : `next ${formatLocal(next, now)}`,
    targetLabel(job),
    job.check ? `if check ${job.check.when}` : undefined,
    state.runs ? `runs ${state.runs}` : undefined,
    state.lastStatus ? `last: ${state.lastStatus}` : undefined,
  ];
  return bits.filter(Boolean).join(" · ");
}

/** Multi-line detail for show/confirmations. */
export function jobDetail(job: Job, state: JobState, now: number): string {
  const lines = [
    `${job.id} "${job.name}" (${job.status}${job.doneReason ? `: ${job.doneReason}` : ""})`,
    `  kind: ${job.kind === "remind" ? "remind (notification only)" : "prompt (agent run)"}`,
    `  when: ${describeSchedule(job.schedule)}`,
    `  target: ${targetLabel(job)}`,
  ];
  if (job.check) lines.push(`  check (${job.check.when}): ${job.check.command}`);
  if (job.until !== undefined) lines.push(`  until: ${formatLocal(job.until, now)}`);
  if (job.maxRuns) lines.push(`  max runs: ${job.maxRuns}`);
  const next = upcoming(job, now, 3);
  if (job.status === "active" && next.length) {
    lines.push(`  next: ${next.map((slot) => formatLocal(slot, now)).join(", ")}`);
  }
  if (state.runs || state.lastStatus) {
    lines.push(`  runs: ${state.runs}, skips: ${state.skips}, last: ${state.lastStatus ?? "-"}`);
  }
  if (state.lastError) lines.push(`  last error: ${state.lastError}`);
  lines.push(`  prompt: ${core.truncate(job.prompt, 300)}`);
  return lines.join("\n");
}

/**
 * The prompt a run receives. The header lets the model (and the extension)
 * recognise a scheduled run, and lateness is spelled out so a 9:00 job that
 * runs at 23:00 after a sleeping night can judge whether it still applies.
 */
export function composeMessage(job: Job, slot: number, now: number, checkOutput?: string): string {
  const recurring = job.schedule.type !== "once";
  const lines = [
    `[scheduled · job ${job.id} "${job.name}" · ${describeSchedule(job.schedule)} · due ${formatLocal(slot, now)}]`,
  ];
  const late = now - slot;
  // Ticks run every 30s, so anything past a few minutes means sleep or downtime.
  if (late > 3 * 60_000) {
    const rounded = Math.round(late / 60_000) * 60_000;
    lines.push(
      `(Running ${formatDuration(rounded)} late: the computer was probably asleep. Check the task still makes sense now.)`,
    );
  }
  lines.push("", job.prompt);
  if (checkOutput !== undefined && job.check) {
    lines.push(
      "",
      `Output of the trigger check ${String.fromCharCode(96)}${job.check.command}${String.fromCharCode(96)}:`,
    );
    lines.push("~~~", checkOutput || "(no output)", "~~~");
  }
  lines.push(
    "",
    recurring
      ? `This was scheduled earlier and nobody may be watching. Do the work, then end with a short summary that stands on its own. If this recurring job has served its purpose, cancel it with the schedule tool from codemode (action "cancel", id "${job.id}").`
      : "This was scheduled earlier and nobody may be watching. Do the work, then end with a short summary that stands on its own.",
  );
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Store operations shared by the tool, /schedule and the CLI
// ---------------------------------------------------------------------------

export function saveNewJob(job: Job): void {
  core.ensureDirs();
  core.writeJob(job);
  core.appendRun({ ts: job.createdAt, jobId: job.id, name: job.name, status: "created" });
}

/** Save an edit; a changed check starts over without a "changed" baseline. */
export function saveUpdatedJob(job: Job, previous?: Job): void {
  const before = previous?.check;
  if (before && (before.command !== job.check?.command || before.when !== job.check?.when)) {
    const state = core.readState(job.id);
    state.lastCheckHash = undefined;
    state.checkErrors = 0;
    core.writeState(job.id, state);
  }
  core.writeJob(job);
  core.appendRun({ ts: job.updatedAt, jobId: job.id, name: job.name, status: "updated" });
}

export function pauseJob(job: Job, now: number): Job {
  if (job.status !== "active") throw new Error(`${job.id} is ${job.status}, not active.`);
  const next: Job = { ...job, status: "paused", updatedAt: now };
  core.writeJob(next);
  core.appendRun({ ts: now, jobId: job.id, name: job.name, status: "paused" });
  return next;
}

/** Resume skips slots missed while paused; a one-shot whose time passed fires at once. */
export function resumeJob(job: Job, now: number): Job {
  if (job.status !== "paused") throw new Error(`${job.id} is ${job.status}, not paused.`);
  const next: Job = { ...job, status: "active", updatedAt: now, since: now };
  core.writeJob(next);
  core.appendRun({ ts: now, jobId: job.id, name: job.name, status: "resumed" });
  return next;
}

export function cancelJob(job: Job, now: number): void {
  core.deleteJob(job.id);
  core.appendRun({ ts: now, jobId: job.id, name: job.name, status: "cancelled" });
}

/** "a1b2c3 15:00 fired via pi-web (session …)" lines for history views. */
export function runLine(run: core.RunRecord, now: number): string {
  const bits = [
    formatLocal(run.ts, now),
    run.jobId,
    run.name ? `"${core.truncate(run.name, 32)}"` : undefined,
    run.status,
    run.via ? `via ${run.via}` : undefined,
    run.sessionId ? `session ${run.sessionId}` : undefined,
    run.detail ? core.truncate(run.detail, 160) : undefined,
  ];
  return bits.filter(Boolean).join(" · ");
}

const FILLER = new Set(["the", "a", "an", "my", "job", "jobs", "that", "this", "one"]);

/**
 * Find a job by id, id prefix, or its name ("cancel the deploy check").
 * Throws with the candidates when the name is ambiguous.
 */
export function findJob(query: string, includeDone = false): Job {
  const byId = core.resolveJob(query);
  if (byId) return byId;
  const needle = query.trim().toLowerCase();
  if (!needle) throw new Error("Give a job id or part of its name.");
  const pool = core.listJobs().filter((job) => includeDone || job.status !== "done");
  const words = needle.split(/\s+/).filter((word) => word.length > 1 && !FILLER.has(word));
  const hits = (field: (job: Job) => string) =>
    pool.filter((job) => {
      const text = field(job).toLowerCase();
      return text.includes(needle) || (words.length > 0 && words.every((w) => text.includes(w)));
    });
  let matches = hits((job) => job.name);
  if (matches.length === 0) matches = hits((job) => job.prompt);
  if (matches.length === 1) return matches[0];
  if (matches.length === 0) throw new Error(`No job matches "${query}". Use action list.`);
  const list = matches.map((job) => `${job.id} "${job.name}"`).join(", ");
  throw new Error(`"${query}" matches ${matches.length} jobs: ${list}. Use the id.`);
}
