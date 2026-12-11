/**
 * github: activity on a pull request or issue, read through `gh api graphql` (one call per poll).
 *
 * Inputs: https://github.com/<o>/<r>/pull/<n>[/files|/commits|#...], https://github.com/<o>/<r>/issues/<n>,
 * or <o>/<r>#<n> (PR or issue, resolved on poll). Key: "<o>/<r>#<n>".
 *
 * PR events: review (APPROVED / CHANGES_REQUESTED / COMMENTED with a body; empty COMMENTED reviews are
 * only containers for inline comments and are skipped), comment (top-level, or inline as "path:line
 * body"), push (one per new head sha), check ("CI failed: <names>" / "CI passed", when the head's
 * rollup settles or changes; pending is not an event), merged / closed (the watch then ends).
 * Issue events: comment, closed, reopened (an issue never ends the watch: it can be reopened).
 * Bots: GraphQL author type Bot or a login ending in [bot]. Self: the `viewer` login.
 *
 * State: { me, head, ci: { sha, state } }. Comments and reviews are re-read as the newest N of each
 * on every poll (core dedupes by id), so there is no cursor; push and check are snapshot diffs, so
 * the first poll records them and emits nothing for CI, and only the head push if it is newer than
 * `since`.
 * Limits: more than N (40 reviews, 40 comments, 60 threads x 30 replies) new items between two polls
 * are partly missed; edits to existing comments are not reported. Push and check events carry the
 * detection time, since GitHub has no push timestamp.
 */

import fs from "node:fs";
import type { PollContext, Ref, Source, WatchEvent } from "../types.ts";

interface CiState {
  sha: string;
  state: string;
}

export interface GithubState {
  me?: string;
  head?: string;
  ci?: CiState;
}

interface Author {
  __typename?: string;
  login?: string;
}

interface CommentNode {
  databaseId: number;
  body: string;
  createdAt: string;
  url: string;
  author: Author | null;
  path?: string;
  line?: number | null;
  originalLine?: number | null;
}

interface ReviewNode {
  databaseId: number;
  state: string;
  body: string;
  submittedAt: string | null;
  url: string;
  author: Author | null;
}

interface CheckContext {
  __typename: string;
  name?: string;
  status?: string;
  conclusion?: string | null;
  context?: string;
  state?: string;
}

interface CommitNode {
  commit: {
    oid: string;
    abbreviatedOid: string;
    messageHeadline: string;
    committedDate: string;
    author: { name?: string; user: { login: string } | null } | null;
    statusCheckRollup: { state: string; contexts: { nodes: CheckContext[] } } | null;
  };
}

interface TimelineNode {
  __typename: string;
  createdAt?: string;
  actor?: Author | null;
}

interface Item {
  __typename: "PullRequest" | "Issue";
  title: string;
  url: string;
  state: string;
  closedAt: string | null;
  merged?: boolean;
  mergedAt?: string | null;
  mergedBy?: Author | null;
  headRefOid?: string;
  commits?: { nodes: CommitNode[] };
  reviews?: { nodes: ReviewNode[] };
  comments: { nodes: CommentNode[] };
  reviewThreads?: { nodes: { comments: { nodes: CommentNode[] } }[] };
  timelineItems: { nodes: TimelineNode[] };
}

const ACTOR = "author{__typename login}";
const TIMELINE_ACTOR = "createdAt actor{__typename login}";

export const QUERY = `query($owner:String!,$name:String!,$n:Int!){
  viewer{login}
  repository(owner:$owner,name:$name){
    issueOrPullRequest(number:$n){
      __typename
      ... on PullRequest{
        title url state closedAt merged mergedAt mergedBy{__typename login} headRefOid
        commits(last:30){nodes{commit{oid abbreviatedOid messageHeadline committedDate author{name user{login}}
          statusCheckRollup{state contexts(first:100){nodes{__typename
            ... on CheckRun{name status conclusion} ... on StatusContext{context state}}}}}}}
        reviews(last:40){nodes{databaseId state body submittedAt url ${ACTOR}}}
        comments(last:40){nodes{databaseId body createdAt url ${ACTOR}}}
        reviewThreads(last:60){nodes{comments(last:30){nodes{databaseId body createdAt url path line originalLine ${ACTOR}}}}}
        timelineItems(last:20,itemTypes:[CLOSED_EVENT,REOPENED_EVENT]){nodes{__typename
          ... on ClosedEvent{${TIMELINE_ACTOR}} ... on ReopenedEvent{${TIMELINE_ACTOR}}}}
      }
      ... on Issue{
        title url state closedAt
        comments(last:40){nodes{databaseId body createdAt url ${ACTOR}}}
        timelineItems(last:20,itemTypes:[CLOSED_EVENT,REOPENED_EVENT]){nodes{__typename
          ... on ClosedEvent{${TIMELINE_ACTOR}} ... on ReopenedEvent{${TIMELINE_ACTOR}}}}
      }
    }
  }
}`;

