# Loop techniques

Read when the obvious loops (a failing test, a curl script, a CLI diff, a headless browser script) can't reach the bug, or the loop you have is slow or flaky.

## Reaching the bug

- **Replay a captured trace.** Save a real network request, payload, or event log to disk; replay it through the code path in isolation.
- **Throwaway harness.** Spin up a minimal subset of the system (one service, mocked deps) that exercises the bug path with a single function call.
- **Property / fuzz loop.** For "sometimes wrong output", run 1000 random inputs and look for the failure mode.
- **Bisection harness.** If the bug appeared between two known states (commit, dataset, version), automate "boot at state X, check" so `git bisect run` can drive it.
- **Differential loop.** Run the same input through the old and new version (or two configs) and diff the outputs.
- **Human-in-the-loop script.** Last resort. If a human must click, drive _them_ with `scripts/hitl-loop.template.sh` so the loop stays structured and their captured output comes back to you.

## Tightening

A 30-second flaky loop is barely better than none. Make it deterministic (pin time, seed the RNG, isolate the filesystem, freeze the network), then fast (cache setup, skip unrelated init, narrow the test scope).

## Non-deterministic bugs

Aim for a **higher reproduction rate**, not a clean repro. Loop the trigger 100 times, parallelise, add stress, narrow timing windows, inject sleeps. A 50% flake is debuggable; 1% is not, so keep raising the rate.
