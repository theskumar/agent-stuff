import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { CronSpec, Schedule } from "./when.ts";
import {
  cronMatches,
  describeSchedule,
  dueSlot,
  formatDuration,
  formatLocal,
  nextCron,
  nextSlots,
  parseAt,
  parseCron,
  parseDuration,
  prevCron,
  validateSchedule,
} from "./when.ts";

const SEC = 1_000;
const MIN = 60 * SEC;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

/** Local time with a 1-based month, as epoch ms. */
function L(y: number, mo: number, d: number, h = 0, mi = 0, s = 0): number {
  return new Date(y, mo - 1, d, h, mi, s).getTime();
}

/** Spec fields without the source expression, for equivalence checks. */
function fields(spec: CronSpec): Omit<CronSpec, "expr"> {
  const { expr: _expr, ...rest } = spec;
  return rest;
}

/** True if the local zone observes DST (January and July offsets differ). */
const hasDst =
  new Date(2026, 0, 1).getTimezoneOffset() !== new Date(2026, 6, 1).getTimezoneOffset();

describe("parseDuration", () => {
  test("valid forms", () => {
    const cases: [string, number][] = [
      ["45s", 45 * SEC],
      ["20m", 20 * MIN],
      ["2h", 2 * HOUR],
      ["1h30m", 90 * MIN],
      ["1h 30m", 90 * MIN],
      ["1H30M", 90 * MIN],
      ["1d", DAY],
      ["2w", 14 * DAY],
      ["90 min", 90 * MIN],
      ["1.5h", 90 * MIN],
      ["30 minutes", 30 * MIN],
      ["2 hours", 2 * HOUR],
      ["1 day", DAY],
      ["  1 hour 30 mins ", 90 * MIN],
      ["1w1d2h3m4s", 7 * DAY + DAY + 2 * HOUR + 3 * MIN + 4 * SEC],
    ];
    for (const [text, ms] of cases) assert.equal(parseDuration(text), ms, text);
  });

  test("invalid or zero", () => {
    for (const text of [
      "0m",
      "0",
      "abc",
      "",
      "  ",
      "10",
      "5x",
      "1h30",
      "-5m",
      "m",
      "1 fortnight",
    ]) {
      assert.equal(parseDuration(text), null, text);
    }
  });
});

describe("formatDuration", () => {
  test("compact forms", () => {
    assert.equal(formatDuration(90_000), "1m30s");
    assert.equal(formatDuration(5_400_000), "1h30m");
    assert.equal(formatDuration(86_400_000), "1d");
    assert.equal(formatDuration(604_800_000), "1w");
    assert.equal(formatDuration(45 * SEC), "45s");
    assert.equal(formatDuration(0), "0s");
    assert.equal(formatDuration(8 * DAY + 2 * HOUR + 4 * SEC), "1w1d2h4s");
  });

  test("round trips through parseDuration", () => {
    for (const ms of [SEC, 59 * SEC, MIN, 90 * MIN, 25 * HOUR, 3 * DAY + 7 * MIN, 15 * DAY]) {
      assert.equal(parseDuration(formatDuration(ms)), ms, formatDuration(ms));
    }
  });
});

