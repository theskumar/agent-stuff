import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { PollContext, Ref } from "../types.ts";
import {
  type GcalState,
  accountFor,
  decodeEid,
  describeDescription,
  gcal,
  googleAccount,
  localTime,
} from "./gcal.ts";

process.env.WATCH_GOOGLE_EMAIL = "owner@example.com";

const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "gcal");
const raw = (name: string) => fs.readFileSync(path.join(DIR, name), "utf8");
const fixture = (name: string): any => JSON.parse(raw(name));

const LINK =
  "https://www.google.com/calendar/event?eid=N3Eya2Q5ZmgzbjR2YjFtOGM2czBwdWpsMmUgb3duZXJAZXhhbXBsZS5jb20";
const EVENT_ID = "7q2kd9fh3n4vb1m8c6s0pujl2e";

interface Call {
  cmd: string;
  args: string[];
  input?: string;
}

/** A ctx whose run() replays exec stdout (string) or throws like a non-zero exit. */
function fakeCtx(
  outputs: Array<string | object | Error>,
  since = 0,
): PollContext & { calls: Call[] } {
  const calls: Call[] = [];
  return {
    since,
    calls,
    log: () => {},
    run: async (cmd, args, opts) => {
      calls.push({ cmd, args, input: opts?.input });
      const next = outputs.shift();
      if (next === undefined) throw new Error("unexpected run");
      if (next instanceof Error) throw next;
      return typeof next === "string" ? next : JSON.stringify(next);
    },
  };
}

function ref(): Ref {
  const r = gcal.match(`gcal:${EVENT_ID}`);
  assert.ok(r);
  return r;
}

test("match: event links, eventedit, shorthand, account overrides", () => {
  const a = gcal.match(LINK);
  assert.equal(a?.source, "gcal");
  assert.equal(a?.key, `owner@example.com/${EVENT_ID}`);
  assert.equal(a?.eventId, EVENT_ID);
  assert.equal(a?.calendarId, "owner@example.com");
  // No override: the default account is resolved at poll time, not baked into the ref.
  assert.equal(a?.account, undefined);
  assert.equal(a?.url, LINK);

  const b = gcal.match(LINK.replace("www.google.com", "calendar.google.com"));
  assert.equal(b?.key, a?.key);

  const eid = LINK.split("eid=")[1];
  assert.equal(
    gcal.match(`https://calendar.google.com/calendar/u/0/r/eventedit/${eid}`)?.key,
    a?.key,
  );
  assert.equal(
    gcal.match(`https://calendar.google.com/calendar/u/0/r/event/${eid}?pli=1`)?.key,
    a?.key,
  );

  const c = gcal.match(`${LINK}&account=other@example.com`);
  assert.equal(c?.account, "other@example.com");
  assert.equal(gcal.match(`${LINK}&authuser=other@example.com`)?.account, "other@example.com");
  assert.equal(gcal.match(`${LINK}&authuser=1`)?.account, undefined);

  const d = gcal.match(`gcal:${EVENT_ID}`);
  assert.equal(d?.key, `primary/${EVENT_ID}`);
  assert.equal(d?.calendarId, "primary");
  assert.equal(d?.account, undefined);

  const e = gcal.match(`gcal:boss@example.com:${EVENT_ID}`);
  assert.equal(e?.account, "boss@example.com");
  assert.equal(e?.calendarId, "boss@example.com");

  // Recurring instance ids carry a _<timestamp> suffix.
  assert.equal(
    gcal.match("gcal:abc123def_20261214T073000Z")?.eventId,
    "abc123def_20261214T073000Z",
  );
});

test("match: rejects other inputs", () => {
  for (const input of [
    "https://acme.slack.com/archives/C123/p1796394344583549",
    "https://mail.google.com/mail/u/0/#inbox/1880132678427eea",
    "https://www.google.com/search?q=calendar",
    "https://calendar.google.com/calendar/u/0/r/week",
    "https://www.google.com/calendar/event?eid=%%%",
    "gcal:",
    "gcal:a b",
    "gmail:thread:1880132678427eea",
  ]) {
    assert.equal(gcal.match(input), null, input);
  }
});

