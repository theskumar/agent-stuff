/**
 * slack: new messages in a channel or DM, or new replies in one thread, read through the Slack CLI
 * (~/.agents/skills/slack/scripts/slack.mjs `call`, read-only tools only: search, read_thread,
 * search_channels, tools).
 *
 * Inputs and what they watch:
 * - Bare channel id (C…, D…, G…) or slack:<channel> → the conversation: new top-level messages and
 *   replies to any thread in it, old or new (like `slack catchup`). Key: the channel id.
 * - #channel-name or slack:#name → the same, resolved to an id on the first poll. Key: "#name".
 * - Permalink with ?thread_ts=, or slack:<channel>/<ts> (ts as 1796912631.569439, p1796912631569439
 *   or 16 digits) → that thread's replies. Key: "<channel>/<thread_ts>".
 * - Permalink without thread_ts: in a DM (D…) it watches the DM (replies there are usually new
 *   messages); elsewhere it watches the linked message's thread (a reply to a channel message lands
 *   in its thread; give the bare channel id to watch the whole channel).
 *
 * Events: kind "message" (top-level) or "reply" (in a thread). id = message ts. actor = display name.
 * self = the authenticated user (from the Slack MCP tool descriptions, cached). bot = [BOT] search
 * marker, a slack-bots.com address, or no user id (system and app messages).
 * Channel mode reads `slack_search_public_and_private` (`in:<#C>`, after the cursor, oldest first,
 * bots included); thread mode reads `slack_read_thread` and keeps replies after the cursor.
 *
 * State: { cursor (Slack ts in seconds, newest seen), me, channelId (for #name), label, ws }.
 * Each poll re-reads OVERLAP_S before the cursor because search indexing lags; core dedupes.
 * Limits: at most MAX_PAGES x 20 messages per channel poll (the rest come next poll); thread mode
 * re-reads the whole thread (MAX_THREAD_PAGES x 100 replies) since `oldest` does not filter replies;
 * edits, deletions and reactions are not reported; file-only messages show as "(file)".
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { PollContext, Ref, Source, WatchEvent } from "../types.ts";

export interface SlackState {
  /** Newest message ts seen (seconds), or the watch start. */
  cursor: number;
  me?: string;
  channelId?: string;
  label?: string;
  /** Workspace subdomain for building permalinks, e.g. "acme". */
  ws?: string;
  /** The last channel poll hit the page cap: read on from the cursor without overlap. */
  behind?: boolean;
}

export interface SlackMessage {
  channelId: string;
  channelName: string;
  participants: { name: string; id: string }[];
  user: string;
  userId: string;
  email: string;
  botMarker: boolean;
  ts: string;
  threadTs: string | null;
  permalink: string;
  text: string;
}

const OVERLAP_S = 600;
const MAX_PAGES = 5;
const MAX_THREAD_PAGES = 5;
const CALL_TIMEOUT = 40_000;