describe("parseAt", () => {
  const wedNoon = L(2026, 11, 25, 12, 0); // Wednesday 25 Nov 2026, 12:00 local

  test("bare clock times pick the next occurrence strictly after now", () => {
    assert.equal(new Date(wedNoon).getDay(), 3);
    assert.equal(parseAt("15:00", wedNoon), L(2026, 11, 25, 15, 0));
    assert.equal(parseAt("9:05", wedNoon), L(2026, 11, 26, 9, 5));
    assert.equal(parseAt("12:00", wedNoon), L(2026, 11, 26, 12, 0));
    assert.equal(parseAt("3pm", wedNoon), L(2026, 11, 25, 15, 0));
    assert.equal(parseAt("3:30pm", wedNoon), L(2026, 11, 25, 15, 30));
    assert.equal(parseAt("3:30 PM", wedNoon), L(2026, 11, 25, 15, 30));
    assert.equal(parseAt("at 18:45", wedNoon), L(2026, 11, 25, 18, 45));
  });

  test("12am / 12pm", () => {
    const morning = L(2026, 11, 25, 11, 0);
    assert.equal(parseAt("12am", morning), L(2026, 11, 26, 0, 0));
    assert.equal(parseAt("12pm", morning), L(2026, 11, 25, 12, 0));
    assert.equal(parseAt("12:15am", morning), L(2026, 11, 26, 0, 15));
  });

  test("today / tomorrow", () => {
    assert.equal(parseAt("today 15:00", wedNoon), L(2026, 11, 25, 15, 0));
    assert.equal(parseAt("tomorrow 9:00", wedNoon), L(2026, 11, 26, 9, 0));
    assert.equal(parseAt("tomorrow 9am", wedNoon), L(2026, 11, 26, 9, 0));
    assert.equal(parseAt("Tomorrow at 9am", wedNoon), L(2026, 11, 26, 9, 0));
  });

  test("weekday names", () => {
    const monTen = L(2026, 11, 23, 10, 0);
    assert.equal(new Date(monTen).getDay(), 1);
    assert.equal(parseAt("mon 09:00", monTen), L(2026, 11, 30, 9, 0));
    assert.equal(parseAt("monday 9am", monTen), L(2026, 11, 30, 9, 0));
    assert.equal(parseAt("mon 11:00", monTen), L(2026, 11, 23, 11, 0));
    assert.equal(parseAt("fri 17:30", monTen), L(2026, 11, 27, 17, 30));
    assert.equal(parseAt("Sunday 8pm", monTen), L(2026, 11, 29, 20, 0));
  });

  test("local dates and date-times", () => {
    assert.equal(parseAt("2026-11-25", wedNoon), L(2026, 11, 25));
    assert.equal(parseAt("2026-11-25 15:00", wedNoon), L(2026, 11, 25, 15, 0));
    assert.equal(parseAt("2026-11-25T15:00", wedNoon), L(2026, 11, 25, 15, 0));
    assert.equal(parseAt("2026-11-25T15:00:00", wedNoon), L(2026, 11, 25, 15, 0));
    assert.equal(parseAt("2026-11-25 3pm", wedNoon), L(2026, 11, 25, 15, 0));
    assert.equal(parseAt("2028-02-29 10:00", wedNoon), L(2028, 2, 29, 10, 0));
  });

  test("ISO with zone", () => {
    assert.equal(parseAt("2026-11-25T15:00:00Z", wedNoon), Date.UTC(2026, 10, 25, 15, 0));
    assert.equal(parseAt("2026-11-25T15:00Z", wedNoon), Date.UTC(2026, 10, 25, 15, 0));
    assert.equal(parseAt("2026-11-25T15:00:00+05:30", wedNoon), Date.UTC(2026, 10, 25, 9, 30));
    assert.equal(parseAt("2026-11-25T15:00:00-0800", wedNoon), Date.UTC(2026, 10, 25, 23, 0));
    assert.equal(
      parseAt("2026-11-25T15:00:00.250Z", wedNoon),
      Date.UTC(2026, 10, 25, 15, 0, 0, 250),
    );
  });

  test("relative durations", () => {
    assert.equal(parseAt("in 20m", wedNoon), wedNoon + 20 * MIN);
    assert.equal(parseAt("20m", wedNoon), wedNoon + 20 * MIN);
    assert.equal(parseAt("in 1h30m", wedNoon), wedNoon + 90 * MIN);
    assert.equal(parseAt("in 2 hours", wedNoon), wedNoon + 2 * HOUR);
  });

  test("invalid input", () => {
    for (const text of [
      "25:00",
      "12:60",
      "13pm",
      "0am",
      "2026-02-30 10:00",
      "2026-02-30",
      "2027-02-29",
      "2026-13-01",
      "2026-11-25T25:00Z",
      "2026-02-30T10:00:00Z",
      "",
      "whenever",
      "in abc",
      "in 0m",
      "tomorrow",
      "someday 9am",
      "mon",
    ]) {
      assert.equal(parseAt(text, wedNoon), null, text);
    }
  });
});

