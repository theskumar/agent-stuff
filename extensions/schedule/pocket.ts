/**
 * Minimal Pi Pocket client for the runner. A job with target "pocket" posts each fire to the watch drop-in's
 * owner-only route (watch/pocket.ts, linked as ~/.pi-pocket/extensions/watch.ts), which hands it to
 * host.inbox.deliver: fenced as outside data, once per key, rate-capped, shown as `[via watch]`.
 *
 * Address: config pocketUrl, PI_SCHEDULE_POCKET_URL, the launcher's launcher-running.json, else
 * http://127.0.0.1:$PI_POCKET_PORT (8787). Auth: the owner token from Pi Pocket's config.json as a Bearer
 * token (the server's own API sign-in for scripts), plus the X-Pocket header every module route requires.
 */

import os from "node:os";
import path from "node:path";
import { pidAlive, readJson } from "./core.ts";
import { type ApiResult, type PiWeb, api } from "./piweb.ts";

/** `web.route("POST", "deliver")` of the module file watch.ts. */
export const DELIVER_ROUTE = "/api/x/watch/deliver";

export interface PocketDelivery {
  conversationId: number;
  by?: string;
  key: string;
  via: string;
  instructions: string;
  payload: string;
  jobId?: string;
}

export function pocketDir(): string {
  return process.env.PI_POCKET_DIR || path.join(os.homedir(), ".pi-pocket");
}

interface Running {
  pid?: number;
  url?: string | null;
}

/** Where Pi Pocket answers, and the owner's token; `error` when it can't be reached over HTTP at all. */
export function discoverPocket(override?: string): PiWeb & { error?: string } {
  const dir = pocketDir();
  const token = readJson<{ ownerToken?: string }>(path.join(dir, "config.json"))?.ownerToken;
  const running = readJson<Running>(path.join(dir, "launcher-running.json"));
  const live = running?.pid !== undefined && pidAlive(running.pid) ? running : undefined;
  let url = override || process.env.PI_SCHEDULE_POCKET_URL || live?.url || undefined;
  let error: string | undefined;
  if (!url && live && live.url === null)
    error = "Pi Pocket listens on a Unix socket; set pocketUrl in the schedule config";
  url ??= `http://127.0.0.1:${process.env.PI_POCKET_PORT || 8787}`;
  if (!token) error = `no owner token in ${path.join(dir, "config.json")}`;
  return {
    url: url.replace(/\/+$/, ""),
    auth: token ? `Bearer ${token}` : undefined,
    headers: { "x-pocket": "1" },
    error,
  };
}

/** POST one fire to the drop-in. 404: the module is off (or older); 410: the conversation is gone. */
export async function deliverToPocket(
  pocket: PiWeb & { error?: string },
  delivery: PocketDelivery,
): Promise<ApiResult<{ sent?: boolean }>> {
  if (pocket.error) return { ok: false, status: 0, error: pocket.error };
  const result = await api<{ sent?: boolean }>(pocket, "POST", DELIVER_ROUTE, delivery, 30_000);
  if (result.status === 404)
    result.error = `${result.error ?? "not found"} (is the watch drop-in on in Pi Pocket's Extensions?)`;
  return result;
}
