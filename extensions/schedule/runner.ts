/**
 * Fires due jobs. Used by the launchd runner ("pi-schedule tick" every 30s),
 * by terminal sessions for their own conversation jobs, and by "run now".
 *
 * Delivery:
 *   remind              notification only, no model call
 *   prompt -> new       pi-web starts a named session in cwd and runs the prompt
 *   prompt -> session   pi-web posts into the conversation (resuming it from
 *                       disk if needed); a terminal session that has the
 *                       conversation open delivers it itself instead
 *   prompt -> pocket    the watch drop-in in Pi Pocket hands it to the conversation's
 *                       inbox (fenced, once per key); no fallback, a failure is recorded
 *   pi-web unreachable  headless "pi -p" fallback, result as a notification
 *                       (a pi-web timeout is not "unreachable": it may still
 *                       act, so it is recorded as failed, never retried)
 *
 * Missed slots collapse to one catch-up run, which says how late it is.
 */

import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as core from "./core.ts";
import type { Job, JobState, RunRecord, ScheduleConfig } from "./core.ts";
import { composeMessage, floorFor } from "./jobs.ts";
import { sendNotification, which } from "./notify.ts";
import {
  type PiWeb,
  PiWebError,
  discoverPiWeb,
  runningSessions,
  sendPrompt,
  startSession,
} from "./piweb.ts";
import { deliverToPocket, discoverPocket } from "./pocket.ts";
import { dueSlot, nextSlots } from "./when.ts";

export interface RunnerEnv {
  now: number;
  config: ScheduleConfig;
  pw: PiWeb;
  log: (line: string) => void;
  /** Lazily fetched once per tick; null when pi-web did not answer. */
  running?: Set<string> | null;
  /** Pi Pocket's address and owner token, read on the first pocket delivery of a tick. */
  pocket?: ReturnType<typeof discoverPocket>;
}

export function makeEnv(log: (line: string) => void = () => {}, now = Date.now()): RunnerEnv {
  const config = core.loadConfig();
  return { now, config, pw: discoverPiWeb(config.piWebUrl), log };
}

