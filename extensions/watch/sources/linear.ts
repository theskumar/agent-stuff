/**
 * linear: a Linear issue or project, read through linear-pp-cli (live API reads, read-only).
 *
 * Inputs: issue URLs (https://linear.app/<ws>/issue/ACME-12/<slug>), bare keys (ACME-12, 2XY-9) or
 * linear:ACME-12; project URLs (https://linear.app/<ws>/project/<slug>-<slugId>[/overview]) or
 * linear:project:<slugId>.
 *
 * Issue events: new comments (kind "comment"; self = the `linear-pp-cli me` user, bot = no user, e.g. an
 * integration) and field changes found by diffing a snapshot: status (kind "state"), assignee, priority,
 * due date, title and labels (kind "change", id "<field>:<new>@<updatedAt>"). An issue never ends; its
 * status goes into the label instead.
 * Project events: issues that appear in the project (kind "issue") and issues whose status or assignee
 * changed (kind "state" / "change"), plus project status and target date changes.
 *
 * State: issue {me, snap: {title, state, assignee, assigneeId, priority, due, labels, updatedAt}};
 * project {id, proj: {name, state, target, updatedAt}, issues: {ACME-1: [state, assignee]}, full}.
 *
 * Limits: the CLI has no issue history or raw GraphQL, so field changes come from snapshot diffs: their
 * actor is unknown (never marked self), several changes between polls collapse into one, and a change
 * undone before the next poll is missed. Comments: the newest 50 per poll; edits to old comments are not
 * reported; comments synced from Slack (no Linear user) are marked bot. Projects: up to 500 issues; issues
 * that leave the project (moved, archived) are dropped silently; no comments on project issues.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { PollContext, PollResult, Ref, Source, WatchEvent } from "../types.ts";

const KEY_RE = /^(?=[A-Z0-9]*[A-Z])[A-Z0-9]{1,7}-\d+$/;
const PROJECT_LIMIT = 500;
const COMMENT_LIMIT = 50;
const PRIORITY = ["No priority", "Urgent", "High", "Medium", "Low"];

function cli(): string {
  const local = path.join(os.homedir(), ".local/bin/linear-pp-cli");
  return fs.existsSync(local) ? local : "linear-pp-cli";
}

async function call(ctx: PollContext, args: string[]): Promise<unknown> {
  const out = await ctx.run(cli(), [...args, "--agent", "--data-source", "live"], {
    timeoutMs: 40_000,
  });
  const parsed = JSON.parse(out) as { results?: unknown } | unknown[];
  return Array.isArray(parsed) ? parsed : (parsed as { results?: unknown }).results;
}

// ---------- match ----------

function issueRef(key: string, ws: string | undefined, url: string): Ref {
  const id = key.toUpperCase();
  return {
    source: "linear",
    key: id,
    label: `Linear ${id}`,
    url,
    kind: "issue",
    issue: id,
    ws,
  };
}

export function matchLinear(input: string): Ref | null {
  const text = input.trim();
  if (KEY_RE.test(text)) return issueRef(text, undefined, text);
  const short = /^linear:(?:issue:)?([A-Za-z0-9]{1,7}-\d+)$/i.exec(text);
  if (short && KEY_RE.test(short[1].toUpperCase())) return issueRef(short[1], undefined, text);
  const proj = /^linear:project:([0-9a-f]{8,16})$/i.exec(text);
  if (proj) return projectRef(proj[1].toLowerCase(), undefined, text, undefined);
  let u: URL;
  try {
    u = new URL(text);
  } catch {
    return null;
  }
  if (!/(^|\.)linear\.app$/.test(u.hostname)) return null;
  const parts = u.pathname.split("/").filter(Boolean);
  const [ws, what, slug] = parts;
  if (what === "issue" && slug && KEY_RE.test(slug.toUpperCase())) return issueRef(slug, ws, text);
  if (what === "project" && slug) {
    const m = /(?:^|-)([0-9a-f]{8,16})$/i.exec(slug);
    if (!m) return null;
    const name = slug
      .slice(0, slug.length - m[1].length)
      .replace(/-+$/, "")
      .replace(/-/g, " ");
    return projectRef(m[1].toLowerCase(), ws, text, name || undefined);
  }
  return null;
}

function projectRef(
  slugId: string,
  ws: string | undefined,
  url: string,
  name: string | undefined,
): Ref {
  return {
    source: "linear",
    key: `project:${slugId}`,
    label: `Linear project ${name ?? slugId}`,
    url,
    kind: "project",
    slugId,
    ws,
  };
}

// ---------- shared ----------

interface User {
  id?: string;
  name?: string;
  displayName?: string;
}

async function me(ctx: PollContext, prev: string | undefined): Promise<string | undefined> {
  if (prev) return prev;
  try {
    const out = await ctx.run(cli(), ["me", "--agent", "--json"], { timeoutMs: 20_000 });
    return (JSON.parse(out) as User).id;
  } catch (error) {
    ctx.log(`linear me failed: ${error instanceof Error ? error.message : error}`);
    return undefined;
  }
}

const ms = (iso: string | null | undefined) => (iso ? Date.parse(iso) : Number.NaN);
/** Linear sometimes stores the email as the name; the display name reads better then. */
const who = (u: User | null | undefined) =>
  u ? (u.name && !u.name.includes("@") ? u.name : u.displayName || u.name || "") : "";
