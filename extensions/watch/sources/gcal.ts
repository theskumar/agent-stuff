/**
 * gcal: one Google Calendar event, as a snapshot diff.
 *
 * Inputs:
 *   https://www.google.com/calendar/event?eid=<eid>, https://calendar.google.com/calendar/event?eid=<eid>,
 *   https://calendar.google.com/calendar/u/0/r/event/<eid> (and /r/eventedit/<eid>). The eid is base64url of
 *   "<eventId> <calendarId>" (calendar suffixes "@g"/"@m"/"@v" abbreviated); extra tokens are ignored.
 *   gcal:<eventId> (the account's primary calendar), gcal:<account>:<eventId>.
 *   Account: an override in the input (`account=<email>` or `authuser=<email>` in a URL's query string,
 *   `gcal:<account>:<eventId>`), else WATCH_GOOGLE_EMAIL, else `googleEmail` in <watch home>/config.json
 *   (WATCH_HOME, default ~/.pi/agent/watch). With none of these, poll fails and says what to set.
 * Events (each poll diffs against the stored snapshot; the first poll only records it):
 *   rsvp    "Alex Rivera accepted" (declined, replied tentative, reset to needs action), plus their note.
 *           id rsvp:<email>:<status>:<n>, n counts that attendee's response changes. self = the account's own.
 *   change  "Time: Mon 14 Dec 13:00–13:45 → Tue 15 Dec 14:00–14:45", "Location: a → b", "Title: a → b",
 *           description edits summarised (lines added/removed, first new line), guests added/removed.
 *           id <field>:<event updated stamp>. self when the account organises the event.
 *   cancelled  the event was cancelled or deleted; the watch ends.
 * State: { v, tz, title, start, end, location, description, attendees: {email: {status, comment, n}}, names }.
 * Limits: one events.get per poll (plus settings and directory lookups for new attendee names, in the same
 * exec). Event ts is the event's `updated` (now, if that predates the watch). Proposed new times are not
 * exposed by the Calendar API, so they are not reported (Gmail sees the "New time proposed" mail).
 * Strictly read-only: no RSVP, no edits.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ROOT as WATCH_HOME } from "../store.ts";
import type { PollContext, Ref, Source, WatchEvent } from "../types.ts";

// ---- Google Workspace runner, shared with gmail.ts ----

/** The default Google account: WATCH_GOOGLE_EMAIL, else `googleEmail` in <watch home>/config.json. */
export function googleAccount(home: string = WATCH_HOME): string | undefined {
  const env = process.env.WATCH_GOOGLE_EMAIL?.trim();
  if (env) return env;
  try {
    const config = JSON.parse(fs.readFileSync(path.join(home, "config.json"), "utf8"));
    const email = typeof config?.googleEmail === "string" ? config.googleEmail.trim() : "";
    return email || undefined;
  } catch {
    return undefined;
  }
}

/** The account a ref polls as: its own override, else the default; throws when neither is set. */
export function accountFor(ref: Ref, home: string = WATCH_HOME): string {
  const account = (typeof ref.account === "string" && ref.account) || googleAccount(home);
  if (!account) {
    throw new Error(
      `no Google account: set WATCH_GOOGLE_EMAIL or googleEmail in ${path.join(home, "config.json")}`,
    );
  }
  return account;
}

const EMAIL = /^[^\s@:/]+@[^\s@:/]+\.[^\s@:/]+$/;

export function isEmail(text: string): boolean {
  return EMAIL.test(text);
}

function workspaceScriptPath(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const rel = "skills/google-workspace/scripts/workspace.js";
  const candidates = [
    process.env.WATCH_GOOGLE_WORKSPACE_JS,
    path.join(os.homedir(), ".agents", rel),
    path.join(os.homedir(), "code/agent-stuff", rel),
    path.resolve(here, "../../..", rel),
  ].filter((p): p is string => Boolean(p));
  return candidates.find((p) => fs.existsSync(p)) ?? candidates[0];
}