describe("parseCron", () => {
  test("rejects invalid expressions with helpful messages", () => {
    assert.throws(() => parseCron("* * * *"), /expected 5 fields/);
    assert.throws(() => parseCron("* * * * * *"), /expected 5 fields/);
    assert.throws(() => parseCron(""), /expected 5 fields/);
    assert.throws(() => parseCron("60 * * * *"), /minute 60 out of range 0-59/);
    assert.throws(() => parseCron("* 24 * * *"), /hour 24 out of range/);
    assert.throws(() => parseCron("* * 0 * *"), /day-of-month 0 out of range/);
    assert.throws(() => parseCron("* * * 13 *"), /month 13 out of range/);
    assert.throws(() => parseCron("* * * * 8"), /day-of-week 8 out of range 0-7/);
    assert.throws(() => parseCron("5-1 * * * *"), /reversed range/);
    assert.throws(() => parseCron("*/0 * * * *"), /bad step/);
    assert.throws(() => parseCron("*/x * * * *"), /bad step/);
    assert.throws(() => parseCron("1,,2 * * * *"), /empty list item/);
    assert.throws(() => parseCron("abc * * * *"), /not a valid minute/);
    assert.throws(() => parseCron("* * * foo *"), /not a valid month/);
    assert.throws(() => parseCron("@reboot"), /Unknown cron macro/);
  });

  test("ranges, steps, and lists", () => {
    const spec = parseCron("*/15 9-17/4 1,15 * *");
    assert.deepEqual(spec.minutes, [0, 15, 30, 45]);
    assert.deepEqual(spec.hours, [9, 13, 17]);
    assert.deepEqual(spec.daysOfMonth, [1, 15]);
    assert.equal(spec.months.length, 12);
    assert.equal(spec.daysOfWeek.length, 7);
    assert.equal(spec.domStar, false);
    assert.equal(spec.dowStar, true);
    assert.deepEqual(parseCron("5/20 * * * *").minutes, [5, 25, 45]);
    assert.deepEqual(parseCron("10-20/5,59 * * * *").minutes, [10, 15, 20, 59]);
    assert.equal(parseCron("  0   9 * * *  ").expr, "0   9 * * *");
  });

  test("names and macros", () => {
    assert.deepEqual(fields(parseCron("0 9 * * mon-fri")), fields(parseCron("0 9 * * 1-5")));
    assert.deepEqual(fields(parseCron("0 9 * * MON-FRI")), fields(parseCron("0 9 * * 1-5")));
    assert.deepEqual(parseCron("0 0 1 jan,JUL,dec *").months, [1, 7, 12]);
    assert.deepEqual(parseCron("0 0 1 mar-may *").months, [3, 4, 5]);
    assert.deepEqual(fields(parseCron("@daily")), fields(parseCron("0 0 * * *")));
    assert.deepEqual(fields(parseCron("@midnight")), fields(parseCron("0 0 * * *")));
    assert.deepEqual(fields(parseCron("@hourly")), fields(parseCron("0 * * * *")));
    assert.deepEqual(fields(parseCron("@WEEKLY")), fields(parseCron("0 0 * * 0")));
    assert.deepEqual(fields(parseCron("@monthly")), fields(parseCron("0 0 1 * *")));
    assert.deepEqual(fields(parseCron("@yearly")), fields(parseCron("0 0 1 1 *")));
    assert.deepEqual(fields(parseCron("@annually")), fields(parseCron("0 0 1 1 *")));
    assert.equal(parseCron("@daily").expr, "@daily");
  });

  test("day-of-week 7 is Sunday", () => {
    assert.deepEqual(parseCron("* * * * 7").daysOfWeek, [0]);
    assert.deepEqual(fields(parseCron("0 0 * * 7")), fields(parseCron("0 0 * * 0")));
    assert.deepEqual(parseCron("* * * * 5-7").daysOfWeek, [0, 5, 6]);
    assert.deepEqual(parseCron("* * * * sat-7").daysOfWeek, [0, 6]);
    assert.deepEqual(parseCron("* * * * */2").daysOfWeek, [0, 2, 4, 6]);
  });
});