async function running(env: RunnerEnv): Promise<Set<string> | null> {
  if (env.running === undefined) env.running = await runningSessions(env.pw);
  return env.running;
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Check errors (timeouts, kills) retry on later ticks this many times before the slot is dropped. */
const CHECK_ERROR_RETRIES = 3;

/** State is only written while the job exists, so a cancel is never undone by a late write. */
function saveState(job: Job, state: JobState): void {
  if (core.readJob(job.id)) core.writeState(job.id, state);
}

// ---------------------------------------------------------------------------
// Trigger checks
// ---------------------------------------------------------------------------

export interface CheckResult {
  triggered: boolean;
  output: string;
  code: number | null;
  hash?: string;
  error?: string;
}

/** Run the job's check command in its cwd and decide whether this slot fires. */
export function runCheck(job: Job, state: JobState, timeoutMs?: number): Promise<CheckResult> {
  const check = job.check;
  if (!check) return Promise.resolve({ triggered: true, output: "", code: 0 });
  const timeout = timeoutMs ?? (check.timeoutSec ?? 120) * 1000;
  return new Promise((resolve) => {
    execFile(
      "/bin/zsh",
      ["-c", check.command],
      {
        cwd: fs.existsSync(job.target.cwd) ? job.target.cwd : process.env.HOME,
        timeout,
        maxBuffer: 4 * 1024 * 1024,
        env: { ...process.env, PI_SCHEDULE_JOB: job.id },
      },
      (error, stdout, stderr) => {
        const failure = error as
          | (NodeJS.ErrnoException & { killed?: boolean; code?: unknown })
          | null;
        const timedOut = Boolean(failure?.killed);
        const code = !failure ? 0 : typeof failure.code === "number" ? failure.code : null;
        const combined = [String(stdout).trim(), String(stderr).trim()].filter(Boolean).join("\n");
        const output =
          combined.length > 4000 ? `${combined.slice(0, 4000)}\n…(truncated)` : combined;
        if (timedOut || code === null) {
          const reason = timedOut ? `timed out after ${timeout / 1000}s` : errorText(error);
          resolve({ triggered: false, output, code, error: reason });
          return;
        }
        const hash = createHash("sha256").update(String(stdout).trim()).digest("hex");
        let triggered = false;
        if (check.when === "success") triggered = code === 0;
        else if (check.when === "failure") triggered = code !== 0;
        // "changed": only clean runs count, and without a baseline nothing has changed yet.
        else
          triggered =
            code === 0 && state.lastCheckHash !== undefined && state.lastCheckHash !== hash;
        resolve({ triggered, output, code, hash: code === 0 ? hash : undefined });
      },
    );
  });
}

/**
 * Run a new or edited job's check once, right away: it proves the command
 * works, shows the caller what it sees, and gives "changed" its baseline.
 */
export async function primeCheck(job: Job): Promise<string> {
  if (!job.check) return "";
  const state = core.readState(job.id);
  state.lastCheckHash = undefined;
  const result = await runCheck(job, state, 30_000);
  if (result.hash && job.check.when === "changed") state.lastCheckHash = result.hash;
  state.lastCheckAt = Date.now();
  state.lastCheckOutput = core.truncate(result.output, 500);
  saveState(job, state);
  const outcome = result.error ? `error (${result.error})` : `exit ${result.code}`;
  const verdict =
    job.check.when === "changed"
      ? result.hash
        ? "baseline saved; fires when the output changes"
        : "no baseline (only exit-0 runs count); the first clean run sets it"
      : result.triggered
        ? "would fire now"
        : "would not fire now";
  const output = core.truncate(result.output, 200) || "(no output)";
  return `Check now: ${outcome}, ${verdict}. Output: ${output}`;
}

/** Evaluate the check and persist its outcome; returns the output to pass on when it fires. */
async function gate(
  job: Job,
  state: JobState,
  slot: number,
  env: RunnerEnv,
): Promise<{ fire: boolean; output?: string }> {
  if (!job.check) return { fire: true };
  const result = await runCheck(job, state);
  state.lastCheckAt = env.now;
  state.lastCheckOutput = core.truncate(result.output, 500);
  if (result.hash) state.lastCheckHash = result.hash;
  if (result.triggered) {
    state.checkErrors = 0;
    return { fire: true, output: result.output };
  }
  if (result.error) {
    env.log(`${job.id}: check error: ${result.error}`);
    state.lastStatus = `check error: ${result.error}`;
    state.checkErrors = (state.checkErrors ?? 0) + 1;
    if (state.checkErrors < CHECK_ERROR_RETRIES) {
      // Leave the slot due: the next tick retries a transient failure.
      saveState(job, state);
      return { fire: false };
    }
  } else {
    state.lastStatus = "check: no trigger";
  }
  // The slot is consumed: "every 10m, if changed" re-checks at the next slot, not every tick.
  state.checkErrors = 0;
  state.lastSlot = slot;
  saveState(job, state);
  if (job.schedule.type === "once") {
    finishJob(job, result.error ? "check kept failing" : "check did not trigger", env.now);
  }
  return { fire: false };
}

// ---------------------------------------------------------------------------
// Bookkeeping
// ---------------------------------------------------------------------------

/** Mark a job done unless it changed since we read it (an edit wins over the runner). */
export function finishJob(job: Job, reason: string, now = Date.now()): void {
  const fresh = core.readJob(job.id);
  if (!fresh || fresh.updatedAt !== job.updatedAt || fresh.status !== "active") return;
  fresh.status = "done";
  fresh.doneAt = now;
  fresh.doneReason = reason;
  core.writeJob(fresh);
  core.appendRun({ ts: now, jobId: job.id, name: job.name, status: "finished", detail: reason });
}

/**
 * Finish jobs that have nothing left to do: past until, a one-shot whose
 * slot is spent, or max runs reached. Covers outcomes whose finishJob lost a
 * race with an edit. Returns true when the job is (now) done.
 */
function settle(job: Job, state: JobState, now: number): boolean {
  if (job.until !== undefined && now > job.until) {
    finishJob(job, "until reached", now);
    return true;
  }
  if (
    job.schedule.type === "once" &&
    (state.lastSlot ?? Number.NEGATIVE_INFINITY) >= job.schedule.at
  ) {
    finishJob(job, state.lastStatus?.startsWith("check") ? "check did not trigger" : "fired", now);
    return true;
  }
  if (job.maxRuns && state.runs >= job.maxRuns) {
    finishJob(job, "max runs reached", now);
    return true;
  }
  return false;
}

interface RecordExtra {
  via?: RunRecord["via"];
  sessionId?: string;
  detail?: string;
  /** "Run now": logged, but leaves the schedule, run count and completion alone. */
  manual?: boolean;
  headlessPid?: number;
}

function record(
  job: Job,
  state: JobState,
  slot: number,
  now: number,
  status: RunRecord["status"],
  extra: RecordExtra = {},
): void {
  if (!extra.manual) state.lastSlot = Math.max(state.lastSlot ?? Number.NEGATIVE_INFINITY, slot);
  if (status === "skipped") state.skips++;
  else state.lastFiredAt = now;
  if (!extra.manual && (status === "fired" || status === "notified")) state.runs++;
  const detail = [extra.manual ? "manual" : undefined, extra.detail].filter(Boolean).join("; ");
  state.lastStatus = detail ? `${status} (${detail})` : status;
  if (extra.sessionId) state.lastSessionId = extra.sessionId;
  if (extra.headlessPid) state.headlessPid = extra.headlessPid;
  if (status === "failed") state.lastError = extra.detail;
  else state.lastError = undefined;
  saveState(job, state);
  core.appendRun({
    ts: now,
    jobId: job.id,
    name: job.name,
    slot,
    status,
    ...(extra.via ? { via: extra.via } : {}),
    ...(extra.sessionId ? { sessionId: extra.sessionId } : {}),
    ...(detail ? { detail } : {}),
  });
  if (status === "skipped" || extra.manual) return;
  if (job.schedule.type === "once") {
    finishJob(job, status === "failed" ? "failed" : "fired", now);
  } else if (job.maxRuns && state.runs >= job.maxRuns) {
    finishJob(job, "max runs reached", now);
  } else if (job.until !== undefined) {
    const [next] = nextSlots(job.schedule, now, 1);
    if (next === undefined || next > job.until) finishJob(job, "until reached", now);
  }
}

// ---------------------------------------------------------------------------
// Delivery
// ---------------------------------------------------------------------------

/** Detach a headless "pi -p" run; the child records and notifies when it ends. */
function startHeadless(job: Job, slot: number, message: string): { pid?: number; output: string } {
  if (!fs.existsSync(job.target.cwd)) throw new Error(`cwd no longer exists: ${job.target.cwd}`);
  fs.mkdirSync(core.PATHS.output, { recursive: true, mode: 0o700 });
  const base = path.join(core.PATHS.output, `${job.id}-${Math.trunc(slot)}`);
  fs.writeFileSync(`${base}.prompt.txt`, message, { mode: 0o600 });
  const cli = fileURLToPath(new URL("./cli.ts", import.meta.url));
  const child = spawn(process.execPath, [cli, "headless", job.id, String(Math.trunc(slot))], {
    cwd: core.PATHS.root,
    detached: true,
    stdio: "ignore",
    env: process.env,
  });
  // Without a listener a spawn failure would crash the tick (or the user's pi session).
  child.on("error", (error) => {
    core.appendRun({
      ts: Date.now(),
      jobId: job.id,
      name: job.name,
      slot,
      status: "failed",
      via: "headless",
      detail: `spawn failed: ${error.message}`,
    });
  });
  child.unref();
  return { pid: child.pid, output: `${base}.md` };
}

async function notifyReminder(job: Job, env: RunnerEnv, checkOutput?: string) {
  const body = checkOutput ? `${job.prompt}\n\n${core.truncate(checkOutput, 200)}` : job.prompt;
  return sendNotification(
    { title: `⏰ ${job.name}`, body, tag: `pi-schedule:${job.id}` },
    env.config.notify,
    env.pw.url,
  );
}

export interface LocalDelivery {
  sessionId: string;
  /** True when a message would start a turn now (no run, nothing queued). */
  isIdle: () => boolean;
  send: (message: string) => void;
}

/**
 * Deliver one claimed slot. Callers have already claimed it, so every path
 * records an outcome; nothing here may fire the slot twice.
 */
async function deliver(
  job: Job,
  state: JobState,
  slot: number,
  env: RunnerEnv,
  checkOutput: string | undefined,
  local?: LocalDelivery,
  manual = false,
): Promise<void> {
  const now = env.now;
  const base: RecordExtra = manual ? { manual } : {};
  if (job.kind === "remind") {
    const result = await notifyReminder(job, env, checkOutput);
    const ok = result.sent.length > 0;
    const detail = ok ? result.sent.join("+") : result.errors.join("; ");
    record(job, state, slot, now, ok ? "notified" : "failed", { ...base, via: "notify", detail });
    env.log(`${job.id}: reminder ${ok ? "sent" : "failed"} (${detail})`);
    return;
  }

  if (job.target.type === "pocket") {
    await deliverPocket(job, state, slot, env, checkOutput, base);
    return;
  }

  const message = composeMessage(job, slot, now, checkOutput);
  if (local) {
    local.send(message);
    record(job, state, slot, now, "fired", { ...base, via: "tui", sessionId: local.sessionId });
    return;
  }

  const fallback = (why: string) => {
    if (!env.config.headlessFallback) {
      record(job, state, slot, now, "failed", { ...base, detail: why });
      return;
    }
    try {
      const { pid, output } = startHeadless(job, slot, message);
      record(job, state, slot, now, "fired", {
        ...base,
        via: "headless",
        detail: `${why}; output ${output}`,
        headlessPid: pid,
      });
      env.log(`${job.id}: headless run (${why})`);
    } catch (error) {
      record(job, state, slot, now, "failed", { ...base, detail: errorText(error) });
    }
  };

  if (job.target.type === "session") {
    const sessionId = job.target.sessionId ?? "";
    const sent = await sendPrompt(env.pw, sessionId, message);
    if (sent.ok) {
      record(job, state, slot, now, "fired", { ...base, via: "pi-web", sessionId });
      env.log(`${job.id}: posted into session ${sessionId}`);
    } else if (sent.unreachable) {
      fallback(`pi-web unreachable: ${sent.error}`);
    } else {
      const detail = sent.error ?? `HTTP ${sent.status}`;
      record(job, state, slot, now, "failed", { ...base, detail });
      env.log(`${job.id}: pi-web did not take it: ${detail}`);
      if (sent.status === 404 && !manual) finishJob(job, "conversation no longer exists", now);
    }
    return;
  }

  try {
    const sessionId = await startSession(env.pw, {
      cwd: job.target.cwd,
      message,
      name: `⏰ ${job.name}`,
      model: job.target.model ?? env.config.defaultModel,
      thinking: job.target.thinking ?? env.config.defaultThinking,
    });
    record(job, state, slot, now, "fired", { ...base, via: "pi-web", sessionId });
    env.log(`${job.id}: started session ${sessionId}`);
  } catch (error) {
    if (error instanceof PiWebError && error.unreachable) {
      fallback(`pi-web unreachable: ${error.message}`);
    } else {
      record(job, state, slot, now, "failed", { ...base, detail: errorText(error) });
      env.log(`${job.id}: failed: ${errorText(error)}`);
    }
  }
}

/**
 * Hand one fire to Pi Pocket. The job's prompt is the instructions (outside the fence); the check output is
 * the payload (inside it). The key is per slot, so each fire delivers once even if the runner retries.
 */
async function deliverPocket(
  job: Job,
  state: JobState,
  slot: number,
  env: RunnerEnv,
  checkOutput: string | undefined,
  base: RecordExtra,
): Promise<void> {
  const now = env.now;
  const target = job.target;
  const conversation = String(target.conversationId);
  env.pocket ??= discoverPocket(env.config.pocketUrl);
  const sent = await deliverToPocket(env.pocket, {
    conversationId: target.conversationId ?? 0,
    ...(target.by ? { by: target.by } : {}),
    key: `${target.key ?? `schedule-${job.id}`}-${Math.trunc(slot)}`,
    via: target.via ?? "schedule",
    // The inbox takes 4,000 characters of instructions; keep the prompt's lines.
    instructions: job.prompt.slice(0, 4000),
    payload: checkOutput?.trim() || `(job ${job.id} "${job.name}" fired with no check output)`,
    jobId: job.id,
  });
  if (sent.ok) {
    const detail = sent.data?.sent === false ? "already delivered" : undefined;
    record(job, state, slot, now, "fired", {
      ...base,
      via: "pocket",
      sessionId: `pocket:${conversation}`,
      ...(detail ? { detail } : {}),
    });
    env.log(`${job.id}: delivered to Pi Pocket conversation ${conversation}`);
    return;
  }
  const detail = `Pi Pocket: ${sent.error ?? `HTTP ${sent.status}`}`;
  record(job, state, slot, now, "failed", { ...base, via: "pocket", detail });
  env.log(`${job.id}: ${detail}`);
  if (sent.status === 410 && !base.manual) finishJob(job, "conversation no longer exists", now);
}

/**
 * The job as it is now, if it may still fire this slot. A cancel, pause or
 * edit made while its check ran wins over the slot already claimed.
 */
function current(job: Job, state: JobState, slot: number, now: number): Job | undefined {
  const fresh = core.readJob(job.id);
  if (!fresh || fresh.status !== "active") return undefined;
  if (fresh.updatedAt === job.updatedAt) return fresh;
  return dueSlot(fresh.schedule, floorFor(fresh, state), now) === slot ? fresh : undefined;
}

// ---------------------------------------------------------------------------
// Entry points
// ---------------------------------------------------------------------------

/**
 * Consider one active job for the runner. Returns true when a slot was
 * delivered. Conversation jobs wait while their session is busy (they fire
 * between turns); new-session jobs skip a slot while the previous run is
 * still going.
 */
export async function processJob(job: Job, env: RunnerEnv): Promise<boolean> {
  if (job.status !== "active") return false;
  const now = env.now;
  const state = core.readState(job.id);
  if (settle(job, state, now)) return false;
  const slot = dueSlot(job.schedule, floorFor(job, state), now);
  if (slot === null) return false;

  const sessionJob = job.kind === "prompt" && job.target.type === "session";
  // A terminal session with this conversation open delivers it itself.
  if (sessionJob && core.presenceLive(job.target.sessionId ?? "", now)) return false;

  // Pocket jobs never wait: the inbox queues a delivery until the conversation's next pause.
  if (job.kind === "prompt" && job.target.type !== "pocket") {
    const headlessBusy = state.headlessPid !== undefined && core.pidAlive(state.headlessPid);
    const busy = await running(env);
    if (sessionJob && (headlessBusy || busy?.has(job.target.sessionId ?? ""))) {
      if (state.lastStatus !== "waiting: session busy") {
        state.lastStatus = "waiting: session busy";
        saveState(job, state);
      }
      return false;
    }
    const previousBusy = state.lastSessionId !== undefined && busy?.has(state.lastSessionId);
    if (!sessionJob && (headlessBusy || previousBusy)) {
      if (!core.claimSlot(job.id, slot)) return false;
      record(job, state, slot, now, "skipped", { detail: "previous run still running" });
      env.log(`${job.id}: skipped, previous run still running`);
      return false;
    }
  }

  const gated = await gate(job, state, slot, env);
  if (!gated.fire) return false;
  if (!core.claimSlot(job.id, slot)) return false;
  const live = current(job, state, slot, now);
  if (!live) return false;
  await deliver(live, state, slot, env, gated.output);
  return true;
}

/** Terminal-session delivery of this conversation's own jobs. */
export async function processLocal(
  job: Job,
  local: LocalDelivery,
  env: RunnerEnv,
): Promise<boolean> {
  if (job.status !== "active" || job.kind !== "prompt") return false;
  if (job.target.type !== "session" || job.target.sessionId !== local.sessionId) return false;
  const now = env.now;
  const state = core.readState(job.id);
  if (settle(job, state, now)) return false;
  const slot = dueSlot(job.schedule, floorFor(job, state), now);
  if (slot === null || !local.isIdle()) return false;
  const gated = await gate(job, state, slot, env);
  if (!gated.fire || !local.isIdle()) return false;
  if (!core.claimSlot(job.id, slot)) return false;
  const live = current(job, state, slot, now);
  if (!live) return false;
  await deliver(live, state, slot, env, gated.output, local);
  return true;
}

/**
 * Fire a job now, ignoring its schedule and check ("run now"). It is logged
 * but leaves the schedule alone: a one-shot still fires at its time, and it
 * does not count toward max_runs.
 */
export async function fireNow(job: Job, env: RunnerEnv, local?: LocalDelivery): Promise<void> {
  const own =
    local &&
    job.kind === "prompt" &&
    job.target.type === "session" &&
    job.target.sessionId === local.sessionId;
  if (!own && job.kind === "prompt" && job.target.type === "session") {
    if (core.presenceLive(job.target.sessionId ?? "", env.now)) {
      throw new Error(
        "That conversation is open in a terminal, which delivers its jobs; run it there.",
      );
    }
  }
  const state = core.readState(job.id);
  await deliver(job, state, env.now, env, undefined, own ? local : undefined, true);
}

/** One runner pass over all jobs. Returns null when another tick holds the lock. */
export async function tick(
  log: (line: string) => void = () => {},
): Promise<{ jobs: number; fired: number } | null> {
  core.ensureDirs();
  const env = makeEnv(log);
  core.writeBeat({ pid: process.pid, ts: env.now, jobs: 0 });
  return core.withLock(async () => {
    const jobs = core.listJobs().filter((job) => job.status === "active");
    let fired = 0;
    for (const job of jobs) {
      try {
        if (await processJob(job, env)) fired++;
      } catch (error) {
        const state = core.readState(job.id);
        state.lastError = errorText(error);
        saveState(job, state);
        log(`${job.id}: error: ${errorText(error)}`);
      }
    }
    core.prune(env.now);
    const piWeb = env.running === undefined ? "unchecked" : env.running ? "ok" : "unreachable";
    core.writeBeat({ pid: process.pid, ts: Date.now(), jobs: jobs.length, piWeb });
    return { jobs: jobs.length, fired };
  });
}

/** Body of the detached headless process: run pi -p, save output, record, notify. */
export async function runHeadless(jobId: string, slotText: string): Promise<void> {
  const job = core.readJob(jobId);
  if (!job) return;
  const slot = Number(slotText);
  const base = path.join(core.PATHS.output, `${job.id}-${slot}`);
  const config = core.loadConfig();
  let ok = false;
  let text = "";
  let detail: string;
  try {
    const message = fs.readFileSync(`${base}.prompt.txt`, "utf8");
    const args = ["-p"];
    const sessionFile = job.target.type === "session" ? job.target.sessionFile : undefined;
    if (sessionFile && fs.existsSync(sessionFile)) {
      args.push("--session", sessionFile);
    } else {
      const model = job.target.model ?? config.defaultModel;
      const thinking = job.target.thinking ?? config.defaultThinking;
      if (model) args.push("--model", model);
      if (thinking) args.push("--thinking", thinking);
    }
    args.push(message);
    const out = fs.openSync(`${base}.md`, "w", 0o600);
    const code: number | null = await new Promise((resolve) => {
      const child = spawn(which("pi") ?? "pi", args, {
        cwd: job.target.cwd,
        stdio: ["ignore", out, out],
        env: { ...process.env, PI_SCHEDULE_RUN: job.id },
      });
      const timer = setTimeout(() => child.kill("SIGTERM"), config.headlessTimeoutMin * 60_000);
      child.on("error", () => {
        clearTimeout(timer);
        resolve(null);
      });
      child.on("close", (exit) => {
        clearTimeout(timer);
        resolve(exit);
      });
    });
    fs.closeSync(out);
    text = fs.readFileSync(`${base}.md`, "utf8").trim();
    ok = code === 0;
    detail = `exit ${code}; output ${base}.md`;
  } catch (error) {
    detail = errorText(error);
  }
  core.appendRun({
    ts: Date.now(),
    jobId: job.id,
    name: job.name,
    slot,
    status: ok ? "finished" : "failed",
    via: "headless",
    detail,
  });
  const state = core.readState(job.id);
  if (state.headlessPid === process.pid) {
    state.headlessPid = undefined;
    saveState(job, state);
  }
  const pw = discoverPiWeb(config.piWebUrl);
  await sendNotification(
    {
      title: `⏰ ${job.name}${ok ? "" : " (failed)"}`,
      body: core.truncate(text, 180) || (ok ? "Run finished." : "Run failed."),
      tag: `pi-schedule:${job.id}`,
    },
    config.notify,
    pw.url,
  );
}