/** Run one workspace.js exec script (read on stdin) as `account` and return its `result`. */
export async function workspaceExec<T>(
  ctx: PollContext,
  account: string,
  script: string,
  timeoutMs = 40_000,
): Promise<T> {
  const args = [workspaceScriptPath(), "exec", "--email", account, "--timeout", String(timeoutMs)];
  let stdout: string;
  try {
    stdout = await ctx.run(process.execPath, args, {
      input: script,
      timeoutMs: timeoutMs + 10_000,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const inner = /"message":\s*"((?:[^"\\]|\\.)*)"/.exec(message);
    throw new Error(
      inner ? `google-workspace (${account}): ${JSON.parse(`"${inner[1]}"`)}` : message,
    );
  }
  const parsed = JSON.parse(stdout) as { ok: boolean; result?: T; error?: { message?: string } };
  if (!parsed.ok)
    throw new Error(`google-workspace (${account}): ${parsed.error?.message ?? "failed"}`);
  return parsed.result as T;
}

/** Workspace errors carry the HTTP status in several places. */
export const STATUS_OF_JS =
  "const statusOf = (e) => Number(e && (e.code || e.status || (e.response && e.response.status))) || 0;";

// ---- input parsing ----

const CAL_SUFFIX: Record<string, string> = {
  "@g": "@group.calendar.google.com",
  "@m": "@gmail.com",
  "@v": "@group.v.calendar.google.com",
};

/** "<eventId> <calendarId>" from an eid, or null. */
export function decodeEid(eid: string): { eventId: string; calendarId?: string } | null {
  let text: string;
  try {
    text = Buffer.from(eid.replace(/=+$/, ""), "base64url").toString("utf8");
  } catch {
    return null;
  }
  const [eventId, cal] = text.trim().split(/\s+/);
  if (!eventId || !/^[A-Za-z0-9_]{5,}$/.test(eventId)) return null;
  if (!cal) return { eventId };
  const short = Object.keys(CAL_SUFFIX).find((s) => cal.endsWith(s));
  return { eventId, calendarId: short ? cal.slice(0, -short.length) + CAL_SUFFIX[short] : cal };
}

/** `account` is only an explicit override; the default is resolved at poll time. */
function makeRef(
  input: string,
  eventId: string,
  calendarId: string | undefined,
  account: string | undefined,
): Ref {
  const cal = calendarId ?? account ?? "primary";
  return {
    source: "gcal",
    key: `${cal}/${eventId}`,
    label: `Calendar event ${eventId}`,
    url: input,
    ...(account ? { account } : {}),
    calendarId: cal,
    eventId,
  };
}

