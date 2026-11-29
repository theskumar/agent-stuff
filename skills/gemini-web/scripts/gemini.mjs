#!/usr/bin/env node
// Drive gemini.google.com in a dedicated, signed-in Chrome profile over CDP.
// No dependencies: Node 22+ (global fetch and WebSocket).

import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";

const PORT = Number(process.env.GEMINI_DEBUG_PORT || 9223);
const PROFILE = process.env.GEMINI_PROFILE_DIR || join(homedir(), ".cache/agent-web/gemini-profile");
const HOME_URL = "https://gemini.google.com/app";
const CHROME =
  process.env.BROWSER_BIN ||
  [
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ].find(existsSync);

// --model takes any label from the account's mode menu (they differ by plan; see `models`).
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const THINKING = { low: "Low", medium: "Medium", high: "High" };
// --tool value -> label in the "Upload & tools" menu or the @ menu
const TOOLS = {
  "deep-research": { menu: "at", label: "Deep research" },
  "guided-learning": { menu: "at", label: "Guided learning" },
  search: { menu: "tools", label: "Search Google" },
  image: { menu: "tools", label: "Create image" },
  video: { menu: "tools", label: "Create video" },
  music: { menu: "tools", label: "Create music" },
  canvas: { menu: "tools", label: "Canvas" },
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const die = (msg, code = 1) => {
  console.error(`✗ ${msg}`);
  process.exit(code);
};
const log = (msg) => console.error(msg);

// ---------- Chrome lifecycle ----------

async function endpointUp() {
  try {
    return (await fetch(`http://127.0.0.1:${PORT}/json/version`)).ok;
  } catch {
    return false;
  }
}

function chromeRunningOnProfile() {
  try {
    return execFileSync("pgrep", ["-f", `user-data-dir=${PROFILE}`], { encoding: "utf8" }).trim().length > 0;
  } catch {
    return false;
  }
}

function launch() {
  if (!CHROME) die("Chrome not found. Set BROWSER_BIN.");
  mkdirSync(PROFILE, { recursive: true });
  const args = [`--user-data-dir=${PROFILE}`, `--remote-debugging-port=${PORT}`, "--no-first-run", "--no-default-browser-check", HOME_URL];
  spawn(CHROME, args, { detached: true, stdio: "ignore" }).unref();
}

async function ensureChrome() {
  if (await endpointUp()) return;
  if (chromeRunningOnProfile()) die(`A Chrome without the debug port holds ${PROFILE}. Quit that Chrome, then rerun.`);
  launch();
  for (let i = 0; i < 40; i++) {
    if (await endpointUp()) return;
    await sleep(250);
  }
  die(`Chrome did not open the debug port :${PORT}`);
}

async function stopChrome() {
  if (!(await endpointUp())) return console.log("✓ Gemini Chrome is not running");
  const v = await (await fetch(`http://127.0.0.1:${PORT}/json/version`)).json();
  const c = await Cdp.open(v.webSocketDebuggerUrl);
  // Browser.close lets Chrome flush cookies; killing the process can lose a fresh login.
  c.send("Browser.close").catch(() => {});
  for (let i = 0; i < 40 && (await endpointUp()); i++) await sleep(250);
  console.log("✓ Stopped Gemini Chrome");
}

// ---------- CDP ----------

class Cdp {
  static open(url) {
    return new Promise((res, rej) => {
      const ws = new WebSocket(url);
      const c = new Cdp(ws);
      ws.onopen = () => res(c);
      ws.onerror = (e) => rej(new Error(`CDP connect failed: ${e.message || url}`));
    });
  }
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    ws.onmessage = (m) => {
      const msg = JSON.parse(m.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { res, rej } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        msg.error ? rej(new Error(msg.error.message)) : res(msg.result);
      }
    };
  }
  send(method, params = {}) {
    const id = ++this.id;
    this.ws.send(JSON.stringify({ id, method, params }));
    return new Promise((res, rej) => this.pending.set(id, { res, rej }));
  }
  close() {
    this.ws.close();
  }
}