const CLI = path.join(os.homedir(), ".agents", "skills", "slack", "scripts", "slack.mjs");
const ID_RE = /^[CDG](?=[A-Z0-9]*\d)[A-Z0-9]{8,}$/;
const PERMALINK_RE =
  /^https?:\/\/([\w-]+)\.slack\.com\/archives\/([A-Z0-9]+)\/p(\d{10})(\d{6})(?:[?#].*)?$/;
/** A channel or DM link with no message part: https://ws.slack.com/archives/D0123ABCD */
const CHANNEL_URL_RE =
  /^https?:\/\/([\w-]+)\.slack\.com\/archives\/([CDG][A-Z0-9]{6,})\/?(?:[?#].*)?$/;

function normTs(raw: string): string | null {
  const s = raw.replace(/^p/, "");
  if (/^\d{10}\.\d{1,6}$/.test(s)) return s;
  if (/^\d{16}$/.test(s)) return `${s.slice(0, 10)}.${s.slice(10)}`;
  return null;
}

function channelRef(channel: string, input: string, ws?: string): Ref {
  const dm = channel.startsWith("D");
  return {
    source: "slack",
    key: channel,
    label: dm ? `Slack DM ${channel}` : `Slack ${channel}`,
    url: input,
    mode: "channel",
    channel,
    ws,
  };
}

function threadRef(channel: string, threadTs: string, input: string, ws?: string): Ref {
  return {
    source: "slack",
    key: `${channel}/${threadTs}`,
    label: `Slack thread ${threadTs} in ${channel}`,
    url: input,
    mode: "thread",
    channel,
    threadTs,
    ws,
  };
}

/** Strip the blockquote the Slack MCP wraps bodies in, drop meta lines, render mrkdwn entities. */
export function bodyText(raw: string): string {
  const lines = raw
    .replace(/\r/g, "")
    .split("\n")
    .map((line) => line.replace(/^> ?/, ""))
    .filter((line) => !/^(Reactions:|Thread: \d+ repl)/.test(line));
  return lines
    .join("\n")
    .replace(/<@[UW][A-Z0-9]+\|([^>]+)>/g, "@$1")
    .replace(/<#[CG][A-Z0-9]+\|([^>]*)>/g, "#$1")
    .replace(/<!(here|channel|everyone)(?:\|[^>]*)?>/g, "@$1")
    .replace(/<!date\^[^|>]*\|([^>]+)>/g, "$1")
    .replace(/<!subteam\^[A-Z0-9]+\|?([^>]*)>/g, "$1")
    .replace(/<(https?:\/\/[^|>]+)\|([^>]+)>/g, (_m, url: string, label: string) =>
      /\s/.test(label) ? `${label} (${url})` : url,
    )
    .replace(/<(https?:\/\/[^>]+)>/g, "$1")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .trim();
}

function parseFrom(line: string): { user: string; email: string; userId: string; bot: boolean } {
  const bot = /\[BOT\]\s*$/.test(line);
  const rest = line.replace(/\[BOT\]\s*$/, "").trim();
  const id = /\((?:ID:\s*)?([UWB][A-Z0-9]+)\)\s*$/.exec(rest);
  const email = /<([^>]*)>/.exec(rest);
  const user = rest
    .replace(/\((?:ID:\s*)?[UWB][A-Z0-9]+\)\s*$/, "")
    .replace(/<[^>]*>/, "")
    .trim();
  return { user, email: email?.[1] ?? "", userId: id?.[1] ?? "", bot };
}

/** Parse `slack_search_public_and_private` detailed results. */
export function parseSearch(text: string): SlackMessage[] {
  const out: SlackMessage[] = [];
  for (const block of String(text ?? "")
    .split(/^### Result \d+ of \d+\s*$/m)
    .slice(1)) {
    const body = block.split(/^---\s*$/m)[0];
    const field = (name: string) =>
      new RegExp(`^${name}:[ \\t]*(.*)$`, "m").exec(body)?.[1].trim() ?? "";
    const ts = field("Message_ts");
    if (!ts) continue;
    const channel = /^Channel:\s*#?(.*?)\s*\(ID:\s*([A-Z0-9]+)\)\s*$/m.exec(body);
    const participants = [
      ...field("Participants").matchAll(/([^,(]+?)\s*\(ID:\s*([UW][A-Z0-9]+)\)/g),
    ].map((m) => ({ name: m[1].trim(), id: m[2] }));
    const fromLine = /^From:(.*)$/m.exec(body)?.[1] ?? "";
    const from = parseFrom(fromLine);
    const link = /^Permalink:\s*(?:\[link\]\()?(\S+?)\)?\s*$/m.exec(body)?.[1] ?? "";
    const threadTs = /thread_ts=([\d.]+)/.exec(link)?.[1] ?? null;
    const textIdx = body.search(/^Text:/m);
    const raw = textIdx >= 0 ? body.slice(textIdx).replace(/^Text:[ \t]*\n?/, "") : "";
    out.push({
      channelId: channel?.[2] ?? "",
      channelName: channel?.[1] ?? "",
      participants,
      user: from.user,
      userId: from.userId,
      email: from.email,
      botMarker: from.bot,
      ts,
      threadTs,
      permalink: link.replace(/&cid=[A-Z0-9]+$/, ""),
      text: bodyText(raw),
    });
  }
  return out;
}

/** Parse `slack_read_thread` detailed output: the parent plus replies. */
export function parseThread(
  text: string,
  channelId: string,
  threadTs: string,
): { channelName: string; messages: SlackMessage[] } {
  const src = String(text ?? "");
  const head = /^Channel:\s*#?(.*?)\s*\(([A-Z0-9]+)\)\s*$/m.exec(src);
  const channelName = head?.[1] ?? "";
  const parentBlock = /=== THREAD PARENT MESSAGE ===([\s\S]*?)(?:=== THREAD REPLIES|$)/.exec(
    src,
  )?.[1];
  const replies = src.split(/^--- Reply \d+ of \d+ ---\s*$/m).slice(1);
  const messages: SlackMessage[] = [];
  for (const section of parentBlock ? [parentBlock, ...replies] : replies) {
    const ts = /^Message TS:\s*([\d.]+)\s*$/m.exec(section);
    if (!ts) continue;
    const from = parseFrom(/^From:(.*)$/m.exec(section)?.[1] ?? "");
    const raw = section.slice(section.indexOf(ts[0]) + ts[0].length).replace(/^\n/, "");
    messages.push({
      channelId,
      channelName,
      participants: [],
      user: from.user,
      userId: from.userId,
      email: from.email,
      botMarker: from.bot,
      ts: ts[1],
      threadTs,
      permalink: "",
      text: bodyText(raw.split(/^=== THREAD REPLIES/m)[0]),
    });
  }
  return { channelName, messages };
}

function isBot(m: SlackMessage): boolean {
  return (
    m.botMarker ||
    /@slack-bots\.com$/i.test(m.email) ||
    !m.userId ||
    m.userId === "U00" ||
    m.userId.startsWith("B")
  );
}

function permalink(ws: string | undefined, channel: string, ts: string, threadTs?: string | null) {
  const base = `https://${ws ?? "app"}.slack.com/archives/${channel}/p${ts.replace(".", "")}`;
  return threadTs && threadTs !== ts ? `${base}?thread_ts=${threadTs}&cid=${channel}` : base;
}

function firstWords(text: string, n = 8): string {
  const words = text.replace(/\s+/g, " ").trim().split(" ");
  return words.length > n ? `${words.slice(0, n).join(" ")}…` : words.join(" ");
}

function conversationLabel(m: SlackMessage, me: string | undefined): string {
  if (/^(DM|Group DM|MPIM)$/i.test(m.channelName) || m.channelId.startsWith("D")) {
    const names = m.participants.filter((p) => p.id !== me).map((p) => p.name);
    if (names.length === 0) return `Slack DM ${m.channelId}`;
    return names.length > 1
      ? `Slack group DM with ${names.join(", ")}`
      : `Slack DM with ${names[0]}`;
  }
  return `#${m.channelName}`;
}

function wsFrom(url: string): string | undefined {
  return /^https?:\/\/([\w-]+)\.slack\.com\//.exec(url)?.[1];
}

async function call(ctx: PollContext, tool: string, args: Record<string, unknown>): Promise<any> {
  const script = fs.existsSync(CLI) ? CLI : "slack.mjs";
  const out = await ctx.run(
    process.execPath,
    [script, "call", tool, JSON.stringify(args), "--json"],
    {
      timeoutMs: CALL_TIMEOUT,
    },
  );
  const data = JSON.parse(out);
  if (data.ok === false) throw new Error(`${tool}: ${data.error ?? "failed"}`);
  return data.result ?? data;
}

async function whoAmI(ctx: PollContext): Promise<string | undefined> {
  try {
    const script = fs.existsSync(CLI) ? CLI : "slack.mjs";
    const out = await ctx.run(process.execPath, [script, "tools", "--json"], {
      timeoutMs: CALL_TIMEOUT,
    });
    return /user_id is ([UW][A-Z0-9]+)/i.exec(out)?.[1];
  } catch (error) {
    ctx.log(`slack: cannot read own user id: ${error instanceof Error ? error.message : error}`);
    return undefined;
  }
}

function cursorOf(result: any): string | null {
  const info = typeof result === "string" ? "" : String(result?.pagination_info ?? "");
  return /`([^`]+)`/.exec(info)?.[1] ?? null;
}

async function search(
  ctx: PollContext,
  query: string,
  extra: Record<string, unknown>,
  pages: number,
) {
  const messages: SlackMessage[] = [];
  let cursor: string | null = null;
  let more = false;
  for (let page = 0; page < pages; page++) {
    const result = await call(ctx, "slack_search_public_and_private", {
      query,
      content_types: "messages",
      sort: "timestamp",
      response_format: "detailed",
      include_context: false,
      include_bots: true,
      limit: 20,
      ...extra,
      ...(cursor ? { cursor } : {}),
    });
    const batch = parseSearch(typeof result === "string" ? result : result?.results);
    messages.push(...batch);
    cursor = cursorOf(result);
    more = Boolean(cursor) && batch.length > 0;
    if (!more) break;
  }
  return { messages, more };
}

async function resolveChannel(ctx: PollContext, name: string): Promise<string> {
  const wanted = name.replace(/^#/, "").toLowerCase();
  const result = await call(ctx, "slack_search_channels", {
    query: wanted,
    channel_types: "public_channel,private_channel",
    limit: 20,
    response_format: "detailed",
  });
  const text = typeof result === "string" ? result : String(result?.results ?? "");
  const found: { name: string; id: string }[] = [];
  for (const block of text.split(/^### Result \d+ of \d+\s*$/m).slice(1)) {
    const n = /^Name:\s*#?(.*)$/m.exec(block)?.[1].trim();
    const id =
      /\/archives\/([A-Z0-9]+)/.exec(block)?.[1] ?? /\(ID:\s*([A-Z0-9]+)\)/.exec(block)?.[1];
    if (n && id) found.push({ name: n, id });
  }
  const exact = found.find((c) => c.name.toLowerCase() === wanted);
  if (exact) return exact.id;
  if (found.length === 1) return found[0].id;
  throw new Error(
    found.length === 0
      ? `No Slack channel matched #${wanted}`
      : `#${wanted} is ambiguous: ${found.map((c) => `#${c.name}`).join(", ")}`,
  );
}

function toEvent(
  m: SlackMessage,
  channel: string,
  me: string | undefined,
  ws?: string,
): WatchEvent {
  const reply = Boolean(m.threadTs && m.threadTs !== m.ts);
  return {
    id: m.ts,
    ts: Math.round(Number(m.ts) * 1000),
    kind: reply ? "reply" : "message",
    actor: m.user || undefined,
    self: Boolean(me && m.userId === me),
    bot: isBot(m),
    text: m.text || "(file)",
    url: m.permalink || permalink(ws, channel, m.ts, m.threadTs),
  };
}

export const slack: Source = {
  name: "slack",
  describe:
    "Slack permalink, channel id (C…/D…/G…), #channel, slack:<channel>[/<thread_ts>] · new messages and thread replies",
  every: "2m",
  match(given) {
    const input = /^slack:https?:/.test(given) ? given.slice(6) : given;
    const channelLink = CHANNEL_URL_RE.exec(input);
    if (channelLink) return channelRef(channelLink[2], input, channelLink[1]);
    const link = PERMALINK_RE.exec(input);
    if (link) {
      const [, ws, channel, sec, micro] = link;
      const ts = `${sec}.${micro}`;
      const threadParam = /[?&]thread_ts=([\d.]+)/.exec(input)?.[1];
      if (threadParam) return threadRef(channel, threadParam, input, ws);
      if (channel.startsWith("D")) return channelRef(channel, input, ws);
      return threadRef(channel, ts, input, ws);
    }
    const raw = input.startsWith("slack:") ? input.slice(6) : input;
    const named = /^#([a-z0-9][a-z0-9_.-]*)$/i.exec(raw);
    if (named) {
      const name = named[1].toLowerCase();
      return {
        source: "slack",
        key: `#${name}`,
        label: `#${name}`,
        url: input,
        mode: "channel",
        name,
      };
    }
    if (ID_RE.test(raw)) return channelRef(raw, input);
    if (input.startsWith("slack:")) {
      const parts = /^([CDG][A-Z0-9]{6,})\/(p?[\d.]+)$/.exec(raw);
      const ts = parts ? normTs(parts[2]) : null;
      if (parts && ts) return threadRef(parts[1], ts, input);
    }
    return null;
  },
  async poll(ref, state, ctx) {
    const prev = state as SlackState | undefined;
    const since = prev ? prev.cursor - (prev.behind ? 0 : OVERLAP_S) : ctx.since / 1000;
    const next: SlackState = {
      cursor: prev?.cursor ?? ctx.since / 1000,
      me: prev?.me,
      channelId: prev?.channelId,
      label: prev?.label,
      ws: prev?.ws ?? (ref.ws as string | undefined) ?? wsFrom(ref.url),
    };
    const meP = next.me ? Promise.resolve(next.me) : whoAmI(ctx);
    let events: WatchEvent[] = [];

    if (ref.mode === "thread") {
      const channel = String(ref.channel);
      const threadTs = String(ref.threadTs);
      const read = async () => {
        let text = "";
        let cursor: string | null = null;
        for (let page = 0; page < MAX_THREAD_PAGES; page++) {
          const result = await call(ctx, "slack_read_thread", {
            channel_id: channel,
            message_ts: threadTs,
            limit: 100,
            response_format: "detailed",
            ...(cursor ? { cursor } : {}),
          });
          text += `\n${typeof result === "string" ? result : String(result?.messages ?? "")}`;
          cursor = cursorOf(result);
          if (!cursor) break;
        }
        return text;
      };
      // Bare inputs carry no workspace: learn it once from any search permalink in the channel.
      const probe =
        !next.ws || (channel.startsWith("D") && !next.label)
          ? search(ctx, `in:<#${channel}>`, { sort_dir: "desc" }, 1).catch(() => null)
          : Promise.resolve(null);
      const [text, me, probed] = await Promise.all([read(), meP, probe]);
      next.me = me;
      const first = probed?.messages[0];
      if (first) next.ws ??= wsFrom(first.permalink);
      const { channelName, messages } = parseThread(text, channel, threadTs);
      const seen = new Set<string>();
      const unique = messages.filter((m) => !seen.has(m.ts) && seen.add(m.ts));
      const parent = unique.find((m) => m.ts === threadTs);
      const where =
        channelName && channelName !== "DM"
          ? `#${channelName}`
          : first
            ? conversationLabel(first, me).replace(/^Slack /, "")
            : channel.startsWith("D")
              ? "DM"
              : channel;
      next.label = `thread in ${where}${parent?.text ? `: ${firstWords(parent.text)}` : ""}`;
      events = unique
        .filter((m) => Number(m.ts) > since)
        .map((m) => toEvent(m, channel, me, next.ws));
    } else {
      let channel = (ref.channel as string | undefined) ?? next.channelId;
      if (!channel) channel = await resolveChannel(ctx, String(ref.name));
      next.channelId = channel;
      const [found, me] = await Promise.all([
        search(
          ctx,
          `in:<#${channel}>`,
          { after: String(Math.floor(since)), sort_dir: "asc" },
          MAX_PAGES,
        ),
        meP,
      ]);
      next.me = me;
      next.behind = found.more || undefined;
      const messages = found.messages.filter((m) => Number(m.ts) > since);
      let labelFrom = messages[0];
      if (!labelFrom && !next.label) {
        const probe = await search(ctx, `in:<#${channel}>`, { sort_dir: "desc" }, 1).catch(
          () => null,
        );
        labelFrom = probe?.messages[0] as SlackMessage;
      }
      if (labelFrom) {
        next.label = conversationLabel(labelFrom, me);
        next.ws ??= wsFrom(labelFrom.permalink);
      }
      events = messages.map((m) => toEvent(m, channel, me, next.ws));
    }

    const newest = events.reduce((max, e) => Math.max(max, e.ts / 1000), next.cursor);
    next.cursor = newest;
    return { events, state: next, label: next.label };
  },
};