describe("cronMatches", () => {
  test("ignores seconds", () => {
    const spec = parseCron("30 14 * * *");
    assert.ok(cronMatches(spec, new Date(2026, 10, 25, 14, 30, 59)));
    assert.ok(!cronMatches(spec, new Date(2026, 10, 25, 14, 31, 0)));
  });

  test("Vixie OR rule when both day fields are restricted", () => {
    const spec = parseCron("0 0 13 * fri");
    assert.equal(spec.domStar, false);
    assert.equal(spec.dowStar, false);
    const fri13 = new Date(2026, 10, 13); // Friday 13 Nov 2026
    const tue13 = new Date(2026, 9, 13); // Tuesday 13 Oct 2026
    const fri20 = new Date(2026, 10, 20); // Friday, not the 13th
    const wed25 = new Date(2026, 10, 25); // neither
    assert.equal(fri13.getDay(), 5);
    assert.equal(tue13.getDay(), 2);
    assert.equal(fri20.getDay(), 5);
    assert.ok(cronMatches(spec, fri13));
    assert.ok(cronMatches(spec, tue13));
    assert.ok(cronMatches(spec, fri20));
    assert.ok(!cronMatches(spec, wed25));
  });

  test("AND rule when a day field starts with *", () => {
    const domOnly = parseCron("0 0 13 * *");
    assert.ok(cronMatches(domOnly, new Date(2026, 9, 13)));
    assert.ok(!cronMatches(domOnly, new Date(2026, 10, 20)));
    const stepped = parseCron("0 0 */2 * fri"); // odd days AND Friday
    assert.ok(cronMatches(stepped, new Date(2026, 10, 13))); // Fri 13
    assert.ok(!cronMatches(stepped, new Date(2026, 10, 20))); // Fri 20 (even)
    assert.ok(!cronMatches(stepped, new Date(2026, 10, 25))); // Wed 25 (odd, not Fri)
  });
});

