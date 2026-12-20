/**
 * Core tests: polling, filtering, endings, formatting, and the CLI against a throwaway store.
 * Run: node --test extensions/watch/engine.test.ts
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "watch-test-"));
process.env.WATCH_HOME = path.join(TMP, "watch");
process.env.PI_SCHEDULE_DIR = path.join(TMP, "sched");

const { formatPending, newWatch, pollWatch } = await import("./engine.ts");
const { SOURCES } = await import("./sources/index.ts");
import type { PollResult, Ref, Source, WatchEvent } from "./types.ts";

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), "cli.ts");

/** A source that replays scripted poll results. */
function fake(name: string, script: Array<PollResult | Error>): Source {
  let i = 0;
  return {
    name,
    describe: "test",
    every: "1m",
    match: (input) =>
      input.startsWith(`${name}:`) ? { source: name, key: input, label: input, url: input } : null,
    poll: async () => {
      const next = script[Math.min(i++, script.length - 1)];
      if (next instanceof Error) throw next;
      return next;
    },
  };
}

const ev = (id: string, ts: number, extra: Partial<WatchEvent> = {}): WatchEvent => ({
  id,
  ts,
  kind: "message",
  actor: "Alex",
  text: `msg ${id}`,
  ...extra,
});

function ref(name: string): Ref {
  return { source: name, key: `${name}:x`, label: `${name} thing`, url: `${name}:x` };
}

const opts = { self: false, bots: false, untilReply: false, every: "1m" };

test("dedupes, drops self and bots, keeps order", async () => {
  const t0 = 1_000_000;
  SOURCES.push(
    fake("f1", [
      { events: [], state: 1 },
      {
        events: [
          ev("b", t0 + 20),
          ev("a", t0 + 10),
          ev("me", t0 + 30, { self: true }),
          ev("bot", t0 + 40, { bot: true }),
        ],
        state: 2,
      },
      { events: [ev("b", t0 + 20), ev("c", t0 + 50), ev("old", t0 - 5)], state: 3 },
    ]),
  );
  const w = newWatch([ref("f1")], opts, "t", t0);
  await pollWatch(w, t0);
  assert.equal(w.pending.length, 0);
  const second = await pollWatch(w, t0 + 100);
  assert.deepEqual(
    second.added.map((e) => e.id),
    ["a", "b"],
  );
  const third = await pollWatch(w, t0 + 200);
  assert.deepEqual(
    third.added.map((e) => e.id),
    ["c"],
  );
  assert.equal(w.pending.length, 3);
  assert.equal(w.targets[0].state, 3);
});

test("self and bots kept when asked", async () => {
  SOURCES.push(
    fake("f2", [{ events: [ev("me", 5, { self: true }), ev("bot", 6, { bot: true })], state: 1 }]),
  );
  const w = newWatch([ref("f2")], { ...opts, self: true, bots: true }, "t", 0);
  await pollWatch(w, 10);
  assert.equal(w.pending.length, 2);
});

test("until-reply ends on the first event from someone else", async () => {
  SOURCES.push(
    fake("f3", [
      { events: [], state: 0 },
      { events: [ev("me", 5, { self: true })], state: 1 },
      { events: [ev("r", 6)], state: 2 },
    ]),
  );
  const w = newWatch([ref("f3")], { ...opts, untilReply: true }, "t", 0);
  await pollWatch(w, 1);
  await pollWatch(w, 2);
  assert.equal(w.status, "active");
  await pollWatch(w, 3);
  assert.equal(w.status, "ended");
  assert.equal(w.ended, "reply received");
});

test("source ending and time limit end the watch", async () => {
  SOURCES.push(
    fake("f4", [{ events: [ev("m", 5, { kind: "merged" })], state: 1, ended: "merged" }]),
  );
  const w = newWatch([ref("f4")], opts, "t", 0);
  await pollWatch(w, 10);
  assert.equal(w.status, "ended");
  assert.match(w.ended ?? "", /merged/);
  assert.equal(w.pending.length, 1);

  const w2 = newWatch([ref("f4")], opts, "t", 0);
  w2.until = 50;
  await pollWatch(w2, 60);
  assert.equal(w2.status, "ended");
  assert.equal(w2.ended, "time limit reached");
});

