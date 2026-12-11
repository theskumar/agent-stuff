import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import type { PollContext, WatchEvent } from "../types.ts";
import { type GithubState, github, plain } from "./github.ts";

const FIXTURES = path.join(import.meta.dirname, "fixtures", "github");
const load = (name: string) =>
  JSON.parse(fs.readFileSync(path.join(FIXTURES, `${name}.json`), "utf8"));
const item = (data: any) => data.data.repository.issueOrPullRequest;

function ctx(data: unknown, since: number, calls: string[][] = []): PollContext {
  return {
    since,
    log: () => {},
    run: async (_cmd, args) => {
      calls.push(args);
      return JSON.stringify(data);
    },
  };
}

const ref = (input: string) => {
  const r = github.match(input);
  assert.ok(r, `match ${input}`);
  return r;
};
const byId = (events: WatchEvent[], id: string) => events.find((e) => e.id === id);

test("match: PR and issue URLs, shorthand; rejects others", () => {
  const pr = ref("https://github.com/acme/widgets/pull/466/files");
  assert.equal(pr.key, "acme/widgets#466");
  assert.equal(pr.label, "PR acme/widgets#466");
  assert.equal(pr.url, "https://github.com/acme/widgets/pull/466");
  assert.equal(pr.number, 466);
  assert.equal(ref("https://github.com/acme/widgets/pull/466").key, "acme/widgets#466");
  assert.equal(
    ref("https://github.com/acme/widgets/pull/466#discussion_r1").key,
    "acme/widgets#466",
  );
  const issue = ref("https://github.com/acme/widgets/issues/319");
  assert.equal(issue.key, "acme/widgets#319");
  assert.equal(issue.label, "Issue acme/widgets#319");
  const short = ref("acme/gadgets#38");
  assert.equal(short.key, "acme/gadgets#38");
  assert.equal(short.owner, "acme");
  assert.equal(short.repo, "gadgets");
  assert.equal(github.match("https://github.com/acme/widgets"), null);
  assert.equal(github.match("https://linear.app/acme/issue/CPA-24"), null);
  assert.equal(github.match("https://acme.slack.com/archives/C0CHAN0001/p1796912631569439"), null);
  assert.equal(github.match("C0CHAN0001"), null);
});

test("first poll: events after since, head push, CI recorded not emitted", async () => {
  const data = load("pr-open");
  const since = Date.parse("2026-12-10T15:45:00Z");
  const calls: string[][] = [];
  const r = ref("https://github.com/acme/widgets/pull/7");
  const result = await github.poll(r, undefined, ctx(data, since, calls));
  assert.ok(calls[0].includes("graphql"));
  assert.ok(calls[0].includes("owner=acme"));
  assert.ok(calls[0].includes("n=7"));
  assert.equal(result.label, "PR acme/widgets#7: Add the widget frobnicator");
  assert.equal(result.ended, undefined);
  const fresh = result.events.filter((e) => e.ts > since);
  const push = fresh.find((e) => e.kind === "push");
  assert.ok(push);
  assert.equal(push.id, `push:${item(data).headRefOid}`);
  assert.match(push.text, /^Pushed 66ecb1d: commit message 3 \(\+2 more commits\)$/);
  assert.equal(fresh.filter((e) => e.kind === "check").length, 0);
  assert.ok(fresh.filter((e) => e.kind === "comment").every((e) => e.bot && !e.self));
  // Empty COMMENTED reviews are containers for inline comments: skipped.
  assert.equal(result.events.filter((e) => e.kind === "review").length, 0);
  const state = result.state as GithubState;
  assert.deepEqual(state, {
    me: "dev-4",
    head: item(data).headRefOid,
    ci: { sha: item(data).headRefOid, state: "passed" },
  });
});

test("self and bot marking, inline comment prefix", async () => {
  const data = load("pr-open");
  const result = await github.poll(ref("acme/widgets#7"), undefined, ctx(data, 0));
  const mine = byId(result.events, "inline:4874954615");
  assert.ok(mine);
  assert.equal(mine.self, true);
  assert.equal(mine.bot, false);
  assert.equal(mine.actor, "dev-4");
  assert.match(mine.text, /^src\/widget\.py:\d+ Body text/);
  const bot = byId(result.events, "inline:4874792769");
  assert.ok(bot);
  assert.equal(bot.bot, true);
  assert.equal(bot.actor, "review-bot-1[bot]");
});

