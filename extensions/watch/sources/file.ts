/**
 * file: new lines appended to a local file (logs, test fixtures). Input: file:/abs/path or an absolute path.
 * State: byte offset already read. A file that shrinks (rotated or truncated) restarts from its start.
 */

import fs from "node:fs";
import path from "node:path";
import type { Source } from "../types.ts";

interface FileState {
  offset: number;
}

export const file: Source = {
  name: "file",
  describe: "file:/abs/path (or an absolute path) · new lines appended to a local file",
  every: "1m",
  match(input) {
    const raw = input.startsWith("file:") ? input.slice(5).replace(/^\/\/(?=\/)/, "") : input;
    if (!path.isAbsolute(raw)) return null;
    if (!input.startsWith("file:") && !fs.existsSync(raw)) return null;
    return {
      source: "file",
      key: raw,
      label: `file ${path.basename(raw)}`,
      url: `file://${raw}`,
      path: raw,
    };
  },
  async poll(ref, state) {
    const p = String(ref.path);
    const size = fs.existsSync(p) ? fs.statSync(p).size : 0;
    const prev = state as FileState | undefined;
    if (!prev) return { events: [], state: { offset: size } };
    const start = size < prev.offset ? 0 : prev.offset;
    if (size === start) return { events: [], state: { offset: size } };
    const fd = fs.openSync(p, "r");
    const buf = Buffer.alloc(size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    fs.closeSync(fd);
    const text = buf.toString("utf8");
    // Keep a trailing partial line for the next poll.
    const complete = text.endsWith("\n") ? text : text.slice(0, text.lastIndexOf("\n") + 1);
    const now = Date.now();
    let at = start;
    const events = complete
      .split("\n")
      .slice(0, -1)
      .map((line) => {
        const event = { id: `byte:${at}`, ts: now, kind: "line", text: line };
        at += Buffer.byteLength(line) + 1;
        return event;
      })
      .filter((e) => e.text.trim());
    return { events, state: { offset: start + Buffer.byteLength(complete) } };
  },
};