test("repeated errors surface once as an event", async () => {
  SOURCES.push(fake("f5", [new Error("token expired")]));
  const w = newWatch([ref("f5")], opts, "t", 0);
  for (let i = 1; i <= 7; i++) await pollWatch(w, i);
  assert.equal(w.pending.length, 1);
  assert.equal(w.pending[0].kind, "error");
  assert.match(w.pending[0].text, /token expired/);
  assert.equal(w.targets[0].errors, 7);
});

test("formatPending wraps activity as untrusted and stays under the cap", () => {
  const w = newWatch([ref("f1")], opts, "Slack DM", 0);
  for (let i = 0; i < 60; i++)
    w.pending.push({ ...ev(String(i), i + 1, { text: "x".repeat(300) }), from: "f1" });
  const out = formatPending(w);
  assert.ok(out.length <= 3400, `length ${out.length}`);
  assert.match(out, /<<untrusted activity/);
  assert.match(out, /<<end untrusted activity>>/);
  assert.match(out, /older events not shown/);
  assert.match(out, new RegExp(`watch ack ${w.id}`));
});

// Tests must not inherit the pi session that runs them.
Reflect.deleteProperty(process.env, "PI_SESSION_ID");
Reflect.deleteProperty(process.env, "PI_SESSION_FILE");

function cli(...args: string[]) {
  return cliEnv({}, ...args);
}