describe("nextCron / prevCron", () => {
  test("*/15 * * * *", () => {
    const spec = parseCron("*/15 * * * *");
    assert.equal(nextCron(spec, L(2026, 11, 25, 10, 7, 30)), L(2026, 11, 25, 10, 15));
    assert.equal(nextCron(spec, L(2026, 11, 25, 10, 15)), L(2026, 11, 25, 10, 30));
    assert.equal(nextCron(spec, L(2026, 11, 25, 23, 50)), L(2026, 11, 26, 0, 0));
    assert.equal(nextCron(spec, L(2026, 12, 31, 23, 59)), L(2027, 1, 1, 0, 0));
    assert.equal(prevCron(spec, L(2026, 11, 25, 10, 7, 30)), L(2026, 11, 25, 10, 0));
    assert.equal(prevCron(spec, L(2026, 11, 26, 0, 5)), L(2026, 11, 26, 0, 0));
    assert.equal(prevCron(spec, L(2027, 1, 1, 0, 14)), L(2027, 1, 1, 0, 0));
    assert.equal(prevCron(spec, L(2027, 1, 1, 0, 0) - 1), L(2026, 12, 31, 23, 45));
  });

  test("prevCron includes an exactly matching minute, even with seconds", () => {
    const spec = parseCron("*/15 * * * *");
    const t = L(2026, 11, 25, 10, 15);
    assert.equal(prevCron(spec, t), t);
    assert.equal(prevCron(spec, t + 42 * SEC), t);
    assert.equal(prevCron(spec, t + 59_999), t);
  });

  test("0 9 * * 1-5 across a weekend", () => {
    const spec = parseCron("0 9 * * 1-5");
    const friTen = L(2026, 11, 27, 10, 0);
    assert.equal(new Date(friTen).getDay(), 5);
    assert.equal(nextCron(spec, friTen), L(2026, 11, 30, 9, 0));
    assert.equal(nextCron(spec, L(2026, 11, 27, 8, 59)), L(2026, 11, 27, 9, 0));
    assert.equal(prevCron(spec, L(2026, 11, 29, 12, 0)), L(2026, 11, 27, 9, 0));
    assert.equal(prevCron(spec, L(2026, 11, 30, 8, 59)), L(2026, 11, 27, 9, 0));
    assert.equal(prevCron(spec, L(2026, 11, 30, 9, 0)), L(2026, 11, 30, 9, 0));
  });

  test("0 0 29 2 * finds leap days years apart", () => {
    const spec = parseCron("0 0 29 2 *");
    assert.equal(nextCron(spec, L(2026, 3, 1)), L(2028, 2, 29));
    assert.equal(nextCron(spec, L(2028, 2, 29)), L(2032, 2, 29));
    assert.equal(prevCron(spec, L(2028, 6, 1)), L(2028, 2, 29));
    assert.equal(prevCron(spec, L(2026, 11, 25)), null); // 2024-02-29 is > 400 days back
  });

  test("impossible dates return null", () => {
    const spec = parseCron("0 0 30 2 *");
    assert.equal(nextCron(spec, L(2026, 11, 25)), null);
    assert.equal(prevCron(spec, L(2026, 11, 25)), null);
  });

  test("30 2 * * * skips the US spring-forward gap (2026-03-08)", () => {
    const spec = parseCron("30 2 * * *");
    // In zones with a gap that night, 02:30 does not exist and JS shifts it.
    const gap = new Date(2026, 2, 8, 2, 30).getHours() !== 2;
    if (!hasDst) assert.equal(gap, false);
    const after = L(2026, 3, 7, 3, 0);
    const expectedNext = gap ? L(2026, 3, 9, 2, 30) : L(2026, 3, 8, 2, 30);
    assert.equal(nextCron(spec, after), expectedNext);
    const expectedPrev = gap ? L(2026, 3, 7, 2, 30) : L(2026, 3, 8, 2, 30);
    assert.equal(prevCron(spec, L(2026, 3, 8, 12, 0)), expectedPrev);
    for (const t of nextSlots({ type: "cron", expr: "30 2 * * *" }, after, 3)) {
      const d = new Date(t);
      assert.equal(d.getHours(), 2);
      assert.equal(d.getMinutes(), 30);
    }
  });

  test(
    "DST zones: hourly cron across spring-forward skips the missing hour",
    { skip: !hasDst },
    () => {
      const spec = parseCron("0 * * * *");
      // Find the local spring-forward day: midnight to midnight is 23h.
      let gapStart: number | undefined;
      for (let d = 1; d <= 366 && gapStart === undefined; d++) {
        if (L(2026, 1, d + 1) - L(2026, 1, d) === 23 * HOUR) gapStart = L(2026, 1, d);
      }
      if (gapStart === undefined) return;
      const slots: number[] = [];
      let t = gapStart;
      for (let i = 0; i < 23; i++) {
        t = nextCron(spec, t) as number;
        slots.push(t);
      }
      for (let i = 1; i < slots.length; i++) assert.equal(slots[i] - slots[i - 1], HOUR);
    },
  );

  test("performance: 1000 nextCron calls on 0 9 * * 1-5 under 1s", () => {
    const spec = parseCron("0 9 * * 1-5");
    const base = L(2026, 11, 25);
    const started = performance.now();
    let last = 0;
    for (let i = 0; i < 1000; i++) {
      const t = nextCron(spec, base + i * 37 * MIN);
      assert.ok(t !== null && t > last - DAY * 4);
      last = t;
    }
    assert.ok(performance.now() - started < 1000);
  });
});

