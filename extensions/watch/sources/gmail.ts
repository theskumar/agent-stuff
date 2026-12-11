/**
 * gmail: new messages in one Gmail thread, or new messages matching a Gmail search.
 *
 * Inputs:
 *   gmail:thread:<threadId>, gmail:search:<gmail query> (e.g. gmail:search:from:alex@example.com),
 *   gmail:<account>:thread:<threadId>, gmail:<account>:search:<query> (account override).
 *   Gmail web URLs https://mail.google.com/mail/u/<n or email>/#<label…>/<id>: a legacy 16-hex id is the API
 *   thread id. A newer id (FMfcg…, consonants only) is a base-40 encoding of "thread-f:<decimal>"; we decode it
 *   and use the decimal in hex. Ids that decode to anything else (thread-a:… for sent mail and drafts, msg-f:…)
 *   are not usable through the API, so match returns null for them. #search/<query> URLs become search
 *   watches. Account: an override in the input (`u/<email>`, `authuser=<email>` or `account=<email>` in a URL;
 *   a numeric u/<n> is a browser slot, not an account, and is ignored), else WATCH_GOOGLE_EMAIL, else
 *   `googleEmail` in <watch home>/config.json (WATCH_HOME, default ~/.pi/agent/watch). With none of these,
 *   poll fails and says what to set. Thread links use u/0, or u/<email> for an override.
 * Events: kind "email", one per message (id = Gmail message id, ts = internalDate), actor = From name,
 *   text = subject + the plain-text body (quoted reply trimmed, ~400 chars) or the snippet.
 *   self = sent by the account (SENT label or From address). bot = automated senders (noreply, notifications@,
 *   mailer-daemon, …), Auto-Submitted, Precedence bulk/junk, or List-Unsubscribe outside a Google Group.
 * State: { after } = newest internalDate seen (ms). Search watches query `<q> after:<epoch seconds>` capped at
 *   20 messages per poll (the newest 20 win if more arrive between polls); threads read thread metadata and
 *   fetch bodies only for messages newer than the cursor. One workspace exec per poll.
 * Never ends on its own (threads have no finished state) except when a watched thread is deleted.
 * Strictly read-only: no send, label, archive or mark-read.
 */

import type { Ref, Source, WatchEvent } from "../types.ts";
import { STATUS_OF_JS, accountFor, isEmail, workspaceExec } from "./gcal.ts";

const MAX_MESSAGES = 20;
const TEXT_CHARS = 400;

// ---- ids ----

const REDUCED = "BCDFGHJKLMNPQRSTVWXZbcdfghjklmnpqrstvwxz";
const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/** Decode a new-style Gmail web id (FMfcg…) to its plain form, e.g. "thread-f:1765432109876543210". */
export function decodeWebId(token: string): string | null {
  if (!/^[BCDFGHJKLMNPQRSTVWXZbcdfghjklmnpqrstvwxz]{20,}$/.test(token)) return null;
  let n = 0n;
  for (const c of token) n = n * 40n + BigInt(REDUCED.indexOf(c));
  let b64 = "";
  while (n > 0n) {
    b64 = B64[Number(n % 64n)] + b64;
    n /= 64n;
  }
  const text = Buffer.from(b64, "base64").toString("latin1");
  return /^[\x20-\x7e]+$/.test(text) ? text : null;
}

/** API thread id for a web URL id, or null when the id can't be used with the API. */
export function threadIdFromWebId(id: string): string | null {
  if (/^[0-9a-f]{12,20}$/i.test(id)) return id.toLowerCase();
  const plain = decodeWebId(id);
  const m = plain ? /^(?:thread-)?f:(\d+)$/.exec(plain) : null;
  return m ? BigInt(m[1]).toString(16) : null;
}

// ---- match ----

/** `account` is only an explicit override (part of the key); the default is resolved at poll time. */
function makeRef(
  input: string,
  account: string | undefined,
  mode: "thread" | "search",
  value: string,
): Ref {
  const prefix = account ? `${account}:` : "";
  const base = { source: "gmail", url: input, ...(account ? { account } : {}), mode };
  return mode === "thread"
    ? { ...base, key: `${prefix}thread:${value}`, label: `Gmail thread ${value}`, threadId: value }
    : { ...base, key: `${prefix}search:${value}`, label: `Gmail search: ${value}`, query: value };
}