async function newTab(url) {
  const r = await fetch(`http://127.0.0.1:${PORT}/json/new?${encodeURI(url)}`, { method: "PUT" });
  const t = await r.json();
  const c = await Cdp.open(t.webSocketDebuggerUrl);
  await c.send("Runtime.enable");
  await c.send("Page.enable");
  return { c, id: t.id };
}

async function closeTab(id) {
  await fetch(`http://127.0.0.1:${PORT}/json/close/${id}`).catch(() => {});
}

async function js(c, expr) {
  const expression = `${PAGE_HELPERS};\n${expr}`;
  const r = await c.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
  return r.result.value;
}

async function waitFor(c, expr, { timeout = 20000, every = 300, what = expr } = {}) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const v = await js(c, expr).catch(() => null);
    if (v) return v;
    await sleep(every);
  }
  throw new Error(`timed out waiting for ${what}`);
}

// Page-side helpers, injected once per tab.
const PAGE_HELPERS = String.raw`
if (!window.__g) window.__g = {
  label(e) { return (e.getAttribute("aria-label") || e.innerText || "").replace(/\s+/g, " ").trim(); },
  visible(e) { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; },
  find(sel, re) { return [...document.querySelectorAll(sel)].find((e) => this.visible(e) && re.test(this.label(e))); },
  click(sel, re) { const e = this.find(sel, re); if (!e) return false; e.click(); return true; },
  editor() { return document.querySelector("rich-textarea [contenteditable=true]"); },
  signedIn() { return !!document.querySelector("rich-textarea") && !this.find("a,button", /^Sign in$/); },
  lastResponse() { return [...document.querySelectorAll("model-response")].pop() || null; },
  generating() { return !!this.find("button", /^Stop (response|generating)/i); },
  // Gemini copies markdown through navigator.clipboard; capture it instead of touching the real clipboard.
  hookClipboard() {
    if (window.__copied !== undefined) return;
    window.__copied = null;
    const cb = navigator.clipboard;
    cb.writeText = async (t) => { window.__copied = t; };
    const origWrite = cb.write?.bind(cb);
    cb.write = async (items) => {
      for (const it of items) {
        if (it.types.includes("text/plain")) { window.__copied = await (await it.getType("text/plain")).text(); return; }
      }
      return origWrite?.(items);
    };
  },
}`;

async function openGemini(url = HOME_URL) {
  await ensureChrome();
  const tab = await newTab(url);
  await waitFor(tab.c, "location.href !== 'about:blank' && document.readyState === 'complete'", { what: "page load" });
  const ok = await waitFor(tab.c, "__g.signedIn() || (location.host.startsWith('accounts.') && 'signin')", {
    timeout: 30000,
    what: "Gemini to load",
  }).catch(() => null);
  if (ok !== true) {
    await closeTab(tab.id);
    die("Not signed in to Gemini. Run: gemini.mjs login", 3);
  }
  return tab;
}

// ---------- composer actions ----------

async function insertText(c, text) {
  await js(c, "__g.editor().focus(), true");
  await c.send("Input.insertText", { text });
}

async function pickModel(c, model, thinking) {
  if (!model && !thinking) return;
  if (!(await js(c, `__g.click("button", /^Open mode picker/)`))) throw new Error("mode picker not found");
  await waitFor(c, `!!__g.find("[role=menuitemradio]", /./)`, { what: "mode menu" });
  if (model) {
    // Items read like "Deeper analysis\n4 Neon": match the name or the description as whole words.
    const hit = await js(c, `__g.click("[role=menuitemradio]", new RegExp(${JSON.stringify(`\\b${escapeRe(model)}\\b`)}, "i"))`);
    if (!hit) {
      const names = await listModels(c);
      throw new Error(`model "${model}" not in the mode menu (have: ${names.join(", ")})`);
    }
    await sleep(400);
  }
  if (thinking) {
    // The menu closes after picking a model; reopen it for the thinking level.
    if (!(await js(c, `!!__g.find("[role=menuitem]", /^Thinking level/)`))) {
      await js(c, `__g.click("button", /^Open mode picker/)`);
      await waitFor(c, `!!__g.find("[role=menuitem]", /^Thinking level/)`, { what: "thinking level item" });
    }
    await js(c, `__g.click("[role=menuitem]", /^Thinking level/)`);
    const name = THINKING[thinking];
    await waitFor(c, `__g.click("[role=menuitemradio]", new RegExp(${JSON.stringify(`^${name}\\b`)}))`, {
      what: `thinking level ${thinking}`,
      timeout: 5000,
    });
    await sleep(300);
  }
  await c.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  await c.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  await sleep(200);
}

