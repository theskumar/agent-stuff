import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { PollContext, Ref } from "../types.ts";
import { LIMITS, notion, pickBlocks } from "./notion.ts";

const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures/notion");
const fixture = (name: string) => fs.readFileSync(path.join(DIR, name), "utf8");

const PAGE = "0123abcd-0000-4000-8000-00000000beef";
const PAGE_HEX = PAGE.replace(/-/g, "");
const block = (n: number) => `b0000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const CHILDREN: Record<string, string> = {
  [PAGE]: "children-page.json",
  [block(5)]: "children-toggle.json",
  [block(6)]: "children-columns.json",
  [block(61)]: "children-column-61.json",
  [block(62)]: "children-column-62.json",
};
const EMPTY = JSON.stringify({ object: "list", results: [], has_more: false, next_cursor: null });

/** Fake ctx.run for `ntn whoami` and `ntn api <path> -X GET key==value ...`; records every call. */
function fakeCtx(
  pageFile: string,
  commentsFile: string,
  opts: { since?: string; failOn?: string } = {},
) {
  const calls: string[][] = [];
  const comments = JSON.parse(fixture(commentsFile)) as Record<string, unknown>;
  const byBlock: Record<string, unknown> = {
    [PAGE]: comments.page,
    [block(1)]: comments.b1,
    [block(4)]: comments.table,
    [block(41)]: comments.row,
  };
  const ctx: PollContext = {
    since: Date.parse(opts.since ?? "2026-03-01T00:00:00Z"),
    log: () => {},
    run: async (cmd, args, runOpts) => {
      assert.match(cmd, /ntn$/);
      assert.equal(runOpts?.input, "", "stdin is closed so ntn doesn't wait for a body");
      calls.push(args);
      if (args[0] === "whoami") return fixture("whoami.txt");
      assert.equal(args[0], "api");
      assert.deepEqual(args.slice(2, 4), ["-X", "GET"], "read-only");
      const apiPath = args[1];
      if (apiPath === `v1/pages/${PAGE}`) return fixture(pageFile);
      if (apiPath === `v1/blocks/${block(41)}`) return fixture("block-41.json");
      const kids = /^v1\/blocks\/([^/]+)\/children$/.exec(apiPath);
      if (kids) {
        const file = CHILDREN[kids[1]];
        if (!file) throw new Error(`should not list children of ${kids[1]}`);
        return fixture(file);
      }
      if (apiPath === "v1/comments") {
        const id = args.find((a) => a.startsWith("block_id=="))?.slice(10) ?? "";
        if (id === opts.failOn) throw new Error("ntn api v1/comments: 502");
        return byBlock[id] ? JSON.stringify(byBlock[id]) : EMPTY;
      }
      throw new Error(`unexpected call ${args.join(" ")}`);
    },
  };
  return { ctx, calls };
}

const commentCalls = (calls: string[][]) =>
  calls
    .filter((a) => a[1] === "v1/comments")
    .map((a) => a.find((x) => x.startsWith("block_id=="))?.slice(10));
const listCalls = (calls: string[][]) => calls.filter((a) => a[1]?.endsWith("/children"));

function ref(): Ref {
  const r = notion.match(`https://app.notion.com/p/example/Launch-Plan-${PAGE_HEX}`);
  assert.ok(r);
  return r;
}

test("match: page URLs in every form and notion:<id>", () => {
  const forms = [
    `https://app.notion.com/p/example/Launch-Plan-${PAGE_HEX}`,
    `https://app.notion.com/p/${PAGE_HEX}?pvs=204`,
    `https://www.notion.so/example/Launch-Plan-${PAGE_HEX}?pvs=4#b00000000000400080000000000000001`,
    `https://www.notion.so/${PAGE_HEX}`,
    `https://notion.so/example/${PAGE_HEX}`,
    `https://example.notion.site/Launch-Plan-${PAGE_HEX}`,
    `https://www.notion.so/example/ffffffffffffffffffffffffffffffff?v=1111111111111111111111111111111&p=${PAGE_HEX}&pm=s`,
    `notion:${PAGE_HEX}`,
    `notion:${PAGE}`,
  ];
  for (const input of forms) {
    const r = notion.match(input);
    assert.equal(r?.key, PAGE, input);
    assert.equal(r?.source, "notion");
    assert.equal(r?.url, input);
  }
  assert.equal(notion.match(forms[0])?.label, "Notion: Launch Plan");
  assert.equal(notion.match(forms[1])?.label, "Notion: page 0123abcd");
});

