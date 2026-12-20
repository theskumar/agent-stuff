/**
 * notion: comments and edits on a Notion page, read through the ntn CLI's public-API passthrough (the
 * tool behind the notion skill's notion.js; called directly so a minimal PATH can't break it). Read-only.
 *
 * Inputs: page URLs on notion.so, app.notion.com or *.notion.site (".../<Title>-<32hex>", bare
 * ".../<32hex>", "?p=<32hex>" peeks; query strings and #block anchors are ignored) and notion:<id>.
 *
 * Events: new comments (kind "comment"), page-level and inline discussions on blocks, with a few words of
 * the block they sit on; replies are prefixed "↳ reply". self = the ntn user or its integration, bot =
 * other integrations. A page edit signal (kind "edit", id "edit:<last_edited_time>") whenever
 * last_edited_time moves, "Page edited by <name>", self when the editor is the ntn user. Ends when the
 * page is moved to trash.
 *
 * Cost: the API lists comments per block (each call is an ntn process, about 0.1s CPU), so:
 * - Blocks: top-level blocks plus one level of children (columns are see-through; a table answers for its
 *   rows), at most 200 blocks and 30 expanded parents. Listed again only when last_edited_time moves.
 * - The first poll asks every block, so the baseline knows every open discussion (a 200-block page takes
 *   about 20s). Later polls ask at most 80: the page, blocks with discussions ("hot", so replies are
 *   prompt), then the next slice of the other blocks in rotation. A new discussion on a quiet block of a
 *   long page can take ceil(blocks / 80) polls to surface; pages under ~80 blocks are fully asked each poll.
 * - Snippets are kept only for blocks that carry comments; one GET per newly commented block.
 * - Time: each ntn call gets LIMITS.callMs and the whole poll LIMITS.pollMs, enforced here even when ntn
 *   hangs and ignores its kill (the runner's check timeout is 120s, and a hung check stalls every job).
 *   Blocks not asked before the poll's time runs out wait for the next poll; they don't count as failed.
 *
 * State: {edited, title, me: {user, bot, name}, blocks: [ids], hot: [ids], cursor, snip: {id: text},
 * users: {id: name}, capped}.
 *
 * Limits: deeper blocks (a toggle inside a toggle, sub-pages) are not scanned; the API returns only
 * unresolved discussions, so a comment added and resolved between polls is missed; edited comments are
 * not re-reported; the first 100 comments per block. The API can't resolve user ids to names (personal
 * token), so editor names come from comment authors and @-mentions seen on the page, else "someone".
 * Edit times are minute-granular, so a burst of edits yields one event per poll.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { PollContext, PollResult, Ref, Source, WatchEvent } from "../types.ts";

const MAX_BLOCKS = 200;
const MAX_PARENTS = 30;
/** Comment calls per poll after the first; hot blocks always get one, the rest rotate. */
const BUDGET = 80;
const MIN_ROTATE = 20;
const MAX_SNIPPET_FETCH = 10;
const CONCURRENCY = 8;
const SNIPPET = 48;
/** Hard time limits (ms); mutable for tests. */
export const LIMITS = { callMs: 20_000, pollMs: 75_000, graceMs: 2_000 };

class OutOfTime extends Error {}

/**
 * ctx with a deadline: every run gets at most LIMITS.callMs and never outlives the poll. The timer rejects
 * even if the child never closes its pipes (ctx.run only settles once they close).
 */
function bounded(ctx: PollContext, deadline: number): PollContext {
  return {
    ...ctx,
    run: (cmd, args, opts = {}) => {
      const left = deadline - Date.now();
      if (left <= 0) return Promise.reject(new OutOfTime("notion: poll time limit reached"));
      const ms = Math.max(1, Math.min(opts.timeoutMs ?? LIMITS.callMs, LIMITS.callMs, left));
      // Cut short by the poll's limit rather than its own: the call did not fail, it ran out of time.
      const late = (error: unknown) =>
        Date.now() >= deadline ? new OutOfTime("notion: poll time limit reached") : error;
      return new Promise<string>((resolve, reject) => {
        const timer = setTimeout(
          () =>
            reject(
              late(new Error(`${cmd} ${args.slice(0, 2).join(" ")}: no answer after ${ms}ms`)),
            ),
          ms + LIMITS.graceMs,
        );
        ctx.run(cmd, args, { ...opts, timeoutMs: ms }).then(
          (out) => {
            clearTimeout(timer);
            resolve(out);
          },
          (error) => {
            clearTimeout(timer);
            reject(late(error));
          },
        );
      });
    },
  };
}
/**
 * Not expanded: sub-pages and synced content live elsewhere; asking a table for comments also returns its
 * rows' comments, so rows need no calls of their own.
 */
