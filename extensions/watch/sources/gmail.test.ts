import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { PollContext, Ref } from "../types.ts";
import {
  type ApiMessage,
  decodeWebId,
  gmail,
  isBot,
  threadIdFromWebId,
  trimBody,
} from "./gmail.ts";

process.env.WATCH_GOOGLE_EMAIL = "owner@example.com";

const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "gmail");
const raw = (name: string) => fs.readFileSync(path.join(DIR, name), "utf8");
const fixture = (name: string): any => JSON.parse(raw(name));

interface Call {
  args: string[];
  input?: string;
}

function fakeCtx(outputs: Array<string | object>, since = 0): PollContext & { calls: Call[] } {
  const calls: Call[] = [];
  return {
    since,
    calls,
    log: () => {},
    run: async (_cmd, args, opts) => {
      calls.push({ args, input: opts?.input });
      const next = outputs.shift();
      if (next === undefined) throw new Error("unexpected run");
      return typeof next === "string" ? next : JSON.stringify(next);
    },
  };
}

const THREAD = "1880132678427eea";
const threadRef = (): Ref => gmail.match(`gmail:thread:${THREAD}`) as Ref;
const searchRef = (): Ref => gmail.match("gmail:search:from:alex@example.com") as Ref;

test("match: shorthands and account prefix", () => {
  const t = threadRef();
  assert.equal(t.source, "gmail");
  assert.equal(t.key, `thread:${THREAD}`);
  assert.equal(t.threadId, THREAD);
  // No override: the default account is resolved at poll time, not baked into the ref.
  assert.equal(t.account, undefined);

  const s = searchRef();
  assert.equal(s.key, "search:from:alex@example.com");
  assert.equal(s.query, "from:alex@example.com");
  assert.equal(s.label, "Gmail search: from:alex@example.com");

  const o = gmail.match("gmail:other@example.com:search:subject:(launch plan) newer_than:2d");
  assert.equal(o?.account, "other@example.com");
  assert.equal(o?.query, "subject:(launch plan) newer_than:2d");
  assert.equal(
    gmail.match(`gmail:other@example.com:thread:${THREAD}`)?.key,
    `other@example.com:thread:${THREAD}`,
  );
});

test("match: Gmail web URLs", () => {
  const legacy = gmail.match(`https://mail.google.com/mail/u/0/#inbox/${THREAD}`);
  assert.equal(legacy?.threadId, THREAD);
  assert.equal(legacy?.account, undefined);
  assert.equal(
    gmail.match(`https://mail.google.com/mail/u/1/#label/Clients%2FWidgets/${THREAD}`)?.threadId,
    THREAD,
  );
  assert.equal(gmail.match(`https://mail.google.com/mail/?ui=2&th=${THREAD}`)?.threadId, THREAD);

  // New-style ids decode to thread-f:<decimal>; the API id is that decimal in hex.
  const fm = gmail.match(
    "https://mail.google.com/mail/u/0/#inbox/NHgvNZFVxQXXXjLLhnKfZCxSTfHmbxVLgtWwqszNtkL",
  );
  assert.equal(fm?.threadId, "1880132678427eea");
  assert.equal(
    gmail.match(
      "https://mail.google.com/mail/u/0/#starred/NHgvNZFVxQXXXjLLhnKfZCxSTfHmbxVLgtWwqszNtkg",
    )?.threadId,
    "1880132678427eeb",
  );

  const byEmail = gmail.match(`https://mail.google.com/mail/u/boss@example.com/#all/${THREAD}`);
  assert.equal(byEmail?.account, "boss@example.com");
  assert.equal(
    gmail.match(`https://mail.google.com/mail/u/0/?authuser=boss@example.com#all/${THREAD}`)
      ?.account,
    "boss@example.com",
  );

  const search = gmail.match(
    "https://mail.google.com/mail/u/0/#search/from%3Aalex%40example.com+is%3Aunread",
  );
  assert.equal(search?.mode, "search");
  assert.equal(search?.query, "from:alex@example.com is:unread");
});

