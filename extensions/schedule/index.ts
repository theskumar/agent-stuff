/**
 * Schedule Extension
 *
 * What it is:
 *   Durable scheduled prompts and reminders, in the spirit of Claude Code's
 *   CronCreate/"remind me at 3pm" and Desktop scheduled tasks. Jobs live in
 *   ~/.pi/agent/schedule and fire whenever this Mac is awake, with or without
 *   a terminal open: a launchd runner ("pi-schedule install", every 30s)
 *   sends them through pi-web, so each run is a live pi-web session with the
 *   usual push notification. Reminders skip the model and only notify.
 *
 *   Parts: index.ts (tool, /schedule, terminal delivery), jobs.ts (building
 *   and formatting), runner.ts (firing), when.ts (time parsing, cron),
 *   piweb.ts (pi-web API), notify.ts (pi-web push, macOS, Moshi), core.ts
 *   (store), cli.ts (pi-schedule CLI and LaunchAgent installer).
 *
 * Use cases:
 *   - "Remind me at 3pm to push the release branch" (kind remind: notification only).
 *   - "In 45 minutes check whether the integration tests passed" (into this conversation).
 *   - "Every hour check my open PRs for new review comments" (fresh session each time).
 *   - "Tell me when PR 123 merges": a cheap shell check every 10m, model or
 *     notification only when it triggers.
 *
 * Common usage patterns:
 *   - Speak or type naturally; the model calls the schedule tool.
 *   - /schedule lists jobs; /schedule cancel|pause|resume|run <id or name>; /schedule runs [id];
 *     /schedule status; anything else ("/schedule every weekday 9am summarize PRs")
 *     is handed to the model to set up.
 *   - pi-schedule (CLI) lists, edits and installs the runner.
 *
 * Delivery into a conversation: while a terminal session has that
 * conversation open it delivers its own jobs between turns; otherwise the
 * runner posts through pi-web, which resumes the conversation from disk.
 */

import { StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";
import { compactIfCold } from "./cold-compact.ts";
import * as core from "./core.ts";
import {
  type BuildContext,
  CHECK_WHEN,
  type JobInput,
  SCHEDULED_RE,
  THINKING_LEVELS,
  applyUpdate,
  buildJob,
  cancelJob,
  findJob,
  jobDetail,
  jobLine,
  nextFire,
  pauseJob,
  resumeJob,
  runLine,
  saveNewJob,
  saveUpdatedJob,
  tildify,
  upcoming,
} from "./jobs.ts";
import { type LocalDelivery, fireNow, makeEnv, primeCheck, processLocal } from "./runner.ts";
import { formatLocal } from "./when.ts";

const STATUS_KEY = "schedule";
const POLL_MS = 10_000;
const LIVENESS_KEY = Symbol.for("@agegr/pi-web/session-liveness/v1");

const ACTIONS = [
  "add",
  "list",
  "show",
  "update",
  "cancel",
  "pause",
  "resume",
  "run",
  "runs",
] as const;

const Params = Type.Object({
  action: StringEnum(ACTIONS, {
    description:
      "add, list, show, update, cancel, pause, resume, run (fire once now), runs (history). All but add and list need id.",
  }),
  id: Type.Optional(
    Type.String({
      description: 'Job id, id prefix, or a unique part of its name ("deploy check")',
    }),
  ),
  prompt: Type.Optional(
    Type.String({
      description:
        "add/update: what to do when it fires, written to stand on its own (a new-session run starts with no context); for kind remind, the notification text",
    }),
  ),
  name: Type.Optional(
    Type.String({ description: "add/update: short label for lists and notifications" }),
  ),
  kind: Type.Optional(
    StringEnum(["prompt", "remind"] as const, {
      description: "prompt (default): an agent run. remind: notification only, no model call",
    }),
  ),
  in: Type.Optional(Type.String({ description: "One-shot after a delay: 20m, 1h30m, 2d" })),
  at: Type.Optional(
    Type.String({
      description: "One-shot at local time: 15:00, 3pm, tomorrow 9:00, fri 17:30, 2026-11-25 15:00",
    }),
  ),
  every: Type.Optional(
    Type.String({
      description:
        "Fixed interval: 30m, 2h, 1d (min 1m). First fire is one interval from now; use cron for clock-aligned times",
    }),
  ),
  cron: Type.Optional(
    Type.String({
      description:
        "5-field cron in local time: '0 9 * * 1-5' = weekdays 9:00, '0 * * * *' = on the hour, '*/15 * * * *' = every 15 min",
    }),
  ),
  until: Type.Optional(
    Type.String({
      description: "Stop after this local time (same formats as at, or 'in 3d'); '' clears",
    }),
  ),
  max_runs: Type.Optional(
    Type.Integer({
      minimum: 0,
      description: "Stop after N fires (1 = first trigger only); 0 clears",
    }),
  ),
  target: Type.Optional(
    StringEnum(["session", "new"] as const, {
      description:
        "prompt kind: session = post into this conversation (default for one-shots); new = fresh session in cwd each fire (default for recurring)",
    }),
  ),
  cwd: Type.Optional(
    Type.String({ description: "Working directory for target new and checks; default current" }),
  ),
  model: Type.Optional(
    Type.String({
      description: "target new: provider/id, e.g. a cheaper model for frequent polls; '' clears",
    }),
  ),
  thinking: Type.Optional(
    StringEnum(THINKING_LEVELS as unknown as readonly ["off"], {
      description: "target new: thinking level",
    }),
  ),
  check: Type.Optional(
    Type.String({
      description:
        "Shell command (zsh, in cwd) run at each slot; the job fires only when check_when holds. Runs once at add to verify it. '' clears",
    }),
  ),
  check_when: Type.Optional(
    StringEnum(CHECK_WHEN as unknown as readonly ["success"], {
      description:
        "success (default): exit 0. failure: non-zero exit. changed: stdout differs from the last clean run (baseline taken at add)",
    }),
  ),
  all: Type.Optional(Type.Boolean({ description: "list: include finished jobs" })),
});

type ParamsT = Static<typeof Params>;

const DESCRIPTION = `Schedule prompts and reminders that fire later or on repeat, even when no terminal is open: a background runner on this Mac fires them through pi-web, so each prompt run is a pi-web session with a push notification. Use it whenever the user asks to be reminded, to do or check something later, to repeat a task on a cadence, or to be told when something changes ("remind me at 3pm to …", "in 45 minutes check …", "every hour check …", "weekdays at 9 summarize …", "tell me when PR 123 merges", "cancel the deploy check"). To follow new activity (replies, comments, reviews, RSVPs) in Slack, a PR, Linear, Notion, a calendar event or Gmail, use the watch tool instead.

add needs prompt plus exactly one timing field: in, at, every or cron. Turn spoken times into these yourself (weekdays at 9 → cron "0 9 * * 1-5"); if a time is ambiguous, ask instead of guessing.
kind remind only notifies (pi-web push to the phone, plus a macOS notification) with the prompt text; use it for plain reminders. kind prompt (default) runs an agent turn.
target (prompt kind): "session" posts into this conversation between turns (default for one-shots; recurring ones expire after 7 days unless until is set). "new" starts a fresh session in cwd each time (default for recurring); write the prompt so it stands alone, and pick a cheaper model for frequent polls.
check runs a shell command at each slot and fires only when check_when holds, so a poll costs no model calls until something happens; recurring checks expire after 14 days unless until is set. Make the check catch every end state. Example, "tell me when PR 123 merges or closes": {action:"add", kind:"remind", name:"PR 123", prompt:"PR 123 merged or closed", every:"10m", check:"gh pr view 123 --json state -q .state | grep -qvx OPEN", max_runs:1}.
Missed slots (Mac asleep) collapse into one late run that is told how late it is. Runs include their job id, so a job can cancel itself when its purpose is done. run fires once now without using up the schedule or max_runs.
After add, read the next fire times (and check result) back to the user.`;

type Host = "tui" | "pi-web" | "other";

function hostOf(ctx: ExtensionContext): Host {
  if (ctx.mode === "tui") return "tui";
  if ((globalThis as Record<PropertyKey, unknown>)[LIVENESS_KEY]) return "pi-web";
  return "other";
}

/** True inside a run the scheduler started (first prompt carries the header, or headless env). */
function isScheduledRun(ctx: ExtensionContext): boolean {
  if (process.env.PI_SCHEDULE_RUN) return true;
  for (const entry of ctx.sessionManager.getEntries()) {
    const message = (entry as { type?: string; message?: { role?: string; content?: unknown } })
      .message;
    if ((entry as { type?: string }).type !== "message" || message?.role !== "user") continue;
    const content = message.content;
    const text =
      typeof content === "string"
        ? content
        : Array.isArray(content)
          ? content.map((part: { text?: string }) => part?.text ?? "").join("")
          : "";
    return SCHEDULED_RE.test(text.trimStart());
  }
  return false;
}

function toInput(p: ParamsT): JobInput {
  return {
    kind: p.kind as JobInput["kind"],
    prompt: p.prompt,
    name: p.name,
    in: p.in,
    at: p.at,
    every: p.every,
    cron: p.cron,
    until: p.until,
    maxRuns: p.max_runs,
    target: p.target as JobInput["target"],
    cwd: p.cwd,
    model: p.model,
    thinking: p.thinking as string | undefined,
    check: p.check,
    checkWhen: p.check_when as JobInput["checkWhen"],
  };
}

function buildContext(ctx: ExtensionContext, now: number): BuildContext {
  const host = hostOf(ctx);
  const sessionId = ctx.sessionManager.getSessionId();
  const sessionFile = ctx.sessionManager.getSessionFile();
  return {
    now,
    cwd: ctx.cwd,
    sessionId,
    sessionFile,
    canTargetSession: host !== "other" && Boolean(sessionFile),
    origin: { via: "tool", sessionId, host },
  };
}

function runnerNote(now: number): string {
  return core.daemonHealthy(now)
    ? ""
    : "\nWARNING: the background runner is not running, so jobs only fire into an open terminal session. Ask the user to run: pi-schedule install";
}

function listText(all: boolean, now: number): string {
  const jobs = core.listJobs().filter((job) => all || job.status !== "done");
  const header = `Scheduled jobs (now ${formatLocal(now, now)}):`;
  if (jobs.length === 0) return `${header} none.${runnerNote(now)}`;
  const lines = jobs.map((job) => `- ${jobLine(job, core.readState(job.id), now)}`);
  return [header, ...lines].join("\n") + runnerNote(now);
}

function runsText(job: core.Job | undefined, now: number): string {
  const runs = core.readRuns(job?.id, 15);
  if (runs.length === 0) return "No runs yet.";
  return runs.map((run) => `- ${runLine(run, now)}`).join("\n");
}

function statusText(now: number): string {
  const beat = core.readBeat();
  const age = beat ? Math.round((now - beat.ts) / 1000) : undefined;
  const runner =
    age === undefined
      ? "never ticked (run: pi-schedule install)"
      : `last tick ${age}s ago${core.daemonHealthy(now) ? "" : " (STALE: run pi-schedule install or check ~/Library/Logs/pi-schedule)"}, pi-web ${beat?.piWeb ?? "?"}`;
  const jobs = core.listJobs();
  const count = (status: core.JobStatus) => jobs.filter((job) => job.status === status).length;
  return [
    `runner: ${runner}`,
    `jobs: ${count("active")} active, ${count("paused")} paused, ${count("done")} done`,
    `store: ${tildify(core.PATHS.root)} · notify: ${core.loadConfig().notify.join(", ")}`,
  ].join("\n");
}

export default function scheduleExtension(pi: ExtensionAPI): void {
  let timer: ReturnType<typeof setInterval> | undefined;
  let polling = false;
  let liveSessionId: string | undefined;

  function refreshStatus(ctx: ExtensionContext): void {
    if (!ctx.hasUI) return;
    try {
      const now = Date.now();
      const active = core.listJobs().filter((job) => job.status === "active");
      if (active.length === 0) {
        ctx.ui.setStatus(STATUS_KEY, undefined);
        return;
      }
      let next: number | undefined;
      for (const job of active) {
        const at = nextFire(job, core.readState(job.id), now);
        if (at !== undefined && (next === undefined || at < next)) next = at;
      }
      const parts = [`⏰ ${active.length}`];
      if (next !== undefined) parts.push(next <= now ? "due" : `next ${formatLocal(next, now)}`);
      if (!core.daemonHealthy(now)) parts.push("runner off");
      ctx.ui.setStatus(STATUS_KEY, parts.join(" · "));
    } catch {
      // A status line must never break the session.
    }
  }

  function localDelivery(ctx: ExtensionContext): LocalDelivery | undefined {
    if (hostOf(ctx) !== "tui") return undefined;
    return {
      sessionId: ctx.sessionManager.getSessionId(),
      isIdle: () => ctx.isIdle() && !ctx.hasPendingMessages(),
      send: (message) => pi.sendUserMessage(message, { deliverAs: "followUp" }),
    };
  }

  /** Jobs that post into this conversation. */
  function ownJobs(sessionId: string): core.Job[] {
    return core
      .listJobs()
      .filter(
        (job) =>
          job.status === "active" &&
          job.kind === "prompt" &&
          job.target.type === "session" &&
          job.target.sessionId === sessionId,
      );
  }

  /**
   * Claim this conversation for terminal delivery so the runner keeps out of
   * it. Runs on every timer beat, independent of a poll that may be busy
   * with a slow check, so the claim never lapses while the terminal is open.
   */
  function announce(ctx: ExtensionContext, sessionId: string): core.Job[] {
    const mine = ownJobs(sessionId);
    if (mine.length)
      core.writePresence({ sessionId, pid: process.pid, cwd: ctx.cwd, ts: Date.now() });
    else core.removePresence(sessionId);
    return mine;
  }

  async function poll(ctx: ExtensionContext, local: LocalDelivery, mine: core.Job[]) {
    if (polling) return;
    polling = true;
    try {
      if (mine.length) {
        const env = makeEnv();
        for (const job of mine) await processLocal(job, local, env);
      }
      refreshStatus(ctx);
    } catch {
      // Retried on the next beat; the runner records persistent errors.
    } finally {
      polling = false;
    }
  }

  function beat(ctx: ExtensionContext): void {
    try {
      const local = localDelivery(ctx);
      if (!local) return;
      const mine = announce(ctx, local.sessionId);
      void poll(ctx, local, mine);
    } catch {
      // Store unreadable for a moment; the next beat retries.
    }
  }

  function stopPolling(): void {
    if (timer) clearInterval(timer);
    timer = undefined;
    if (liveSessionId) {
      try {
        core.removePresence(liveSessionId);
      } catch {}
    }
    liveSessionId = undefined;
  }

  pi.on("session_start", async (_event, ctx) => {
    stopPolling();
    refreshStatus(ctx);
    if (hostOf(ctx) !== "tui") return;
    liveSessionId = ctx.sessionManager.getSessionId();
    timer = setInterval(() => beat(ctx), POLL_MS);
    timer.unref?.();
    beat(ctx);
  });

  pi.on("session_shutdown", async () => {
    stopPolling();
  });

  // A scheduled prompt after the prompt cache expired: compact first, since
  // the cache miss is already certain and a smaller context costs less to re-write.
  pi.on("input", async (event, ctx) => {
    await compactIfCold(event, ctx);
    return { action: "continue" };
  });

  pi.on("agent_settled", async (_event, ctx) => {
    refreshStatus(ctx);
  });

  pi.registerTool({
    name: "schedule",
    label: "Schedule",
    // Codemode-only: not declared to the model, so it costs no context until a script
    // reads it with api("schedule"), and calling it never changes the declared tool set.
    exposure: "codemode",
    description: DESCRIPTION,
    promptSnippet:
      "Schedule reminders, timed prompts and recurring polls that fire even with no terminal open",
    promptGuidelines: [
      "Use schedule when the user asks to be reminded, to run or check something later, to repeat a task, or to be told when something changes; convert spoken times to in/at/every/cron yourself and read back the next fire times.",
    ],
    parameters: Params,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const p = params as ParamsT;
      const now = Date.now();
      const done = (text: string, details: Record<string, unknown> = {}) => {
        refreshStatus(ctx);
        return { content: [{ type: "text" as const, text }], details };
      };
      const needJob = (includeDone = false) => {
        if (!p.id) throw new Error(`${p.action} needs id (a job id or part of its name).`);
        return findJob(p.id, includeDone);
      };

      switch (p.action) {
        case "add": {
          if (isScheduledRun(ctx)) {
            throw new Error(
              "Runs started by the scheduler cannot add jobs; list, update, pause and cancel still work.",
            );
          }
          const job = buildJob(toInput(p), buildContext(ctx, now));
          if (job.target.model) {
            const slash = job.target.model.indexOf("/");
            const provider = job.target.model.slice(0, slash);
            const id = job.target.model.slice(slash + 1);
            if (!ctx.modelRegistry.find(provider, id)) {
              throw new Error(
                `Unknown model "${job.target.model}" (use provider/id from the model list).`,
              );
            }
          }
          saveNewJob(job);
          const local = localDelivery(ctx);
          if (local && job.target.type === "session" && job.kind === "prompt") {
            announce(ctx, local.sessionId);
          }
          const next = upcoming(job, now).map((slot) => formatLocal(slot, now));
          const lines = [
            `Scheduled ${jobLine(job, core.readState(job.id), now)}`,
            next.length
              ? `Next: ${next.join(", ")} (now ${formatLocal(now, now)} local)`
              : "No upcoming slot.",
          ];
          if (job.until !== undefined) lines.push(`Ends: ${formatLocal(job.until, now)}`);
          if (job.check) {
            lines.push(`Check (${job.check.when}): ${job.check.command}`, await primeCheck(job));
          }
          if (job.target.type === "session" && job.kind === "prompt") {
            lines.push(
              local
                ? "Delivered here between turns while this terminal session is open; after it closes, pi-web resumes the conversation."
                : "Posted into this conversation through pi-web, between turns.",
            );
          }
          return done(lines.join("\n") + runnerNote(now), { id: job.id, job });
        }
        case "list":
          return done(listText(Boolean(p.all), now));
        case "show": {
          const job = needJob(true);
          const runs = runsText(job, now);
          return done(`${jobDetail(job, core.readState(job.id), now)}\nRecent runs:\n${runs}`, {
            id: job.id,
          });
        }
        case "runs":
          return done(runsText(p.id ? needJob(true) : undefined, now));
        case "update": {
          const job = needJob(true);
          const updated = applyUpdate(job, toInput(p), buildContext(ctx, now));
          saveUpdatedJob(updated, job);
          const lines = [`Updated:\n${jobDetail(updated, core.readState(updated.id), now)}`];
          if (updated.check && updated.check.command !== job.check?.command) {
            lines.push(await primeCheck(updated));
          }
          return done(lines.join("\n"), { id: job.id });
        }
        case "cancel": {
          const job = needJob(true);
          cancelJob(job, now);
          return done(`Cancelled ${job.id} "${job.name}".`, { id: job.id });
        }
        case "pause": {
          const job = needJob();
          pauseJob(job, now);
          return done(`Paused ${job.id} "${job.name}".`, { id: job.id });
        }
        case "resume": {
          const job = resumeJob(needJob(), now);
          const next = upcoming(job, now).map((slot) => formatLocal(slot, now));
          return done(`Resumed ${job.id} "${job.name}". Next: ${next.join(", ") || "now"}`, {
            id: job.id,
          });
        }
        case "run": {
          const job = needJob();
          await fireNow(job, makeEnv(), localDelivery(ctx));
          const state = core.readState(job.id);
          return done(`Fired ${job.id} "${job.name}" once: ${state.lastStatus ?? "sent"}`, {
            id: job.id,
          });
        }
        default:
          throw new Error(`Unknown action "${String(p.action)}".`);
      }
    },
  });

  const SUBCOMMANDS = ["list", "runs", "status", "cancel", "pause", "resume", "run", "help"];

  /** Lists read better as a chat card in pi-web than as a toast; the terminal shows notices inline. */
  function show(ctx: ExtensionContext, text: string): void {
    if (hostOf(ctx) !== "tui" && ctx.isIdle()) {
      pi.sendMessage({ customType: "schedule", content: text, display: true });
    } else {
      ctx.ui.notify(text, "info");
    }
  }

  function delegate(ctx: ExtensionContext, text: string): void {
    const prompt = `Use the schedule tool (call it from codemode) for this: ${text}`;
    if (ctx.isIdle()) pi.sendUserMessage(prompt);
    else pi.sendUserMessage(prompt, { deliverAs: "followUp" });
  }

  /** A job named by id or name, or undefined so the text goes to the model instead. */
  function lookup(text: string, includeDone = false): core.Job | undefined {
    if (!text) return undefined;
    try {
      return findJob(text, includeDone);
    } catch {
      return undefined;
    }
  }

  pi.registerCommand("schedule", {
    description:
      "Scheduled prompts and reminders: /schedule [list [all]|runs [id]|status|cancel|pause|resume|run <id or name>|<what and when>]",
    getArgumentCompletions: (prefix) => {
      const items = SUBCOMMANDS.map((value) => ({ value: `${value} `, label: value }));
      const [sub, rest] = prefix.split(/\s+/, 2);
      if (rest !== undefined && ["cancel", "pause", "resume", "run", "runs"].includes(sub)) {
        return core
          .listJobs()
          .filter((job) => job.status !== "done" && job.id.startsWith(rest))
          .map((job) => ({
            value: `${sub} ${job.id}`,
            label: job.id,
            description: core.truncate(job.name, 40),
          }));
      }
      const matches = items.filter((item) => item.value.startsWith(prefix));
      return matches.length ? matches : null;
    },
    handler: async (args, ctx) => {
      const text = args.trim();
      const now = Date.now();
      const [sub = "", ...rest] = text.split(/\s+/);
      const arg = rest.join(" ").trim();
      try {
        switch (sub.toLowerCase()) {
          case "":
          case "list":
          case "ls":
            if (sub && arg && arg !== "all") break;
            show(ctx, listText(arg === "all", now));
            return;
          case "status":
            if (arg) break;
            show(ctx, statusText(now));
            return;
          case "help":
            show(
              ctx,
              "/schedule — list jobs · /schedule list all · /schedule runs [id] · /schedule status\n/schedule cancel|pause|resume|run <id or name>\n/schedule <what and when> — e.g. /schedule every weekday at 9 summarize my open PRs",
            );
            return;
          case "runs": {
            const job = lookup(arg, true);
            if (arg && !job) break;
            show(ctx, runsText(job, now));
            return;
          }
          case "cancel":
          case "pause":
          case "resume":
          case "run": {
            // "/schedule run the tests every hour" is a request, not a job: it goes to the model.
            const job = lookup(arg, sub === "cancel");
            if (!job) break;
            if (sub === "cancel") cancelJob(job, now);
            else if (sub === "pause") pauseJob(job, now);
            else if (sub === "resume") resumeJob(job, now);
            else await fireNow(job, makeEnv(), localDelivery(ctx));
            refreshStatus(ctx);
            ctx.ui.notify(`${sub} ${job.id} "${job.name}": done`, "info");
            return;
          }
        }
        delegate(ctx, text);
      } catch (error) {
        ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
      }
    },
  });
}