const NO_EXPAND = new Set([
  "child_page",
  "child_database",
  "synced_block",
  "link_to_page",
  "table",
]);
/** Layout wrappers: expand through them without spending the one level of depth. */
const TRANSPARENT = new Set(["column_list", "column"]);
/** Blocks nobody comments on; skip the comments call. */
const NO_COMMENTS = new Set([
  "divider",
  "breadcrumb",
  "table_of_contents",
  "column_list",
  "column",
  "child_page",
]);

const HEX32 = /([0-9a-f]{32})(?![0-9a-f])/i;
const UUID = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i;

function ntn(): string {
  const local = path.join(os.homedir(), ".local/bin/ntn");
  return fs.existsSync(local) ? local : "ntn";
}

function uuid(hex: string): string {
  const h = hex.replace(/-/g, "").toLowerCase();
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

const bare = (id: string) => id.replace(/-/g, "");

function findId(text: string): string | null {
  const m = UUID.exec(text) ?? HEX32.exec(text);
  return m ? uuid(m[1]) : null;
}

// ---------- match ----------

export function matchNotion(input: string): Ref | null {
  const text = input.trim();
  if (/^notion:/i.test(text)) {
    const id = findId(text.slice(7));
    return id ? pageRef(id, text, undefined) : null;
  }
  let u: URL;
  try {
    u = new URL(text);
  } catch {
    return null;
  }
  if (!/(^|\.)(notion\.so|notion\.com|notion\.site)$/i.test(u.hostname)) return null;
  const peek = u.searchParams.get("p");
  if (peek && findId(peek)) return pageRef(findId(peek) as string, text, undefined);
  const last = u.pathname.split("/").filter(Boolean).pop() ?? "";
  const id = findId(last);
  if (!id) return null;
  const slug = last.replace(UUID, "").replace(HEX32, "").replace(/-+$/, "");
  return pageRef(id, text, slug ? decodeURIComponent(slug).replace(/-/g, " ") : undefined);
}

function pageRef(id: string, url: string, title: string | undefined): Ref {
  return {
    source: "notion",
    key: id,
    label: `Notion: ${title ?? `page ${id.slice(0, 8)}`}`,
    url,
    page: id,
  };
}

// ---------- API ----------

interface RichText {
  plain_text?: string;
  mention?: { type?: string; user?: { id?: string; name?: string } };
}

interface Block {
  id: string;
  type: string;
  has_children?: boolean;
  [type: string]: unknown;
}

interface Comment {
  id: string;
  discussion_id: string;
  created_time: string;
  created_by?: { id?: string; object?: string };
  display_name?: { type?: string; resolved_name?: string };
  parent?: { type?: string; block_id?: string; page_id?: string };
  rich_text?: RichText[];
}

interface Page {
  id: string;
  url?: string;
  last_edited_time: string;
  last_edited_by?: { id?: string; object?: string };
  in_trash?: boolean;
  archived?: boolean;
  properties?: Record<string, { type?: string; title?: RichText[] }>;
}

interface Me {
  user?: string;
  bot?: string;
  name?: string;
}

export interface NotionState {
  edited: string;
  title: string;
  me: Me;
  /** Block ids asked for comments (the page itself is always asked too). */
  blocks: string[];
  /** Blocks whose last ask returned comments: asked every poll. */
  hot: string[];
  /** Rotation position in the non-hot blocks. */
  cursor: number;
  /** Snippet of each block that carries a comment. */
  snip: Record<string, string>;
  users: Record<string, string>;
  capped?: boolean;
}

async function api<T>(
  ctx: PollContext,
  apiPath: string,
  query: Record<string, string | number> = {},
): Promise<T> {
  const args = [
    "api",
    apiPath,
    "-X",
    "GET",
    ...Object.entries(query).map(([k, v]) => `${k}==${v}`),
  ];
  // An open stdin makes ntn wait for a request body; close it.
  return JSON.parse(await ctx.run(ntn(), args, { timeoutMs: LIMITS.callMs, input: "" })) as T;
}

async function whoami(ctx: PollContext): Promise<Me> {
  try {
    const f = (await ctx.run(ntn(), ["whoami"], { timeoutMs: 20_000, input: "" }))
      .trim()
      .split("\t");
    // bot_id, bot_name, bot_type, email, workspace_id, workspace_name, user_id, user_name, owner_type
    return { bot: f[0] || undefined, user: f[6] || undefined, name: f[7] || undefined };
  } catch (error) {
    ctx.log(`ntn whoami failed: ${error instanceof Error ? error.message : error}`);
    return {};
  }
}

async function pool<T, R>(items: T[], n: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, worker));
  return out;
}

