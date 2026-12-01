/**
 * Pure time logic for the schedule extension: durations, one-shot times, cron, and slot math.
 * All timestamps are epoch milliseconds; wall-clock math uses the process's local time zone.
 * No dependencies and erasable TypeScript only, so it runs under jiti and `node file.ts` alike.
 */

/** A schedule: one-shot, fixed interval (slots are start + k*ms, k >= 1), or 5-field local cron. */
export type Schedule =
  | { type: "once"; at: number }
  | { type: "every"; ms: number; start: number }
  | { type: "cron"; expr: string };

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const WEEK = 7 * DAY;

/** How far nextCron looks ahead (~5 years) and prevCron looks back (~400 days). */
const NEXT_LIMIT_MS = (5 * 366 + 1) * DAY;
const PREV_LIMIT_MS = 400 * DAY;

const WEEKDAY_SHORT = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTH_SHORT = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function hhmm(h: number, mi: number): string {
  return `${pad2(h)}:${pad2(mi)}`;
}

/** Days in a 1-based month, computed in UTC to avoid DST quirks. */
function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function isValidDate(year: number, month: number, day: number): boolean {
  return month >= 1 && month <= 12 && day >= 1 && day <= daysInMonth(year, month);
}

// ---------------------------------------------------------------------------
// Durations
// ---------------------------------------------------------------------------

const DURATION_UNITS = new Map<string, number>();
for (const [names, ms] of [
  [["ms", "msec", "msecs", "millisecond", "milliseconds"], 1],
  [["s", "sec", "secs", "second", "seconds"], SECOND],
  [["m", "min", "mins", "minute", "minutes"], MINUTE],
  [["h", "hr", "hrs", "hour", "hours"], HOUR],
  [["d", "day", "days"], DAY],
  [["w", "wk", "wks", "week", "weeks"], WEEK],
] as const) {
  for (const name of names) DURATION_UNITS.set(name, ms);
}

/**
 * Parse a duration such as "45s", "20m", "1h30m", "1.5h", "90 min", "2 hours", "1 day", "2w".
 * Case-insensitive; spaces allowed between number and unit and between parts.
 * Returns milliseconds, or null if invalid or zero.
 */
export function parseDuration(text: string): number | null {
  if (typeof text !== "string") return null;
  const s = text.trim().toLowerCase();
  if (!s) return null;
  const part = /(\d+(?:\.\d+)?|\.\d+)\s*([a-z]+)\s*/y;
  let pos = 0;
  let total = 0;
  while (pos < s.length) {
    part.lastIndex = pos;
    const m = part.exec(s);
    if (!m) return null;
    const unit = DURATION_UNITS.get(m[2]);
    if (unit === undefined) return null;
    total += Number(m[1]) * unit;
    pos = part.lastIndex;
  }
  const ms = Math.round(total);
  return Number.isFinite(ms) && ms > 0 ? ms : null;
}

/**
 * Compact duration: 90_000 -> "1m30s", 5_400_000 -> "1h30m", 86_400_000 -> "1d", 604_800_000 -> "1w".
 * Zero parts are dropped; sub-second values render as "<n>ms" and zero as "0s".
 */
export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms)) return String(ms);
  if (ms < 0) return `-${formatDuration(-ms)}`;
  if (ms > 0 && ms < SECOND) return `${Math.round(ms)}ms`;
  let rest = Math.round(ms / SECOND);
  if (rest === 0) return "0s";
  let out = "";
  for (const [unit, size] of [
    ["w", WEEK / SECOND],
    ["d", DAY / SECOND],
    ["h", HOUR / SECOND],
    ["m", MINUTE / SECOND],
    ["s", 1],
  ] as const) {
    const n = Math.floor(rest / size);
    if (n > 0) out += `${n}${unit}`;
    rest -= n * size;
  }
  return out;
}

// ---------------------------------------------------------------------------
// One-shot times
// ---------------------------------------------------------------------------