function parseUrl(input: string): Ref | null {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    return null;
  }
  if (url.hostname !== "mail.google.com") return null;
  const slot = /^\/mail\/(?:u\/([^/]+)\/?)?/.exec(url.pathname);
  if (!slot) return null;
  const fromPath = slot[1] ? decodeURIComponent(slot[1]) : "";
  const account =
    [fromPath, url.searchParams.get("authuser"), url.searchParams.get("account")].find(
      (a) => a && isEmail(a),
    ) ?? undefined;
  const th = url.searchParams.get("th");
  if (th) {
    const id = threadIdFromWebId(th);
    return id ? makeRef(input, account, "thread", id) : null;
  }
  const parts = url.hash.replace(/^#/, "").split("/").filter(Boolean);
  if (parts.length < 2) return null;
  const last = parts[parts.length - 1];
  if (parts[0] === "search" && parts.length === 2) {
    return makeRef(input, account, "search", decodeURIComponent(last.replace(/\+/g, " ")));
  }
  const id = threadIdFromWebId(last);
  return id ? makeRef(input, account, "thread", id) : null;
}

// ---- message shaping ----

export interface ApiMessage {
  id: string;
  threadId: string;
  internalDate: string;
  labelIds?: string[];
  snippet?: string;
  headers: Record<string, string>;
  body?: string;
}

export interface FetchResult {
  gone?: boolean;
  subject?: string;
  messages: ApiMessage[];
}

export function parseFrom(from: string): { name: string; email: string } {
  const m = /^\s*"?([^"<]*?)"?\s*<([^>]+)>\s*$/.exec(from);
  // "Alex Rivera | Acme": drop the org suffix some workspaces add to display names.
  if (m)
    return { name: m[1].split(" | ")[0].trim() || m[2].trim(), email: m[2].trim().toLowerCase() };
  const email = from.trim().toLowerCase();
  return { name: email, email };
}

const BOT_LOCAL =
  /^(no-?reply|do-?not-?reply|donotreply|notifications?|notify|noti|mailer-daemon|postmaster|bounces?|alerts?|automated|auto|system|support-noreply|calendar-notification|drive-shares-dm-noreply|comments-noreply|builds?|ci|jira|github|news(letter)?|digest|updates?)([+._-].*)?$/i;

export function isBot(msg: ApiMessage, email: string): boolean {
  const h = msg.headers;
  const local = email.split("@")[0] ?? "";
  if (BOT_LOCAL.test(local) || /(^|[.-])no-?reply/i.test(local)) return true;
  const auto = (h["auto-submitted"] ?? "").toLowerCase();
  if (auto && auto !== "no") return true;
  if (/^(bulk|junk)$/i.test((h.precedence ?? "").trim())) return true;
  // Google Groups add List-Unsubscribe to people's mail too; only count it outside a group.
  if (h["list-unsubscribe"] && !h["mailing-list"]) return true;
  return false;
}

/** Plain body without the quoted reply and signature dashes, flattened and capped. */
export function trimBody(body: string, max = TEXT_CHARS): string {
  let text = body.replace(/\r/g, "");
  const cut = [
    /\n[^\n]*On [^\n]{0,200}(\n[^\n]{0,200})?wrote:\s*\n/,
    /\n-{2,}\s*(Original|Forwarded) Message\s*-{2,}/i,
    /\n_{10,}\n/,
    /\n-- ?\n/,
    /\nFrom: [^\n]+\n(Sent|Date): /,
  ]
    .map((re) => re.exec(`\n${text}`)?.index)
    .filter((i): i is number => i !== undefined);
  if (cut.length) text = text.slice(0, Math.max(0, Math.min(...cut) - 1));
  text = text
    .split("\n")
    .filter((l) => !l.startsWith(">"))
    .join("\n")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{2,}/g, "\n")
    .trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** u/0 for the default account; an overridden account gets its own mailbox (u/<email>). */
export function threadUrl(threadId: string, override?: string): string {
  return `https://mail.google.com/mail/u/${override || "0"}/#all/${threadId}`;
}

export function toEvent(msg: ApiMessage, account: string, override?: string): WatchEvent {
  const from = parseFrom(msg.headers.from ?? "");
  const subject = msg.headers.subject?.trim() || "(no subject)";
  const body = trimBody(msg.body ?? "") || (msg.snippet ?? "").trim();
  return {
    id: msg.id,
    ts: Number(msg.internalDate),
    kind: "email",
    actor: from.name || undefined,
    self: (msg.labelIds ?? []).includes("SENT") || from.email === account.toLowerCase(),
    bot: isBot(msg, from.email),
    text: body ? `${subject}\n${body}` : subject,
    url: threadUrl(msg.threadId, override),
  };
}

// ---- the exec script: one call per poll ----

