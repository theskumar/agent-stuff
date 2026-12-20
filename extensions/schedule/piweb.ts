/**
 * Minimal pi-web client for the scheduler: discover the server, start a
 * session with a first prompt, or post into an existing one.
 *
 * pi-web hosts sessions in-process, resumes an unloaded session from disk on
 * POST /api/agent/<id>, and sends its own push notification when a run
 * settles, so a scheduled run shows up live in the UI and on the phone.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pidAlive, readJson } from "./core.ts";

export interface PiWeb {
  url: string;
  auth?: string;
  /** Extra request headers (Pi Pocket's routes need X-Pocket). */
  headers?: Record<string, string>;
}

export interface ApiResult<T = unknown> {
  ok: boolean;
  status: number;
  data?: T;
  error?: string;
  /** Connection failed: pi-web is down or not listening. Safe to fall back. */
  unreachable?: boolean;
  /** Sent but no answer in time: pi-web may still act on it, so never fall back. */
  timedOut?: boolean;
}

export class PiWebError extends Error {
  readonly unreachable: boolean;
  readonly status: number;
  constructor(message: string, result: ApiResult) {
    super(message);
    this.unreachable = Boolean(result.unreachable);
    this.status = result.status;
  }
}

interface RunFile {
  pid: number;
  port?: number;
  url?: string;
  startedAt?: string;
}

/** Newest live pi-web from ~/.pi/agent/pi-web-run/<pid>.json. */
function fromRunRecords(): string | undefined {
  const dir = path.join(os.homedir(), ".pi", "agent", "pi-web-run");
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return undefined;
  }
  const records = names
    .filter((name) => name.endsWith(".json"))
    .map((name) => readJson<RunFile>(path.join(dir, name)))
    .filter((record): record is RunFile => Boolean(record && pidAlive(record.pid)))
    .sort((a, b) => Date.parse(b.startedAt ?? "") - Date.parse(a.startedAt ?? ""));
  const record = records[0];
  if (!record) return undefined;
  return record.url || (record.port ? `http://127.0.0.1:${record.port}` : undefined);
}

/** PI_WEB_PASSWORD from the environment or pi-web's env file (~/.config/pi-web/env). */
function password(): string | undefined {
  if (process.env.PI_WEB_PASSWORD) return process.env.PI_WEB_PASSWORD;
  const file = process.env.PI_WEB_ENV_FILE || path.join(os.homedir(), ".config", "pi-web", "env");
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
  for (const line of text.split("\n")) {
    const match = /^\s*(?:export\s+)?PI_WEB_PASSWORD\s*=\s*(.*)$/.exec(line);
    if (!match) continue;
    let value = match[1].trim();
    const quoted = /^(["'])(.*)\1$/.exec(value);
    if (quoted) value = quoted[2];
    return value || undefined;
  }
  return undefined;
}

export function discoverPiWeb(override?: string): PiWeb {
  const url =
    override || process.env.PI_SCHEDULE_PIWEB_URL || fromRunRecords() || "http://127.0.0.1:30141";
  const secret = password();
  return {
    url: url.replace(/\/+$/, ""),
    auth: secret ? `Basic ${Buffer.from(`pi:${secret}`).toString("base64")}` : undefined,
  };
}

export async function api<T = any>(
  pw: PiWeb,
  method: "GET" | "POST",
  route: string,
  body?: unknown,
  timeoutMs = 20_000,
): Promise<ApiResult<T>> {
  // No Origin header: pi-web rejects cross-site browser requests, not plain clients.
  const headers: Record<string, string> = { ...pw.headers };
  if (body !== undefined) headers["content-type"] = "application/json";
  if (pw.auth) headers.authorization = pw.auth;
  let response: Response;
  try {
    response = await fetch(pw.url + route, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const name = (error as { name?: string })?.name;
    if (name === "TimeoutError" || name === "AbortError") {
      return {
        ok: false,
        status: 0,
        timedOut: true,
        error: `timed out after ${timeoutMs / 1000}s (outcome unknown)`,
      };
    }
    return { ok: false, status: 0, unreachable: true, error: message };
  }
  const text = await response.text().catch(() => "");
  let data: any;
  try {
    data = text ? JSON.parse(text) : undefined;
  } catch {
    data = undefined;
  }
  if (!response.ok) {
    const error = (data && typeof data.error === "string" && data.error) || text.slice(0, 300);
    return { ok: false, status: response.status, data, error: error || response.statusText };
  }
  return { ok: true, status: response.status, data };
}

/** Ids of sessions pi-web is running now, or null when pi-web is unreachable. */
export async function runningSessions(pw: PiWeb): Promise<Set<string> | null> {
  const result = await api<{ runningSessionIds?: string[] }>(
    pw,
    "GET",
    "/api/agent/running",
    undefined,
    5_000,
  );
  if (!result.ok) return null;
  return new Set(result.data?.runningSessionIds ?? []);
}

const agentRoute = (sessionId: string) => `/api/agent/${encodeURIComponent(sessionId)}`;

/** Post a prompt; an idle session starts a run, a busy one queues it as a follow-up. */
export async function sendPrompt(pw: PiWeb, sessionId: string, message: string) {
  return api(
    pw,
    "POST",
    agentRoute(sessionId),
    { type: "prompt", message, streamingBehavior: "followUp" },
    60_000,
  );
}

export interface StartOptions {
  cwd: string;
  message: string;
  name?: string;
  /** provider/id; the id may itself contain slashes (openrouter/openrouter/free). */
  model?: string;
  thinking?: string;
}

/**
 * Create a session, name it (pi-web uses the name as the push title), then
 * send the prompt. Naming first means the completion push already carries it.
 */
export async function startSession(pw: PiWeb, options: StartOptions): Promise<string> {
  const body: Record<string, unknown> = { cwd: options.cwd, type: "ensure_session" };
  if (options.model) {
    const slash = options.model.indexOf("/");
    body.provider = options.model.slice(0, slash);
    body.modelId = options.model.slice(slash + 1);
  }
  if (options.thinking) body.thinkingLevel = options.thinking;
  const created = await api<{ sessionId?: string }>(pw, "POST", "/api/agent/new", body, 90_000);
  const sessionId = created.data?.sessionId;
  if (!created.ok || !sessionId) {
    throw new PiWebError(`pi-web could not start a session: ${created.error ?? "no id"}`, created);
  }
  if (options.name) {
    await api(pw, "POST", agentRoute(sessionId), { type: "set_session_name", name: options.name });
  }
  const sent = await sendPrompt(pw, sessionId, options.message);
  if (!sent.ok) throw new PiWebError(`pi-web rejected the prompt: ${sent.error}`, sent);
  return sessionId;
}

/** Browser link to a session. */
export function sessionUrl(pw: PiWeb, sessionId: string): string {
  return `${pw.url}/?session=${encodeURIComponent(sessionId)}`;
}