const WEEKDAY_NAMES = new Map<string, number>([
  ["sun", 0],
  ["sunday", 0],
  ["mon", 1],
  ["monday", 1],
  ["tue", 2],
  ["tues", 2],
  ["tuesday", 2],
  ["wed", 3],
  ["weds", 3],
  ["wednesday", 3],
  ["thu", 4],
  ["thur", 4],
  ["thurs", 4],
  ["thursday", 4],
  ["fri", 5],
  ["friday", 5],
  ["sat", 6],
  ["saturday", 6],
]);

interface Clock {
  h: number;
  mi: number;
  s: number;
}

/** "15:00", "9:05", "15:00:30", "3pm", "3:30pm", "3:30 p.m." -> 24h clock, or null. */
function parseClock(text: string): Clock | null {
  const h24 = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(text);
  if (h24) {
    const h = Number(h24[1]);
    const mi = Number(h24[2]);
    const s = h24[3] === undefined ? 0 : Number(h24[3]);
    return h <= 23 && mi <= 59 && s <= 59 ? { h, mi, s } : null;
  }
  const h12 = /^(\d{1,2})(?::(\d{2}))? ?([ap])\.?m\.?$/.exec(text);
  if (h12) {
    const h = Number(h12[1]);
    const mi = h12[2] === undefined ? 0 : Number(h12[2]);
    if (h < 1 || h > 12 || mi > 59) return null;
    return { h: (h % 12) + (h12[3] === "p" ? 12 : 0), mi, s: 0 };
  }
  return null;
}

/** ISO date-time with an explicit zone ("Z", "+05:30", "-0800"); undefined if not that shape. */
function parseZonedIso(s: string): number | null | undefined {
  const m =
    /^(\d{4})-(\d{2})-(\d{2})[t ](\d{2}):(\d{2})(?::(\d{2})(\.\d+)?)?(z|[+-]\d{2}:?\d{2})$/.exec(s);
  if (!m) return undefined;
  const [y, mo, d, h, mi] = [m[1], m[2], m[3], m[4], m[5]].map(Number);
  const sec = m[6] === undefined ? 0 : Number(m[6]);
  if (!isValidDate(y, mo, d) || h > 23 || mi > 59 || sec > 59) return null;
  let offsetMin = 0;
  if (m[8] !== "z") {
    const oh = Number(m[8].slice(1, 3));
    const om = Number(m[8].slice(-2));
    if (oh > 23 || om > 59) return null;
    offsetMin = (m[8][0] === "-" ? -1 : 1) * (oh * 60 + om);
  }
  // Equivalent to Date.parse on the normalized string, minus its calendar rollover leniency.
  const iso = `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${pad2(sec)}${m[7] ?? ""}Z`;
  const utc = Date.parse(iso);
  return Number.isFinite(utc) ? utc - offsetMin * MINUTE : null;
}

/**
 * Parse a one-shot local time relative to `now` (epoch ms). Accepts:
 * "15:00" / "3pm" / "3:30pm" (next occurrence strictly after now), "today 15:00",
 * "tomorrow 9am", "mon 09:00" / "friday 5pm" (next such weekday strictly after now),
 * "2026-11-25", "2026-11-25 15:00", "2026-11-25T15:00[:00]" (local), ISO with zone
 * ("...Z", "+05:30"), and relative "in 20m" / "20m". Returns epoch ms or null.
 * Explicit days (today, dates) are returned as-is even if already past.
 */