// Labels of the mode menu's model entries; the menu must be open.
async function listModels(c) {
  return js(
    c,
    `[...document.querySelectorAll("[role=menuitemradio]")].map(e => (e.innerText || "").trim().split(/\\s*\\n\\s*/).join(" · ")).filter(t => t && !/^(Low|Medium|High)\\b/.test(t))`,
  );
}

async function currentModel(c) {
  return js(c, `(__g.label(__g.find("button", /^Open mode picker/) || document.body).match(/currently (.+)$/) || [])[1] || "unknown"`);
}

async function pickTool(c, tool) {
  const t = TOOLS[tool];
  if (!t) throw new Error(`unknown tool "${tool}" (use: ${Object.keys(TOOLS).join(", ")})`);
  const re = `new RegExp("^" + ${JSON.stringify(t.label)}, "i")`;
  if (t.menu === "at") {
    await insertText(c, "@");
    await waitFor(c, `__g.click("[role=menuitem]", ${re})`, { what: `@ menu item ${t.label}`, timeout: 8000 });
  } else {
    await js(c, `__g.click("button", /^Upload & tools/)`);
    await waitFor(c, `__g.click("[role=menuitemcheckbox],[role=menuitem]", ${re})`, { what: `tool ${t.label}`, timeout: 8000 });
  }
  await waitFor(c, `!!__g.find("button", new RegExp("^Deselect " + ${JSON.stringify(t.label)}, "i"))`, {
    what: `${t.label} chip`,
    timeout: 8000,
  }).catch(() => log(`! could not confirm the ${t.label} chip; continuing`));
}

async function attach(c, files) {
  if (!files.length) return;
  for (const f of files) if (!existsSync(f) || !statSync(f).isFile()) throw new Error(`no such file: ${f}`);
  await c.send("DOM.enable");
  // Opening the tools menu renders hidden <input type=file> elements; fill the general one directly.
  await js(c, `__g.click("button", /^Upload & tools/)`);
  await waitFor(c, `!!document.querySelector("input[type=file][accept*='.pdf']")`, { what: "file input" });
  const { result } = await c.send("Runtime.evaluate", { expression: `document.querySelector("input[type=file][accept*='.pdf']")` });
  await c.send("DOM.setFileInputFiles", { files: files.map((f) => resolve(f)), objectId: result.objectId });
  await c.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  await c.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  const names = files.map((f) => basename(f));
  await waitFor(
    c,
    `(() => { const t = document.querySelector("input-area-v2")?.innerHTML || ""; return ${JSON.stringify(names)}.every((n) => t.includes(n.slice(0, 12))); })()`,
    { what: "attachments", timeout: 20000 },
  ).catch(() => log("! could not confirm attachments in the composer; continuing"));
  // Uploads finish before send is enabled.
  await sleep(1500);
}

async function send(c) {
  await waitFor(c, `(() => { const b = __g.find("button", /^Send message/); return b && !b.disabled && b.getAttribute("aria-disabled") !== "true"; })()`, {
    what: "Send button",
    timeout: 120000,
  });
  const before = await js(c, `document.querySelectorAll("user-query").length`);
  await js(c, `__g.click("button", /^Send message/)`);
  // A new chat re-renders on its /app/<id> URL, so count prompts rather than replies.
  await waitFor(c, `document.querySelectorAll("user-query").length > ${before} && !!__g.lastResponse()`, {
    what: "the prompt to post",
    timeout: 60000,
  });
}