function cliEnv(extra: Record<string, string>, ...args: string[]) {
  const env = { ...process.env, ...extra };
  const r = spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8", env });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}

test("CLI: add with a schedule job, poll, ack, rm", () => {
  const log = path.join(TMP, "a.log");
  fs.writeFileSync(log, "start\n");
  const added = cli("add", log, "--every", "1m", "--for", "2h", "--new", "--json");
  assert.equal(added.code, 0, added.out);
  const info = JSON.parse(added.out);
  assert.ok(info.jobId);
  const job = JSON.parse(
    fs.readFileSync(path.join(TMP, "sched", "jobs", `${info.jobId}.json`), "utf8"),
  );
  assert.equal(job.check.when, "success");
  assert.match(job.check.command, new RegExp(`poll ${info.id}$`));
  assert.equal(job.target.type, "new");
  assert.match(job.prompt, /never send, post, merge/);

  assert.equal(cli("poll", info.id).code, 1);
  fs.appendFileSync(log, "new line\n");
  const polled = cli("poll", info.id);
  assert.equal(polled.code, 0);
  assert.match(polled.out, /new line/);
  const again = cli("poll", info.id);
  assert.equal(again.code, 1, "an unacked batch backs off instead of re-firing every poll");
  assert.match(again.out, /1 pending, waiting for ack/);
  fs.appendFileSync(log, "second line\n");
  const more = cli("poll", info.id);
  assert.equal(more.code, 0, "new activity fires straight away");
  assert.match(more.out, /second line/);
  assert.equal(cli("poll", info.id).code, 1);
  assert.match(cli("ack", info.id).out, /2 acked/);
  assert.equal(cli("poll", info.id).code, 1);

  assert.equal(cli("rm", info.id).code, 0);
  assert.ok(!fs.existsSync(path.join(TMP, "sched", "jobs", `${info.jobId}.json`)), "job cancelled");
  assert.match(cli("list", "--all").out, /done/);
});

test("CLI: session target, and an ended watch cancels its job on ack", () => {
  const log = path.join(TMP, "b.log");
  fs.writeFileSync(log, "");
  const sessionFile = path.join(TMP, "s.jsonl");
  fs.writeFileSync(sessionFile, "");
  const added = cli(
    "add",
    log,
    "--until-reply",
    "--session",
    "sess-1",
    "--session-file",
    sessionFile,
    "--json",
  );
  assert.equal(added.code, 0, added.out);
  const info = JSON.parse(added.out);
  const jobFile = path.join(TMP, "sched", "jobs", `${info.jobId}.json`);
  assert.equal(JSON.parse(fs.readFileSync(jobFile, "utf8")).target.sessionId, "sess-1");
  fs.appendFileSync(log, "reply\n");
  const polled = cli("poll", info.id);
  assert.equal(polled.code, 0);
  assert.match(polled.out, /has ended \(reply received\)/);
  assert.ok(fs.existsSync(jobFile), "job survives until the agent acks");
  assert.match(cli("ack", info.id).out, /finished/);
  assert.ok(!fs.existsSync(jobFile));
});

test("CLI: no target is refused; the running pi session is the default", () => {
  const log = path.join(TMP, "c.log");
  fs.writeFileSync(log, "");
  const refused = cli("add", log);
  assert.notEqual(refused.code, 0);
  assert.match(refused.out, /say where activity goes/);
  assert.match(refused.out, /--pocket/, "points Pi Pocket callers at --pocket");
  assert.doesNotMatch(cli("list").out, /c\.log/, "no watch saved");

  const sessionFile = path.join(TMP, "env.jsonl");
  fs.writeFileSync(sessionFile, "");
  const added = cliEnv(
    { PI_SESSION_ID: "env-sess", PI_SESSION_FILE: sessionFile },
    "add",
    log,
    "--json",
  );
  assert.equal(added.code, 0, added.out);
  const info = JSON.parse(added.out);
  const job = JSON.parse(
    fs.readFileSync(path.join(TMP, "sched", "jobs", `${info.jobId}.json`), "utf8"),
  );
  assert.equal(job.target.type, "session");
  assert.equal(job.target.sessionId, "env-sess");
  cli("rm", info.id);
});

const readJob = (id: string) =>
  JSON.parse(fs.readFileSync(path.join(TMP, "sched", "jobs", `${id}.json`), "utf8"));

test("CLI: --pocket binds the watch to a Pi Pocket conversation", () => {
  const log = path.join(TMP, "p.log");
  fs.writeFileSync(log, "");
  const bad = cli("add", log, "--pocket", "abc");
  assert.notEqual(bad.code, 0);
  assert.match(bad.out, /--pocket needs a Pi Pocket conversation id/);

  const added = cli("add", log, "--pocket", "73218", "--pocket-by", "user-1", "--json");
  assert.equal(added.code, 0, added.out);
  const info = JSON.parse(added.out);
  assert.equal(info.deliversTo, "pocket:73218");
  const job = readJob(info.jobId);
  assert.equal(job.kind, "prompt");
  assert.deepEqual(
    { ...job.target, cwd: undefined },
    {
      type: "pocket",
      cwd: undefined,
      conversationId: 73218,
      by: "user-1",
      key: `watch-${info.id}`,
      via: "watch",
    },
  );
  assert.match(job.prompt, /ack it with the watch tool: action "ack", id/);
  assert.match(job.prompt, /never send, post, merge/);
  assert.match(cli("show", info.id).out, /→ pocket:73218/);
  cli("rm", info.id);
});

test("CLI: retarget moves a watch's job and re-sends pending activity to the new target", () => {
  const log = path.join(TMP, "r.log");
  fs.writeFileSync(log, "");
  const info = JSON.parse(cli("add", log, "--remind", "--json").out);
  const oldJob = readJob(info.jobId);
  assert.equal(oldJob.kind, "remind");
  fs.appendFileSync(log, "hello\n");
  assert.equal(cli("poll", info.id).code, 0);
  assert.equal(cli("poll", info.id).code, 1, "backing off");

  const moved = cli("retarget", info.id, "--pocket", "42");
  assert.equal(moved.code, 0, moved.out);
  assert.match(moved.out, /now delivers to pocket:42/);
  assert.match(moved.out, /1 pending go there/);
  const shown = JSON.parse(cli("show", info.id, "--json").out);
  assert.notEqual(shown.jobId, info.jobId);
  assert.ok(!fs.existsSync(path.join(TMP, "sched", "jobs", `${info.jobId}.json`)), "old job gone");
  const job = readJob(shown.jobId);
  assert.equal(job.target.type, "pocket");
  assert.equal(job.target.conversationId, 42);
  assert.equal(job.target.cwd, oldJob.target.cwd, "keeps the old job's cwd");
  assert.equal(job.check.command, oldJob.check.command);
  const polled = cli("poll", info.id);
  assert.equal(polled.code, 0, "the new target hears about pending activity at once");
  assert.match(polled.out, /hello/);
  assert.notEqual(cli("retarget", info.id).code, 0, "needs a target");
  cli("rm", info.id);
});

test("CLI: unknown input is rejected", () => {
  const r = cli("add", "not a thing");
  assert.notEqual(r.code, 0);
  assert.match(r.out, /No source understands/);
});
