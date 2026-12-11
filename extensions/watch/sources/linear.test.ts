import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { PollContext, WatchEvent } from "../types.ts";
import { linear } from "./linear.ts";

const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures/linear");
const fixture = (name: string) => fs.readFileSync(path.join(DIR, name), "utf8");

/** Fake ctx.run: routes linear-pp-cli calls to fixtures by subcommand; records the calls. */
function fakeCtx(files: Record<string, string>, since = Date.parse("2026-03-01T00:00:00Z")) {
  const calls: string[][] = [];
  const ctx: PollContext = {
    since,
    log: () => {},
    run: async (cmd, args) => {
      assert.match(cmd, /linear-pp-cli$/);
      calls.push(args);
      if (args[0] === "me") return fixture("me.json");
      if (args[0] === "comments") return fixture(files.comments);
      if (args[0] === "projects") return fixture(files.project);
      if (args[0] === "issues" && args[1] === "list") {
        assert.ok(args.includes("--data-source") && args.includes("live"));
        return fixture(files.list);
      }
      if (args[0] === "issues") return fixture(files.issue);
      throw new Error(`unexpected call ${args.join(" ")}`);
    },
  };
  return { ctx, calls };
}

const ids = (events: WatchEvent[]) => events.map((e) => e.id).sort();

test("match: issue URLs, bare keys, linear: shorthand, project URLs", () => {
  const url = linear.match("https://linear.app/acme/issue/ACME-12/fix-login-redirect");
  assert.equal(url?.key, "ACME-12");
  assert.equal(url?.kind, "issue");
  assert.equal(url?.ws, "acme");
  assert.equal(linear.match("https://linear.app/acme/issue/ACME-12")?.key, "ACME-12");
  assert.equal(linear.match("ACME-12")?.key, "ACME-12");
  assert.equal(linear.match("2XY-9")?.key, "2XY-9");
  assert.equal(linear.match("linear:acme-12")?.key, "ACME-12");
  assert.equal(linear.match("linear:issue:ACME-12")?.key, "ACME-12");
  const proj = linear.match(
    "https://linear.app/acme/project/checkout-revamp-a1b2c3d4e5f6/overview",
  );
  assert.equal(proj?.key, "project:a1b2c3d4e5f6");
  assert.equal(proj?.kind, "project");
  assert.equal(proj?.label, "Linear project checkout revamp");
  assert.equal(linear.match("linear:project:a1b2c3d4e5f6")?.key, "project:a1b2c3d4e5f6");
});

test("match: rejects what isn't a Linear issue or project", () => {
  for (const input of [
    "acme-12", // lower-case bare keys are too loose
    "2026-03", // a date, not a key
    "ACME-12 please",
    "https://github.com/acme/app/pull/12",
    "https://linear.app/acme/team/ACME/active",
    "https://linear.app/acme/project/no-slug-id",
    "/tmp/ACME-12",
  ]) {
    assert.equal(linear.match(input), null, input);
  }
});

test("issue: first poll is a baseline: only comments after the watch start", async () => {
  const ref = linear.match("ACME-12");
  assert.ok(ref);
  const { ctx } = fakeCtx({ issue: "issue-1.json", comments: "comments-1.json" });
  const r = await linear.poll(ref, undefined, ctx);
  assert.deepEqual(ids(r.events), ["comment:c1111111-new"]);
  const [c] = r.events;
  assert.equal(c.kind, "comment");
  assert.equal(c.actor, "Jordan Lee");
  assert.equal(c.self, false);
  assert.equal(c.bot, false);
  assert.equal(c.text, "I can reproduce it on staging.");
  assert.equal(r.label, "Linear ACME-12: Fix login redirect [In Progress]");
  assert.equal(r.ended, undefined);
  assert.equal((r.state as { me: string }).me, "user-alex");
});

test("issue: second poll reports new comments and field changes, marks self and bots", async () => {
  const ref = linear.match("ACME-12");
  assert.ok(ref);
  const first = await linear.poll(
    ref,
    undefined,
    fakeCtx({ issue: "issue-1.json", comments: "comments-1.json" }).ctx,
  );
  const { ctx, calls } = fakeCtx({ issue: "issue-2.json", comments: "comments-2.json" });
  const r = await linear.poll(ref, first.state, ctx);
  assert.ok(!calls.some((a) => a[0] === "me"), "me is cached in state");
  const by = new Map(r.events.map((e) => [e.id, e]));
  const at = "@2026-03-02T09:30:00.000Z";
  assert.equal(by.get(`state:In Review${at}`)?.text, "Status: In Progress → In Review");
  assert.equal(by.get(`state:In Review${at}`)?.kind, "state");
  assert.equal(by.get(`assignee:user-jordan${at}`)?.text, "Assignee: Alex Rivera → Jordan Lee");
  assert.equal(by.get(`priority:1${at}`)?.text, "Priority: Medium → Urgent");
  assert.equal(by.get(`due:2026-03-10${at}`)?.text, "Due date: none → 2026-03-10");
  assert.equal(by.get(`title${at}`)?.text, "Title: Fix login redirect → Fix login redirect loop");
  assert.equal(by.get(`labels:Backend${at}`)?.text, "Labels: +Backend −Bug");
  for (const e of r.events.filter((e) => e.kind !== "comment")) {
    assert.equal(e.ts, Date.parse("2026-03-02T09:30:00.000Z"));
    assert.equal(e.kind === "state" || e.kind === "change", true);
  }
  assert.equal(by.get("comment:c2222222-self")?.self, true);
  assert.equal(by.get("comment:c3333333-bot")?.bot, true);
  assert.equal(by.get("comment:c3333333-bot")?.actor, "integration");
  assert.equal(by.get("comment:c4444444-reply")?.text, "↳ reply: Thanks, reviewing now.");
  assert.equal(r.label, "Linear ACME-12: Fix login redirect loop [In Review]");
  assert.equal(r.ended, undefined, "Done or not, an issue never ends the watch");
});

