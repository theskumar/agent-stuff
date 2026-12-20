/**
 * Runner integration tests against a fake pi-web and a throwaway store.
 * Run: node --test extensions/schedule/runner.test.ts
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, test } from "node:test";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-schedule-test-"));
process.env.PI_SCHEDULE_DIR = dir;
process.env.PI_WEB_ENV_FILE = "/dev/null";
process.env.PI_WEB_PASSWORD = undefined;
// Pi Pocket's data folder: only config.json's owner token is read.
const pocketDir = path.join(dir, "pocket");
fs.mkdirSync(pocketDir, { recursive: true });
fs.writeFileSync(path.join(pocketDir, "config.json"), JSON.stringify({ ownerToken: "owner-tok" }));
process.env.PI_POCKET_DIR = pocketDir;

const core = await import("./core.ts");
const jobs = await import("./jobs.ts");
const runner = await import("./runner.ts");

interface Call {
  method: string;
  url: string;
  body: any;
  headers: http.IncomingHttpHeaders;
}

const fake = {
  calls: [] as Call[],
  running: new Set<string>(),
  missing: new Set<string>(),
  seq: 0,
  /** Status the fake Pi Pocket answers its deliver route with. */
  pocketStatus: 200,
};

const server = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (chunk) => (raw += chunk));
  req.on("end", () => {
    const body = raw ? JSON.parse(raw) : undefined;
    fake.calls.push({ method: req.method ?? "", url: req.url ?? "", body, headers: req.headers });
    const send = (status: number, data: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(data));
    };
    if (req.url === "/slow") return void setTimeout(() => send(200, {}), 500);
    if (req.url === "/api/x/watch/deliver")
      return fake.pocketStatus === 200
        ? send(200, { sent: true })
        : send(fake.pocketStatus, { error: "No such conversation." });
    if (req.url === "/api/agent/running")
      return send(200, { runningSessionIds: [...fake.running] });
    if (req.url === "/api/agent/new")
      return send(200, { success: true, sessionId: `new-${++fake.seq}` });
    const id = decodeURIComponent((req.url ?? "").replace("/api/agent/", ""));
    if (fake.missing.has(id)) return send(404, { error: "Session not found" });
    return send(200, { success: true, data: null });
  });
});

before(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  process.env.PI_SCHEDULE_PIWEB_URL = `http://127.0.0.1:${port}`;
  process.env.PI_SCHEDULE_POCKET_URL = `http://127.0.0.1:${port}`;
  core.writeJsonAtomic(core.PATHS.config, { notify: [], headlessFallback: false });
});