test("decodeEid: group-calendar abbreviation and extra tokens", () => {
  const eid = Buffer.from("abc123def team123@g extra").toString("base64url");
  assert.deepEqual(decodeEid(eid), {
    eventId: "abc123def",
    calendarId: "team123@group.calendar.google.com",
  });
  assert.deepEqual(decodeEid(Buffer.from("abc123def").toString("base64")), {
    eventId: "abc123def",
  });
  assert.equal(decodeEid(Buffer.from("no").toString("base64url")), null);
});

test("first poll records the snapshot only and improves the label", async () => {
  const ctx = fakeCtx([raw("event.json")]);
  const r = await gcal.poll(ref(), undefined, ctx);
  assert.deepEqual(r.events, []);
  assert.equal(r.ended, undefined);
  assert.equal(r.label, "Calendar: Design review (Mon 14 Dec 13:00)");
  const state = r.state as GcalState;
  assert.equal(state.attendees["alex@example.com"].status, "needsAction");
  assert.equal(state.attendees["room-4@resource.calendar.google.com"], undefined);
  assert.equal(
    state.description,
    "Agenda for Thursday.\nWalk through the API changes and open questions.",
  );
  // One exec, read-only script on stdin, right account.
  assert.equal(ctx.calls.length, 1);
  assert.equal(ctx.calls[0].cmd, process.execPath);
  assert.deepEqual(ctx.calls[0].args.slice(1, 4), ["exec", "--email", "owner@example.com"]);
  assert.match(ctx.calls[0].input ?? "", /events\.get/);
  assert.doesNotMatch(ctx.calls[0].input ?? "", /events\.(patch|update|insert|delete)/);
});

test("second poll: RSVP with note, guest changes, time/title/location/description edits", async () => {
  const first = await gcal.poll(ref(), undefined, fakeCtx([raw("event.json")]));
  const next = fixture("event.json");
  const ev = next.result.event;
  ev.updated = "2026-12-12T10:00:00.000Z";
  ev.summary = "Design review (moved)";
  ev.start.dateTime = "2026-12-15T14:00:00+05:30";
  ev.end.dateTime = "2026-12-15T14:45:00+05:30";
  ev.location = "Room 5";
  ev.description = "Agenda for Thursday.<br>New: bring the one-pager.";
  ev.attendees[0] = {
    email: "alex@example.com",
    responseStatus: "accepted",
    comment: "Will join from home",
  };
  ev.attendees.push({ email: "new.person@example.com", responseStatus: "needsAction" });
  next.result.names = {};
  const ctx = fakeCtx([next]);
  const r = await gcal.poll(ref(), first.state, ctx);
  // Known names are not looked up again.
  assert.match(ctx.calls[0].input ?? "", /"known":\["alex@example.com","owner@example.com"\]/);

  const byId = new Map(r.events.map((e) => [e.id, e]));
  const stamp = "2026-12-12T10:00:00.000Z";
  const ts = Date.parse(stamp);
  const rsvp = byId.get("rsvp:alex@example.com:accepted:1");
  assert.ok(rsvp);
  assert.equal(rsvp.kind, "rsvp");
  assert.equal(rsvp.actor, "Alex Rivera");
  assert.equal(rsvp.text, 'Alex Rivera accepted · note: "Will join from home"');
  assert.equal(rsvp.self, false);
  assert.equal(rsvp.ts, ts);

  assert.equal(byId.get(`title:${stamp}`)?.text, "Title: Design review → Design review (moved)");
  assert.equal(
    byId.get(`time:${stamp}`)?.text,
    "Time: Mon 14 Dec 13:00–13:45 → Tue 15 Dec 14:00–14:45",
  );
  assert.equal(byId.get(`location:${stamp}`)?.text, "Location: (none) → Room 5");
  assert.equal(
    byId.get(`description:${stamp}`)?.text,
    'Description edited (+1 line, −1 line); new: "New: bring the one-pager."',
  );
  const added = byId.get(`guest+:new.person@example.com:${stamp}`);
  assert.equal(added?.text, "Guest added: New Person <new.person@example.com>");
  // The account organises the event, so its edits are self.
  for (const id of ["title", "time", "location", "description"])
    assert.equal(byId.get(`${id}:${stamp}`)?.self, true);
  assert.equal(byId.get(`time:${stamp}`)?.actor, "Pat Owner");
  assert.equal(r.events.length, 6);
  assert.equal(r.label, "Calendar: Design review (moved) (Tue 15 Dec 14:00)");

  // Same data again: nothing new.
  const again = await gcal.poll(ref(), r.state, fakeCtx([next]));
  assert.deepEqual(again.events, []);
});