test("second poll: new review, comment, push and CI failure", async () => {
  const data = load("pr-open");
  const since = Date.parse("2026-12-10T15:45:00Z");
  const first = await github.poll(ref("acme/widgets#7"), undefined, ctx(data, since));
  const pr = item(data);
  const oldHead = pr.headRefOid;
  pr.reviews.nodes.push({
    databaseId: 99,
    state: "CHANGES_REQUESTED",
    body: "Please <!-- hidden --> add tests",
    submittedAt: "2026-12-10T16:00:00Z",
    url: "https://github.com/acme/widgets/pull/7#pullrequestreview-99",
    author: { __typename: "User", login: "reviewer" },
  });
  pr.comments.nodes.push({
    databaseId: 100,
    body: "Will do",
    createdAt: "2026-12-10T16:01:00Z",
    url: "https://github.com/acme/widgets/pull/7#issuecomment-100",
    author: { __typename: "User", login: "dev-4" },
  });
  pr.headRefOid = "abc1234000000000000000000000000000000000";
  pr.commits.nodes.push({
    commit: {
      oid: pr.headRefOid,
      abbreviatedOid: "abc1234",
      messageHeadline: "add tests",
      committedDate: "2026-12-10T16:05:00Z",
      author: { name: "Dev", user: { login: "dev-4" } },
      statusCheckRollup: {
        state: "FAILURE",
        contexts: {
          nodes: [
            { __typename: "CheckRun", name: "Lint", status: "COMPLETED", conclusion: "SUCCESS" },
            { __typename: "CheckRun", name: "Tests", status: "COMPLETED", conclusion: "FAILURE" },
            { __typename: "StatusContext", context: "deploy/preview", state: "ERROR" },
          ],
        },
      },
    },
  });
  const second = await github.poll(ref("acme/widgets#7"), first.state, ctx(data, since));
  const review = byId(second.events, "review:99");
  assert.ok(review);
  assert.equal(review.text, "CHANGES_REQUESTED: Please  add tests");
  assert.equal(review.bot, false);
  assert.equal(byId(second.events, "comment:100")?.self, true);
  const push = byId(second.events, "push:abc1234000000000000000000000000000000000");
  assert.ok(push);
  assert.equal(push.text, "Pushed abc1234: add tests");
  assert.ok(push.ts > since);
  const check = byId(second.events, "check:abc1234000000000000000000000000000000000:failed");
  assert.ok(check);
  assert.equal(check.text, "CI failed: Tests, deploy/preview");
  assert.equal(byId(second.events, `push:${oldHead}`), undefined);

  // Same snapshot again: no new push or check.
  const third = await github.poll(ref("acme/widgets#7"), second.state, ctx(data, since));
  assert.equal(third.events.filter((e) => e.kind === "push" || e.kind === "check").length, 0);

  // CI re-run goes green on the same head: one "CI passed".
  pr.commits.nodes.at(-1).commit.statusCheckRollup.state = "SUCCESS";
  const fourth = await github.poll(ref("acme/widgets#7"), third.state, ctx(data, since));
  const checks = fourth.events.filter((e) => e.kind === "check");
  assert.deepEqual(
    checks.map((e) => e.text),
    ["CI passed"],
  );
});

test("pending CI is not an event and keeps the last settled state", async () => {
  const data = load("pr-open");
  const first = await github.poll(ref("acme/widgets#7"), undefined, ctx(data, 0));
  const pr = item(data);
  pr.headRefOid = "def5678000000000000000000000000000000000";
  pr.commits.nodes.push({
    commit: {
      oid: pr.headRefOid,
      abbreviatedOid: "def5678",
      messageHeadline: "wip",
      committedDate: "2026-12-10T16:05:00Z",
      author: null,
      statusCheckRollup: { state: "PENDING", contexts: { nodes: [] } },
    },
  });
  const second = await github.poll(ref("acme/widgets#7"), first.state, ctx(data, 0));
  assert.equal(second.events.filter((e) => e.kind === "check").length, 0);
  assert.deepEqual((second.state as GithubState).ci, (first.state as GithubState).ci);
});