export function parseAt(text: string, now: number): number | null {
  if (typeof text !== "string" || !Number.isFinite(now)) return null;
  let s = text.trim().toLowerCase().replace(/\s+/g, " ");
  if (!s) return null;

  const rel = /^in (.+)$/.exec(s);
  if (rel) {
    const d = parseDuration(rel[1]);
    return d === null ? null : now + d;
  }
  if (s.startsWith("at ")) s = s.slice(3);

  const zoned = parseZonedIso(s);
  if (zoned !== undefined) return zoned;

  const date = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:(?:t| at | )(.+))?$/.exec(s);
  if (date) {
    const [y, mo, d] = [date[1], date[2], date[3]].map(Number);
    if (!isValidDate(y, mo, d)) return null;
    if (date[4] === undefined) return new Date(y, mo - 1, d).getTime();
    const clock = parseClock(date[4]);
    return clock ? new Date(y, mo - 1, d, clock.h, clock.mi, clock.s).getTime() : null;
  }

  const base = new Date(now);
  const [by, bm, bd] = [base.getFullYear(), base.getMonth(), base.getDate()];

  const dayWord = /^([a-z]+)(?: at)? (.+)$/.exec(s);
  if (dayWord) {
    const clock = parseClock(dayWord[2]);
    if (!clock) return null;
    const word = dayWord[1];
    if (word === "today") return new Date(by, bm, bd, clock.h, clock.mi, clock.s).getTime();
    if (word === "tomorrow") {
      return new Date(by, bm, bd + 1, clock.h, clock.mi, clock.s).getTime();
    }
    const weekday = WEEKDAY_NAMES.get(word);
    if (weekday === undefined) return null;
    for (let i = 0; i <= 7; i++) {
      const c = new Date(by, bm, bd + i, clock.h, clock.mi, clock.s);
      if (new Date(by, bm, bd + i).getDay() === weekday && c.getTime() > now) return c.getTime();
    }
    return null;
  }

  const clock = parseClock(s);
  if (clock) {
    const today = new Date(by, bm, bd, clock.h, clock.mi, clock.s).getTime();
    if (today > now) return today;
    return new Date(by, bm, bd + 1, clock.h, clock.mi, clock.s).getTime();
  }

  const d = parseDuration(s);
  return d === null ? null : now + d;
}

// ---------------------------------------------------------------------------
// Cron
// ---------------------------------------------------------------------------

/** Parsed 5-field cron expression: allowed values per field (ascending) plus Vixie star flags. */
export interface CronSpec {
  /** Source expression as given (trimmed). */
  expr: string;
  /** Allowed minutes, 0-59. */
  minutes: number[];
  /** Allowed hours, 0-23. */
  hours: number[];
  /** Allowed days of month, 1-31. */
  daysOfMonth: number[];
  /** Allowed months, 1-12. */
  months: number[];
  /** Allowed days of week, 0-6 (0 = Sunday; 7 is normalized to 0). */
  daysOfWeek: number[];
  /** Day-of-month field started with "*" (unrestricted for the Vixie OR rule). */
  domStar: boolean;
  /** Day-of-week field started with "*" (unrestricted for the Vixie OR rule). */
  dowStar: boolean;
}

interface CronField {
  name: string;
  min: number;
  max: number;
  /** Upper bound for "*" and open-ended "n/s" (6 for day-of-week, where 7 is an alias). */
  openMax: number;
  names?: Map<string, number>;
}

const MONTH_NAMES = new Map(MONTH_SHORT.map((name, i) => [name.toLowerCase(), i + 1]));
const CRON_WEEKDAYS = new Map(WEEKDAY_SHORT.map((name, i) => [name.toLowerCase(), i]));

const CRON_FIELDS: CronField[] = [
  { name: "minute", min: 0, max: 59, openMax: 59 },
  { name: "hour", min: 0, max: 23, openMax: 23 },
  { name: "day-of-month", min: 1, max: 31, openMax: 31 },
  { name: "month", min: 1, max: 12, openMax: 12, names: MONTH_NAMES },
  { name: "day-of-week", min: 0, max: 7, openMax: 6, names: CRON_WEEKDAYS },
];

const CRON_MACROS = new Map<string, string>([
  ["@hourly", "0 * * * *"],
  ["@daily", "0 0 * * *"],
  ["@midnight", "0 0 * * *"],
  ["@weekly", "0 0 * * 0"],
  ["@monthly", "0 0 1 * *"],
  ["@yearly", "0 0 1 1 *"],
  ["@annually", "0 0 1 1 *"],
]);

