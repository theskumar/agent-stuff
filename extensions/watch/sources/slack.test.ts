import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import type { PollContext } from "../types.ts";
import { type SlackState, bodyText, parseSearch, slack } from "./slack.ts";

const FIXTURES = path.join(import.meta.dirname, "fixtures", "slack");
const raw = (name: string) => fs.readFileSync(path.join(FIXTURES, `${name}.json`), "utf8");

interface Call {
  tool: string;
  args: Record<string, any>;
}

/** Fake the Slack CLI: `tools --json` and `call <tool> <json> --json`, answered from fixtures. */
function ctx(
  since: number,
  answers: Record<string, string | ((args: any) => string)>,
  calls: Call[] = [],
) {
  const run: PollContext["run"] = async (_cmd, args) => {
    assert.ok(!args.includes("--confirm-write"), "never writes");
    if (args[1] === "tools") {
      calls.push({ tool: "tools", args: {} });
      return answers.tools as string;
    }
    assert.equal(args[1], "call");
    const tool = args[2];
    const parsed = JSON.parse(args[3]);
    calls.push({ tool, args: parsed });
    const answer = answers[tool];
    if (answer === undefined) throw new Error(`unexpected ${tool}`);
    return typeof answer === "function" ? answer(parsed) : answer;
  };
  return { since, log: () => {}, run } satisfies PollContext;
}

const ref = (input: string) => {
  const r = slack.match(input);
  assert.ok(r, `match ${input}`);
  return r;
};

test("match: permalinks, ids, slack: shorthand, #name; rejects others", () => {
  const thread = ref(
    "https://acme.slack.com/archives/C0CHAN0001/p1796912667277899?thread_ts=1796912631.569439&cid=C0CHAN0001",
  );
  assert.equal(thread.key, "C0CHAN0001/1796912631.569439");
  assert.equal(thread.mode, "thread");
  assert.equal(thread.ws, "acme");

  // A channel message link without thread_ts watches that message's thread.
  const parent = ref("https://acme.slack.com/archives/C0CHAN0001/p1796912631569439");
  assert.equal(parent.key, "C0CHAN0001/1796912631.569439");
  assert.equal(parent.mode, "thread");

  // A DM message link watches the DM.
  const dmLink = ref("https://acme.slack.com/archives/D0DM000001/p1796986382279799");
  assert.equal(dmLink.key, "D0DM000001");
  assert.equal(dmLink.mode, "channel");

  // A bare channel or DM link (no message part) watches the whole channel.
  for (const url of [
    "https://acme.slack.com/archives/D0DM000001",
    "https://acme.slack.com/archives/C0CHAN0001/",
    "slack:https://acme.slack.com/archives/C0CHAN0001",
  ]) {
    const r = ref(url);
    assert.equal(r.mode, "channel", url);
    assert.equal(r.key, /D0DM/.test(url) ? "D0DM000001" : "C0CHAN0001");
    assert.equal(r.ws, "acme");
  }

  for (const id of ["D0DM000001", "C0CHAN0001", "G01ABCDEF2G", "slack:C0CHAN0001"]) {
    const r = ref(id);
    assert.equal(r.mode, "channel");
    assert.equal(r.key, id.replace("slack:", ""));
  }
  for (const short of [
    "slack:C0CHAN0001/1796912631.569439",
    "slack:C0CHAN0001/p1796912631569439",
    "slack:C0CHAN0001/1796912631569439",
  ]) {
    assert.equal(ref(short).key, "C0CHAN0001/1796912631.569439");
  }
  const named = ref("#Team-Chat");
  assert.equal(named.key, "#team-chat");
  assert.equal(named.name, "team-chat");
  assert.equal(ref("slack:#ops").key, "#ops");

  for (const no of [
    "https://github.com/acme/widgets/pull/466",
    "acme/widgets#466",
    "CPA-24",
    "DOCUMENTS",
    "slack:C0CHAN0001/notats",
    "/tmp/file.log",
  ]) {
    assert.equal(slack.match(no), null, no);
  }
});

test("bodyText unquotes and renders mrkdwn entities", () => {
  assert.equal(
    bodyText(
      "> Hi <@U1|Ann> see <https://x.io/a|the doc> or <https://x.io/b|x.io/b>\n> <!here> &amp; <#C1|ops>\n> Reactions: :+1:",
    ),
    "Hi @Ann see the doc (https://x.io/a) or https://x.io/b\n@here & #ops",
  );
  assert.equal(bodyText("> > quoted\n> reply"), "> quoted\nreply");
});