test("match: unusable ids and other inputs give null", () => {
  for (const input of [
    // thread-a:… (sent mail / drafts) is not an API id.
    "https://mail.google.com/mail/u/0/?pli=1#inbox/VLzsBncZHPwWZgrpQCCJsZZTXskZWCssCzHGKHBHHkzQ",
    "https://mail.google.com/mail/u/0/#inbox",
    "https://mail.google.com/mail/u/0/#inbox/not-an-id",
    "https://calendar.google.com/calendar/event?eid=abc",
    "https://github.com/acme/widgets/pull/466",
    "gmail:thread:",
    "gmail:thread:zzz",
    "gmail:search:   ",
    "gmail:inbox",
  ]) {
    assert.equal(gmail.match(input), null, input);
  }
});

test("web id decoding", () => {
  assert.equal(
    decodeWebId("NHgvNZFVxQXXXjLLhnKfZCxSTfHmbxVLgtWwqszNtkL"),
    "thread-f:1765432109876543210",
  );
  assert.equal(
    decodeWebId("VLzsBncZHPwWZgrpQCCJsZZTXskZWCssCzHGKHBHHkzQ"),
    "thread-a:r1234567890123456789",
  );
  assert.equal(threadIdFromWebId("VLzsBncZHPwWZgrpQCCJsZZTXskZWCssCzHGKHBHHkzQ"), null);
  assert.equal(threadIdFromWebId("1880132678427EEA"), THREAD);
});

test("thread first poll: cursor is the watch start; events, self, bot, text", async () => {
  const since = 1780919000000;
  const ctx = fakeCtx([raw("thread.json")], since);
  const r = await gmail.poll(threadRef(), undefined, ctx);
  assert.match(ctx.calls[0].input ?? "", /"after":1780919000000/);
  assert.match(ctx.calls[0].input ?? "", /users\.threads\.get/);
  assert.doesNotMatch(
    ctx.calls[0].input ?? "",
    /messages\.(send|modify|trash|batchModify)|threads\.modify|drafts/,
  );
  assert.deepEqual(ctx.calls[0].args.slice(1, 4), ["exec", "--email", "owner@example.com"]);
  assert.equal(r.label, "Gmail: Agenda for Thursday");
  assert.deepEqual(r.state, { after: 1780922000000 });
  const [jordan, me, tool] = r.events;
  assert.equal(jordan.id, "1880132678427eea");
  assert.equal(jordan.kind, "email");
  assert.equal(jordan.ts, 1780920000000);
  assert.equal(jordan.actor, "Jordan Lee");
  assert.equal(jordan.self, false);
  assert.equal(jordan.bot, false);
  assert.equal(
    jordan.text,
    "Agenda for Thursday\nHi,\nCan we add the API changes to Thursday's agenda? It needs a decision this week.\nThanks,\nJordan",
  );
  assert.equal(jordan.url, `https://mail.google.com/mail/u/0/#all/${THREAD}`);
  assert.equal(me.self, true);
  assert.equal(me.text, "Re: Agenda for Thursday\nYes, added it.");
  assert.equal(tool.bot, true);
  assert.equal(tool.text, "Re: Agenda for Thursday\nYour Acme Tools trial ends soon");
});

test("thread second poll asks only for messages after the cursor", async () => {
  const first = await gmail.poll(threadRef(), undefined, fakeCtx([raw("thread.json")]));
  const later = fixture("thread.json");
  later.result.messages = [
    {
      ...later.result.messages[0],
      id: "18801500ee55ff66",
      internalDate: "1781070578000",
      body: "Thanks, see you Thursday.",
    },
  ];
  const ctx = fakeCtx([later]);
  const r = await gmail.poll(threadRef(), first.state, ctx);
  assert.match(ctx.calls[0].input ?? "", /"after":1780922000000/);
  assert.deepEqual(
    r.events.map((e) => e.id),
    ["18801500ee55ff66"],
  );
  assert.deepEqual(r.state, { after: 1781070578000 });

  const quiet = await gmail.poll(
    threadRef(),
    r.state,
    fakeCtx([{ ok: true, result: { subject: "x", messages: [] } }]),
  );
  assert.deepEqual(quiet.events, []);
  assert.deepEqual(quiet.state, { after: 1781070578000 });
});