function parseCronValue(field: CronField, text: string, fail: (msg: string) => never): number {
  let n: number | undefined;
  if (/^\d+$/.test(text)) n = Number(text);
  else n = field.names?.get(text.toLowerCase());
  if (n === undefined) return fail(`"${text}" is not a valid ${field.name}`);
  if (n < field.min || n > field.max) {
    return fail(`${field.name} ${n} out of range ${field.min}-${field.max}`);
  }
  return n;
}

function parseCronField(field: CronField, text: string, expr: string): number[] {
  const fail = (msg: string): never => {
    throw new Error(`Invalid cron "${expr}": ${msg}`);
  };
  const out = new Set<number>();
  for (const item of text.split(",")) {
    if (!item) fail(`empty list item in ${field.name} field "${text}"`);
    const slash = item.split("/");
    if (slash.length > 2) fail(`bad step in ${field.name} field "${item}"`);
    const [range, stepText] = slash;
    let step = 1;
    if (stepText !== undefined) {
      step = /^\d+$/.test(stepText) ? Number(stepText) : 0;
      if (step < 1) fail(`bad step "${stepText}" in ${field.name} field (must be >= 1)`);
    }
    let lo: number;
    let hi: number;
    if (range === "*") {
      lo = field.min;
      hi = field.openMax;
    } else {
      const parts = range.split("-");
      if (parts.length > 2) fail(`bad range "${range}" in ${field.name} field`);
      lo = parseCronValue(field, parts[0], fail);
      if (parts.length === 2) {
        hi = parseCronValue(field, parts[1], fail);
        if (lo > hi) fail(`reversed range "${range}" in ${field.name} field`);
      } else {
        hi = stepText === undefined ? lo : Math.max(lo, field.openMax);
      }
    }
    for (let v = lo; v <= hi; v += step) out.add(field.name === "day-of-week" && v === 7 ? 0 : v);
  }
  return [...out].sort((a, b) => a - b);
}

/**
 * Parse a standard 5-field cron expression (minute hour day-of-month month day-of-week) or a
 * macro (@hourly, @daily, @midnight, @weekly, @monthly, @yearly, @annually). Supports "*", "n",
 * "a-b", "*\/s", "a-b/s", "n/s", comma lists, jan-dec and sun-sat names, and dow 7 = Sunday.
 * Throws an Error with a short message on invalid input.
 */
export function parseCron(expr: string): CronSpec {
  if (typeof expr !== "string") throw new Error("Cron expression must be a string");
  const source = expr.trim();
  let body = source;
  if (body.startsWith("@")) {
    const macro = CRON_MACROS.get(body.toLowerCase());
    if (!macro) {
      throw new Error(
        `Unknown cron macro "${source}" (use @hourly, @daily, @midnight, @weekly, @monthly, @yearly)`,
      );
    }
    body = macro;
  }
  const fields = body.split(/\s+/).filter(Boolean);
  if (fields.length !== 5) {
    throw new Error(
      `Invalid cron "${source}": expected 5 fields (minute hour day-of-month month day-of-week), got ${fields.length}`,
    );
  }
  const [minutes, hours, daysOfMonth, months, daysOfWeek] = CRON_FIELDS.map((f, i) =>
    parseCronField(f, fields[i], source),
  );
  return {
    expr: source,
    minutes,
    hours,
    daysOfMonth,
    months,
    daysOfWeek,
    domStar: fields[2].startsWith("*"),
    dowStar: fields[4].startsWith("*"),
  };
}

/** Month + day match with Vixie semantics (OR when both day fields are restricted). */
function cronDayMatches(spec: CronSpec, date: Date): boolean {
  if (!spec.months.includes(date.getMonth() + 1)) return false;
  const dom = spec.daysOfMonth.includes(date.getDate());
  const dow = spec.daysOfWeek.includes(date.getDay());
  return spec.domStar || spec.dowStar ? dom && dow : dom || dow;
}