test("DM first poll: events after since, self marked, label from participants", async () => {
  const calls: Call[] = [];
  const since = 1796961700_000; // after the first message
  const c = ctx(
    since,
    { tools: raw("tools"), slack_search_public_and_private: raw("search-dm") },
    calls,
  );
  const result = await slack.poll(ref("D0DM000001"), undefined, c);
  const search = calls.find((x) => x.tool === "slack_search_public_and_private");
  assert.ok(search);
  assert.equal(search.args.query, "in:<#D0DM000001>");
  assert.equal(search.args.after, String(Math.floor(since / 1000)));
  assert.equal(search.args.include_bots, true);
  assert.equal(result.label, "Slack DM with Jamie Peer");
  assert.deepEqual(
    result.events.map((e) => [e.id, e.kind, e.actor, e.self, e.bot, e.text]),
    [
      [
        "1796961900.000200",
        "message",
        "Alex Self",
        true,
        false,
        "> Did you see the design doc?\nYes, reading now.",
      ],
      ["1796962200.000300", "message", "Jamie Peer", false, false, "(file)"],
    ],
  );
  assert.equal(
    result.events[0].url,
    "https://acme.slack.com/archives/D0DM000001/p1796961900000200",
  );
  assert.equal(result.events[0].ts, 1796961900000);
  const state = result.state as SlackState;
  assert.equal(state.me, "U0SELF0001");
  assert.equal(state.cursor, 1796962200.0);
  assert.equal(state.ws, "acme");
});

test("second poll reads from the cursor with overlap and reuses cached self id", async () => {
  const calls: Call[] = [];
  const prev: SlackState = {
    cursor: 1796961900.0002,
    me: "U0SELF0001",
    label: "Slack DM with Jamie Peer",
    ws: "acme",
  };
  const c = ctx(0, { slack_search_public_and_private: raw("search-dm") }, calls);
  const result = await slack.poll(ref("D0DM000001"), prev, c);
  assert.equal(
    calls.some((x) => x.tool === "tools"),
    false,
  );
  assert.equal(calls[0].args.after, String(Math.floor(1796961900.0002 - 600)));
  // Overlap returns older messages too; core dedupes by id.
  assert.ok(result.events.some((e) => e.id === "1796962200.000300"));
  assert.equal((result.state as SlackState).cursor, 1796962200.0);
});

test("channel poll: replies to old threads, bots, system messages, self", async () => {
  const c = ctx(0, { tools: raw("tools"), slack_search_public_and_private: raw("search-channel") });
  const result = await slack.poll(ref("C0CHAN0001"), undefined, c);
  assert.equal(result.label, "#team-chat");
  const byId = Object.fromEntries(result.events.map((e) => [e.id, e]));
  assert.equal(byId["1796965200.000100"].text, "@here standup moved to 3pm");
  assert.equal(byId["1796965200.000100"].kind, "message");
  assert.equal(byId["1796965260.000200"].kind, "reply");
  assert.equal(
    byId["1796965260.000200"].url,
    "https://acme.slack.com/archives/C0CHAN0001/p1796965260000200?thread_ts=1796900000.000900",
  );
  assert.equal(byId["1796965320.000300"].bot, true);
  assert.equal(byId["1796965320.000300"].actor, "Deploybot");
  assert.equal(byId["1796965380.000400"].bot, true);
  assert.equal(byId["1796965440.000500"].self, true);
  assert.equal(byId["1796965440.000500"].kind, "message"); // a thread parent is a message
  assert.equal(byId["1796965440.000500"].text, "New thread parent & question");
});

test("channel poll pages up to the cap and then reads on without overlap", async () => {
  let n = 0;
  const calls: Call[] = [];
  const c = ctx(
    0,
    {
      tools: raw("tools"),
      slack_search_public_and_private: () => {
        n++;
        const page = JSON.parse(raw("search-channel"));
        page.result.pagination_info = "For the next page of results use cursor `NEXT`\n";
        page.result.results = page.result.results.replaceAll("000100", `0001${n}0`);
        return JSON.stringify(page);
      },
    },
    calls,
  );
  const result = await slack.poll(ref("C0CHAN0001"), undefined, c);
  assert.equal(n, 5);
  assert.equal(calls[2].args.cursor, "NEXT");
  const state = result.state as SlackState;
  assert.equal(state.behind, true);
  calls.length = 0;
  await slack.poll(ref("C0CHAN0001"), state, c);
  assert.equal(calls[0].args.after, String(Math.floor(state.cursor)));
});