function ghBinary(): string {
  for (const candidate of ["/opt/homebrew/bin/gh", "/usr/local/bin/gh", "/usr/bin/gh"]) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return "gh";
}

const URL_RE =
  /^https?:\/\/(?:www\.)?github\.com\/([\w.-]+)\/([\w.-]+)\/(pull|pulls|issues)\/(\d+)(?:[/?#].*)?$/i;
const SHORT_RE = /^([\w.-]+)\/([\w.-]+)#(\d+)$/;

function isBot(author: Author | null | undefined): boolean {
  if (!author) return false;
  return author.__typename === "Bot" || /\[bot\]$/i.test(author.login ?? "");
}

function actorName(author: Author | null | undefined): string | undefined {
  if (!author?.login) return author ? undefined : "ghost";
  return author.__typename === "Bot" && !author.login.endsWith("[bot]")
    ? `${author.login}[bot]`
    : author.login;
}

const HTML_TAGS =
  /<\/?(?:details|summary|img|br|p|div|sub|sup|b|i|a|table|tr|td|th|thead|tbody|blockquote|h\d|ul|ol|li|hr|span|em|strong|picture|source|dl|dd|dt)\b[^>]*>/gi;

/** Review bots wrap their bodies in HTML comments and <details>; keep the readable text. */
export function plain(body: string): string {
  return body
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(HTML_TAGS, "")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function ms(iso: string | null | undefined): number {
  return iso ? Date.parse(iso) : Number.NaN;
}

function checkName(c: CheckContext): string {
  return c.name ?? c.context ?? "check";
}

function failing(c: CheckContext): boolean {
  const v = (c.conclusion ?? c.state ?? "").toUpperCase();
  return [
    "FAILURE",
    "ERROR",
    "TIMED_OUT",
    "CANCELLED",
    "ACTION_REQUIRED",
    "STARTUP_FAILURE",
  ].includes(v);
}

export const github: Source = {
  name: "github",
  describe:
    "GitHub PR or issue URL, or owner/repo#123 · reviews, comments, pushes, CI, merge/close",
  every: "3m",
  botsByDefault: true,
  match(input) {
    const url = URL_RE.exec(input);
    const short = url ? null : SHORT_RE.exec(input);
    const m = url ?? short;
    if (!m) return null;
    const owner = m[1];
    const repo = m[2].replace(/\.git$/, "");
    const number = Number(url ? m[4] : m[3]);
    const kind = url ? (/^issues$/i.test(m[3]) ? "issue" : "pr") : undefined;
    const key = `${owner}/${repo}#${number}`;
    const label = kind === "issue" ? `Issue ${key}` : kind === "pr" ? `PR ${key}` : key;
    const canonical = `https://github.com/${owner}/${repo}/${kind === "issue" ? "issues" : "pull"}/${number}`;
    return {
      source: "github",
      key,
      label,
      url: url ? canonical : input,
      owner,
      repo,
      number,
      kind,
    };
  },
  async poll(ref: Ref, state: unknown, ctx: PollContext) {
    const prev = state as GithubState | undefined;
    const out = await ctx.run(
      ghBinary(),
      [
        "api",
        "graphql",
        "-f",
        `query=${QUERY}`,
        "-f",
        `owner=${ref.owner}`,
        "-f",
        `name=${ref.repo}`,
        "-F",
        `n=${ref.number}`,
      ],
      { timeoutMs: 45_000 },
    );
    const data = JSON.parse(out);
    if (data.errors?.length) throw new Error(data.errors.map((e: any) => e.message).join("; "));
    const me: string | undefined = data.data?.viewer?.login ?? prev?.me;
    const item: Item | null = data.data?.repository?.issueOrPullRequest ?? null;
    if (!item) throw new Error(`${ref.key} not found`);
    const isPr = item.__typename === "PullRequest";
    const key = `${ref.owner}/${ref.repo}#${ref.number}`;
    const label = `${isPr ? "PR" : "Issue"} ${key}: ${item.title}`;
    const self = (a: Author | null | undefined) => Boolean(me && a?.login === me);
    const events: WatchEvent[] = [];
    const now = Date.now();

    for (const c of item.comments.nodes) {
      events.push({
        id: `comment:${c.databaseId}`,
        ts: ms(c.createdAt),
        kind: "comment",
        actor: actorName(c.author),
        self: self(c.author),
        bot: isBot(c.author),
        text: plain(c.body),
        url: c.url,
      });
    }
    for (const t of item.timelineItems.nodes) {
      if (t.__typename !== "ClosedEvent" && t.__typename !== "ReopenedEvent") continue;
      const closed = t.__typename === "ClosedEvent";
      // A merged PR also gets a ClosedEvent; the merged event below covers it.
      if (closed && isPr && item.merged) continue;
      events.push({
        id: `${closed ? "closed" : "reopened"}:${t.createdAt}`,
        ts: ms(t.createdAt),
        kind: closed ? "closed" : "reopened",
        actor: actorName(t.actor),
        self: self(t.actor),
        bot: isBot(t.actor),
        text: `${isPr ? "PR" : "Issue"} ${closed ? "closed" : "reopened"}`,
        url: item.url,
      });
    }

    const next: GithubState = { me, head: prev?.head, ci: prev?.ci };
    let ended: string | undefined;

    if (isPr) {
      for (const r of item.reviews?.nodes ?? []) {
        if (r.state === "PENDING" || !r.submittedAt) continue;
        const body = plain(r.body ?? "");
        if (r.state === "COMMENTED" && !body) continue;
        events.push({
          id: `review:${r.databaseId}`,
          ts: ms(r.submittedAt),
          kind: "review",
          actor: actorName(r.author),
          self: self(r.author),
          bot: isBot(r.author),
          text: body ? `${r.state}: ${body}` : r.state,
          url: r.url,
        });
      }
      for (const thread of item.reviewThreads?.nodes ?? []) {
        for (const c of thread.comments.nodes) {
          const line = c.line ?? c.originalLine;
          events.push({
            id: `inline:${c.databaseId}`,
            ts: ms(c.createdAt),
            kind: "comment",
            actor: actorName(c.author),
            self: self(c.author),
            bot: isBot(c.author),
            text: `${c.path ?? ""}${line ? `:${line}` : ""} ${plain(c.body)}`.trim(),
            url: c.url,
          });
        }
      }

      const commits = item.commits?.nodes ?? [];
      const head = item.headRefOid ?? commits.at(-1)?.commit.oid;
      const headIdx = commits.findIndex((n) => n.commit.oid === head);
      const headCommit = headIdx >= 0 ? commits[headIdx].commit : undefined;
      if (head && headCommit && head !== prev?.head) {
        const prevIdx = prev?.head ? commits.findIndex((n) => n.commit.oid === prev.head) : -1;
        let count = 1;
        if (prev?.head && prevIdx >= 0) count = headIdx - prevIdx;
        else if (!prev)
          count = commits.filter((n) => ms(n.commit.committedDate) > ctx.since).length;
        const forced = Boolean(prev?.head) && prevIdx < 0;
        const author = headCommit.author?.user?.login ?? headCommit.author?.name;
        // First poll: report the head only when it was committed after the watch started.
        const ts = prev ? now : ms(headCommit.committedDate);
        if (prev || ts > ctx.since) {
          const more = count > 1 ? ` (+${count - 1} more commit${count > 2 ? "s" : ""})` : "";
          events.push({
            id: `push:${head}`,
            ts,
            kind: "push",
            actor: author,
            self: Boolean(me && headCommit.author?.user?.login === me),
            bot: /\[bot\]$/i.test(author ?? ""),
            text: `${forced ? "Force-pushed" : "Pushed"} ${headCommit.abbreviatedOid}: ${headCommit.messageHeadline}${more}`,
            url: `${item.url}/commits/${head}`,
          });
        }
      }
      next.head = head;

      const rollup = headCommit?.statusCheckRollup;
      const ciState = rollup?.state;
      if (head && ciState && ciState !== "PENDING" && ciState !== "EXPECTED") {
        const settled = ciState === "SUCCESS" ? "passed" : "failed";
        const changed = !prev?.ci || prev.ci.sha !== head || prev.ci.state !== settled;
        if (prev && changed) {
          const bad = (rollup.contexts.nodes ?? []).filter(failing).map(checkName);
          events.push({
            id: `check:${head}:${settled}`,
            ts: now,
            kind: "check",
            text:
              settled === "passed"
                ? "CI passed"
                : `CI failed: ${bad.length ? [...new Set(bad)].join(", ") : ciState.toLowerCase()}`,
            url: `${item.url}/checks`,
          });
        }
        next.ci = { sha: head, state: settled };
      }

      if (item.merged) {
        const by = actorName(item.mergedBy);
        events.push({
          id: "merged",
          ts: ms(item.mergedAt),
          kind: "merged",
          actor: by,
          self: self(item.mergedBy),
          bot: isBot(item.mergedBy),
          text: "PR merged",
          url: item.url,
        });
        ended = by ? `merged by ${by}` : "merged";
      } else if (item.state === "CLOSED") {
        ended = "closed without merging";
      }
    }

    return { events, state: next, ended, label };
  },
};
