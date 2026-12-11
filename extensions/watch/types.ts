/**
 * Shared types for watch: on-demand watchers that turn activity in Slack, GitHub, Linear, Notion,
 * Calendar and Gmail into prompts for the agent, delivered by the schedule runner.
 *
 * A source turns a URL into a Ref and polls it. Core dedupes, filters (self, bots) and stores pending
 * events until the agent acks them.
 */

/** One thing that happened on a watched item. */
export interface WatchEvent {
  /** Stable and unique within one ref: the dedupe key (message ts, comment id, "state:Done@<ts>"). */
  id: string;
  /** When it happened, ms since epoch. */
  ts: number;
  /** Short type: message, reply, review, comment, check, state, rsvp, email, edit, merged, closed. */
  kind: string;
  /** Display name of who did it, when known. */
  actor?: string;
  /** Written by the watching user. Core drops these unless the watch includes self. */
  self?: boolean;
  /** Written by a bot or integration. Core drops these unless the watch includes bots. */
  bot?: boolean;
  /** Plain-text body or a one-line description of the change. Core truncates it. */
  text: string;
  /** Deep link to the event, when the source has one. */
  url?: string;
}

/** A parsed, watchable item. `source` and `key` identify it; `label` is for people. */
export interface Ref {
  source: string;
  /** Canonical identity, e.g. "D0123ABCDEF" or "D0123ABCDEF/1700000000.000100" or "acme/widgets#42". */
  key: string;
  /** Human label, e.g. "Slack DM with Alex Rivera". Sources may improve it on the first poll. */
  label: string;
  /** The URL or input the user gave. */
  url: string;
  /** Source-specific parsed fields (channel, thread ts, owner, repo, number, page id ...). */
  [field: string]: unknown;
}

export interface PollContext {
  /** Watch start (ms). On the first poll (state undefined) return only events after this. */
  since: number;
  /** Run a command, resolving to stdout. Rejects on non-zero exit or timeout (default 60s). */
  run(
    cmd: string,
    args: string[],
    opts?: { input?: string; timeoutMs?: number; cwd?: string },
  ): Promise<string>;
  /** Debug log to stderr (shown by `watch test -v`). */
  log(message: string): void;
}

export interface PollResult {
  /**
   * Events newer than the cursor. Overlap with earlier polls is fine: core dedupes by id.
   * Mark `self` and `bot`; core filters them.
   */
  events: WatchEvent[];
  /** Opaque cursor/snapshot persisted for the next poll (JSON-serialisable). */
  state: unknown;
  /** Set when the watched item is finished for good (PR merged or closed). The watch then ends. */
  ended?: string;
  /** Improved label learned while polling (channel or person name, PR title). */
  label?: string;
}

export interface Source {
  name: string;
  /** One line for `watch sources`. */
  describe: string;
  /** Default poll interval for the schedule job, e.g. "2m". */
  every: string;
  /** Report bot activity unless the watch says --no-bots (GitHub: review bots are the point). */
  botsByDefault?: boolean;
  /** Parse an input (URL or shorthand). Return null when this source doesn't handle it. */
  match(input: string): Ref | null;
  poll(ref: Ref, state: unknown, ctx: PollContext): Promise<PollResult>;
}