async function children(ctx: PollContext, id: string, max: number): Promise<Block[]> {
  const all: Block[] = [];
  let cursor: string | undefined;
  do {
    const query: Record<string, string | number> = { page_size: Math.min(100, max - all.length) };
    if (cursor) query.start_cursor = cursor;
    const r = await api<{ results: Block[]; has_more?: boolean; next_cursor?: string | null }>(
      ctx,
      `v1/blocks/${id}/children`,
      query,
    );
    all.push(...r.results);
    cursor = r.has_more && r.next_cursor ? r.next_cursor : undefined;
  } while (cursor && all.length < max);
  return all;
}

function blockText(b: Block): string {
  const body = b[b.type] as
    | { rich_text?: RichText[]; cells?: RichText[][]; title?: string }
    | undefined;
  if (!body) return "";
  if (typeof body.title === "string") return body.title;
  const plain = (runs: RichText[]) => runs.map((r) => r.plain_text ?? "").join("");
  const text = body.rich_text ? plain(body.rich_text) : (body.cells ?? []).map(plain).join(" ");
  return text.replace(/\s+/g, " ").trim();
}

function snippet(text: string): string {
  return text.length > SNIPPET ? `${text.slice(0, SNIPPET).replace(/\s+\S*$/, "")}…` : text;
}

/** Names from @-mentions, so editors can be named without the users API. */
function harvest(users: Record<string, string>, runs: RichText[] | undefined): void {
  for (const r of runs ?? []) {
    const u = r.mention?.type === "user" ? r.mention.user : undefined;
    if (u?.id && u.name) users[u.id] = u.name;
  }
}

/** Top-level blocks plus one level of children, bounded; columns are see-through. */
export async function scanBlocks(
  ctx: PollContext,
  pageId: string,
  users: Record<string, string>,
): Promise<{ blocks: string[]; text: Map<string, string>; capped: boolean }> {
  const top = await children(ctx, pageId, MAX_BLOCKS);
  const found: Block[] = [...top];
  let capped = top.length >= MAX_BLOCKS;
  // [block, depth left]; transparent wrappers keep the depth.
  let frontier: [Block, number][] = top.map((b) => [b, 1]);
  let parents = 0;
  while (frontier.length) {
    const expand = frontier.filter(
      ([b, depth]) =>
        b.has_children && !NO_EXPAND.has(b.type) && (depth > 0 || TRANSPARENT.has(b.type)),
    );
    if (expand.length + parents > MAX_PARENTS) capped = true;
    const take = expand.slice(0, Math.max(0, MAX_PARENTS - parents));
    parents += take.length;
    const kids = await pool(take, CONCURRENCY, async ([b, depth]) => {
      const left = MAX_BLOCKS - found.length;
      if (left <= 0) return [] as [Block, number][];
      const list = await children(ctx, b.id, Math.min(100, left));
      const next = TRANSPARENT.has(b.type) ? depth : depth - 1;
      return list.map((k) => [k, next] as [Block, number]);
    });
    frontier = [];
    for (const list of kids) {
      for (const item of list) {
        if (found.length >= MAX_BLOCKS) {
          capped = true;
          break;
        }
        found.push(item[0]);
        frontier.push(item);
      }
    }
  }
  for (const b of found) {
    const body = b[b.type] as { rich_text?: RichText[]; cells?: RichText[][] } | undefined;
    harvest(users, body?.rich_text ?? body?.cells?.flat());
  }
  const text = new Map(found.map((b) => [b.id, snippet(blockText(b))]));
  return {
    blocks: found
      // Empty paragraphs (spacers) have nothing to anchor a comment to.
      .filter((b) => !NO_COMMENTS.has(b.type) && !(b.type === "paragraph" && !text.get(b.id)))
      .map((b) => b.id),
    text,
    capped,
  };
}