// Wait until the last response stops changing and Gemini shows no stop button.
async function waitDone(c, timeoutMs) {
  const end = Date.now() + timeoutMs;
  let last = "";
  let stable = 0;
  while (Date.now() < end) {
    const s = await js(
      c,
      `(() => { const r = __g.lastResponse(); return JSON.stringify({ gen: __g.generating(), len: r ? r.innerText.length : 0, actions: !!r?.querySelector("message-actions copy-button, copy-button") }); })()`,
    );
    const st = JSON.parse(s);
    if (!st.gen && st.actions && s === last) {
      if (++stable >= 2) return;
    } else stable = 0;
    last = s;
    await sleep(1000);
  }
  throw new Error("timed out waiting for the response");
}

async function readLastResponse(c) {
  await js(c, "__g.hookClipboard(), true");
  const copied = await js(
    c,
    `(async () => {
      window.__copied = null;
      const r = __g.lastResponse();
      const btn = r?.querySelector("copy-button button") || [...(r?.querySelectorAll("button") || [])].find((b) => /^Copy/i.test(__g.label(b)));
      if (!btn) return null;
      btn.click();
      for (let i = 0; i < 30 && window.__copied === null; i++) await new Promise((r) => setTimeout(r, 100));
      return window.__copied;
    })()`,
  );
  if (copied) return copied;
  return js(c, `__g.lastResponse()?.querySelector("message-content")?.innerText || __g.lastResponse()?.innerText || ""`);
}

// ---------- Deep Research ----------

// The report card (immersive-entry-chip) shows progress text such as "Researching 90 websites..." or
// "Creating your report..." while the run lasts, and Gemini shows a Stop button.
const DR_STATE = String.raw`(() => {
  const r = __g.lastResponse();
  const chip = [...document.querySelectorAll("immersive-entry-chip")].pop();
  const chipText = chip?.innerText || "";
  const working = /Starting research|Researching|Creating your report|Analy[sz]ing|\.\.\.\s*$/i.test(chipText);
  return JSON.stringify({
    plan: !!__g.find("button", /^Start research$/),
    running: __g.generating() || working,
    done: !!chip && !__g.generating() && !working,
    text: (chipText || r?.innerText || "").slice(-400),
  });
})()`;