const show = (v: string | null | undefined) => (v ? v : "none");

// ---------- issue ----------

interface IssueData {
  identifier: string;
  title: string;
  state?: { name?: string } | null;
  assignee?: User | null;
  priority?: number | null;
  dueDate?: string | null;
  labels?: { nodes?: { name: string }[] } | null;
  updatedAt: string;
  url?: string;
}

interface CommentData {
  id: string;
  body?: string;
  createdAt: string;
  url?: string;
  user?: User | null;
  parent?: { id?: string } | null;
}

interface IssueSnap {
  title: string;
  state: string;
  assignee: string;
  assigneeId: string;
  priority: number;
  due: string;
  labels: string[];
  updatedAt: string;
}

interface IssueState {
  me?: string;
  snap: IssueSnap;
}

function snapIssue(i: IssueData): IssueSnap {
  return {
    title: i.title,
    state: i.state?.name ?? "",
    assignee: who(i.assignee),
    assigneeId: i.assignee?.id ?? "",
    priority: i.priority ?? 0,
    due: i.dueDate ?? "",
    labels: (i.labels?.nodes ?? []).map((l) => l.name).sort(),
    updatedAt: i.updatedAt,
  };
}

export function diffIssue(prev: IssueSnap, next: IssueSnap, url: string | undefined): WatchEvent[] {
  const at = next.updatedAt;
  const ts = ms(at);
  const events: WatchEvent[] = [];
  const add = (id: string, kind: string, text: string) =>
    events.push({ id: `${id}@${at}`, ts, kind, text, url });
  if (prev.state !== next.state)
    add(`state:${next.state}`, "state", `Status: ${prev.state} → ${next.state}`);
  if (prev.assigneeId !== next.assigneeId)
    add(
      `assignee:${next.assigneeId || "none"}`,
      "change",
      `Assignee: ${show(prev.assignee)} → ${show(next.assignee)}`,
    );
  if (prev.priority !== next.priority)
    add(
      `priority:${next.priority}`,
      "change",
      `Priority: ${PRIORITY[prev.priority] ?? prev.priority} → ${PRIORITY[next.priority] ?? next.priority}`,
    );
  if (prev.due !== next.due)
    add(`due:${next.due || "none"}`, "change", `Due date: ${show(prev.due)} → ${show(next.due)}`);
  if (prev.title !== next.title) add("title", "change", `Title: ${prev.title} → ${next.title}`);
  const added = next.labels.filter((l) => !prev.labels.includes(l));
  const removed = prev.labels.filter((l) => !next.labels.includes(l));
  if (added.length || removed.length) {
    const parts = [...added.map((l) => `+${l}`), ...removed.map((l) => `−${l}`)];
    add(`labels:${next.labels.join(",")}`, "change", `Labels: ${parts.join(" ")}`);
  }
  return events;
}

export function commentEvent(c: CommentData, self: string | undefined): WatchEvent {
  const body = (c.body ?? "").trim();
  return {
    id: `comment:${c.id}`,
    ts: ms(c.createdAt),
    kind: "comment",
    actor: who(c.user) || "integration",
    self: Boolean(self && c.user?.id === self),
    bot: !c.user,
    text: c.parent?.id ? `↳ reply: ${body}` : body,
    url: c.url,
  };
}

async function pollIssue(ref: Ref, state: unknown, ctx: PollContext): Promise<PollResult> {
  const prev = state as IssueState | undefined;
  const id = String(ref.issue);
  const [issue, comments, self] = await Promise.all([
    call(ctx, [
      "issues",
      id,
      "--select",
      "identifier,title,state.name,assignee.id,assignee.name,assignee.displayName,priority,dueDate,labels.nodes.name,updatedAt,url",
    ]) as Promise<IssueData>,
    call(ctx, ["comments", "list", id, "--limit", String(COMMENT_LIMIT)]) as Promise<{
      comments?: CommentData[];
    }>,
    me(ctx, prev?.me),
  ]);
  const snap = snapIssue(issue);
  let events: WatchEvent[] = (comments?.comments ?? []).map((c) => commentEvent(c, self));
  // First poll: comments after the watch start only; the snapshot is the baseline for later diffs.
  if (prev?.snap) events.push(...diffIssue(prev.snap, snap, issue.url));
  else events = events.filter((e) => e.ts > ctx.since);
  ctx.log(`linear ${id}: ${snap.state}, ${comments?.comments?.length ?? 0} comments`);
  const next: IssueState = { me: self, snap };
  return { events, state: next, label: issueLabel(issue) };
}

function issueLabel(i: IssueData): string {
  const state = i.state?.name ? ` [${i.state.name}]` : "";
  return `Linear ${i.identifier}: ${i.title}${state}`;
}

// ---------- project ----------

interface ProjectData {
  id: string;
  name: string;
  state?: string;
  targetDate?: string | null;
  updatedAt: string;
  url?: string;
}