// ---------- events ----------

function pageTitle(p: Page): string {
  for (const prop of Object.values(p.properties ?? {})) {
    if (prop.type === "title") return (prop.title ?? []).map((r) => r.plain_text ?? "").join("");
  }
  return "";
}

export function commentEvents(
  comments: Comment[],
  state: Pick<NotionState, "me" | "snip" | "users">,
  pageUrl: string,
): WatchEvent[] {
  // The API lists a discussion oldest first, and times are minute-granular, so order marks the root.
  const first = new Map<string, string>();
  for (const c of comments) if (!first.has(c.discussion_id)) first.set(c.discussion_id, c.id);
  const mine = new Set([state.me.user, state.me.bot].filter(Boolean));
  return comments.map((c) => {
    const ts = Date.parse(c.created_time);
    const by = c.created_by?.id ?? "";
    const self = mine.has(by);
    const block = c.parent?.type === "block_id" ? c.parent.block_id : undefined;
    const body = (c.rich_text ?? [])
      .map((r) => r.plain_text ?? "")
      .join("")
      .trim();
    const where = block && state.snip[block] ? `on "${state.snip[block]}": ` : "";
    const reply = first.get(c.discussion_id) !== c.id ? "↳ reply " : "";
    const anchor = block ? `#${bare(block)}` : "";
    return {
      id: `comment:${c.id}`,
      ts,
      kind: "comment",
      actor:
        c.display_name?.resolved_name ||
        state.users[by] ||
        (self ? state.me.name : undefined) ||
        "someone",
      self,
      bot: !self && (c.display_name?.type === "integration" || c.created_by?.object === "bot"),
      text: `${reply}${where}${body}`,
      url: `${pageUrl.split(/[?#]/)[0]}?d=${bare(c.discussion_id)}${anchor}`,
    };
  });
}

export function editEvent(page: Page, state: Pick<NotionState, "me" | "users">): WatchEvent {
  const by = page.last_edited_by?.id ?? "";
  const self = Boolean(by) && (by === state.me.user || by === state.me.bot);
  const name = state.users[by] || (self ? state.me.name : undefined) || "someone";
  return {
    id: `edit:${page.last_edited_time}`,
    ts: Date.parse(page.last_edited_time),
    kind: "edit",
    actor: name,
    self,
    bot: !self && page.last_edited_by?.object === "bot",
    text: `Page edited by ${name}`,
    url: page.url,
  };
}

/** Which blocks to ask this poll: all on the first, else hot ones plus a rotating slice. */
export function pickBlocks(
  blocks: string[],
  hot: string[],
  cursor: number,
  first: boolean,
): { ask: string[]; cursor: number } {
  if (first) return { ask: blocks, cursor: 0 };
  const isHot = new Set(hot);
  const cold = blocks.filter((id) => !isHot.has(id));
  const room = Math.max(MIN_ROTATE, BUDGET - 1 - hot.length);
  if (cold.length <= room) return { ask: [...hot, ...cold], cursor: 0 };
  const start = cursor % cold.length;
  const slice = [...cold.slice(start), ...cold.slice(0, start)].slice(0, room);
  return { ask: [...hot, ...slice], cursor: (start + room) % cold.length };
}