test("issue: an unchanged issue yields only already-seen comments", async () => {
  const ref = linear.match("ACME-12");
  assert.ok(ref);
  const files = { issue: "issue-1.json", comments: "comments-1.json" };
  const first = await linear.poll(ref, undefined, fakeCtx(files).ctx);
  const again = await linear.poll(ref, first.state, fakeCtx(files).ctx);
  assert.deepEqual(
    again.events.filter((e) => e.kind !== "comment"),
    [],
  );
});

test("project: first poll records a snapshot and emits nothing", async () => {
  const ref = linear.match("https://linear.app/acme/project/checkout-revamp-a1b2c3d4e5f6");
  assert.ok(ref);
  const { ctx, calls } = fakeCtx({ project: "project.json", list: "project-issues-1.json" });
  const r = await linear.poll(ref, undefined, ctx);
  assert.deepEqual(r.events, []);
  assert.equal(r.label, "Linear project Checkout revamp [started]");
  const listCall = calls.find((a) => a[1] === "list");
  assert.ok(listCall?.includes("proj-uuid-1"), "lists by the project's UUID");
  const state = r.state as { id: string; issues: Record<string, [string, string]> };
  assert.equal(state.id, "proj-uuid-1");
  assert.deepEqual(state.issues["ACME-13"], ["Todo", ""]);
});

test("project: second poll reports new issues, status and assignee moves, target date", async () => {
  const ref = linear.match("linear:project:a1b2c3d4e5f6");
  assert.ok(ref);
  const first = await linear.poll(
    ref,
    undefined,
    fakeCtx({ project: "project.json", list: "project-issues-1.json" }).ctx,
  );
  const r = await linear.poll(
    ref,
    first.state,
    fakeCtx({ project: "project-2.json", list: "project-issues-2.json" }).ctx,
  );
  const by = new Map(r.events.map((e) => [e.id, e]));
  assert.deepEqual(ids(r.events), [
    "ACME-12:In Review|Alex Rivera@2026-03-02T09:30:00.000Z",
    "ACME-13:Todo|Jordan Lee@2026-03-02T10:00:00.000Z",
    "new:ACME-20",
    "project-target:2026-04-15@2026-03-02T12:00:00.000Z",
  ]);
  const moved = by.get("ACME-12:In Review|Alex Rivera@2026-03-02T09:30:00.000Z");
  assert.equal(moved?.kind, "state");
  assert.equal(
    moved?.text,
    "ACME-12 Fix login redirect: In Progress → In Review (assignee: Alex Rivera)",
  );
  assert.equal(
    moved?.url,
    "https://linear.app/acme/issue/ACME-12",
    "workspace taken from the project URL",
  );
  const assigned = by.get("ACME-13:Todo|Jordan Lee@2026-03-02T10:00:00.000Z");
  assert.equal(assigned?.kind, "change");
  assert.equal(assigned?.text, "ACME-13 Cart totals: assignee: none → Jordan Lee (Todo)");
  assert.equal(
    by.get("new:ACME-20")?.text,
    "New in project: ACME-20 Apple Pay support (Backlog, assignee: none)",
  );
  assert.equal(
    by.get("project-target:2026-04-15@2026-03-02T12:00:00.000Z")?.text,
    "Project target date: 2026-03-31 → 2026-04-15",
  );
});

test("project: at the list limit, appearing issues are not reported as new", async () => {
  const ref = linear.match("linear:project:a1b2c3d4e5f6");
  assert.ok(ref);
  const first = await linear.poll(
    ref,
    undefined,
    fakeCtx({ project: "project.json", list: "project-issues-1.json" }).ctx,
  );
  const capped = { ...(first.state as object), full: false };
  const r = await linear.poll(
    ref,
    capped,
    fakeCtx({ project: "project.json", list: "project-issues-2.json" }).ctx,
  );
  assert.ok(!r.events.some((e) => e.id === "new:ACME-20"));
});
