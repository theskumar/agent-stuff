import type { Source } from "../types.ts";
import { file } from "./file.ts";
import { gcal } from "./gcal.ts";
import { github } from "./github.ts";
import { gmail } from "./gmail.ts";
import { linear } from "./linear.ts";
import { notion } from "./notion.ts";
import { slack } from "./slack.ts";

/** Order matters only when two sources could claim the same input; the first match wins. */
export const SOURCES: Source[] = [slack, github, linear, notion, gcal, gmail, file];

export function sourceFor(name: string): Source {
  const source = SOURCES.find((s) => s.name === name);
  if (!source) throw new Error(`Unknown source "${name}"`);
  return source;
}