async function poll(ref: Ref, state: unknown, outer: PollContext): Promise<PollResult> {
  const ctx = bounded(outer, Date.now() + LIMITS.pollMs);
  const prev = state as NotionState | undefined;
  const pageId = String(ref.page);
  const [page, me] = await Promise.all([
    api<Page>(ctx, `v1/pages/${pageId}`),
    prev?.me?.user ? Promise.resolve(prev.me) : whoami(ctx),
  ]);
  const title = pageTitle(page) || prev?.title || "";
  const users: Record<string, string> = { ...(prev?.users ?? {}) };
  let blocks = prev?.blocks;
  let capped = prev?.capped;
  let text = new Map<string, string>();
  if (!blocks || prev?.edited !== page.last_edited_time) {
    ({ blocks, text, capped } = await scanBlocks(ctx, pageId, users));
    ctx.log(`notion ${pageId}: listed ${blocks.length} blocks${capped ? " (capped)" : ""}`);
  }
  const known = new Set(blocks);
  const hot = (prev?.hot ?? []).filter((id) => known.has(id));
  const pick = pickBlocks(blocks, hot, prev?.cursor ?? 0, !prev);
  const ask = [pageId, ...pick.ask];
  const failed = new Set<string>();
  const skipped = new Set<string>();
  const lists = await pool(ask, CONCURRENCY, async (id) => {
    try {
      const r = await api<{ results: Comment[] }>(ctx, "v1/comments", {
        block_id: id,
        page_size: 100,
      });
      return r.results;
    } catch (error) {
      if (error instanceof OutOfTime) skipped.add(id);
      else failed.add(id);
      ctx.log(`notion comments ${id}: ${error instanceof Error ? error.message : error}`);
      return [] as Comment[];
    }
  });
  const asked = lists.length - skipped.size;
  if (failed.size > 0 && failed.size >= Math.max(1, asked / 2))
    throw new Error(`notion: comments failed on ${failed.size} of ${asked} blocks`);
  // Nothing answered in time: ntn is stuck or far too slow; say so rather than report a quiet page.
  if (skipped.size > 0 && asked - failed.size === 0)
    throw new Error(`notion: no comment calls answered within ${LIMITS.pollMs / 1000}s`);
  if (skipped.size) ctx.log(`notion ${pageId}: out of time, ${skipped.size} blocks wait`);
  // A failed or skipped hot block stays hot; otherwise hot = asked blocks that answered with comments.
  const nextHot = pick.ask.filter(
    (id, i) => lists[i + 1].length > 0 || ((failed.has(id) || skipped.has(id)) && hot.includes(id)),
  );
  // Dedupe by id: a table and its row can both return a row's comment.
  const comments = [...new Map(lists.flat().map((c) => [c.id, c])).values()];
  for (const c of comments) {
    if (c.created_by?.id && c.display_name?.type === "user" && c.display_name.resolved_name)
      users[c.created_by.id] = c.display_name.resolved_name;
    harvest(users, c.rich_text);
  }
  const snip = await snippets(ctx, comments, text, prev?.snip ?? {});
  // Keep the name map small: the newest 100 entries win.
  const trimmed = Object.fromEntries(Object.entries(users).slice(-100));
  const next: NotionState = {
    edited: page.last_edited_time,
    title,
    me,
    blocks,
    hot: nextHot,
    cursor: pick.cursor,
    snip,
    users: trimmed,
    capped,
  };
  const pageUrl = page.url ?? `https://www.notion.so/${bare(pageId)}`;
  let events = [...commentEvents(comments, next, pageUrl), editEvent(page, next)];
  if (!prev) events = events.filter((e) => e.ts > ctx.since);
  ctx.log(
    `notion ${pageId}: asked ${ask.length} of ${blocks.length + 1}, ${comments.length} comments, edited ${page.last_edited_time}`,
  );
  return {
    events,
    state: next,
    label: title ? `Notion: ${title}` : undefined,
    ended: page.in_trash || page.archived ? "page moved to trash" : undefined,
  };
}

/** Snippets for the blocks comments sit on: from the listing, the last state, else one GET each. */
async function snippets(
  ctx: PollContext,
  comments: Comment[],
  text: Map<string, string>,
  prev: Record<string, string>,
): Promise<Record<string, string>> {
  const ids = [
    ...new Set(
      comments.map((c) => (c.parent?.type === "block_id" ? c.parent.block_id : undefined)),
    ),
  ].filter((id): id is string => Boolean(id));
  const out: Record<string, string> = {};
  const missing: string[] = [];
  for (const id of ids) {
    const known = text.get(id) ?? prev[id];
    if (known !== undefined) out[id] = known;
    else missing.push(id);
  }
  await pool(missing.slice(0, MAX_SNIPPET_FETCH), CONCURRENCY, async (id) => {
    try {
      out[id] = snippet(blockText(await api<Block>(ctx, `v1/blocks/${id}`)));
    } catch (error) {
      ctx.log(`notion block ${id}: ${error instanceof Error ? error.message : error}`);
    }
  });
  return out;
}

export const notion: Source = {
  name: "notion",
  describe:
    "notion.so / app.notion.com page URL, notion:<id> · new comments (incl. inline) and page edits",
  every: "10m",
  match: matchNotion,
  poll,
};