test("match: rejects non-Notion inputs", () => {
  for (const input of [
    `https://example.com/${PAGE_HEX}`,
    "https://www.notion.so/example/Launch-Plan",
    "notion:not-an-id",
    PAGE_HEX,
    "ACME-12",
  ]) {
    assert.equal(notion.match(input), null, input);
  }
});

test("first poll: baseline of comments and edit after the watch start; bounded block scan", async () => {
  const { ctx, calls } = fakeCtx("page-1.json", "comments-1.json");
  const r = await notion.poll(ref(), undefined, ctx);
  assert.equal(r.label, "Notion: Launch Plan");
  assert.equal(r.ended, undefined);
  const by = new Map(r.events.map((e) => [e.id, e]));
  assert.deepEqual([...by.keys()].sort(), [
    "comment:c0000000-0000-4000-8000-000000000001",
    "comment:c0000000-0000-4000-8000-000000000002",
    "edit:2026-03-01T10:00:00.000Z",
  ]);
  const c1 = by.get("comment:c0000000-0000-4000-8000-000000000001");
  assert.equal(c1?.kind, "comment");
  assert.equal(c1?.actor, "Jordan Lee");
  assert.equal(c1?.self, false);
  assert.equal(c1?.bot, false);
  assert.equal(c1?.text, 'on "Ship the beta on Friday after the final QA…": Is Friday realistic?');
  assert.equal(
    c1?.url,
    `https://app.notion.com/p/Launch-Plan-${PAGE_HEX}?d=d0000000000040008000000000000001#b0000000000040008000000000000001`,
  );
  const c2 = by.get("comment:c0000000-0000-4000-8000-000000000002");
  assert.equal(c2?.self, true);
  assert.match(c2?.text ?? "", /^↳ reply on "Ship the beta/);
  const edit = by.get("edit:2026-03-01T10:00:00.000Z");
  assert.equal(edit?.kind, "edit");
  assert.equal(edit?.self, true);
  assert.equal(edit?.text, "Page edited by Alex Rivera");

  // Scan: top level plus one level; columns are see-through; tables, sub-pages and depth 2 are not expanded.
  const listed = listCalls(calls).map((a) => a[1]);
  assert.deepEqual(
    listed.sort(),
    [PAGE, block(5), block(6), block(61), block(62)].map((id) => `v1/blocks/${id}/children`).sort(),
  );
  // Comments: page, text blocks, the table (which answers for its rows); not rows, dividers, spacers, layout.
  const asked = commentCalls(calls);
  assert.deepEqual(
    [...asked].sort(),
    [PAGE, block(1), block(2), block(4), block(5), block(51), block(611), block(621)].sort(),
  );
});

test("second poll: new comments (row via its table), self integration, bot, edit by someone else", async () => {
  const first = await notion.poll(ref(), undefined, fakeCtx("page-1.json", "comments-1.json").ctx);
  const { ctx, calls } = fakeCtx("page-2.json", "comments-2.json");
  const r = await notion.poll(ref(), first.state, ctx);
  assert.ok(!calls.some((a) => a[0] === "whoami"), "identity is cached");
  assert.ok(listCalls(calls).length > 0, "page edited, so blocks are listed again");
  const row = r.events.filter((e) => e.id === "comment:c0000000-0000-4000-8000-000000000003");
  assert.equal(row.length, 1);
  assert.ok(!commentCalls(calls).includes(block(41)), "rows are not asked");
  assert.ok(
    calls.some((a) => a[1] === `v1/blocks/${block(41)}`),
    "row snippet fetched once",
  );
  assert.equal(row[0].text, 'on "Owner Alex": Should this be Jordan?');
  assert.equal(row[0].actor, "Casey Kim");
  const bot = r.events.find((e) => e.id === "comment:c0000000-0000-4000-8000-000000000004");
  assert.equal(bot?.bot, true);
  assert.equal(bot?.self, false);
  const mine = r.events.find((e) => e.id === "comment:c0000000-0000-4000-8000-000000000005");
  assert.equal(mine?.self, true, "comments by the ntn integration count as self");
  assert.equal(mine?.bot, false);
  const edit = r.events.find((e) => e.kind === "edit");
  assert.equal(edit?.id, "edit:2026-03-02T09:00:00.000Z");
  assert.equal(edit?.self, false);
  assert.equal(edit?.text, "Page edited by Casey Kim", "editor named from a comment author");
});

test("unchanged page: block ids come from the cache, no listing calls", async () => {
  const first = await notion.poll(ref(), undefined, fakeCtx("page-1.json", "comments-1.json").ctx);
  const { ctx, calls } = fakeCtx("page-1.json", "comments-1.json");
  const r = await notion.poll(ref(), first.state, ctx);
  assert.equal(listCalls(calls).length, 0);
  assert.equal(commentCalls(calls).length, 8);
  // Overlap is fine (core dedupes); ids stay stable across polls.
  assert.deepEqual(
    r.events.map((e) => e.id).sort(),
    first.events
      .map((e) => e.id)
      .concat("comment:c0000000-0000-4000-8000-000000000000")
      .sort(),
  );
});

test("a failing block is skipped; most failing throws", async () => {
  const first = await notion.poll(ref(), undefined, fakeCtx("page-1.json", "comments-1.json").ctx);
  const one = await notion.poll(
    ref(),
    first.state,
    fakeCtx("page-1.json", "comments-1.json", { failOn: block(2) }).ctx,
  );
  assert.ok(one.events.length > 0);
  const { ctx } = fakeCtx("page-1.json", "comments-1.json");
  const broken: PollContext = {
    ...ctx,
    run: async (cmd, args, o) => {
      if (args[1] === "v1/comments") throw new Error("rate limited");
      return ctx.run(cmd, args, o);
    },
  };
  await assert.rejects(notion.poll(ref(), first.state, broken), /comments failed on 8 of 8/);
});

/** Run fn with short time limits, restoring the real ones after. */
async function withLimits<T>(limits: Partial<typeof LIMITS>, fn: () => Promise<T>): Promise<T> {
  const saved = { ...LIMITS };
  Object.assign(LIMITS, limits);
  try {
    return await fn();
  } finally {
    Object.assign(LIMITS, saved);
  }
}

const never = () => new Promise<string>(() => {});

test("timeout: a hung ntn call is abandoned even if it never settles; the rest still report", async () => {
  const first = await notion.poll(ref(), undefined, fakeCtx("page-1.json", "comments-1.json").ctx);
  const { ctx } = fakeCtx("page-1.json", "comments-1.json");
  const hung: PollContext = {
    ...ctx,
    run: (cmd, args, o) =>
      args.includes(`block_id==${block(2)}`) ? never() : ctx.run(cmd, args, o),
  };
  const started = Date.now();
  const r = await withLimits({ callMs: 50, graceMs: 20 }, () =>
    notion.poll(ref(), first.state, hung),
  );
  assert.ok(Date.now() - started < 1000, "does not wait on the hung call");
  assert.ok(r.events.some((e) => e.id === "comment:c0000000-0000-4000-8000-000000000001"));
});

test("timeout: a hung page fetch fails the poll quickly instead of blocking it", async () => {
  const { ctx } = fakeCtx("page-1.json", "comments-1.json");
  const hung: PollContext = { ...ctx, run: () => never() };
  const started = Date.now();
  await withLimits({ callMs: 50, graceMs: 20 }, () =>
    assert.rejects(notion.poll(ref(), undefined, hung), /no answer after 50ms/),
  );
  assert.ok(Date.now() - started < 1000);
});

test("timeout: the poll's time limit skips unasked blocks without counting them as failed", async () => {
  const first = await notion.poll(ref(), undefined, fakeCtx("page-1.json", "comments-1.json").ctx);
  const { ctx, calls } = fakeCtx("page-1.json", "comments-1.json");
  const logs: string[] = [];
  const slow: PollContext = {
    ...ctx,
    log: (m) => logs.push(m),
    run: async (cmd, args, o) => {
      const quick = [`block_id==${PAGE}`, `block_id==${block(1)}`];
      if (args[1] === "v1/comments" && !quick.some((q) => args.includes(q)))
        await new Promise((r) => setTimeout(r, 400));
      return ctx.run(cmd, args, o);
    },
  };
  // The page and block 1 answer at once; the other blocks are slower than the poll's limit.
  const started = Date.now();
  const r = await withLimits({ pollMs: 120, callMs: 1000, graceMs: 20 }, () =>
    notion.poll(ref(), first.state, slow),
  );
  assert.ok(Date.now() - started < 400, "stops at the poll's limit");
  assert.ok(r.events.some((e) => e.id === "comment:c0000000-0000-4000-8000-000000000001"));
  assert.equal(commentCalls(calls).length, 2, "only the quick calls answered");
  assert.ok(
    logs.some((m) => /out of time, 6 blocks wait/.test(m)),
    "slow blocks wait for the next poll",
  );
  // Nothing answering in time is an error, not a quiet page.
  const stuck: PollContext = {
    ...ctx,
    run: async (cmd, args, o) => {
      if (args[1] === "v1/comments") await new Promise((r) => setTimeout(r, 400));
      return ctx.run(cmd, args, o);
    },
  };
  await withLimits({ pollMs: 120, callMs: 1000, graceMs: 20 }, () =>
    assert.rejects(notion.poll(ref(), first.state, stuck), /no comment calls answered/),
  );
});

test("a trashed page ends the watch", async () => {
  const r = await notion.poll(ref(), undefined, fakeCtx("page-trash.json", "comments-2.json").ctx);
  assert.equal(r.ended, "page moved to trash");
});

test("pickBlocks: first poll asks all; later polls ask hot blocks plus a rotating slice", () => {
  const blocks = Array.from({ length: 200 }, (_, i) => `blk${i}`);
  assert.equal(pickBlocks(blocks, [], 0, true).ask.length, 200);
  const small = pickBlocks(blocks.slice(0, 50), ["blk3"], 0, false);
  assert.equal(small.ask.length, 50, "small pages are asked in full");
  assert.equal(small.ask[0], "blk3");
  const hot = ["blk150", "blk7"];
  const a = pickBlocks(blocks, hot, 0, false);
  assert.equal(a.ask.length, 79, "budget of 80 calls with the page");
  assert.deepEqual(a.ask.slice(0, 2), hot);
  assert.equal(a.cursor, 77);
  const seen = new Set(a.ask);
  let cursor = a.cursor;
  for (let i = 0; i < 2; i++) {
    const next = pickBlocks(blocks, hot, cursor, false);
    assert.deepEqual(next.ask.slice(0, 2), hot, "hot blocks every poll");
    for (const id of next.ask) seen.add(id);
    cursor = next.cursor;
  }
  assert.equal(seen.size, 200, "every block is asked within ceil(200 / 77) polls");
  const manyHot = pickBlocks(blocks, blocks.slice(0, 90), 0, false);
  assert.equal(
    manyHot.ask.length,
    90 + 20,
    "rotation keeps a minimum slice even with many hot blocks",
  );
});
