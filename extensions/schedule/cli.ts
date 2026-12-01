#!/usr/bin/env node
/**
 * pi-schedule: command line for the schedule extension and its launchd runner.
 *
 *   pi-schedule [list] [--all] [--json]      list jobs
 *   pi-schedule show <id>                    one job in detail
 *   pi-schedule runs [id] [-n N]             run history
 *   pi-schedule add <timing> [options] [--] <prompt...>
 *   pi-schedule run|pause|resume|cancel <id>
 *   pi-schedule tick [-v]                    one runner pass (launchd runs this every 30s)
 *   pi-schedule install|uninstall|status     manage the LaunchAgent
 *   pi-schedule notify-test [channel...]     send a test notification
 *
 * Runs directly under Node's type stripping (Node >= 23.6).
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as core from "./core.ts";
import {
  type JobInput,
  applyUpdate,
  buildJob,
  cancelJob,
  findJob,
  jobDetail,
  jobLine,
  pauseJob,
  resumeJob,
  runLine,
  saveNewJob,
  saveUpdatedJob,
  upcoming,
} from "./jobs.ts";
import { sendNotification } from "./notify.ts";
import { discoverPiWeb, runningSessions } from "./piweb.ts";
import { fireNow, makeEnv, primeCheck, runHeadless, tick } from "./runner.ts";
import { formatLocal } from "./when.ts";

const HELP = `pi-schedule: scheduled pi prompts and reminders (jobs in ~/.pi/agent/schedule)

Usage:
  pi-schedule [list] [--all] [--json]   list jobs (--all includes finished ones)
  pi-schedule show <id>                 job detail and next fire times
  pi-schedule runs [id] [-n N]          run history (default 20)
  pi-schedule add <timing> [options] [--] <prompt...>
      timing:  --in 20m | --at 15:00 | --every 1h | --cron "0 9 * * 1-5"
      options: --remind (notification only, no model run)
               --name NAME  --cwd DIR  --model provider/id  --thinking LEVEL
               --check CMD  --when success|failure|changed
               --until TIME  --max-runs N
      CLI jobs always start a new session (target "new").
  pi-schedule update <id> [timing] [options] [--prompt TEXT]
  pi-schedule run <id>                  fire now, ignoring schedule and check
  pi-schedule pause|resume|cancel <id>
  pi-schedule tick [-v]                 one runner pass (what launchd runs)
  pi-schedule install                   install and start the LaunchAgent (every 30s)
  pi-schedule uninstall                 stop and remove the LaunchAgent
  pi-schedule status                    runner, pi-web and job health
  pi-schedule notify-test [channel...]  test notifications (piweb, macos, moshi)

Config: ~/.pi/agent/schedule/config.json
  { "notify": ["piweb", "macos"], "defaultModel": "provider/id", "defaultThinking": "low",
    "headlessFallback": true, "headlessTimeoutMin": 30, "piWebUrl": "http://127.0.0.1:30141" }
`;

const VALUE_FLAGS = new Set([
  "--in",
  "--at",
  "--every",
  "--cron",
  "--name",
  "--cwd",
  "--model",
  "--thinking",
  "--check",
  "--when",
  "--until",
  "--max-runs",
  "--prompt",
  "-n",
]);

interface Parsed {
  positional: string[];
  flags: Map<string, string>;
  bools: Set<string>;
}

function parseArgs(argv: string[]): Parsed {
  const parsed: Parsed = { positional: [], flags: new Map(), bools: new Set() };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--") {
      parsed.positional.push(...argv.slice(i + 1));
      break;
    }
    if (VALUE_FLAGS.has(arg)) {
      const value = argv[++i];
      if (value === undefined) fail(`${arg} needs a value`);
      parsed.flags.set(arg, value);
    } else if (arg.startsWith("-") && arg.length > 1) {
      parsed.bools.add(arg);
    } else {
      parsed.positional.push(arg);
    }
  }
  return parsed;
}

function fail(message: string): never {
  console.error(`pi-schedule: ${message}`);
  process.exit(1);
}

function inputFrom(parsed: Parsed, prompt?: string): JobInput {
  const flag = (name: string) => parsed.flags.get(name);
  const maxRuns = flag("--max-runs");
  const when = flag("--when");
  if (when && !["success", "failure", "changed"].includes(when)) {
    fail("--when must be success, failure or changed");
  }
  return {
    ...(parsed.bools.has("--remind") ? { kind: "remind" as const } : {}),
    ...(prompt !== undefined ? { prompt } : {}),
    name: flag("--name"),
    in: flag("--in"),
    at: flag("--at"),
    every: flag("--every"),
    cron: flag("--cron"),
    until: flag("--until"),
    ...(maxRuns !== undefined ? { maxRuns: Number.parseInt(maxRuns, 10) } : {}),
    cwd: flag("--cwd"),
    model: flag("--model"),
    thinking: flag("--thinking"),
    check: flag("--check"),
    ...(when ? { checkWhen: when as JobInput["checkWhen"] } : {}),
  };
}

function mustJob(query: string[], includeDone = true): core.Job {
  const text = query.join(" ").trim();
  if (!text) fail("missing job id or name");
  try {
    return findJob(text, includeDone);
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
  }
}

/** Single-quote for the generated zsh script. */
const shellQuote = (text: string) => `'${text.replace(/'/g, "'\\''")}'`;