interface ProjectIssue {
  identifier: string;
  title: string;
  state?: { name?: string } | null;
  assignee?: User | null;
  updatedAt: string;
}

interface ProjectState {
  id: string;
  proj: { name: string; state: string; target: string; updatedAt: string };
  /** identifier → [status, assignee name]. */
  issues: Record<string, [string, string]>;
  /** False when the list hit the limit, so a missing issue may just be past the cutoff. */
  full: boolean;
}

export function diffProject(
  prev: ProjectState,
  next: ProjectState,
  list: ProjectIssue[],
  ws: string,
  projectUrl: string | undefined,
): WatchEvent[] {
  const events: WatchEvent[] = [];
  for (const i of list) {
    const before = prev.issues[i.identifier];
    const [state, assignee] = next.issues[i.identifier];
    const url = ws ? `https://linear.app/${ws}/issue/${i.identifier}` : undefined;
    const ts = ms(i.updatedAt);
    const head = `${i.identifier} ${i.title}`;
    if (!before) {
      // Past the list limit an "appearing" issue may be old; skip rather than invent news.
      if (!prev.full || !next.full) continue;
      events.push({
        id: `new:${i.identifier}`,
        ts,
        kind: "issue",
        text: `New in project: ${head} (${state}, assignee: ${show(assignee)})`,
        url,
      });
      continue;
    }
    const [oldState, oldAssignee] = before;
    if (oldState === state && oldAssignee === assignee) continue;
    const moved = `assignee: ${show(oldAssignee)} → ${show(assignee)}`;
    let change: string;
    if (oldState === state) change = `${moved} (${state})`;
    else if (oldAssignee === assignee)
      change = `${oldState} → ${state} (assignee: ${show(assignee)})`;
    else change = `${oldState} → ${state}, ${moved}`;
    events.push({
      id: `${i.identifier}:${state}|${assignee}@${i.updatedAt}`,
      ts,
      kind: oldState !== state ? "state" : "change",
      text: `${head}: ${change}`,
      url,
    });
  }
  const p0 = prev.proj;
  const p1 = next.proj;
  const pts = ms(p1.updatedAt);
  if (p0.state !== p1.state)
    events.push({
      id: `project-state:${p1.state}@${p1.updatedAt}`,
      ts: pts,
      kind: "state",
      text: `Project status: ${p0.state} → ${p1.state}`,
      url: projectUrl,
    });
  if (p0.target !== p1.target)
    events.push({
      id: `project-target:${p1.target || "none"}@${p1.updatedAt}`,
      ts: pts,
      kind: "change",
      text: `Project target date: ${show(p0.target)} → ${show(p1.target)}`,
      url: projectUrl,
    });
  return events;
}

async function pollProject(ref: Ref, state: unknown, ctx: PollContext): Promise<PollResult> {
  const prev = state as ProjectState | undefined;
  const slugId = String(ref.slugId);
  const getProject = () =>
    call(ctx, [
      "projects",
      "get",
      slugId,
      "--select",
      "id,name,state,targetDate,updatedAt,url",
    ]) as Promise<ProjectData>;
  const listIssues = (id: string) =>
    call(ctx, [
      "issues",
      "list",
      "--project",
      id,
      "--state",
      "all",
      "--limit",
      String(PROJECT_LIMIT),
      "--select",
      "identifier,title,state.name,assignee.name,assignee.displayName,updatedAt",
    ]) as Promise<ProjectIssue[]>;
  let project: ProjectData;
  let list: ProjectIssue[];
  if (prev?.id) [project, list] = await Promise.all([getProject(), listIssues(prev.id)]);
  else {
    project = await getProject();
    list = await listIssues(project.id);
  }
  list = list ?? [];
  const next: ProjectState = {
    id: project.id,
    proj: {
      name: project.name,
      state: project.state ?? "",
      target: project.targetDate ?? "",
      updatedAt: project.updatedAt,
    },
    issues: Object.fromEntries(
      list.map((i) => [i.identifier, [i.state?.name ?? "", who(i.assignee)]]),
    ),
    full: list.length < PROJECT_LIMIT,
  };
  if (!next.full)
    ctx.log(`linear project ${slugId}: ${list.length} issues, at the limit; new-issue events off`);
  const label = `Linear project ${project.name}${project.state ? ` [${project.state}]` : ""}`;
  if (!prev) return { events: [], state: next, label };
  const ws =
    (ref.ws as string | undefined) ?? /linear\.app\/([^/]+)\//.exec(project.url ?? "")?.[1] ?? "";
  const events = diffProject(prev, next, list, ws, project.url);
  ctx.log(`linear project ${slugId}: ${list.length} issues, ${events.length} changes`);
  return { events, state: next, label };
}

export const linear: Source = {
  name: "linear",
  describe:
    "linear.app issue or project URL, ACME-12, linear:ACME-12 · comments + status/assignee/priority/due/title/label changes; project: new issues, status/assignee moves",
  every: "5m",
  match: matchLinear,
  poll(ref, state, ctx) {
    return ref.kind === "project" ? pollProject(ref, state, ctx) : pollIssue(ref, state, ctx);
  },
};