// DOM -> GFM markdown for the Deep Research panel. Citation markers become [n]; the "Sources used"
// list (opened by its button) becomes a numbered list in the same order.
const REPORT_TO_MD = String.raw`(async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const panel = document.querySelector("deep-research-immersive-panel");
  const body = panel?.querySelector("div.markdown-main-panel");
  if (!body) return null;
  const clean = (s) => s.replace(/\s+/g, " ");
  const inline = (n) => {
    if (n.nodeType === 3) return clean(n.textContent);
    if (n.nodeType !== 1) return "";
    const t = n.tagName.toLowerCase();
    if (t === "sources-carousel-inline" || t === "button") return "";
    if (t === "sup" && n.dataset.turnSourceIndex) return "[" + n.dataset.turnSourceIndex + "]";
    if (t === "br") return "\n";
    const inner = [...n.childNodes].map(inline).join("");
    if (t === "strong" || t === "b") return inner.trim() ? "**" + inner.trim() + "** " : "";
    if (t === "em" || t === "i") return inner.trim() ? "*" + inner.trim() + "* " : "";
    if (t === "code") return "\`" + inner + "\`";
    if (t === "a" && n.href?.startsWith("http")) return "[" + inner.trim() + "](" + n.href + ")";
    return inner;
  };
  const cell = (n) => inline(n).replace(/\|/g, "\\|").replace(/\n/g, " ").trim();
  const block = (n, depth = 0) => {
    if (n.nodeType === 3) return clean(n.textContent).trim() ? clean(n.textContent) + "\n\n" : "";
    if (n.nodeType !== 1) return "";
    const t = n.tagName.toLowerCase();
    if (/^h[1-6]$/.test(t)) return "#".repeat(+t[1]) + " " + inline(n).trim() + "\n\n";
    if (t === "p") return inline(n).replace(/ +\n/g, "\n").trim() + "\n\n";
    if (t === "ul" || t === "ol") {
      let i = 0;
      return [...n.children].map((li) => {
        const lead = "  ".repeat(depth) + (t === "ol" ? ++i + ". " : "- ");
        const parts = [...li.childNodes].map((k) => (k.nodeType === 1 && /^(ul|ol)$/i.test(k.tagName) ? "\n" + block(k, depth + 1).trimEnd() : inline(k)));
        return lead + parts.join("").trim();
      }).join("\n") + "\n\n";
    }
    if (t === "table") {
      const rows = [...n.querySelectorAll("tr")].map((tr) => [...tr.children].map(cell));
      if (!rows.length) return "";
      const head = "| " + rows[0].join(" | ") + " |\n|" + rows[0].map(() => "---").join("|") + "|\n";
      return head + rows.slice(1).map((r) => "| " + r.join(" | ") + " |").join("\n") + "\n\n";
    }
    if (t === "pre") return "\`\`\`\n" + n.innerText + "\n\`\`\`\n\n";
    if (t === "blockquote") return block(n.firstElementChild || n).split("\n").map((l) => "> " + l).join("\n") + "\n\n";
    if (t === "hr") return "---\n\n";
    if (t === "sources-carousel-inline" || t === "br") return "";
    return [...n.childNodes].map((k) => block(k, depth)).join("");
  };
  let out = block(body).replace(/\n{3,}/g, "\n\n").trim();
  const btn = [...panel.querySelectorAll("button")].find((b) => /^Sources used in the report/i.test(__g.label(b)));
  if (btn) {
    btn.click();
    await wait(1500);
    const seen = new Set();
    const src = [...panel.querySelectorAll("a[href^='http']")]
      .filter((a) => !body.contains(a))
      .filter((a) => !seen.has(a.href) && seen.add(a.href))
      .map((a, i) => (i + 1) + ". [" + clean(a.innerText).replace(/ Opens in a new window$/, "").trim() + "](" + a.href + ")");
    if (src.length) out += "\n\n## Sources used\n\n" + src.join("\n");
  }
  return out;
})()`;

async function readReport(c) {
  // Open the report panel once; a second click on the card toggles it shut.
  await js(c, `(() => { if (document.querySelector("deep-research-immersive-panel")) return true; const chip = [...document.querySelectorAll("immersive-entry-chip")].pop(); (chip?.querySelector("button, [role=button]") || chip)?.click(); return true; })()`);
  await waitFor(c, `!!document.querySelector("deep-research-immersive-panel")`, { what: "report panel", timeout: 15000 });
  // The panel's Copy button flattens the plain text, so convert the report DOM to markdown here.
  const md = await js(c, REPORT_TO_MD);
  if (md) return md;
  log("! could not convert the report; returning the panel text instead");
  return js(c, `document.querySelector("deep-research-immersive-panel")?.innerText || ""`);
}

// ---------- commands ----------

function parse(argv) {
  const opts = { files: [], _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      const v = argv[++i];
      if (v === undefined) die(`${a} needs a value`);
      return v;
    };
    if (a === "--model" || a === "-m") opts.model = next().toLowerCase();
    else if (a === "--thinking" || a === "-t") opts.thinking = next().toLowerCase();
    else if (a === "--tool") opts.tool = next().toLowerCase();
    else if (a === "--file" || a === "-f") opts.files.push(next());
    else if (a === "--chat") opts.chat = next();
    else if (a === "--timeout") opts.timeout = Number(next());
    else if (a === "--no-wait") opts.noWait = true;
    else if (a === "--wait") opts.wait = true;
    else if (a === "--keep-tab") opts.keepTab = true;
    else if (a === "--json") opts.json = true;
    else if (a === "-h" || a === "--help") opts.help = true;
    else if (a === "-") opts._.push(readFileSync(0, "utf8"));
    else opts._.push(a);
  }
  if (opts.thinking && !THINKING[opts.thinking]) die(`--thinking must be one of: ${Object.keys(THINKING).join(", ")}`);
  return opts;
}

function chatUrl(x) {
  if (!x) return HOME_URL;
  if (x.startsWith("http")) return x;
  return `${HOME_URL}/${x.replace(/^\/?app\//, "")}`;
}

