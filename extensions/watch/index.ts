/**
 * watch extension: the `watch` tool and the /watch command. Both drive the watch CLI (cli.ts), adding this
 * conversation as the target, so new activity on a Slack conversation, PR, Linear issue or project, Notion
 * page, calendar event or Gmail thread comes back here between turns, via the schedule runner.
 */

import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), "cli.ts");
const LIVENESS_KEY = Symbol.for("@agegr/pi-web/session-liveness/v1");
const ACTIONS = ["add", "list", "show", "ack", "remove", "test", "sources"] as const;

const Params = Type.Object({
  action: StringEnum(ACTIONS, {
    description:
      "add: start watching; list; show: details and pending activity; ack: mark delivered activity handled; remove: stop; test: dry run of what a url's source sees; sources: supported inputs",
  }),
  urls: Type.Optional(
    Type.Array(Type.String(), {
      description:
        "add/test: what to watch. Slack permalink or channel id, GitHub PR or issue URL, Linear issue URL or key or project URL, Notion page URL, Google Calendar event link, gmail:thread:<id> or gmail:search:<query>. Several urls = one bundled watch.",
    }),
  ),
  id: Type.Optional(Type.String({ description: "show/ack/remove: watch id or part of its name" })),
  every: Type.Optional(
    Type.String({ description: "add: poll interval like 2m (default per source)" }),
  ),
  for: Type.Optional(
    Type.String({ description: "add: stop after this long, like 4h or 2d (default 1d)" }),
  ),
  until_reply: Type.Optional(
    Type.Boolean({
      description: "add: stop after the first activity from someone else (waiting on a reply)",
    }),
  ),
  bots: Type.Optional(
    Type.Boolean({
      description: "add: include bot activity (default: only for GitHub, where review bots matter)",
    }),
  ),
  self: Type.Optional(
    Type.Boolean({ description: "add: include the user's own activity (default false)" }),
  ),
  name: Type.Optional(Type.String({ description: "add: short label" })),
  deliver: Type.Optional(
    StringEnum(["here", "new", "notify"] as const, {
      description:
        "add: here (default) posts into this conversation between turns; new starts a fresh session per batch; notify only pushes a notification",
    }),
  ),
  session_id: Type.Optional(
    Type.String({
      description:
        "add: post into another conversation by session id instead of here (e.g. the worker session that owns a PR branch)",
    }),
  ),
  since: Type.Optional(
    Type.String({ description: "test: look back this far, like 3d (default 1d)" }),
  ),
});
type ParamsT = Static<typeof Params>;

const DESCRIPTION = `Watch a Slack conversation or thread, GitHub PR or issue, Linear issue or project, Notion page (comments), Google Calendar event (RSVPs, changes) or Gmail thread/search, and get told about new activity: polling costs nothing until something happens, then the new activity is posted into this conversation between turns.
Use it when the user is waiting on someone or something: "watch this thread", "monitor the PR for feedback", "tell me when Alex replies", "keep an eye on comments on this page", after opening a PR the user asked you to monitor, or after sending something that needs an answer. The user's own activity and bots are dropped by default (bots kept for GitHub).
When a watch fires: say what is new, what it changes for the work at hand, and suggest next steps; prepare drafts only, never send, post, merge or approve without the user's yes; then call ack. Watches end on their own (default after 1 day, until_reply after the first reply, PRs when merged or closed).`;

function hostOf(ctx: ExtensionContext): "tui" | "pi-web" | "other" {
  if (ctx.mode === "tui") return "tui";
  if ((globalThis as Record<PropertyKey, unknown>)[LIVENESS_KEY]) return "pi-web";
  return "other";
}

function runCli(args: string[], cwd: string): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [CLI, ...args],
      { cwd, timeout: 150_000, maxBuffer: 8 * 1024 * 1024 },
      (error, stdout, stderr) => {
        const code = error
          ? typeof (error as { code?: unknown }).code === "number"
            ? (error as { code: number }).code
            : 2
          : 0;
        resolve({
          code,
          out: [String(stdout).trim(), String(stderr).trim()].filter(Boolean).join("\n"),
        });
      },
    );
  });
}

function addArgs(p: ParamsT, ctx: ExtensionContext): string[] {
  const urls = p.urls ?? [];
  if (!urls.length) throw new Error("add needs urls.");
  const args = ["add", ...urls, "--cwd", ctx.cwd];
  if (p.every) args.push("--every", p.every);
  if (p.for) args.push("--for", p.for);
  if (p.until_reply) args.push("--until-reply");
  if (p.bots === true) args.push("--bots");
  if (p.bots === false) args.push("--no-bots");
  if (p.self) args.push("--self");
  if (p.name) args.push("--name", p.name);
  const deliver = p.deliver ?? "here";
  if (deliver === "notify") args.push("--remind");
  else if (deliver === "new") args.push("--new");
  else if (p.session_id)
    args.push("--session", p.session_id, "--session-file", sessionFileFor(p.session_id, ctx));
  else if (deliver === "here") {
    const sessionFile = ctx.sessionManager.getSessionFile();
    if (hostOf(ctx) === "other" || !sessionFile) {
      throw new Error(
        'This host cannot receive activity into the conversation; use deliver "new" or "notify".',
      );
    }
    args.push("--session", ctx.sessionManager.getSessionId(), "--session-file", sessionFile);
  }
  return args;
}

/** Session files live next to this one or in a sibling cwd folder; find the one whose name holds the id. */
function sessionFileFor(sessionId: string, ctx: ExtensionContext): string {
  const own = ctx.sessionManager.getSessionFile();
  const root = own
    ? path.dirname(path.dirname(own))
    : path.join(process.env.HOME ?? "", ".pi", "agent", "sessions");
  for (const dir of fs.readdirSync(root)) {
    const full = path.join(root, dir);
    try {
      const hit = fs.readdirSync(full).find((f) => f.includes(sessionId) && f.endsWith(".jsonl"));
      if (hit) return path.join(full, hit);
    } catch {}
  }
  throw new Error(`No session file found for session ${sessionId}.`);
}