/** True if the local minute of `date` matches the spec. Seconds are ignored. */
export function cronMatches(spec: CronSpec, date: Date): boolean {
  return (
    spec.minutes.includes(date.getMinutes()) &&
    spec.hours.includes(date.getHours()) &&
    cronDayMatches(spec, date)
  );
}

/** Local candidate time, or null if it falls in a DST spring-forward gap. */
function localMinute(y: number, mo: number, d: number, h: number, mi: number): number | null {
  const c = new Date(y, mo, d, h, mi);
  return c.getHours() === h && c.getMinutes() === mi ? c.getTime() : null;
}

/** First matching local minute strictly after `after` (epoch ms), or null if none within ~5 years. */
export function nextCron(spec: CronSpec, after: number): number | null {
  if (!Number.isFinite(after)) return null;
  const start = new Date(after);
  const limit = after + NEXT_LIMIT_MS;
  let y = start.getFullYear();
  let mo = start.getMonth();
  let d = start.getDate();
  let first = true;
  for (let guard = 0; guard < 4000; guard++) {
    const day = new Date(y, mo, d);
    if (day.getTime() > limit) return null;
    y = day.getFullYear();
    mo = day.getMonth();
    d = day.getDate();
    if (!spec.months.includes(mo + 1)) {
      mo += 1;
      d = 1;
      first = false;
      continue;
    }
    if (cronDayMatches(spec, day)) {
      const minHour = first ? start.getHours() : 0;
      for (const h of spec.hours) {
        if (h < minHour) continue;
        for (const mi of spec.minutes) {
          const t = localMinute(y, mo, d, h, mi);
          if (t !== null && t > after) return t;
        }
      }
    }
    d += 1;
    first = false;
  }
  return null;
}

/**
 * Latest matching local minute at or before `atOrBefore` (epoch ms, truncated to its minute),
 * or null if none within ~400 days back.
 */
export function prevCron(spec: CronSpec, atOrBefore: number): number | null {
  if (!Number.isFinite(atOrBefore)) return null;
  const start = new Date(atOrBefore);
  const limit = atOrBefore - PREV_LIMIT_MS;
  let y = start.getFullYear();
  let mo = start.getMonth();
  let d = start.getDate();
  let first = true;
  for (let guard = 0; guard < 1000; guard++) {
    const day = new Date(y, mo, d);
    if (day.getTime() + DAY < limit) return null;
    y = day.getFullYear();
    mo = day.getMonth();
    d = day.getDate();
    if (!spec.months.includes(mo + 1)) {
      d = 0; // Day 0 normalizes to the last day of the previous month.
      first = false;
      continue;
    }
    if (cronDayMatches(spec, day)) {
      const maxHour = first ? start.getHours() : 23;
      for (let hi = spec.hours.length - 1; hi >= 0; hi--) {
        const h = spec.hours[hi];
        if (h > maxHour) continue;
        for (let mi = spec.minutes.length - 1; mi >= 0; mi--) {
          const t = localMinute(y, mo, d, h, spec.minutes[mi]);
          if (t !== null && t <= atOrBefore) return t >= limit ? t : null;
        }
      }
    }
    d -= 1;
    first = false;
  }
  return null;
}

/** True if some calendar day can ever match (rejects e.g. "0 0 30 2 *"). */
function cronCanMatch(spec: CronSpec): boolean {
  // A restricted day-of-week always hits some day: alone (dom "*") or via the OR rule.
  if (!spec.dowStar) return true;
  const minDom = spec.daysOfMonth[0];
  return spec.months.some((m) => minDom <= daysInMonth(2028, m)); // 2028 is a leap year.
}

interface CronParse {
  /** Parsed spec, or null if the expression does not parse. */
  spec: CronSpec | null;
  /** Parse error or "never matches" message; null when usable. */
  error: string | null;
}

const cronCache = new Map<string, CronParse>();