function emit(opts, url, text, extra = {}) {
  if (opts.json) console.log(JSON.stringify({ url, ...extra, text }));
  else {
    console.log(`chat: ${url}`);
    for (const [k, v] of Object.entries(extra)) console.log(`${k}: ${v}`);
    console.log("");
    console.log(text);
  }
}

async function cmdAsk(opts) {
  const prompt = opts._.join(" ").trim();
  if (!prompt) die("ask needs a prompt (or - to read stdin)");
  const { c, id } = await openGemini(chatUrl(opts.chat));
  try {
    if (!opts.chat) await pickModel(c, opts.model, opts.thinking);
    else if (opts.model || opts.thinking) await pickModel(c, opts.model, opts.thinking);
    if (opts.tool) await pickTool(c, opts.tool);
    await attach(c, opts.files);
    await insertText(c, prompt);
    const model = await currentModel(c);
    await send(c);
    await waitDone(c, (opts.timeout || 600) * 1000);
    const text = await readLastResponse(c);
    const url = await js(c, "location.href");
    emit(opts, url, text, { model });
  } finally {
    if (!opts.keepTab) await closeTab(id);
  }
}

async function cmdResearch(opts) {
  const prompt = opts._.join(" ").trim();
  if (!prompt) die("research needs a prompt (or - to read stdin)");
  const { c, id } = await openGemini();
  let started = false;
  try {
    await pickModel(c, opts.model, opts.thinking);
    await pickTool(c, "deep-research");
    await attach(c, opts.files);
    await insertText(c, prompt);
    await send(c);
    log("… waiting for the research plan");
    await waitFor(c, `!!__g.find("button", /^Start research$/)`, { timeout: 180000, every: 1000, what: "research plan" });
    const plan = await js(c, `document.querySelector("deep-research-confirmation-widget")?.innerText || ""`);
    await js(c, `__g.click("button", /^Start research$/)`);
    await waitFor(c, `/Starting research|I'm on it|Researching/i.test(__g.lastResponse()?.innerText || "")`, {
      timeout: 30000,
      what: "research to start",
    }).catch(() => {});
    started = true;
    const url = await js(c, "location.href");
    if (opts.noWait) {
      emit(opts, url, plan.trim(), { status: "running" });
      return;
    }
    log(`… researching (${url}); this can take 5-60 minutes`);
    await closeTab(id);
    await pollReport(opts, url);
  } catch (e) {
    // Closing the tab while Gemini drafts the plan aborts it, so leave the tab for a retry or a manual look.
    if (!started) e.message += ` (tab left open at ${await js(c, "location.href").catch(() => "?")})`;
    throw e;
  } finally {
    if (started) await closeTab(id);
  }
}

async function researchState(url) {
  const { c, id } = await openGemini(url);
  try {
    await waitFor(c, `!!__g.lastResponse()`, { timeout: 30000, what: "conversation" });
    await sleep(1500);
    const st = JSON.parse(await js(c, DR_STATE));
    if (st.done) {
      const report = await readReport(c);
      return { done: true, report };
    }
    return { done: false, st };
  } finally {
    await closeTab(id);
  }
}

async function pollReport(opts, url) {
  const end = Date.now() + (opts.timeout || 3600) * 1000;
  while (Date.now() < end) {
    const r = await researchState(url);
    if (r.done) return emit(opts, url, r.report, { status: "done" });
    await sleep(60000);
  }
  emit(opts, url, "", { status: "running (timed out waiting; rerun: gemini.mjs get <chat> --wait)" });
  process.exitCode = 2;
}

async function cmdGet(opts) {
  const target = opts._[0];
  if (!target) die("get needs a chat id or URL");
  const url = chatUrl(target);
  const { c, id } = await openGemini(url);
  let isResearch = false;
  try {
    await waitFor(c, `!!__g.lastResponse()`, { timeout: 30000, what: "conversation" });
    await sleep(1500);
    isResearch = await js(c, `!!document.querySelector("deep-research-confirmation-widget, deep-research-immersive-panel, immersive-entry-chip")`);
    if (!isResearch) {
      await waitDone(c, (opts.timeout || 600) * 1000);
      return emit(opts, url, await readLastResponse(c));
    }
  } finally {
    await closeTab(id);
  }
  const r = await researchState(url);
  if (r.done) return emit(opts, url, r.report, { status: "done" });
  if (opts.wait) return pollReport(opts, url);
  emit(opts, url, r.st.text, { status: "running" });
  process.exitCode = 2;
}