after(() => {
  server.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => {
  fake.calls = [];
  fake.running.clear();
  fake.missing.clear();
  fake.pocketStatus = 200;
  for (const job of core.listJobs()) core.deleteJob(job.id);
  fs.rmSync(core.PATHS.presence, { recursive: true, force: true });
});

const MIN = 60_000;
const T0 = new Date(2026, 10, 24, 10, 0, 0).getTime();

function ctx(now: number, extra: Partial<import("./jobs.ts").BuildContext> = {}) {
  return {
    now,
    cwd: dir,
    canTargetSession: true,
    sessionId: "conv-1",
    sessionFile: path.join(dir, "conv-1.jsonl"),
    origin: { via: "tool" as const },
    ...extra,
  };
}

function add(input: import("./jobs.ts").JobInput, now = T0, extra = {}) {
  const job = jobs.buildJob(input, ctx(now, extra));
  jobs.saveNewJob(job);
  return job;
}

function env(now: number) {
  return { ...runner.makeEnv(() => {}, now) };
}

test("defaults: one-shot prompt targets the conversation, recurring starts new sessions", () => {
  const once = add({ prompt: "check tests", in: "45m" });
  assert.equal(once.target.type, "session");
  assert.equal(once.target.sessionId, "conv-1");
  assert.equal(once.until, undefined);
  const every = add({ prompt: "poll", every: "1h" });
  assert.equal(every.target.type, "new");
  const loop = add({ prompt: "babysit", every: "10m", target: "session" });
  assert.equal(
    loop.until,
    T0 + core.SESSION_RECURRING_TTL_MS,
    "conversation loops expire in 7 days",
  );
  const remind = add({ prompt: "push branch", at: "15:00", kind: "remind" });
  assert.equal(remind.kind, "remind");
});

test("hosts without conversation delivery fall back to new sessions; explicit session errors", () => {
  const job = add({ prompt: "x", in: "5m" }, T0, { canTargetSession: false });
  assert.equal(job.target.type, "new");
  assert.throws(
    () =>
      jobs.buildJob(
        { prompt: "x", in: "5m", target: "session" },
        ctx(T0, { canTargetSession: false }),
      ),
    /cannot post into the current conversation/,
  );
});

test("validation errors read well", () => {
  const bad = (input: import("./jobs.ts").JobInput, re: RegExp) =>
    assert.throws(() => jobs.buildJob(input, ctx(T0)), re);
  bad({ prompt: "x" }, /one timing field/);
  bad({ prompt: "x", in: "5m", every: "1h" }, /exactly one/);
  bad({ prompt: "x", every: "30s" }, /shortest interval/);
  bad({ prompt: "x", cron: "61 * * * *" }, /./);
  bad({ prompt: "", in: "5m" }, /prompt is required/);
  bad({ prompt: "x", in: "5m", model: "sonnet" }, /provider\/id/);
  bad({ prompt: "x", in: "5m", cwd: "/no/such/dir" }, /cwd does not exist/);
  bad({ prompt: "x", at: "2020-01-01 10:00" }, /in the past/);
});

test("new-session job: names the session, sends the prompt, records the run", async () => {
  const job = add({
    prompt: "summarize PRs",
    every: "1h",
    name: "PR digest",
    model: "p/m",
    thinking: "low",
  });
  assert.equal(
    await runner.processJob(job, env(T0 + 30 * MIN)),
    false,
    "not due before the first slot",
  );
  assert.equal(await runner.processJob(job, env(T0 + 61 * MIN)), true);
  const [running, created, named, prompted] = fake.calls;
  assert.equal(running.url, "/api/agent/running");
  assert.deepEqual(created.body, {
    cwd: dir,
    type: "ensure_session",
    provider: "p",
    modelId: "m",
    thinkingLevel: "low",
  });
  assert.deepEqual(named.body, { type: "set_session_name", name: "⏰ PR digest" });
  assert.equal(prompted.body.type, "prompt");
  assert.equal(prompted.body.streamingBehavior, "followUp");
  assert.match(prompted.body.message, /^\[scheduled · job [a-z0-9]{6} "PR digest"/);
  assert.match(prompted.body.message, /summarize PRs/);
  const state = core.readState(job.id);
  assert.equal(state.runs, 1);
  assert.equal(state.lastSessionId, `new-${fake.seq}`);
  // The same slot never fires twice.
  fake.calls = [];
  assert.equal(await runner.processJob(job, env(T0 + 62 * MIN)), false);
  assert.equal(fake.calls.filter((c) => c.url === "/api/agent/new").length, 0);
});

test("missed slots collapse into one late run that says how late it is", async () => {
  const job = add({ prompt: "hourly", every: "1h" });
  assert.equal(await runner.processJob(job, env(T0 + 10 * 60 * MIN + 5 * MIN)), true);
  const prompt = fake.calls.find((c) => c.body?.type === "prompt");
  assert.match(prompt?.body.message, /Running 5m late/);
  assert.equal(core.readState(job.id).lastSlot, T0 + 10 * 60 * MIN);
  fake.calls = [];
  assert.equal(await runner.processJob(job, env(T0 + 10 * 60 * MIN + 30 * MIN)), false);
});

test("previous run still going: the slot is skipped, not queued", async () => {
  const job = add({ prompt: "poll", every: "10m" });
  await runner.processJob(job, env(T0 + 10 * MIN));
  fake.running.add(core.readState(job.id).lastSessionId ?? "");
  fake.calls = [];
  assert.equal(await runner.processJob(job, env(T0 + 20 * MIN)), false);
  const state = core.readState(job.id);
  assert.equal(state.skips, 1);
  assert.match(state.lastStatus ?? "", /skipped/);
  assert.equal(fake.calls.filter((c) => c.url === "/api/agent/new").length, 0);
});

test("conversation job waits while the session is busy, then posts once", async () => {
  const job = add({ prompt: "check deploy", in: "30m" });
  fake.running.add("conv-1");
  assert.equal(await runner.processJob(job, env(T0 + 31 * MIN)), false);
  assert.equal(core.readState(job.id).lastStatus, "waiting: session busy");
  fake.running.clear();
  assert.equal(await runner.processJob(job, env(T0 + 33 * MIN)), true);
  const post = fake.calls.find((c) => c.url === "/api/agent/conv-1");
  assert.equal(post?.body.streamingBehavior, "followUp");
  assert.equal(core.readJob(job.id)?.status, "done", "one-shot finishes after firing");
});

test("a live terminal session owns its conversation jobs", async () => {
  const job = add({ prompt: "check", in: "5m" });
  core.writePresence({ sessionId: "conv-1", pid: process.pid, cwd: dir, ts: T0 + 5 * MIN });
  assert.equal(await runner.processJob(job, env(T0 + 6 * MIN)), false);
  assert.equal(fake.calls.length, 0);
  // Terminal delivery: waits for idle, then sends once.
  const sent: string[] = [];
  let idle = false;
  const local = { sessionId: "conv-1", isIdle: () => idle, send: (m: string) => sent.push(m) };
  assert.equal(await runner.processLocal(job, local, env(T0 + 6 * MIN)), false);
  idle = true;
  assert.equal(await runner.processLocal(job, local, env(T0 + 6 * MIN)), true);
  assert.equal(await runner.processLocal(job, local, env(T0 + 7 * MIN)), false);
  assert.equal(sent.length, 1);
  assert.match(sent[0], /check/);
  assert.equal(core.readRuns(job.id).at(-2)?.via, "tui");
});

test("a deleted conversation finishes the job", async () => {
  const job = add({ prompt: "x", every: "10m", target: "session" });
  fake.missing.add("conv-1");
  await runner.processJob(job, env(T0 + 10 * MIN));
  assert.equal(core.readJob(job.id)?.status, "done");
  assert.match(core.readJob(job.id)?.doneReason ?? "", /no longer exists/);
});

test("checks gate firing: success, failure and changed with a baseline", async () => {
  const ok = add({ prompt: "x", every: "10m", check: "true" });
  const fail = add({ prompt: "x", every: "10m", check: "exit 3", checkWhen: "failure" });
  const quiet = add({ prompt: "x", every: "10m", check: "false" });
  assert.equal(await runner.processJob(ok, env(T0 + 10 * MIN)), true);
  assert.equal(await runner.processJob(fail, env(T0 + 10 * MIN)), true);
  assert.equal(await runner.processJob(quiet, env(T0 + 10 * MIN)), false);
  assert.equal(core.readState(quiet.id).lastStatus, "check: no trigger");
  assert.equal(await runner.processJob(quiet, env(T0 + 11 * MIN)), false, "slot consumed");

  const file = path.join(dir, "value.txt");
  fs.writeFileSync(file, "a");
  const changed = add({ prompt: "x", every: "10m", check: `cat ${file}`, checkWhen: "changed" });
  assert.equal(
    await runner.processJob(changed, env(T0 + 10 * MIN)),
    false,
    "first run is the baseline",
  );
  assert.equal(await runner.processJob(changed, env(T0 + 20 * MIN)), false, "unchanged");
  fs.writeFileSync(file, "b");
  fake.calls = [];
  assert.equal(await runner.processJob(changed, env(T0 + 30 * MIN)), true, "changed fires");
  const prompt = fake.calls.find((c) => c.body?.type === "prompt");
  assert.match(prompt?.body.message, /Output of the trigger check/);
  assert.match(prompt?.body.message, /\nb\n/);
});

test("max_runs and until end recurring jobs", async () => {
  const capped = add({ prompt: "x", every: "10m", maxRuns: 2 });
  await runner.processJob(capped, env(T0 + 10 * MIN));
  assert.equal(core.readJob(capped.id)?.status, "active");
  await runner.processJob(core.readJob(capped.id)!, env(T0 + 20 * MIN));
  assert.equal(core.readJob(capped.id)?.status, "done");
  const bounded = add({ prompt: "x", every: "10m", until: "10:25" });
  await runner.processJob(bounded, env(T0 + 20 * MIN));
  assert.equal(core.readJob(bounded.id)?.status, "done", "no slot left before until");
});

test("reminders never touch pi-web and record channel failures", async () => {
  const job = add({ prompt: "stand up", in: "1m", kind: "remind" });
  core.writeJsonAtomic(core.PATHS.config, { notify: ["nope"], headlessFallback: false });
  try {
    assert.equal(await runner.processJob(job, env(T0 + 2 * MIN)), true);
  } finally {
    core.writeJsonAtomic(core.PATHS.config, { notify: [], headlessFallback: false });
  }
  assert.equal(fake.calls.length, 0);
  assert.match(core.readState(job.id).lastStatus ?? "", /failed/);
});

test("pause skips missed slots; resume restarts the clock; a paused one-shot fires on resume", async () => {
  const job = add({ prompt: "x", every: "10m" });
  const paused = jobs.pauseJob(job, T0 + 5 * MIN);
  assert.equal(await runner.processJob(paused, env(T0 + 40 * MIN)), false);
  const resumed = jobs.resumeJob(paused, T0 + 40 * MIN);
  assert.equal(await runner.processJob(resumed, env(T0 + 41 * MIN)), false, "missed slots skipped");
  const once = add({ prompt: "y", in: "10m" });
  const p2 = jobs.pauseJob(once, T0 + MIN);
  const r2 = jobs.resumeJob(p2, T0 + 30 * MIN);
  assert.equal(await runner.processJob(r2, env(T0 + 30 * MIN)), true);
});

test("concurrent runners deliver a slot once", async () => {
  const job = add({ prompt: "x", in: "5m", target: "new" });
  const results = await Promise.all([
    runner.processJob(job, env(T0 + 6 * MIN)),
    runner.processJob(job, env(T0 + 6 * MIN)),
    runner.processJob(job, env(T0 + 6 * MIN)),
  ]);
  assert.equal(results.filter(Boolean).length, 1);
  assert.equal(fake.calls.filter((c) => c.url === "/api/agent/new").length, 1);
});

test("unreachable pi-web without fallback records a failure", async () => {
  const job = add({ prompt: "x", in: "5m", target: "new" });
  const e = env(T0 + 6 * MIN);
  e.pw = { url: "http://127.0.0.1:9" };
  assert.equal(await runner.processJob(job, e), true);
  assert.match(core.readState(job.id).lastStatus ?? "", /failed/);
});

test("update with new timing restarts the clock and revives a finished job", async () => {
  const job = add({ prompt: "x", in: "5m", target: "new" });
  await runner.processJob(job, env(T0 + 6 * MIN));
  const finished = core.readJob(job.id)!;
  assert.equal(finished.status, "done");
  const revived = jobs.applyUpdate(finished, { in: "10m" }, ctx(T0 + 7 * MIN));
  assert.equal(revived.status, "active");
  jobs.saveUpdatedJob(revived);
  assert.equal(await runner.processJob(revived, env(T0 + 18 * MIN)), true);
});

test("resolveJob accepts unique prefixes and rejects path tricks", () => {
  const job = add({ prompt: "x", in: "5m" });
  assert.equal(core.resolveJob(job.id.slice(0, 3))?.id, job.id);
  assert.equal(core.resolveJob("../jobs"), undefined);
  assert.equal(core.resolveJob("__proto__"), undefined);
});

test("composeMessage marks the run and invites recurring jobs to cancel themselves", () => {
  const job = add({ prompt: "do it", every: "1h" });
  const msg = jobs.composeMessage(job, T0 + 60 * MIN, T0 + 60 * MIN);
  assert.match(msg, jobs.SCHEDULED_RE);
  assert.match(msg, new RegExp(`id "${job.id}"`));
  assert.doesNotMatch(msg, /late/);
});

test("a pi-web timeout is 'outcome unknown', never 'unreachable'", async () => {
  const { api } = await import("./piweb.ts");
  const pw = { url: process.env.PI_SCHEDULE_PIWEB_URL ?? "" };
  const slow = await api(pw, "POST", "/slow", {}, 100);
  assert.equal(slow.timedOut, true);
  assert.equal(slow.unreachable, undefined);
  const down = await api({ url: "http://127.0.0.1:9" }, "GET", "/", undefined, 1000);
  assert.equal(down.unreachable, true);
});

test("a one-shot whose check does not trigger is finished, not left active", async () => {
  const job = add({ prompt: "x", in: "5m", target: "new", check: "false" });
  assert.equal(await runner.processJob(job, env(T0 + 6 * MIN)), false);
  assert.equal(core.readJob(job.id)?.status, "done");
  assert.equal(core.readJob(job.id)?.doneReason, "check did not trigger");
});

test("check errors retry on later ticks before the slot is dropped", async () => {
  const job = add({ prompt: "x", every: "10m", check: "sleep 2" });
  const slow = { ...job, check: { command: "sleep 2", when: "success" as const, timeoutSec: 0.1 } };
  core.writeJob(slow);
  for (let i = 1; i <= 2; i++) {
    assert.equal(await runner.processJob(slow, env(T0 + 10 * MIN + i)), false);
    assert.equal(core.readState(job.id).checkErrors, i);
    assert.equal(core.readState(job.id).lastSlot, undefined, "slot still due");
  }
  assert.equal(await runner.processJob(slow, env(T0 + 10 * MIN + 3)), false);
  assert.equal(core.readState(job.id).lastSlot, T0 + 10 * MIN, "third error drops the slot");
});

test("a cancel while the check runs wins: nothing fires, no state is left", async () => {
  const job = add({ prompt: "x", in: "5m", target: "new", check: "sleep 0.3" });
  const pending = runner.processJob(job, env(T0 + 6 * MIN));
  await new Promise((resolve) => setTimeout(resolve, 100));
  jobs.cancelJob(job, T0 + 6 * MIN);
  assert.equal(await pending, false);
  assert.equal(fake.calls.filter((c) => c.url === "/api/agent/new").length, 0);
  assert.equal(fs.existsSync(path.join(core.PATHS.state, `${job.id}.json`)), false);
});

test("a stale active one-shot (finish lost to an edit) is settled on the next tick", async () => {
  const job = add({ prompt: "x", in: "5m", target: "new" });
  core.writeState(job.id, { runs: 1, skips: 0, lastSlot: T0 + 5 * MIN, lastStatus: "fired" });
  assert.equal(await runner.processJob(job, env(T0 + 6 * MIN)), false);
  assert.equal(core.readJob(job.id)?.status, "done");
});

test("run now is manual: logged, but the one-shot and max_runs are untouched", async () => {
  const once = add({ prompt: "x", in: "1h", target: "new" });
  await runner.fireNow(once, env(T0 + MIN));
  assert.equal(core.readJob(once.id)?.status, "active");
  assert.equal(core.readState(once.id).runs, 0);
  assert.match(core.readState(once.id).lastStatus ?? "", /manual/);
  const conv = add({ prompt: "y", in: "1h" });
  core.writePresence({ sessionId: "conv-1", pid: process.pid, cwd: dir, ts: T0 + MIN });
  await assert.rejects(runner.fireNow(conv, env(T0 + MIN)), /open in a terminal/);
});

test("a live headless run blocks the next slot", async () => {
  const job = add({ prompt: "x", every: "10m" });
  core.writeState(job.id, { runs: 0, skips: 0, headlessPid: process.pid });
  assert.equal(await runner.processJob(job, env(T0 + 10 * MIN)), false);
  assert.match(core.readState(job.id).lastStatus ?? "", /skipped/);
});

test("findJob matches names and reports ambiguity", () => {
  add({ prompt: "x", every: "10m", name: "Deploy check" });
  add({ prompt: "y", every: "10m", name: "PR digest" });
  add({ prompt: "z", every: "10m", name: "PR review nudge" });
  assert.equal(jobs.findJob("the deploy check").name, "Deploy check");
  assert.throws(() => jobs.findJob("PR"), /matches 2 jobs/);
  assert.throws(() => jobs.findJob("nothing like it"), /No job matches/);
});

test("recurring checks expire in 14 days by default; until overrides", () => {
  const poll = add({ prompt: "x", every: "10m", check: "true" });
  assert.equal(poll.until, T0 + core.CHECK_RECURRING_TTL_MS);
  const forever = add({ prompt: "x", every: "10m" });
  assert.equal(forever.until, undefined);
});

test("extending until revives a finished recurring job; a new check drops the baseline", () => {
  const job = add({ prompt: "x", every: "10m", check: "echo a", checkWhen: "changed" });
  core.writeState(job.id, { runs: 0, skips: 0, lastCheckHash: "abc" });
  const finished = { ...job, status: "done" as const, doneAt: T0, doneReason: "until reached" };
  core.writeJob(finished);
  const revived = jobs.applyUpdate(finished, { until: "in 3d", check: "echo b" }, ctx(T0 + MIN));
  assert.equal(revived.status, "active");
  jobs.saveUpdatedJob(revived, finished);
  assert.equal(core.readState(job.id).lastCheckHash, undefined);
});

test("primeCheck reports what the check sees and sets the changed baseline", async () => {
  const job = add({ prompt: "x", every: "10m", check: "echo OPEN", checkWhen: "changed" });
  const line = await runner.primeCheck(job);
  assert.match(line, /baseline saved/);
  assert.match(line, /OPEN/);
  assert.ok(core.readState(job.id).lastCheckHash);
  const gated = add({ prompt: "x", every: "10m", check: "exit 1" });
  assert.match(await runner.primeCheck(gated), /exit 1, would not fire now/);
});

const POCKET = { conversationId: 73218, by: "user-1", key: "watch-wabc12", via: "watch" };

test("pocket target: built from BuildContext.pocket; needs a conversation id", () => {
  const job = add({ prompt: "x", every: "2m", target: "pocket", check: "true" }, T0, {
    pocket: POCKET,
  });
  assert.equal(job.target.type, "pocket");
  assert.equal(job.target.conversationId, 73218);
  assert.equal(job.target.by, "user-1");
  assert.equal(job.target.key, "watch-wabc12");
  assert.equal(job.target.via, "watch");
  assert.equal(job.target.sessionId, undefined);
  assert.equal(job.until, T0 + core.SESSION_RECURRING_TTL_MS, "conversation loops expire");
  assert.match(jobs.jobLine(job, core.readState(job.id), T0), /Pi Pocket conversation 73218/);
  assert.throws(
    () => jobs.buildJob({ prompt: "x", every: "2m", target: "pocket" }, ctx(T0)),
    /conversation id/,
  );
});

test("pocket target: a fire posts the check output to the watch drop-in with the owner token", async () => {
  const job = add(
    { prompt: "summarise, then ack", every: "2m", target: "pocket", check: "echo new stuff" },
    T0,
    { pocket: POCKET },
  );
  fake.running.add("conv-1");
  assert.equal(await runner.processJob(job, env(T0 + 2 * MIN)), true);
  const post = fake.calls.find((c) => c.url === "/api/x/watch/deliver");
  assert.ok(post);
  assert.equal(post.method, "POST");
  assert.equal(post.headers.authorization, "Bearer owner-tok");
  assert.equal(post.headers["x-pocket"], "1");
  assert.deepEqual(post.body, {
    conversationId: 73218,
    by: "user-1",
    key: `watch-wabc12-${T0 + 2 * MIN}`,
    via: "watch",
    instructions: "summarise, then ack",
    payload: "new stuff",
    jobId: job.id,
  });
  assert.ok(
    !fake.calls.some((c) => c.url === "/api/agent/running" || c.url.startsWith("/api/agent/")),
    "pocket jobs never touch pi-web",
  );
  const state = core.readState(job.id);
  assert.equal(state.lastStatus, "fired");
  assert.equal(state.runs, 1);
  assert.equal(core.readRuns(job.id).at(-1)?.via, "pocket");
});

test("pocket target: failures are recorded; a gone conversation finishes the job", async () => {
  const job = add({ prompt: "x", every: "2m", target: "pocket", check: "echo a" }, T0, {
    pocket: POCKET,
  });
  fake.pocketStatus = 409;
  await runner.processJob(job, env(T0 + 2 * MIN));
  assert.match(core.readState(job.id).lastStatus ?? "", /^failed \(Pi Pocket: /);
  assert.equal(core.readJob(job.id)?.status, "active", "409 is worth a later try");
  fake.pocketStatus = 404;
  await runner.processJob(job, env(T0 + 4 * MIN));
  assert.match(core.readState(job.id).lastError ?? "", /watch drop-in on/);
  fake.pocketStatus = 410;
  await runner.processJob(job, env(T0 + 6 * MIN));
  assert.equal(core.readJob(job.id)?.status, "done");
  assert.match(core.readJob(job.id)?.doneReason ?? "", /no longer exists/);
});

test("pocket target: no owner token means no request, just a recorded failure", async () => {
  const job = add({ prompt: "x", every: "2m", target: "pocket", check: "echo a" }, T0, {
    pocket: POCKET,
  });
  fs.writeFileSync(path.join(pocketDir, "config.json"), "{}");
  try {
    await runner.processJob(job, env(T0 + 2 * MIN));
  } finally {
    fs.writeFileSync(
      path.join(pocketDir, "config.json"),
      JSON.stringify({ ownerToken: "owner-tok" }),
    );
  }
  assert.equal(fake.calls.filter((c) => c.url === "/api/x/watch/deliver").length, 0);
  assert.match(core.readState(job.id).lastError ?? "", /no owner token/);
});