/** Parse and sanity-check with a small cache (schedules are re-evaluated on every tick). */
function cachedCron(expr: string): CronParse {
  let entry = cronCache.get(expr);
  if (entry) return entry;
  try {
    const spec = parseCron(expr);
    const error = cronCanMatch(spec) ? null : `cron "${spec.expr}" never matches any date`;
    entry = { spec, error };
  } catch (err) {
    entry = { spec: null, error: err instanceof Error ? err.message : String(err) };
  }
  if (cronCache.size >= 256) cronCache.clear();
  cronCache.set(expr, entry);
  return entry;
}

// ---------------------------------------------------------------------------
// Schedules
// ---------------------------------------------------------------------------

/**
 * Validate a Schedule; returns an error string or null.
 * once: finite `at`; every: ms >= 60_000 and finite start; cron: parseable and able to match.
 */
export function validateSchedule(s: Schedule): string | null {
  if (!s || typeof s !== "object") return "schedule must be an object";
  switch (s.type) {
    case "once":
      return Number.isFinite(s.at) ? null : "once: 'at' must be a finite epoch-ms timestamp";
    case "every":
      if (!Number.isFinite(s.ms) || s.ms < MINUTE) return "every: interval must be at least 1m";
      return Number.isFinite(s.start) ? null : "every: 'start' must be a finite epoch-ms timestamp";
    case "cron": {
      return typeof s.expr === "string"
        ? cachedCron(s.expr).error
        : "cron: 'expr' must be a string";
    }
    default:
      return `unknown schedule type "${(s as { type?: unknown }).type}"`;
  }
}

/**
 * The most recent due slot: the latest slot t with floor < t <= now, else null.
 * Multiple missed slots collapse to the latest one ("one catch-up"). Invalid schedules yield null.
 */
export function dueSlot(s: Schedule, floor: number, now: number): number | null {
  if (validateSchedule(s) !== null) return null;
  let t: number | null = null;
  switch (s.type) {
    case "once":
      t = s.at <= now ? s.at : null;
      break;
    case "every": {
      const k = Math.floor((now - s.start) / s.ms);
      t = k >= 1 ? s.start + k * s.ms : null;
      break;
    }
    case "cron": {
      const { spec } = cachedCron(s.expr);
      t = spec ? prevCron(spec, now) : null;
      break;
    }
  }
  return t !== null && t > floor ? t : null;
}

/** Up to `count` upcoming slots strictly after `after`, ascending. Invalid schedules yield []. */
export function nextSlots(s: Schedule, after: number, count: number): number[] {
  const n = Math.floor(count);
  if (!Number.isFinite(n) || n <= 0 || !Number.isFinite(after) || validateSchedule(s) !== null) {
    return [];
  }
  const out: number[] = [];
  switch (s.type) {
    case "once":
      if (s.at > after) out.push(s.at);
      break;
    case "every": {
      let k = Math.max(1, Math.floor((after - s.start) / s.ms) + 1);
      while (s.start + k * s.ms <= after) k++;
      for (let i = 0; i < n; i++) out.push(s.start + (k + i) * s.ms);
      break;
    }
    case "cron": {
      const { spec } = cachedCron(s.expr);
      let cursor = after;
      while (spec && out.length < n) {
        const t = nextCron(spec, cursor);
        if (t === null) break;
        out.push(t);
        cursor = t;
      }
      break;
    }
  }
  return out;
}

/** Arithmetic step if `values` is exactly 0, n, 2n, ... covering a cycle of `size` (n | size). */
function cycleStep(values: number[], size: number): number | null {
  if (values.length < 2 || values[0] !== 0) return null;
  const n = values[1];
  if (size % n !== 0 || values.length !== size / n) return null;
  return values.every((v, i) => v === i * n) ? n : null;
}

function weekdayLabel(days: number[]): string {
  const key = days.join(",");
  if (key === "1,2,3,4,5") return "weekdays";
  if (key === "0,6") return "weekends";
  return days.map((d) => WEEKDAY_SHORT[d]).join(",");
}

