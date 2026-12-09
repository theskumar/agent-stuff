---
disable-model-invocation: true
name: diagnosing-bugs
description: Diagnosis loop for hard bugs and performance regressions. Use when the user says "diagnose"/"debug this", or reports something broken/throwing/failing/slow.
---

# Diagnosing Bugs

A discipline for hard bugs. The phases are a default order, not gates. The one firm rule: get a loop that goes red on the bug before you commit to a theory.

When exploring the codebase, read `CONTEXT.md` (if it exists) to get a clear mental model of the relevant modules, and check ADRs in the area you're touching.

## Phase 1: Build a feedback loop

Everything else consumes this loop. With a **tight** pass/fail signal that goes red on _this_ bug, bisection, hypothesis-testing, and instrumentation become mechanical; without one, reading code rarely finds the cause. Reading code to find where the loop should hook in is part of building it.

Start with the cheapest loop that reaches the bug: a failing test at whatever seam reaches it, a curl script against a dev server, a CLI run diffed against a known-good snapshot, a headless browser script. When those can't reach the bug, or your loop is slow or flaky, read [references/loop-techniques.md](references/loop-techniques.md) (trace replay, throwaway harnesses, fuzz, bisection, differential loops, human-in-the-loop, tightening, flaky bugs).

### When you cannot build a loop

Say so and list what you tried. Ask the user for: (a) access to whatever environment reproduces it, (b) a captured artifact (HAR file, log dump, core dump, screen recording with timestamps), or (c) permission to add temporary production instrumentation.

### Completion criterion: a tight loop that goes red

Phase 1 is done when you can name **one command** (a script path, a test invocation, a curl) that you have **already run at least once** (paste the invocation and its output), and that is:

- [ ] **Red-capable**: it drives the actual bug code path and asserts the **user's exact symptom**, so it goes red on this bug and green once fixed. "Runs without erroring" does not count.
- [ ] **Deterministic**: same verdict every run (flaky bugs: a pinned, high reproduction rate).
- [ ] **Fast**: seconds, not minutes.
- [ ] **Agent-runnable**: you can run it unattended; a human in the loop only via `scripts/hitl-loop.template.sh`.

## Phase 2: Reproduce + minimise

Run the loop and watch it go red. Check it is the failure the **user** described, not a nearby one (wrong bug, wrong fix), and capture the exact symptom (error message, wrong output, timing) so later phases can verify the fix against it.

Then shrink the repro to the **smallest scenario that still goes red**: cut inputs, callers, config, data, and steps one at a time, re-running the loop after each cut. A minimal repro leaves fewer parts to suspect in Phase 3 and becomes the clean regression test in Phase 5. Done when every remaining element is load-bearing: removing any one makes the loop go green.

## Phase 3: Hypothesise

List the plausible causes, most likely first, each with the prediction that would rule it out:

> If <X> is the cause, then <changing Y> will make the bug disappear / <changing Z> will make it worse.

A cause with no prediction can't be tested; sharpen it or drop it.

**Show the list to the user before testing.** They often know something that re-ranks it at once ("we just deployed a change to #3"), or causes they've already ruled out. Don't block on it: carry on with your own order if the user is away.

## Phase 4: Instrument

Each probe tests a prediction from Phase 3. Change one variable at a time.

Prefer a debugger or REPL where the environment supports it (one breakpoint beats ten logs), then targeted logs at the boundaries that tell the causes apart, rather than logging everything and grepping.

**Tag every debug log** with a unique prefix, e.g. `[DEBUG-a4f2]`, so cleanup is a single grep. Untagged logs survive cleanup; tagged ones don't.

**Perf branch.** For performance regressions, logs are usually wrong. Instead: establish a baseline measurement (timing harness, `performance.now()`, profiler, query plan), then bisect. Measure first, fix second.

## Phase 5: Fix + regression test

Write the regression test **before the fix**, but only at a **correct seam**: one where the test exercises the real bug pattern as it occurs at the call site. A seam that is too shallow (a single-caller test when the bug needs several callers, a unit test that can't replicate the chain that triggered the bug) gives false confidence.

**If no correct seam exists, that itself is the finding.** Note it: the architecture is preventing the bug from being locked down. It feeds the post-mortem.

If a correct seam exists:

1. Turn the minimised repro into a failing test at that seam.
2. Watch it fail.
3. Apply the fix.
4. Watch it pass.

## Phase 6: Cleanup + post-mortem

Done when:

- [ ] The Phase 1 loop, run against the original (un-minimised) scenario, is green
- [ ] The regression test passes (or the missing seam is documented)
- [ ] No `[DEBUG-...]` instrumentation is left (`grep` the prefix)
- [ ] Throwaway prototypes are deleted (or moved to a clearly marked debug location)
- [ ] The cause that turned out correct is stated in the commit / PR message, so the next debugger learns

**Then ask: what would have prevented this bug?** If the answer is an architectural change (no good test seam, tangled callers, hidden coupling), recommend it to the user with the specifics, after the fix is in: you know more now than when you started.
