/**
 * Compact a cold conversation before a scheduled prompt reaches the model.
 *
 * A provider's prompt cache lasts a fixed time (about an hour through
 * claude-bridge). A scheduled prompt that lands after a long quiet spell
 * misses it and pays to write the whole context again. The session's
 * compaction (pi-blackhole when installed) is model-free, and the miss is
 * already certain, so compacting first makes that re-write smaller at no
 * extra cost. While the cache is still warm, compacting would throw away a
 * hit, so this only acts once the conversation has been idle past the cache
 * lifetime.
 *
 * Config, in ~/.pi/agent/schedule/config.json:
 *   "coldCompact": { "idleMin": 55, "minTokens": 60000, "typed": false }
 *   idleMin    minutes since the last model request; 0 turns this off
 *   minTokens  skip smaller contexts, where there is little to save
 *   typed      also compact before a typed prompt after a long break
 */

import fs from "node:fs";
import path from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import * as core from "./core.ts";
import { SCHEDULED_RE } from "./jobs.ts";

export interface ColdCompactSettings {
  idleMin: number;
  minTokens: number;
  typed: boolean;
}

export const DEFAULT_COLD_COMPACT: ColdCompactSettings = {
  idleMin: 55,
  minTokens: 60_000,
  typed: false,
};

const COMPACT_TIMEOUT_MS = 120_000;

export function coldCompactSettings(raw: unknown): ColdCompactSettings {
  const r = (raw && typeof raw === "object" ? raw : {}) as Partial<ColdCompactSettings>;
  const num = (v: unknown, d: number) =>
    typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : d;
  return {
    idleMin: num(r.idleMin, DEFAULT_COLD_COMPACT.idleMin),
    minTokens: num(r.minTokens, DEFAULT_COLD_COMPACT.minTokens),
    typed: typeof r.typed === "boolean" ? r.typed : DEFAULT_COLD_COMPACT.typed,
  };
}

export interface ColdInput {
  text: string;
  /** "interactive" | "rpc" | "extension" */
  source: string;
  /** Set while a run is streaming; such a prompt joins the run, so leave it alone. */
  streamingBehavior?: string;
  now: number;
  /** When the last model request on this branch finished (ms). */
  lastRequestAt?: number;
  /** Current context size; null or undefined when unknown (e.g. just compacted). */
  contextTokens?: number | null;
  /** The newest branch entry is already a compaction. */
  lastIsCompaction: boolean;
}

export type ColdDecision =
  | { compact: true; idleMs: number; tokens: number }
  | { compact: false; reason: string };

export function decideColdCompact(input: ColdInput, settings: ColdCompactSettings): ColdDecision {
  if (settings.idleMin <= 0) return { compact: false, reason: "disabled" };
  if (input.streamingBehavior) return { compact: false, reason: "run in progress" };
  const scheduled = SCHEDULED_RE.test(input.text);
  if (!scheduled && !settings.typed) return { compact: false, reason: "not a scheduled prompt" };
  if (input.lastIsCompaction) return { compact: false, reason: "already compacted" };
  if (input.lastRequestAt === undefined) return { compact: false, reason: "no earlier request" };
  const idleMs = input.now - input.lastRequestAt;
  if (idleMs < settings.idleMin * 60_000) return { compact: false, reason: "cache still warm" };
  const tokens = input.contextTokens;
  if (typeof tokens !== "number") return { compact: false, reason: "context size unknown" };
  if (tokens < settings.minTokens) return { compact: false, reason: "context small" };
  return { compact: true, idleMs, tokens };
}

interface BranchEntry {
  type: string;
  timestamp?: string;
  message?: { role?: string; stopReason?: string };
}

/**
 * The newest finished model request on the branch: an assistant reply, or a
 * usage entry such as Pi's cache warming, which also refreshes the cache.
 */
export function lastRequestTime(branch: readonly BranchEntry[]): number | undefined {
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i];
    const isRequest =
      (entry.type === "message" && entry.message?.role === "assistant") || entry.type === "usage";
    if (!isRequest || !entry.timestamp) continue;
    const at = Date.parse(entry.timestamp);
    if (Number.isFinite(at)) return at;
  }
  return undefined;
}

function lastIsCompaction(branch: readonly BranchEntry[]): boolean {
  for (let i = branch.length - 1; i >= 0; i--) {
    const type = branch[i].type;
    // Bookkeeping entries carry no conversation; look past them.
    if (type === "usage" || type === "label" || type === "session_info") continue;
    return type === "compaction";
  }
  return false;
}

function runCompaction(ctx: ExtensionContext): Promise<"done" | "failed" | "timeout"> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (outcome: "done" | "failed" | "timeout") => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(outcome);
    };
    const timer = setTimeout(() => {
      // Never send the prompt while compaction still runs: stop it first.
      try {
        ctx.abort();
      } catch {}
      finish("timeout");
    }, COMPACT_TIMEOUT_MS);
    try {
      ctx.compact({
        customInstructions: "Prompt cache expired; compacting before a scheduled prompt.",
        onComplete: () => finish("done"),
        onError: () => finish("failed"),
      });
    } catch {
      finish("failed");
    }
  });
}

function log(record: Record<string, unknown>): void {
  try {
    fs.appendFileSync(
      path.join(core.PATHS.root, "cold-compact.jsonl"),
      `${JSON.stringify({ ts: new Date().toISOString(), ...record })}\n`,
    );
  } catch {}
}

function minutes(ms: number): string {
  const m = Math.round(ms / 60_000);
  return m >= 120 ? `${Math.floor(m / 60)}h${String(m % 60).padStart(2, "0")}m` : `${m}m`;
}

/** `input` handler body. Never throws and never changes the prompt. */
export async function compactIfCold(
  event: { text: string; source: string; streamingBehavior?: string },
  ctx: ExtensionContext,
): Promise<void> {
  try {
    const settings = coldCompactSettings(
      (core.loadConfig() as unknown as Record<string, unknown>).coldCompact,
    );
    if (settings.idleMin <= 0) return;
    if (!settings.typed && !SCHEDULED_RE.test(event.text)) return;
    const branch = ctx.sessionManager.getBranch() as unknown as BranchEntry[];
    const decision = decideColdCompact(
      {
        text: event.text,
        source: event.source,
        streamingBehavior: event.streamingBehavior,
        now: Date.now(),
        lastRequestAt: lastRequestTime(branch),
        contextTokens: ctx.getContextUsage()?.tokens,
        lastIsCompaction: lastIsCompaction(branch),
      },
      settings,
    );
    if (!decision.compact) return;
    const started = Date.now();
    const outcome = await runCompaction(ctx);
    const session = ctx.sessionManager.getSessionId();
    log({
      session,
      outcome,
      idleMin: Math.round(decision.idleMs / 60_000),
      tokensBefore: decision.tokens,
      ms: Date.now() - started,
    });
    if (ctx.hasUI) {
      const what = `idle ${minutes(decision.idleMs)}, ${Math.round(decision.tokens / 1000)}k tokens`;
      ctx.ui.notify(
        outcome === "done"
          ? `Prompt cache cold (${what}): compacted before the scheduled prompt`
          : `Cold-cache compaction ${outcome} (${what}); sending the prompt as is`,
        outcome === "done" ? "info" : "warning",
      );
    }
  } catch {
    // Compaction is an optimisation; the prompt goes out regardless.
  }
}
