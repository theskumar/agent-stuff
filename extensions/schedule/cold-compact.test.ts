/**
 * Cold-cache compaction: the decision, and the input handler against a fake ctx.
 * Run: node --test extensions/schedule/cold-compact.test.ts
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-cold-compact-test-"));
process.env.PI_SCHEDULE_DIR = dir;

const cc = await import("./cold-compact.ts");

const MIN = 60_000;
const NOW = Date.parse("2026-12-12T10:00:00Z");
const SCHEDULED =
  '[scheduled · job mx77ie "watch: x" · every 5m · due 15:30] Watch saw new activity';
const settings = cc.DEFAULT_COLD_COMPACT;

function input(over: Partial<Parameters<typeof cc.decideColdCompact>[0]> = {}) {
  return {
    text: SCHEDULED,
    source: "rpc",
    now: NOW,
    lastRequestAt: NOW - 120 * MIN,
    contextTokens: 114_000,
    lastIsCompaction: false,
    ...over,
  };
}

test("compacts a large scheduled prompt after the cache lifetime", () => {
  const d = cc.decideColdCompact(input(), settings);
  assert.equal(d.compact, true);
  if (d.compact) assert.equal(d.tokens, 114_000);
});

test("leaves a warm cache alone", () => {
  assert.deepEqual(cc.decideColdCompact(input({ lastRequestAt: NOW - 51 * MIN }), settings), {
    compact: false,
    reason: "cache still warm",
  });
});

test("skips small, unknown-size and already compacted contexts", () => {
  assert.equal(cc.decideColdCompact(input({ contextTokens: 40_000 }), settings).compact, false);
  assert.equal(cc.decideColdCompact(input({ contextTokens: null }), settings).compact, false);
  assert.equal(cc.decideColdCompact(input({ lastIsCompaction: true }), settings).compact, false);
  assert.equal(cc.decideColdCompact(input({ lastRequestAt: undefined }), settings).compact, false);
});

test("skips prompts that join a running turn", () => {
  const d = cc.decideColdCompact(input({ streamingBehavior: "followUp" }), settings);
  assert.equal(d.compact, false);
});

test("typed prompts only when enabled; idleMin 0 disables", () => {
  const typed = input({ text: "back from lunch", source: "interactive" });
  assert.equal(cc.decideColdCompact(typed, settings).compact, false);
  assert.equal(cc.decideColdCompact(typed, { ...settings, typed: true }).compact, true);
  assert.equal(cc.decideColdCompact(input(), { ...settings, idleMin: 0 }).compact, false);
});

test("settings fall back on bad values", () => {
  assert.deepEqual(cc.coldCompactSettings(undefined), settings);
  assert.deepEqual(cc.coldCompactSettings({ idleMin: -1, minTokens: "x", typed: 1 }), settings);
  assert.deepEqual(cc.coldCompactSettings({ idleMin: 30, minTokens: 10, typed: true }), {
    idleMin: 30,
    minTokens: 10,
    typed: true,
  });
});

test("last request time comes from assistant replies and usage entries", () => {
  const branch = [
    { type: "message", timestamp: "2026-12-12T07:00:00Z", message: { role: "assistant" } },
    { type: "usage", timestamp: "2026-12-12T07:30:00Z" },
    { type: "message", timestamp: "2026-12-12T08:00:00Z", message: { role: "user" } },
  ];
  assert.equal(cc.lastRequestTime(branch), Date.parse("2026-12-12T07:30:00Z"));
  assert.equal(cc.lastRequestTime([]), undefined);
});

function fakeCtx(opts: { lastAt: string; tokens: number | null; compactResult?: "ok" | "error" }) {
  const calls: string[] = [];
  const branch = [{ type: "message", timestamp: opts.lastAt, message: { role: "assistant" } }];
  const ctx = {
    hasUI: false,
    sessionManager: { getBranch: () => branch, getSessionId: () => "sess-1" },
    getContextUsage: () => ({ tokens: opts.tokens, contextWindow: 1_000_000, percent: null }),
    abort: () => calls.push("abort"),
    compact: (o: { onComplete?: () => void; onError?: (e: Error) => void }) => {
      calls.push("compact");
      setTimeout(() => {
        calls.push("compact-done");
        if (opts.compactResult === "error") o.onError?.(new Error("nope"));
        else o.onComplete?.();
      }, 20);
    },
  };
  return { ctx: ctx as any, calls };
}

test("handler waits for compaction before letting the prompt through", async () => {
  const lastAt = new Date(Date.now() - 3 * 60 * MIN).toISOString();
  const { ctx, calls } = fakeCtx({ lastAt, tokens: 114_000 });
  await cc.compactIfCold({ text: SCHEDULED, source: "rpc" }, ctx);
  calls.push("prompt");
  assert.deepEqual(calls, ["compact", "compact-done", "prompt"]);
  const logged = fs.readFileSync(path.join(dir, "cold-compact.jsonl"), "utf8").trim().split("\n");
  const last = JSON.parse(logged.at(-1) as string);
  assert.equal(last.outcome, "done");
  assert.equal(last.tokensBefore, 114_000);
});

test("handler does nothing on a warm cache or a typed prompt", async () => {
  const warm = fakeCtx({ lastAt: new Date(Date.now() - 10 * MIN).toISOString(), tokens: 114_000 });
  await cc.compactIfCold({ text: SCHEDULED, source: "rpc" }, warm.ctx);
  const cold = fakeCtx({
    lastAt: new Date(Date.now() - 3 * 60 * MIN).toISOString(),
    tokens: 114_000,
  });
  await cc.compactIfCold({ text: "hello", source: "interactive" }, cold.ctx);
  assert.deepEqual([...warm.calls, ...cold.calls], []);
});

test("a failed compaction still lets the prompt through", async () => {
  const lastAt = new Date(Date.now() - 3 * 60 * MIN).toISOString();
  const { ctx, calls } = fakeCtx({ lastAt, tokens: 114_000, compactResult: "error" });
  await cc.compactIfCold({ text: SCHEDULED, source: "rpc" }, ctx);
  assert.deepEqual(calls, ["compact", "compact-done"]);
});