test("first poll with no messages probes the channel for a label", async () => {
  const calls: Call[] = [];
  const since = Date.now();
  const empty = JSON.stringify({
    ok: true,
    result: { results: "No results found.", pagination_info: "" },
  });
  const c = ctx(
    since,
    {
      tools: raw("tools"),
      slack_search_public_and_private: (args) => (args.after ? empty : raw("search-dm")),
    },
    calls,
  );
  const result = await slack.poll(ref("D0DM000001"), undefined, c);
  assert.equal(result.events.length, 0);
  assert.equal(result.label, "Slack DM with Jamie Peer");
  assert.equal((result.state as SlackState).cursor, since / 1000);
  // Label known now: a later empty poll does not probe again.
  calls.length = 0;
  await slack.poll(ref("D0DM000001"), result.state, c);
  assert.equal(calls.length, 1);
});

test("thread poll: replies after since, bots by address, label from parent", async () => {
  const since = 1796912700_000; // after reply 1
  const calls: Call[] = [];
  const c = ctx(since, { tools: raw("tools"), slack_read_thread: raw("thread") }, calls);
  const r = ref("https://acme.slack.com/archives/C0CHAN0001/p1796912631569439");
  const result = await slack.poll(r, undefined, c);
  assert.equal(
    result.label,
    "thread in #team-chat: Proposal: ship the widget behind a flag first,…",
  );
  assert.equal(
    calls.find((x) => x.tool === "slack_read_thread")?.args.message_ts,
    "1796912631.569439",
  );
  // Workspace known from the permalink: no probe search.
  assert.equal(
    calls.some((x) => x.tool === "slack_search_public_and_private"),
    false,
  );
  assert.deepEqual(
    result.events.map((e) => [e.id, e.kind, e.actor, e.self, e.bot]),
    [
      ["1796912876.130259", "reply", "Alex Self", true, false],
      ["1796913600.000100", "reply", "Flagbot", false, true],
    ],
  );
  assert.equal(
    result.events[1].text,
    "Flag `widget` created.\nFiles: flag.png (ID: F000, image/png, 1 KB)",
  );
  assert.equal(
    result.events[0].url,
    "https://acme.slack.com/archives/C0CHAN0001/p1796912876130259?thread_ts=1796912631.569439&cid=C0CHAN0001",
  );
  // Second poll: nothing newer, cursor holds.
  const second = await slack.poll(r, result.state, c);
  assert.ok(second.events.every((e) => Number(e.id) <= 1796913600.0001));
  assert.equal((second.state as SlackState).cursor, (result.state as SlackState).cursor);
});

test("thread from bare shorthand learns the workspace from a probe", async () => {
  const c = ctx(0, {
    tools: raw("tools"),
    slack_read_thread: raw("thread"),
    slack_search_public_and_private: raw("search-channel"),
  });
  const result = await slack.poll(ref("slack:C0CHAN0001/1796912631.569439"), undefined, c);
  assert.equal((result.state as SlackState).ws, "acme");
  assert.ok(
    result.events.every((e) => e.url?.startsWith("https://acme.slack.com/archives/C0CHAN0001/")),
  );
});

test("#name resolves to a channel id once", async () => {
  const calls: Call[] = [];
  const c = ctx(
    0,
    {
      tools: raw("tools"),
      slack_search_channels: raw("channels"),
      slack_search_public_and_private: raw("search-channel"),
    },
    calls,
  );
  const result = await slack.poll(ref("#team-chat"), undefined, c);
  const state = result.state as SlackState;
  assert.equal(state.channelId, "C0CHAN0001");
  assert.equal(
    calls.find((x) => x.tool === "slack_search_channels")?.args.channel_types,
    "public_channel,private_channel",
  );
  calls.length = 0;
  await slack.poll(ref("#team-chat"), state, c);
  assert.equal(
    calls.some((x) => x.tool === "slack_search_channels"),
    false,
  );
  await assert.rejects(slack.poll(ref("#team"), undefined, c), /ambiguous/);
});

test("parseSearch handles the [BOT] marker and empty names", () => {
  const msgs = parseSearch(JSON.parse(raw("search-channel")).result.results);
  assert.equal(msgs.length, 5);
  assert.equal(msgs[2].botMarker, true);
  assert.equal(msgs[2].userId, "U0BOT00004");
  assert.equal(msgs[3].user, "");
  assert.equal(msgs[3].userId, "U00");
  assert.equal(msgs[1].threadTs, "1796900000.000900");
});