export default function (pi: ExtensionAPI) {
  pi.registerTool({
    name: "watch",
    label: "Watch",
    // Codemode-only, like schedule: no context cost until api("watch").
    exposure: "codemode",
    description: DESCRIPTION,
    promptSnippet:
      "Watch Slack threads, PRs, Linear, Notion comments, calendar RSVPs or Gmail and get new activity posted here",
    promptGuidelines: [
      "Use watch (not schedule) when the user waits on activity in Slack, a GitHub PR, Linear, Notion, a calendar invite or Gmail; when a watch fires, summarise what is new, what it changes, suggest drafts, then ack it.",
    ],
    parameters: Params,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const p = params as ParamsT;
      let args: string[];
      switch (p.action) {
        case "add":
          args = addArgs(p, ctx);
          break;
        case "list":
          args = ["list"];
          break;
        case "sources":
          args = ["sources"];
          break;
        case "test":
          if (!p.urls?.[0]) throw new Error("test needs urls.");
          args = ["test", p.urls[0], "--since", p.since ?? "1d"];
          break;
        case "show":
        case "ack":
        case "remove":
          if (!p.id) throw new Error(`${p.action} needs id.`);
          args = [p.action === "remove" ? "rm" : p.action, p.id];
          break;
        default:
          throw new Error(`Unknown action "${String(p.action)}".`);
      }
      const { code, out } = await runCli(args, ctx.cwd);
      if (code !== 0 && p.action !== "test")
        throw new Error(out || `watch ${args[0]} failed (${code})`);
      return {
        content: [{ type: "text" as const, text: out || "(no output)" }],
        details: { code },
      };
    },
  });

  const looksLikeTarget = (s: string) =>
    /^(https?:\/\/|slack:|linear:|notion:|gcal:|gmail:|file:|\/)/.test(s) ||
    /^[A-Z][A-Z0-9]{1,6}-\d+$/.test(s) ||
    /^[CDG][A-Z0-9]{8,}$/.test(s) ||
    /^[\w.-]+\/[\w.-]+#\d+$/.test(s);

  function show(ctx: ExtensionContext, text: string): void {
    if (hostOf(ctx) !== "tui" && ctx.isIdle())
      pi.sendMessage({ customType: "watch", content: text, display: true });
    else ctx.ui.notify(text, "info");
  }

  pi.registerCommand("watch", {
    description:
      "Watch for new activity: /watch <url ...> [--for 4h] [--until-reply] [--every 2m] · /watch list · /watch show|ack|rm <id> · /watch <request in words>",
    getArgumentCompletions: (prefix) => {
      const subs = ["list", "show ", "ack ", "rm ", "sources"].map((v) => ({
        value: v,
        label: v.trim(),
      }));
      const hits = subs.filter((s) => s.value.startsWith(prefix));
      return hits.length ? hits : null;
    },
    handler: async (raw, ctx) => {
      const text = raw.trim();
      const [sub = "", ...rest] = text.split(/\s+/);
      try {
        if (!sub || sub === "list" || sub === "ls") {
          show(ctx, (await runCli(["list", ...(rest[0] === "all" ? ["--all"] : [])], ctx.cwd)).out);
          return;
        }
        if (sub === "sources") {
          show(ctx, (await runCli(["sources"], ctx.cwd)).out);
          return;
        }
        if (["show", "ack", "rm", "remove", "unwatch"].includes(sub) && rest[0]) {
          const cmd = sub === "show" || sub === "ack" ? sub : "rm";
          const { out } = await runCli([cmd, rest.join(" ")], ctx.cwd);
          show(ctx, out);
          return;
        }
        const tokens = text.split(/\s+/);
        const urls = tokens.filter((t) => !t.startsWith("--") && looksLikeTarget(t));
        if (
          urls.length &&
          tokens.every(
            (t, i) => looksLikeTarget(t) || t.startsWith("--") || tokens[i - 1]?.startsWith("--"),
          )
        ) {
          const flags = tokens.filter((t) => !urls.includes(t));
          const p: ParamsT = { action: "add", urls };
          for (let i = 0; i < flags.length; i++) {
            const f = flags[i];
            if (f === "--for") p.for = flags[++i];
            else if (f === "--every") p.every = flags[++i];
            else if (f === "--name") p.name = flags[++i];
            else if (f === "--until-reply") p.until_reply = true;
            else if (f === "--bots") p.bots = true;
            else if (f === "--no-bots") p.bots = false;
            else if (f === "--self") p.self = true;
            else if (f === "--notify") p.deliver = "notify";
            else if (f === "--new") p.deliver = "new";
          }
          const { code, out } = await runCli(addArgs(p, ctx), ctx.cwd);
          ctx.ui.notify(out, code === 0 ? "info" : "error");
          return;
        }
        // Anything else is a request in words: let the model pick urls and options.
        const prompt = `Use the watch tool (call it from codemode) for this: ${text}`;
        if (ctx.isIdle()) pi.sendUserMessage(prompt);
        else pi.sendUserMessage(prompt, { deliverAs: "followUp" });
      } catch (error) {
        ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
      }
    },
  });

  pi.registerCommand("unwatch", {
    description: "Stop a watch: /unwatch <id or name>",
    handler: async (raw, ctx) => {
      const { code, out } = await runCli(["rm", raw.trim()], ctx.cwd);
      ctx.ui.notify(out, code === 0 ? "info" : "error");
    },
  });
}