const cliContext = (now: number) => ({
  now,
  cwd: process.cwd(),
  canTargetSession: false,
  origin: { via: "cli" as const },
});

// ---------------------------------------------------------------------------
// LaunchAgent
// ---------------------------------------------------------------------------

const home = os.homedir();
const label = `com.${os.userInfo().username}.pi-schedule`;
const configDir = path.join(home, ".config", "pi-schedule");
const runScript = path.join(configDir, "run.sh");
const logDir = path.join(home, "Library", "Logs", "pi-schedule");
const plistPath = path.join(home, "Library", "LaunchAgents", `${label}.plist`);
const domain = `gui/${process.getuid?.() ?? 501}`;

const xml = (text: string) =>
  text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

function install(): void {
  if (process.platform !== "darwin") fail("install supports macOS launchd only");
  const cliPath = fs.realpathSync(fileURLToPath(import.meta.url));
  fs.mkdirSync(configDir, { recursive: true });
  fs.mkdirSync(logDir, { recursive: true });
  core.ensureDirs();
  const script = [
    "#!/bin/zsh",
    `# Runs pi-schedule for the ${label} LaunchAgent (written by "pi-schedule install").`,
    "# launchd starts one tick every 30s; jobs live in ~/.pi/agent/schedule.",
    "# Optional overrides (PI_WEB_PASSWORD, MOSHI_API_TOKEN, ...) go in ~/.config/pi-schedule/env.",
    'export PATH="$HOME/.local/bin:/opt/homebrew/bin:/opt/homebrew/sbin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"',
    "# Add mise global tools (node, pi) without pinning a node version here.",
    'eval "$(mise env -s zsh -C "$HOME" 2>/dev/null)"',
    'export PATH="$HOME/.pi/agent/bin:$PATH"',
    'if [[ -f "$HOME/.config/pi-schedule/env" ]]; then',
    '  set -a; source "$HOME/.config/pi-schedule/env"; set +a',
    "fi",
    `node_bin="$(command -v node || echo ${shellQuote(process.execPath)})"`,
    `exec "$node_bin" ${shellQuote(cliPath)} "$@"`,
    "",
  ].join("\n");
  fs.writeFileSync(runScript, script, { mode: 0o755 });
  const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${xml(label)}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xml(runScript)}</string>
    <string>tick</string>
  </array>
  <key>StartInterval</key>
  <integer>30</integer>
  <key>RunAtLoad</key>
  <true/>
  <key>AbandonProcessGroup</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${xml(path.join(logDir, "out.log"))}</string>
  <key>StandardErrorPath</key>
  <string>${xml(path.join(logDir, "err.log"))}</string>