async function cmdLogin(opts) {
  await ensureChrome();
  const { c, id } = await newTab(`https://accounts.google.com/ServiceLogin?continue=${encodeURIComponent(HOME_URL)}`);
  await c.send("Page.bringToFront");
  console.log("… sign in to Google in the Gemini Chrome window; waiting up to 10 minutes");
  try {
    await waitFor(c, "location.host === 'gemini.google.com' && __g.signedIn()", { timeout: (opts.timeout || 600) * 1000, every: 2000, what: "sign-in" });
    console.log("✓ Signed in. Run 'gemini-web stop' later to close Chrome cleanly.");
  } finally {
    await closeTab(id);
  }
}

async function cmdModels() {
  const { c, id } = await openGemini();
  try {
    if (!(await js(c, `__g.click("button", /^Open mode picker/)`))) throw new Error("mode picker not found");
    await waitFor(c, `!!__g.find("[role=menuitemradio]", /./)`, { what: "mode menu" });
    console.log(`current: ${await currentModel(c)}`);
    for (const m of await listModels(c)) console.log(m);
  } finally {
    await closeTab(id);
  }
}

async function cmdEval(opts) {
  const { c, id } = await openGemini(chatUrl(opts.chat));
  try {
    const v = await js(c, opts._.join(" "));
    console.log(typeof v === "string" ? v : JSON.stringify(v, null, 2));
  } finally {
    if (!opts.keepTab) await closeTab(id);
  }
}

const HELP = `gemini.mjs: use gemini.google.com from the terminal (dedicated signed-in Chrome on :${PORT})

  login                         open Google sign-in in the Gemini Chrome and wait until signed in
  start | stop                  start the automation Chrome / close it cleanly
  ask [opts] "<prompt>"         send a prompt, print the reply as markdown
  research [opts] "<prompt>"    Deep Research: auto-approve the plan, wait, print the report
  get <chat> [--wait]           print the last reply (or the research report) of a chat
  models                        list the models this account's mode menu offers
  eval [--chat <id>] '<js>'     run JS in a Gemini tab (helpers on window.__g), for fixing selectors

Options:
  -m, --model <name>            a model label from 'models' (prefix, any case); default: last used
  -t, --thinking low|medium|high
  --tool deep-research|guided-learning|search|image|video|music|canvas
  -f, --file <path>             attach a file (repeatable)
  --chat <id|url>               continue an existing chat (ask)
  --no-wait                     research: print the plan and chat URL, return at once
  --timeout <sec>               ask default 600, research default 3600
  --json                        print {url, status?, text}
  -                             read the prompt from stdin

Exit codes: 0 done, 2 research still running, 3 not signed in, 1 error.`;

const [cmd, ...rest] = process.argv.slice(2);
const opts = parse(rest);
if (!cmd || opts.help || ["help", "-h", "--help"].includes(cmd)) {
  console.log(HELP);
  process.exit(0);
}

try {
  switch (cmd) {
    case "login":
      await cmdLogin(opts);
      break;
    case "start":
      await ensureChrome();
      console.log(`✓ Gemini Chrome on :${PORT} (profile ${PROFILE})`);
      break;
    case "stop":
      await stopChrome();
      break;
    case "ask":
      await cmdAsk(opts);
      break;
    case "research":
      await cmdResearch(opts);
      break;
    case "get":
      await cmdGet(opts);
      break;
    case "models":
      await cmdModels();
      break;
    case "eval":
      await cmdEval(opts);
      break;
    default:
      die(`unknown command "${cmd}". Run with --help.`);
  }
} catch (e) {
  die(e.message);
}
process.exit();