test("RSVP flip-flops get distinct ids; own RSVP is self; removed guest", async () => {
  const first = await gcal.poll(ref(), undefined, fakeCtx([raw("event.json")]));
  const step = (status: string, mine: string) => {
    const f = fixture("event.json");
    f.result.event.attendees[0].responseStatus = status;
    f.result.event.attendees[1].responseStatus = mine;
    return f;
  };
  const a = await gcal.poll(ref(), first.state, fakeCtx([step("declined", "accepted")]));
  assert.deepEqual(
    a.events.map((e) => [e.id, e.text]),
    [["rsvp:alex@example.com:declined:1", "Alex Rivera declined"]],
  );
  const b = await gcal.poll(ref(), a.state, fakeCtx([step("accepted", "tentative")]));
  assert.deepEqual(
    b.events.map((e) => [e.id, e.self]),
    [
      ["rsvp:alex@example.com:accepted:2", false],
      ["rsvp:owner@example.com:tentative:1", true],
    ],
  );
  assert.equal(b.events[1].text, "Pat Owner replied tentative (maybe)");

  const gone = step("accepted", "tentative");
  gone.result.event.attendees.splice(0, 1);
  const c = await gcal.poll(ref(), b.state, fakeCtx([gone]));
  assert.equal(c.events.length, 1);
  assert.equal(c.events[0].text, "Guest removed: Alex Rivera <alex@example.com>");
  assert.equal(c.events[0].kind, "change");
});

test("a diff whose `updated` predates the watch start is stamped now, so core keeps it", async () => {
  const since = Date.parse("2026-12-20T00:00:00Z");
  const first = await gcal.poll(ref(), undefined, fakeCtx([raw("event.json")], since));
  const f = fixture("event.json");
  f.result.event.attendees[0].responseStatus = "accepted";
  const before = Date.now();
  const r = await gcal.poll(ref(), first.state, fakeCtx([f], since));
  assert.equal(r.events.length, 1);
  assert.ok(r.events[0].ts >= before);
});

test("comment-only change is an rsvp event", async () => {
  const first = await gcal.poll(ref(), undefined, fakeCtx([raw("event.json")]));
  const f = fixture("event.json");
  f.result.event.attendees[0].comment = "Running 5 min late";
  const r = await gcal.poll(ref(), first.state, fakeCtx([f]));
  assert.deepEqual(
    r.events.map((e) => [e.id, e.text]),
    [
      [
        "rsvp:alex@example.com:needsAction:1",
        'Alex Rivera updated their note (needsAction) · note: "Running 5 min late"',
      ],
    ],
  );
});

test("cancelled ends the watch; on the first poll without an event", async () => {
  const first = await gcal.poll(ref(), undefined, fakeCtx([raw("event.json")]));
  const r = await gcal.poll(ref(), first.state, fakeCtx([raw("event-cancelled.json")]));
  assert.equal(r.ended, "event cancelled");
  assert.equal(r.events.length, 1);
  assert.equal(r.events[0].kind, "cancelled");
  assert.equal(r.events[0].self, true);
  assert.match(r.events[0].text, /^Event cancelled: Calendar: Design review/);

  const fresh = await gcal.poll(ref(), undefined, fakeCtx([raw("event-cancelled.json")]));
  assert.equal(fresh.ended, "event cancelled");
  assert.deepEqual(fresh.events, []);
});