</dict>
</plist>
`;
  fs.mkdirSync(path.dirname(plistPath), { recursive: true });
  fs.writeFileSync(plistPath, plist);
  spawnSync("launchctl", ["bootout", `${domain}/${label}`], { stdio: "ignore" });
  const boot = spawnSync("launchctl", ["bootstrap", domain, plistPath], { encoding: "utf8" });
  if (boot.status !== 0) fail(`launchctl bootstrap failed: ${boot.stderr || boot.stdout}`);
  console.log(`Installed ${label}`);
  console.log(`  plist:  ${plistPath}`);
  console.log(`  script: ${runScript}`);
  console.log(`  logs:   ${logDir}/{out,err}.log`);
}

function uninstall(): void {
  spawnSync("launchctl", ["bootout", `${domain}/${label}`], { stdio: "ignore" });
  fs.rmSync(plistPath, { force: true });
  console.log(`Removed ${label} (jobs in ${core.PATHS.root} are kept)`);
}

async function status(): Promise<void> {
  const now = Date.now();
  const printed = spawnSync("launchctl", ["print", `${domain}/${label}`], { encoding: "utf8" });
  if (printed.status === 0) {
    const pick = (key: string) => new RegExp(`^\\s*${key} = (.*)$`, "m").exec(printed.stdout)?.[1];
    console.log(
      `launchd: loaded (runs ${pick("runs") ?? "?"}, last exit ${pick("last exit code") ?? "?"})`,
    );
  } else {
    console.log(`launchd: not loaded (run "pi-schedule install")`);
  }
  const beat = core.readBeat();
  if (beat) {
    const age = Math.round((now - beat.ts) / 1000);
    const health = core.daemonHealthy(now) ? "ok" : "STALE";
    console.log(`runner: last tick ${age}s ago (${health}), pi-web ${beat.piWeb ?? "?"}`);
  } else {
    console.log("runner: never ticked");
  }
  const pw = discoverPiWeb(core.loadConfig().piWebUrl);
  const running = await runningSessions(pw);
  console.log(
    `pi-web: ${pw.url} ${running ? `reachable (${running.size} running)` : "UNREACHABLE"}`,
  );
  const jobs = core.listJobs();
  const count = (s: core.JobStatus) => jobs.filter((job) => job.status === s).length;
  console.log(`jobs: ${count("active")} active, ${count("paused")} paused, ${count("done")} done`);
  console.log(`store: ${core.PATHS.root}`);
  console.log(`notify: ${core.loadConfig().notify.join(", ")}`);
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main(argv: string[]): Promise<void> {
  const [command = "list", ...rest] = argv;
  const parsed = parseArgs(rest);
  const now = Date.now();
  switch (command) {
    case "help":
    case "-h":
    case "--help":
      console.log(HELP);
      return;
    case "list":
    case "ls": {
      const all = parsed.bools.has("--all") || parsed.bools.has("-a");
      const jobs = core.listJobs().filter((job) => all || job.status !== "done");
      if (parsed.bools.has("--json")) {
        const withState = jobs.map((job) => ({ ...job, state: core.readState(job.id) }));
        console.log(JSON.stringify(withState, null, 2));
        return;
      }
      if (jobs.length === 0)
        console.log(all ? "No jobs." : "No active jobs (--all shows finished).");
      for (const job of jobs) console.log(jobLine(job, core.readState(job.id), now));
      return;
    }
    case "show": {
      const job = mustJob(parsed.positional);
      console.log(jobDetail(job, core.readState(job.id), now));
      return;
    }
    case "runs": {
      const job = parsed.positional.length ? mustJob(parsed.positional) : undefined;
      const limit = Number.parseInt(parsed.flags.get("-n") ?? "20", 10);
      const runs = core.readRuns(job?.id, limit);
      if (runs.length === 0) console.log("No runs yet.");
      for (const run of runs) console.log(runLine(run, now));
      return;
    }
    case "add": {
      const prompt = parsed.flags.get("--prompt") ?? parsed.positional.join(" ");
      try {
        const job = buildJob({ ...inputFrom(parsed, prompt), target: "new" }, cliContext(now));
        saveNewJob(job);
        const next = upcoming(job, now).map((slot) => formatLocal(slot, now));
        if (job.check) console.log(await primeCheck(job));
        console.log(`Created ${job.id}: ${jobLine(job, core.readState(job.id), now)}`);
        if (next.length) console.log(`Next: ${next.join(", ")}`);
      } catch (error) {
        fail(error instanceof Error ? error.message : String(error));
      }
      return;
    }
    case "update": {
      const job = mustJob(parsed.positional);
      try {
        const updated = applyUpdate(
          job,
          inputFrom(parsed, parsed.flags.get("--prompt")),
          cliContext(now),
        );
        saveUpdatedJob(updated, job);
        if (updated.check && updated.check.command !== job.check?.command) {
          console.log(await primeCheck(updated));
        }
        console.log(jobDetail(updated, core.readState(updated.id), now));
      } catch (error) {
        fail(error instanceof Error ? error.message : String(error));
      }
      return;
    }
    case "pause":
    case "resume":
    case "cancel": {
      const job = mustJob(parsed.positional, command === "cancel");
      try {
        if (command === "pause") pauseJob(job, now);
        else if (command === "resume") resumeJob(job, now);
        else cancelJob(job, now);
      } catch (error) {
        fail(error instanceof Error ? error.message : String(error));
      }
      console.log(
        `${command === "cancel" ? "Cancelled" : command === "pause" ? "Paused" : "Resumed"} ${job.id} "${job.name}"`,
      );
      return;
    }
    case "run": {
      const job = mustJob(parsed.positional, false);
      try {
        await fireNow(
          job,
          makeEnv((line) => console.log(line)),
        );
      } catch (error) {
        fail(error instanceof Error ? error.message : String(error));
      }
      console.log(jobLine(job, core.readState(job.id), Date.now()));
      return;
    }
    case "tick": {
      const verbose = parsed.bools.has("-v") || parsed.bools.has("--verbose");
      const stamp = () => new Date().toISOString();
      const result = await tick((line) => console.log(`${stamp()} ${line}`));
      if (verbose) console.log(result ? `${result.jobs} active, ${result.fired} fired` : "locked");
      return;
    }
    case "headless":
      await runHeadless(parsed.positional[0] ?? "", parsed.positional[1] ?? "");
      return;
    case "install":
      install();
      return;
    case "uninstall":
      uninstall();
      return;
    case "status":
      await status();
      return;
    case "notify-test": {
      const config = core.loadConfig();
      const channels = parsed.positional.length ? parsed.positional : config.notify;
      const pw = discoverPiWeb(config.piWebUrl);
      const result = await sendNotification(
        { title: "⏰ pi-schedule test", body: "Notifications work.", tag: "pi-schedule:test" },
        channels,
        pw.url,
      );
      console.log(`sent: ${result.sent.join(", ") || "none"}`);
      for (const error of result.errors) console.log(`error: ${error}`);
      return;
    }
    default:
      fail(`unknown command "${command}" (try --help)`);
  }
}

main(process.argv.slice(2)).catch((error) => {
  console.error(error instanceof Error ? (error.stack ?? error.message) : String(error));
  process.exit(1);
});