function fetchScript(ref: Ref, after: number): string {
  const params = {
    mode: ref.mode,
    threadId: ref.threadId ?? null,
    q: ref.query ? `${ref.query} after:${Math.floor(after / 1000)}` : null,
    after,
    max: MAX_MESSAGES,
  };
  return `
const P = ${JSON.stringify(params)};
${STATUS_OF_JS}
const wanted = ["From", "Subject", "List-Unsubscribe", "Auto-Submitted", "Precedence", "Mailing-list"];
function decode(data) { return Buffer.from(String(data), "base64url").toString("utf8"); }
function stripHtml(html) {
  return html.replace(/<(style|script)[\\s\\S]*?<\\/\\1>/gi, "").replace(/<br\\s*\\/?>|<\\/(p|div|li|tr|h\\d)>/gi, "\\n")
    .replace(/<[^>]+>/g, "").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&#39;|&rsquo;/g, "'").replace(/&quot;|&ldquo;|&rdquo;/g, '"').replace(/[ \\t]+\\n/g, "\\n").trim();
}
function bodyText(payload) {
  const found = {};
  (function walk(p) {
    if (!p) return;
    if (p.body && p.body.data && !found[p.mimeType]) found[p.mimeType] = decode(p.body.data);
    (p.parts || []).forEach(walk);
  })(payload);
  if (found["text/plain"]) return found["text/plain"];
  if (found["text/html"]) return stripHtml(found["text/html"]);
  return "";
}
let ids = [];
let subject;
if (P.mode === "thread") {
  let t;
  try {
    t = await workspace.call("gmail", "users.threads.get", {
      userId: "me", id: P.threadId, format: "metadata", metadataHeaders: ["Subject"],
      fields: "id,messages(id,internalDate,payload/headers)",
    });
  } catch (e) {
    if ([404, 410].includes(statusOf(e))) return { gone: true, messages: [] };
    throw e;
  }
  const msgs = t.messages || [];
  const first = msgs[0] && (msgs[0].payload.headers || []).find((h) => h.name.toLowerCase() === "subject");
  subject = first && first.value;
  ids = msgs.filter((m) => Number(m.internalDate) > P.after).map((m) => m.id).slice(-P.max);
} else {
  const l = await workspace.call("gmail", "users.messages.list", { userId: "me", q: P.q, maxResults: P.max });
  ids = (l.messages || []).map((m) => m.id);
}
const messages = await Promise.all(ids.map(async (id) => {
  const m = await workspace.call("gmail", "users.messages.get", {
    userId: "me", id, format: "full", fields: "id,threadId,labelIds,snippet,internalDate,payload",
  });
  const headers = {};
  for (const h of m.payload.headers || []) {
    const k = h.name.toLowerCase();
    if (wanted.some((w) => w.toLowerCase() === k) && !(k in headers)) headers[k] = h.value;
  }
  return {
    id: m.id, threadId: m.threadId, internalDate: m.internalDate, labelIds: m.labelIds, snippet: m.snippet,
    headers, body: bodyText(m.payload).slice(0, 3000),
  };
}));
return { subject, messages };
`;
}

interface GmailState {
  after: number;
}

export const gmail: Source = {
  name: "gmail",
  describe: "gmail:thread:<id>, gmail:search:<query> or a mail.google.com thread URL · new emails",
  every: "5m",
  match(input) {
    const text = input.trim();
    const m = /^gmail:(?:([^:\s]+@[^:\s]+):)?(thread|search):(.+)$/s.exec(text);
    if (m) {
      const account = m[1];
      const value = m[3].trim();
      if (m[2] === "thread") {
        const id = threadIdFromWebId(value);
        return id ? makeRef(text, account, "thread", id) : null;
      }
      return value ? makeRef(text, account, "search", value) : null;
    }
    return parseUrl(text);
  },
  async poll(ref, state, ctx) {
    const prev = state as GmailState | undefined;
    const account = accountFor(ref);
    const override = typeof ref.account === "string" ? ref.account : undefined;
    const after = prev?.after ?? ctx.since;
    const got = await workspaceExec<FetchResult>(ctx, account, fetchScript(ref, after));
    if (got.gone) {
      if (!prev) throw new Error(`thread ${ref.threadId} not found for ${account}`);
      return { events: [], state: prev, ended: "thread deleted" };
    }
    const events = got.messages.map((m) => toEvent(m, account, override));
    const newest = Math.max(after, ...events.map((e) => e.ts).filter(Number.isFinite));
    ctx.log(
      `${ref.mode} ${ref.threadId ?? ref.query}: ${events.length} messages after ${new Date(after).toISOString()}`,
    );
    const label = ref.mode === "thread" && got.subject ? `Gmail: ${got.subject}` : undefined;
    return { events, state: { after: newest }, ...(label ? { label } : {}) };
  },
};