function describeCron(expr: string): string {
  const { spec } = cachedCron(expr);
  if (!spec) return `cron ${expr}`;
  const fallback = `cron ${spec.expr}`;
  const { minutes, hours, daysOfMonth: doms, daysOfWeek: dows, months } = spec;

  // Time-of-day phrase.
  let times: string[] | null = null;
  let repeat: string | null = null;
  if (minutes.length * hours.length <= 4) {
    times = hours.flatMap((h) => minutes.map((mi) => hhmm(h, mi)));
  } else if (hours.length === 24) {
    const step = cycleStep(minutes, 60);
    if (minutes.length === 60) repeat = "every minute";
    else if (step !== null) repeat = `every ${step} min`;
    else if (minutes.length === 1) repeat = `hourly at :${pad2(minutes[0])}`;
  } else if (minutes.length === 1) {
    const step = cycleStep(hours, 24);
    if (step !== null) repeat = `every ${step} hours at :${pad2(minutes[0])}`;
    else if (hours.length <= 6) times = hours.map((h) => hhmm(h, minutes[0]));
  }
  if (!times && !repeat) return fallback;
  const at = times ? `at ${times.join(", ")}` : "";

  // Day phrase (Vixie: AND if either day field is "*"-prefixed, else OR).
  const allDom = doms.length === 31;
  const allDow = dows.length === 7;
  const and = spec.domStar || spec.dowStar;
  const everyDay = and ? allDom && allDow : allDom || allDow;
  const allMonths = months.length === 12;

  if (everyDay && allMonths) return repeat ?? `daily ${at}`;
  if (and && allDom && allMonths) {
    return repeat ? `${repeat} on ${weekdayLabel(dows)}` : `${weekdayLabel(dows)} ${at}`;
  }
  if (and && allDow && times && doms.length <= 6) {
    if (allMonths) return `monthly on day${doms.length > 1 ? "s" : ""} ${doms.join(",")} ${at}`;
    if (months.length === 1 && doms.length === 1) {
      return `yearly on ${doms[0]} ${MONTH_SHORT[months[0] - 1]} ${at}`;
    }
  }
  return fallback;
}

/**
 * Human description: "once at Wed 25 Nov 15:00", "every 1h30m", or for cron a friendly phrase
 * ("every 15 min", "hourly at :07", "daily at 09:00", "weekdays at 09:00", "Mon,Wed at 18:15",
 * "monthly on day 1 at 09:00") falling back to "cron <expr>".
 */
export function describeSchedule(s: Schedule): string {
  switch (s.type) {
    case "once": {
      if (!Number.isFinite(s.at)) return "once at (invalid time)";
      const d = new Date(s.at);
      const date = `${WEEKDAY_SHORT[d.getDay()]} ${d.getDate()} ${MONTH_SHORT[d.getMonth()]}`;
      return `once at ${date} ${hhmm(d.getHours(), d.getMinutes())}`;
    }
    case "every":
      return `every ${formatDuration(s.ms)}`;
    case "cron":
      return describeCron(s.expr);
    default:
      return "unknown schedule";
  }
}

/**
 * Short local timestamp relative to `now`: same day "15:00"; within 6 days either way
 * "Wed 15:00"; else "25 Nov 15:00"; different year "25 Nov 2027 15:00". 24-hour clock.
 */
export function formatLocal(ms: number, now: number): string {
  if (!Number.isFinite(ms)) return "invalid time";
  const d = new Date(ms);
  const n = new Date(now);
  const time = hhmm(d.getHours(), d.getMinutes());
  const dayDiff = Math.round(
    (Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) -
      Date.UTC(n.getFullYear(), n.getMonth(), n.getDate())) /
      DAY,
  );
  if (dayDiff === 0) return time;
  if (Math.abs(dayDiff) <= 6) return `${WEEKDAY_SHORT[d.getDay()]} ${time}`;
  const date = `${d.getDate()} ${MONTH_SHORT[d.getMonth()]}`;
  if (d.getFullYear() === n.getFullYear()) return `${date} ${time}`;
  return `${date} ${d.getFullYear()} ${time}`;
}