function parseUrl(input: string): Ref | null {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    return null;
  }
  if (!/^(www\.)?google\.com$|^calendar\.google\.com$/.test(url.hostname)) return null;
  if (!url.pathname.startsWith("/calendar")) return null;
  const eid =
    url.searchParams.get("eid") ?? /\/r\/event(?:edit)?\/([^/?#]+)/.exec(url.pathname)?.[1];
  if (!eid) return null;
  const decoded = decodeEid(eid);
  if (!decoded) return null;
  const override = [url.searchParams.get("account"), url.searchParams.get("authuser")].find(
    (a) => a && isEmail(a),
  );
  return makeRef(input, decoded.eventId, decoded.calendarId, override ?? undefined);
}

// ---- snapshot and diff ----

interface ApiAttendee {
  email?: string;
  displayName?: string;
  responseStatus?: string;
  comment?: string;
  self?: boolean;
  organizer?: boolean;
  resource?: boolean;
}

export interface ApiEvent {
  id: string;
  status?: string;
  summary?: string;
  description?: string;
  location?: string;
  updated?: string;
  htmlLink?: string;
  start?: { dateTime?: string; date?: string; timeZone?: string };
  end?: { dateTime?: string; date?: string; timeZone?: string };
  organizer?: { email?: string; displayName?: string; self?: boolean };
  attendees?: ApiAttendee[];
}

/** What the exec script returns. */
export interface FetchResult {
  gone?: boolean;
  event?: ApiEvent;
  tz?: string | null;
  names?: Record<string, string>;
}

interface AttendeeState {
  status: string;
  comment?: string;
  n: number;
}

export interface GcalState {
  v: 1;
  tz?: string;
  title: string;
  start: string;
  end: string;
  location: string;
  description: string;
  attendees: Record<string, AttendeeState>;
  names: Record<string, string>;
}

function stripHtml(html: string): string {
  return html
    .replace(/<br\s*\/?>|<\/(p|div|li|h\d)>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

const when = (t?: { dateTime?: string; date?: string }) => t?.dateTime ?? t?.date ?? "";

/** "Mon 14 Dec 13:00" in tz; all-day dates as "Mon 14 Dec". */
export function localTime(value: string, tz?: string): string {
  if (!value) return "?";
  const allDay = /^\d{4}-\d{2}-\d{2}$/.test(value);
  const d = new Date(allDay ? `${value}T12:00:00Z` : value);
  if (Number.isNaN(d.getTime())) return value;
  const opts: Intl.DateTimeFormatOptions = {
    weekday: "short",
    day: "numeric",
    month: "short",
    timeZone: allDay ? "UTC" : tz || undefined,
    ...(allDay ? {} : { hour: "2-digit", minute: "2-digit", hourCycle: "h23" }),
  };
  try {
    return new Intl.DateTimeFormat("en-GB", opts).format(d).replace(/,/g, "");
  } catch {
    return new Intl.DateTimeFormat("en-GB", { ...opts, timeZone: allDay ? "UTC" : undefined })
      .format(d)
      .replace(/,/g, "");
  }
}

function localRange(start: string, end: string, tz?: string): string {
  const a = localTime(start, tz);
  const b = localTime(end, tz);
  if (!end) return a;
  const [dayA, timeA] = [a.replace(/ \d\d:\d\d$/, ""), a.match(/\d\d:\d\d$/)?.[0]];
  const [dayB, timeB] = [b.replace(/ \d\d:\d\d$/, ""), b.match(/\d\d:\d\d$/)?.[0]];
  if (timeA && timeB && dayA === dayB) return `${a}–${timeB}`;
  if (!timeA && !timeB && start === end) return a;
  return `${a} – ${b}`;
}

function nameFor(email: string, names: Record<string, string>, display?: string): string {
  if (display) return display;
  if (names[email]) return names[email];
  const local = email.split("@")[0] ?? email;
  return local.replace(/[._-]+/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}

const RSVP_TEXT: Record<string, string> = {
  accepted: "accepted",
  declined: "declined",
  tentative: "replied tentative (maybe)",
  needsAction: "reset their response (needs action)",
};

const short = (text: string, max = 120) => {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};

export function describeDescription(before: string, after: string): string {
  if (!before) return `Description added: ${short(after, 160)}`;
  if (!after) return "Description removed";
  const a = before.split("\n").map((l) => l.trim());
  const b = after.split("\n").map((l) => l.trim());
  const added = b.filter((l) => l && !a.includes(l));
  const removed = a.filter((l) => l && !b.includes(l));
  const counts = [
    added.length ? `+${added.length} line${added.length > 1 ? "s" : ""}` : "",
    removed.length ? `−${removed.length} line${removed.length > 1 ? "s" : ""}` : "",
  ]
    .filter(Boolean)
    .join(", ");
  const sample = added[0] ? `; new: "${short(added[0])}"` : "";
  return `Description edited${counts ? ` (${counts})` : ""}${sample}`;
}

export function snapshotOf(
  ev: ApiEvent,
  tz: string | undefined,
  names: Record<string, string>,
  prev?: GcalState,
): GcalState {
  const attendees: Record<string, AttendeeState> = {};
  for (const a of ev.attendees ?? []) {
    if (!a.email || a.resource) continue;
    const email = a.email.toLowerCase();
    const old = prev?.attendees[email];
    const status = a.responseStatus ?? "needsAction";
    const comment = a.comment?.trim() || undefined;
    const changed = old && (old.status !== status || (old.comment ?? "") !== (comment ?? ""));
    attendees[email] = { status, comment, n: old ? old.n + (changed ? 1 : 0) : 0 };
  }
  return {
    v: 1,
    tz,
    title: ev.summary ?? "",
    start: when(ev.start),
    end: when(ev.end),
    location: ev.location ?? "",
    description: stripHtml(ev.description ?? "").slice(0, 4000),
    attendees,
    names,
  };
}

export function labelFor(state: GcalState): string {
  return `Calendar: ${state.title || "(untitled)"} (${localTime(state.start, state.tz)})`;
}

/** Events between two snapshots of the same calendar event. */
export function diff(
  prev: GcalState,
  next: GcalState,
  ev: ApiEvent,
  account: string,
  since = 0,
): WatchEvent[] {
  const events: WatchEvent[] = [];
  const stamp = ev.updated ?? "";
  // A diff is new by definition; never let a stale `updated` put it behind the watch start (core drops those).
  const updated = Date.parse(stamp);
  const ts = updated > since ? updated : Date.now();
  const url = ev.htmlLink;
  const me = account.toLowerCase();
  const org = ev.organizer;
  const orgSelf = Boolean(org?.self) || org?.email?.toLowerCase() === me;
  const orgName = org?.email
    ? nameFor(org.email.toLowerCase(), next.names, org.displayName)
    : undefined;
  const change = (field: string, text: string) =>
    events.push({
      id: `${field}:${stamp}`,
      ts,
      kind: "change",
      actor: orgName,
      self: orgSelf,
      text,
      url,
    });

  if (prev.title !== next.title)
    change("title", `Title: ${prev.title || "(none)"} → ${next.title || "(none)"}`);
  if (prev.start !== next.start || prev.end !== next.end) {
    change(
      "time",
      `Time: ${localRange(prev.start, prev.end, next.tz)} → ${localRange(next.start, next.end, next.tz)}`,
    );
  }
  if (prev.location !== next.location) {
    change("location", `Location: ${prev.location || "(none)"} → ${next.location || "(none)"}`);
  }
  if (prev.description !== next.description)
    change("description", describeDescription(prev.description, next.description));

  const display = new Map((ev.attendees ?? []).map((a) => [a.email?.toLowerCase() ?? "", a]));
  for (const [email, now] of Object.entries(next.attendees)) {
    const api = display.get(email);
    const name = nameFor(email, next.names, api?.displayName);
    const self = Boolean(api?.self) || email === me;
    const old = prev.attendees[email];
    if (!old) {
      const status = now.status === "needsAction" ? "" : ` (${now.status})`;
      events.push({
        id: `guest+:${email}:${stamp}`,
        ts,
        kind: "change",
        actor: orgName,
        self: orgSelf,
        text: `Guest added: ${name} <${email}>${status}`,
        url,
      });
      continue;
    }
    if (old.status === now.status && (old.comment ?? "") === (now.comment ?? "")) continue;
    const note = now.comment ? ` · note: "${short(now.comment, 300)}"` : "";
    const text =
      old.status === now.status
        ? `${name} updated their note (${now.status})${note}`
        : `${name} ${RSVP_TEXT[now.status] ?? now.status}${note}`;
    events.push({
      id: `rsvp:${email}:${now.status}:${now.n}`,
      ts,
      kind: "rsvp",
      actor: name,
      self,
      text,
      url,
    });
  }
  for (const email of Object.keys(prev.attendees)) {
    if (next.attendees[email]) continue;
    events.push({
      id: `guest-:${email}:${stamp}`,
      ts,
      kind: "change",
      actor: orgName,
      self: orgSelf,
      text: `Guest removed: ${nameFor(email, next.names)} <${email}>`,
      url,
    });
  }
  return events;
}

// ---- the exec script: one call per poll ----

function fetchScript(ref: Ref, state: GcalState | undefined): string {
  const params = {
    calendarId: String(ref.calendarId),
    eventId: String(ref.eventId),
    tz: state?.tz ?? null,
    known: Object.keys(state?.names ?? {}),
  };
  return `
const P = ${JSON.stringify(params)};
${STATUS_OF_JS}
const fields = "id,status,summary,description,location,updated,htmlLink,start,end,organizer,attendees(email,displayName,responseStatus,comment,self,organizer,resource)";
async function get(calendarId) {
  return workspace.call("calendar", "events.get", { calendarId, eventId: P.eventId, fields });
}
let event;
try {
  event = await get(P.calendarId);
} catch (e) {
  const s = statusOf(e);
  if (![403, 404, 410].includes(s)) throw e;
  // A link to someone else's calendar: the same event id lives on our primary calendar if we're invited.
  try { event = await get("primary"); } catch (e2) { if ([404, 410].includes(statusOf(e2))) return { gone: true }; throw e2; }
}
const tz = P.tz || (await workspace.call("calendar", "settings.get", { setting: "timezone" }).then((r) => r.value, () => null));
const wanted = [event.organizer, ...(event.attendees || [])]
  .filter((a) => a && a.email && !a.displayName && !a.resource && !P.known.includes(a.email.toLowerCase()))
  .map((a) => a.email.toLowerCase())
  .slice(0, 10);
const names = {};
await Promise.all([...new Set(wanted)].map(async (email) => {
  try {
    const r = await workspace.call("people", "people.searchDirectoryPeople", {
      query: email, readMask: "names", sources: ["DIRECTORY_SOURCE_TYPE_DOMAIN_PROFILE"], pageSize: 1,
    });
    const n = r.people && r.people[0] && r.people[0].names && r.people[0].names[0];
    if (n && n.displayName) names[email] = n.displayName.split(" | ")[0].trim();
  } catch {}
}));
return { event, tz, names };
`;
}

export const gcal: Source = {
  name: "gcal",
  describe:
    "Google Calendar event link (…/calendar/event?eid=…) or gcal:[<account>:]<eventId> · RSVPs, time/place/title/description changes, cancellation",
  every: "5m",
  match(input) {
    const m = /^gcal:(?:([^:\s]+@[^:\s]+):)?([A-Za-z0-9_]{5,})$/.exec(input.trim());
    if (m) return makeRef(input, m[2], m[1], m[1]);
    return parseUrl(input.trim());
  },
  async poll(ref, state, ctx) {
    const prev = state as GcalState | undefined;
    const account = accountFor(ref);
    const got = await workspaceExec<FetchResult>(ctx, account, fetchScript(ref, prev));
    if (got.gone || !got.event) {
      if (!prev)
        throw new Error(`event ${ref.eventId} not found on ${ref.calendarId} (${account})`);
      return {
        events: [
          {
            id: "cancelled",
            ts: Date.now(),
            kind: "cancelled",
            text: "Event deleted",
            url: ref.url,
          },
        ],
        state: prev,
        ended: "event deleted",
      };
    }
    const ev = got.event;
    const names = { ...(prev?.names ?? {}), ...(got.names ?? {}) };
    const next = snapshotOf(ev, got.tz ?? prev?.tz ?? undefined, names, prev);
    const label = labelFor(next);
    ctx.log(
      `${label}: ${ev.status}, ${Object.keys(next.attendees).length} guests, updated ${ev.updated}`,
    );
    if (ev.status === "cancelled") {
      if (!prev) return { events: [], state: next, label, ended: "event cancelled" };
      const org = ev.organizer;
      const self = Boolean(org?.self) || org?.email?.toLowerCase() === account.toLowerCase();
      const actor = org?.email
        ? nameFor(org.email.toLowerCase(), names, org.displayName)
        : undefined;
      return {
        events: [
          {
            id: "cancelled",
            ts: Date.parse(ev.updated ?? "") || Date.now(),
            kind: "cancelled",
            actor,
            self,
            text: `Event cancelled: ${labelFor(prev)}`,
            url: ev.htmlLink,
          },
        ],
        state: next,
        label,
        ended: "event cancelled",
      };
    }
    if (!prev) return { events: [], state: next, label };
    return { events: diff(prev, next, ev, account, ctx.since), state: next, label };
  },
};