describe("validateSchedule", () => {
  test("accepts valid schedules", () => {
    assert.equal(validateSchedule({ type: "once", at: L(2026, 11, 25, 15) }), null);
    assert.equal(validateSchedule({ type: "every", ms: MIN, start: 0 }), null);
    assert.equal(validateSchedule({ type: "cron", expr: "*/5 * * * *" }), null);
    assert.equal(validateSchedule({ type: "cron", expr: "0 0 29 2 *" }), null);
  });

  test("rejects invalid schedules", () => {
    assert.match(validateSchedule({ type: "once", at: Number.NaN }) ?? "", /finite/);
    assert.match(validateSchedule({ type: "every", ms: 59_999, start: 0 }) ?? "", /at least/);
    assert.match(
      validateSchedule({ type: "every", ms: HOUR, start: Number.POSITIVE_INFINITY }) ?? "",
      /start/,
    );
    assert.match(validateSchedule({ type: "cron", expr: "60 * * * *" }) ?? "", /out of range/);
    assert.match(validateSchedule({ type: "cron", expr: "0 0 30 2 *" }) ?? "", /never matches/);
    assert.match(validateSchedule({ type: "bogus" } as unknown as Schedule) ?? "", /unknown/);
  });
});

describe("dueSlot", () => {
  test("once", () => {
    const at = L(2026, 11, 25, 15, 0);
    const s: Schedule = { type: "once", at };
    assert.equal(dueSlot(s, at - 10 * MIN, at - 1), null);
    assert.equal(dueSlot(s, at - 10 * MIN, at), at);
    assert.equal(dueSlot(s, at - 10 * MIN, at + 5 * MIN), at);
    assert.equal(dueSlot(s, at, at + 5 * MIN), null);
  });

  test("every", () => {
    const start = L(2026, 11, 25, 9, 0);
    const s: Schedule = { type: "every", ms: HOUR, start };
    assert.equal(dueSlot(s, start, start), null); // k = 0 is not a slot
    assert.equal(dueSlot(s, start - DAY, start + 30 * MIN), null); // k < 1
    assert.equal(dueSlot(s, start, start + HOUR), start + HOUR);
    assert.equal(dueSlot(s, start, start + 3.5 * HOUR), start + 3 * HOUR); // collapse missed
    assert.equal(dueSlot(s, start + 3 * HOUR, start + 3.5 * HOUR), null); // already fired
    assert.equal(dueSlot(s, start + 2 * HOUR, start + 3.5 * HOUR), start + 3 * HOUR);
  });

  test("cron", () => {
    const s: Schedule = { type: "cron", expr: "*/15 * * * *" };
    const now = L(2026, 11, 25, 10, 37);
    assert.equal(dueSlot(s, L(2026, 11, 25, 10, 15), now), L(2026, 11, 25, 10, 30));
    assert.equal(dueSlot(s, L(2026, 11, 25, 6, 0), now), L(2026, 11, 25, 10, 30)); // collapse
    assert.equal(dueSlot(s, L(2026, 11, 25, 10, 30), now), null); // already fired
    assert.equal(dueSlot(s, now, now), null);
  });

  test("invalid schedules are never due", () => {
    assert.equal(dueSlot({ type: "cron", expr: "nope" }, 0, Date.now()), null);
    assert.equal(dueSlot({ type: "every", ms: 0, start: 0 }, 0, Date.now()), null);
  });
});

describe("nextSlots", () => {
  test("once", () => {
    const at = L(2026, 11, 25, 15, 0);
    assert.deepEqual(nextSlots({ type: "once", at }, at - 1, 5), [at]);
    assert.deepEqual(nextSlots({ type: "once", at }, at, 5), []);
  });

  test("every", () => {
    const start = L(2026, 11, 25, 9, 0);
    const s: Schedule = { type: "every", ms: HOUR, start };
    assert.deepEqual(nextSlots(s, start - DAY, 3), [
      start + HOUR,
      start + 2 * HOUR,
      start + 3 * HOUR,
    ]);
    assert.deepEqual(nextSlots(s, start + 1.5 * HOUR, 2), [start + 2 * HOUR, start + 3 * HOUR]);
    assert.deepEqual(nextSlots(s, start + 2 * HOUR, 1), [start + 3 * HOUR]);
    assert.deepEqual(nextSlots(s, start, 0), []);
  });

  test("cron", () => {
    const s: Schedule = { type: "cron", expr: "0 9 * * 1-5" };
    assert.deepEqual(nextSlots(s, L(2026, 11, 27, 10, 0), 3), [
      L(2026, 11, 30, 9, 0),
      L(2026, 12, 1, 9, 0),
      L(2026, 12, 2, 9, 0),
    ]);
    assert.deepEqual(nextSlots({ type: "cron", expr: "bad" }, 0, 3), []);
  });
});