test("force push is labelled as such", async () => {
  const data = load("pr-open");
  const first = await github.poll(ref("acme/widgets#7"), undefined, ctx(data, 0));
  const pr = item(data);
  pr.commits.nodes = [
    {
      commit: {
        oid: "fff0000000000000000000000000000000000000",
        abbreviatedOid: "fff0000",
        messageHeadline: "squashed",
        committedDate: "2026-12-10T17:00:00Z",
        author: { name: "Dev", user: { login: "dev-4" } },
        statusCheckRollup: null,
      },
    },
  ];
  pr.headRefOid = "fff0000000000000000000000000000000000000";
  const second = await github.poll(ref("acme/widgets#7"), first.state, ctx(data, 0));
  const push = second.events.find((e) => e.kind === "push");
  assert.equal(push?.text, "Force-pushed fff0000: squashed");
  assert.equal(push?.self, true);
});

test("merged PR ends the watch with a merged event", async () => {
  const data = load("pr-merged");
  const result = await github.poll(ref("acme/widgets#7"), undefined, ctx(data, 0));
  assert.equal(result.ended, "merged by dev-4");
  const merged = byId(result.events, "merged");
  assert.ok(merged);
  assert.equal(merged.self, true);
  assert.equal(result.events.filter((e) => e.kind === "closed").length, 0);
  // A bot review with a body is reported, with its state.
  const reviews = result.events.filter((e) => e.kind === "review");
  assert.equal(reviews.length, 1);
  assert.equal(reviews[0].bot, true);
  assert.match(reviews[0].text, /^COMMENTED: Body text/);
  // Nothing after since on a long-merged PR.
  const late = await github.poll(ref("acme/widgets#7"), undefined, ctx(data, Date.now()));
  assert.equal(late.events.filter((e) => e.ts > Date.now() - 1000).length, 0);
  assert.equal(late.ended, "merged by dev-4");
});

test("closed PR without merge ends the watch", async () => {
  const data = load("pr-open");
  item(data).state = "CLOSED";
  item(data).timelineItems.nodes.push({
    __typename: "ClosedEvent",
    createdAt: "2026-12-11T00:00:00Z",
    actor: { __typename: "User", login: "reviewer" },
  });
  const result = await github.poll(ref("acme/widgets#7"), undefined, ctx(data, 0));
  assert.equal(result.ended, "closed without merging");
  assert.equal(byId(result.events, "closed:2026-12-11T00:00:00Z")?.text, "PR closed");
});

test("issue: comments and closed/reopened, never ended", async () => {
  const data = load("issue");
  const r = ref("https://github.com/acme/widgets/issues/7");
  const first = await github.poll(r, undefined, ctx(data, 0));
  assert.equal(first.label, "Issue acme/widgets#7: Add the widget frobnicator");
  assert.equal(first.ended, undefined);
  assert.equal(first.events.filter((e) => e.kind === "closed").length, 1);
  item(data).timelineItems.nodes.push({
    __typename: "ReopenedEvent",
    createdAt: "2026-12-11T00:00:00Z",
    actor: { __typename: "Bot", login: "stale" },
  });
  item(data).comments.nodes.push({
    databaseId: 5,
    body: "Still happening",
    createdAt: "2026-12-11T00:01:00Z",
    url: "https://github.com/acme/widgets/issues/7#issuecomment-5",
    author: { __typename: "User", login: "gadgets" },
  });
  const second = await github.poll(r, first.state, ctx(data, 0));
  const reopened = byId(second.events, "reopened:2026-12-11T00:00:00Z");
  assert.equal(reopened?.bot, true);
  assert.equal(byId(second.events, "comment:5")?.text, "Still happening");
  assert.equal(second.ended, undefined);
});

test("graphql errors and missing items reject", async () => {
  await assert.rejects(
    github.poll(
      ref("acme/widgets#7"),
      undefined,
      ctx({ errors: [{ message: "Bad credentials" }] }, 0),
    ),
    /Bad credentials/,
  );
  await assert.rejects(
    github.poll(
      ref("acme/widgets#7"),
      undefined,
      ctx({ data: { viewer: { login: "x" }, repository: { issueOrPullRequest: null } } }, 0),
    ),
    /not found/,
  );
});

test("plain strips bot HTML", () => {
  assert.equal(
    plain("<!-- meta -->\n<details>\n<summary>Walkthrough</summary>\nText</details>"),
    "Walkthrough\nText",
  );
  assert.equal(plain("keep Array<string> as is"), "keep Array<string> as is");
});