test("search: bounded by after:<seconds>, capped, bots via Auto-Submitted, groups are people", async () => {
  const since = 1796990000123;
  const ctx = fakeCtx([raw("search.json")], since);
  const r = await gmail.poll(searchRef(), undefined, ctx);
  const input = ctx.calls[0].input ?? "";
  assert.match(input, /"q":"from:alex@example.com after:1796990000"/);
  assert.match(input, /"max":20/);
  assert.match(input, /users\.messages\.list/);
  assert.equal(r.label, undefined);
  const [rsvp, questions] = r.events;
  assert.equal(rsvp.bot, true);
  assert.equal(rsvp.actor, "Alex Rivera");
  assert.equal(rsvp.url, "https://mail.google.com/mail/u/0/#all/18801400aa11bb22");
  assert.equal(questions.bot, false);
  assert.equal(
    questions.text,
    "Questions for the design review\nHere are the questions for Monday:\n1. How does the cache invalidate?\n2. What breaks first at 10x?",
  );
  assert.deepEqual(r.state, { after: 1797000000000 });

  const ctx2 = fakeCtx([{ ok: true, result: { messages: [] } }]);
  await gmail.poll(searchRef(), r.state, ctx2);
  assert.match(ctx2.calls[0].input ?? "", /after:1797000000"/);
});

test("deleted thread ends a primed watch; missing thread fails the first poll", async () => {
  const r = await gmail.poll(threadRef(), { after: 5 }, fakeCtx([raw("gone.json")]));
  assert.equal(r.ended, "thread deleted");
  await assert.rejects(
    gmail.poll(threadRef(), undefined, fakeCtx([raw("gone.json")])),
    /not found/,
  );
});

test("non-default account links to its own mailbox", async () => {
  const ref = gmail.match(`gmail:other@example.com:thread:${THREAD}`) as Ref;
  const ctx = fakeCtx([raw("thread.json")]);
  const r = await gmail.poll(ref, undefined, ctx);
  assert.deepEqual(ctx.calls[0].args.slice(2, 4), ["--email", "other@example.com"]);
  assert.equal(r.events[0].url, `https://mail.google.com/mail/u/other@example.com/#all/${THREAD}`);
  // owner@example.com is not this account, but the SENT label still marks its own mail.
  assert.equal(r.events[1].self, true);
});

test("bot heuristics and body trimming", () => {
  const msg = (headers: Record<string, string>): ApiMessage => ({
    id: "1",
    threadId: "1",
    internalDate: "1",
    headers,
  });
  assert.equal(isBot(msg({}), "noreply@github.com"), true);
  assert.equal(isBot(msg({}), "notifications@github.com"), true);
  assert.equal(isBot(msg({}), "calendar-notification@google.com"), true);
  assert.equal(isBot(msg({}), "drive-shares-dm-noreply@google.com"), true);
  assert.equal(isBot(msg({}), "alex@example.com"), false);
  assert.equal(isBot(msg({ precedence: "bulk" }), "news@example.com"), true);
  assert.equal(isBot(msg({ precedence: "list" }), "alex@example.com"), false);
  assert.equal(isBot(msg({ "auto-submitted": "no" }), "alex@example.com"), false);
  assert.equal(isBot(msg({ "list-unsubscribe": "<x>" }), "promo@shop.example"), true);

  assert.equal(trimBody("Sounds good.\n\n-----Original Message-----\nFrom: x"), "Sounds good.");
  assert.equal(trimBody("a".repeat(500)).length, 400);
  assert.equal(trimBody("Ok\n\nOn Fri, 11 Dec 2026, Jordan wrote:\n> hi"), "Ok");
});