describe("describeSchedule", () => {
  test("once and every", () => {
    assert.equal(
      describeSchedule({ type: "once", at: L(2026, 11, 25, 15, 0) }),
      "once at Wed 25 Nov 15:00",
    );
    assert.equal(describeSchedule({ type: "every", ms: 5_400_000, start: 0 }), "every 1h30m");
    assert.equal(describeSchedule({ type: "every", ms: DAY, start: 0 }), "every 1d");
  });

  test("cron phrases", () => {
    const cases: [string, string][] = [
      ["*/15 * * * *", "every 15 min"],
      ["* * * * *", "every minute"],
      ["7 * * * *", "hourly at :07"],
      ["@hourly", "hourly at :00"],
      ["0 */2 * * *", "every 2 hours at :00"],
      ["0 9 * * *", "daily at 09:00"],
      ["@daily", "daily at 00:00"],
      ["0 9,17 * * *", "daily at 09:00, 17:00"],
      ["0 9 * * 1-5", "weekdays at 09:00"],
      ["0 9 * * mon-fri", "weekdays at 09:00"],
      ["0 10 * * sat,sun", "weekends at 10:00"],
      ["15 18 * * 1,3", "Mon,Wed at 18:15"],
      ["@weekly", "Sun at 00:00"],
      ["*/30 * * * 1-5", "every 30 min on weekdays"],
      ["0 9 1 * *", "monthly on day 1 at 09:00"],
      ["0 9 1,15 * *", "monthly on days 1,15 at 09:00"],
      ["@yearly", "yearly on 1 Jan at 00:00"],
      ["0 9 1-31 * 1-5", "daily at 09:00"], // Vixie OR: every day matches
      ["*/7 * * * *", "cron */7 * * * *"],
      ["0 0 13 * fri", "cron 0 0 13 * fri"],
      ["0 9 * 6-8 *", "cron 0 9 * 6-8 *"],
      ["5,10,20,40,50 3 * * *", "cron 5,10,20,40,50 3 * * *"],
      ["not a cron", "cron not a cron"],
    ];
    for (const [expr, phrase] of cases) {
      assert.equal(describeSchedule({ type: "cron", expr }), phrase, expr);
    }
  });
});

describe("formatLocal", () => {
  const now = L(2026, 11, 25, 12, 0); // Wednesday

  test("relative formats", () => {
    assert.equal(formatLocal(L(2026, 11, 25, 15, 0), now), "15:00");
    assert.equal(formatLocal(L(2026, 11, 25, 0, 5), now), "00:05");
    assert.equal(formatLocal(L(2026, 11, 27, 15, 0), now), "Fri 15:00");
    assert.equal(formatLocal(L(2026, 11, 19, 8, 30), now), "Thu 08:30");
    assert.equal(formatLocal(L(2026, 12, 1, 9, 0), now), "Tue 09:00");
    assert.equal(formatLocal(L(2026, 12, 2, 9, 0), now), "2 Dec 09:00");
    assert.equal(formatLocal(L(2026, 11, 18, 9, 0), now), "18 Nov 09:00");
    assert.equal(formatLocal(L(2027, 11, 25, 15, 0), now), "25 Nov 2027 15:00");
    assert.equal(formatLocal(L(2025, 1, 5, 7, 0), now), "5 Jan 2025 07:00");
  });
});