test("deleted event ends a primed watch; unknown event fails the first poll", async () => {
  const first = await gcal.poll(ref(), undefined, fakeCtx([raw("event.json")]));
  const r = await gcal.poll(ref(), first.state, fakeCtx([raw("gone.json")]));
  assert.equal(r.ended, "event deleted");
  assert.equal(r.events[0].kind, "cancelled");
  await assert.rejects(gcal.poll(ref(), undefined, fakeCtx([raw("gone.json")])), /not found/);
});

test("exec failures surface the API message", async () => {
  const exit1 = new Error(`${process.execPath} workspace.js exec --email: ${raw("error.json")}`);
  await assert.rejects(
    gcal.poll(ref(), undefined, fakeCtx([exit1])),
    /google-workspace \(owner@example.com\): invalid_request/,
  );
  await assert.rejects(
    gcal.poll(ref(), undefined, fakeCtx([raw("error.json")])),
    /invalid_request/,
  );
});

test("helpers: local time, all-day, description summary", () => {
  assert.equal(localTime("2026-12-14T13:00:00+05:30", "Asia/Kolkata"), "Mon 14 Dec 13:00");
  assert.equal(localTime("2026-12-14T13:00:00+05:30", "Europe/Berlin"), "Mon 14 Dec 08:30");
  assert.equal(localTime("2026-12-14", "Asia/Kolkata"), "Mon 14 Dec");
  assert.equal(describeDescription("", "Agenda"), "Description added: Agenda");
  assert.equal(describeDescription("Agenda", ""), "Description removed");
  assert.equal(describeDescription("a\nb", "a"), "Description edited (−1 line)");
});

test("default account: input override, then WATCH_GOOGLE_EMAIL, then config.json googleEmail", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "watch-gcal-"));
  const saved = process.env.WATCH_GOOGLE_EMAIL;
  try {
    const plain = gcal.match(`gcal:${EVENT_ID}`) as Ref;
    const overridden = gcal.match(`gcal:boss@example.com:${EVENT_ID}`) as Ref;

    Reflect.deleteProperty(process.env, "WATCH_GOOGLE_EMAIL");
    assert.equal(googleAccount(home), undefined);
    assert.throws(
      () => accountFor(plain, home),
      new RegExp(`set WATCH_GOOGLE_EMAIL or googleEmail in ${path.join(home, "config.json")}`),
    );
    assert.equal(accountFor(overridden, home), "boss@example.com");

    fs.writeFileSync(
      path.join(home, "config.json"),
      JSON.stringify({ googleEmail: "config@example.com" }),
    );
    assert.equal(accountFor(plain, home), "config@example.com");

    process.env.WATCH_GOOGLE_EMAIL = "env@example.com";
    assert.equal(accountFor(plain, home), "env@example.com");
    assert.equal(accountFor(overridden, home), "boss@example.com");

    fs.writeFileSync(path.join(home, "config.json"), "not json");
    Reflect.deleteProperty(process.env, "WATCH_GOOGLE_EMAIL");
    assert.equal(googleAccount(home), undefined);
  } finally {
    process.env.WATCH_GOOGLE_EMAIL = saved;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("poll fails clearly when no account is configured", async () => {
  const saved = process.env.WATCH_GOOGLE_EMAIL;
  Reflect.deleteProperty(process.env, "WATCH_GOOGLE_EMAIL");
  try {
    // The store root is fixed at import; only run this when it has no config.json with googleEmail.
    if (googleAccount() !== undefined) return;
    await assert.rejects(
      gcal.poll(ref(), undefined, fakeCtx([])),
      /set WATCH_GOOGLE_EMAIL or googleEmail in .*config\.json/,
    );
  } finally {
    process.env.WATCH_GOOGLE_EMAIL = saved;
  }
});
