# Scheduler benchmark

Experiment: can the browser's Prioritized Task Scheduling API (`scheduler.postTask`, `scheduler.yield`) replace or improve the concurrent scheduler in `libs/cdk/internals/scheduler`?

This is not meant to be merged. It keeps the code and the benchmark so the numbers can be reproduced.

## What is in the branch

- `libs/cdk/internals/scheduler/src/index.ts` picks a scheduler at startup from `globalThis.__RXA_SCHEDULER__`:
  - `legacy` (default): the current scheduler, untouched.
  - `native-task`: one `scheduler.postTask` per scheduled callback.
  - `native-yield`: one lane per priority, sliced with `scheduler.yield()`.
  - `native-repost`: the same lanes, sliced by posting a new task.
  - `hybrid`: the current scheduler with native add-ons, configured by `globalThis.__RXA_HYBRID__`:
    - `slice`: ms of work before yielding to input.
    - `frame`: ms of work before a regular task hop. Slices in between end with `scheduler.yield()`.
    - `expiry`: `'block'` (today), `'yield'` (overdue work keeps yielding) or `'promote'` (overdue work runs as `user-blocking`).
    - `boost`: the first hop of immediate and userBlocking work is a `user-blocking` task.
    - `background`: idle work runs as a `background` task.
- `apps/demos/src/app/features/scheduler-bench` is the page the benchmark drives, at `/demos/scheduler-bench`. It exposes `window.__bench`.
- This folder holds the runner.

## Run it

```sh
npx nx build demos --configuration=production --skip-nx-cache --tsConfig=apps/demos/tsconfig.bench.json
npm i --no-save puppeteer-core@24

# round 1: replace the scheduler
node apps/demos/scheduler-bench/run.mjs
node apps/demos/scheduler-bench/analyze.mjs apps/demos/scheduler-bench/results.jsonl

# round 2: the current scheduler with native add-ons
node apps/demos/scheduler-bench/run2.mjs
node apps/demos/scheduler-bench/analyze2.mjs apps/demos/scheduler-bench/hybrid.jsonl
```

Useful variables: `CHROME` (path to the Chrome binary, defaults to the macOS location), `ROOT` (build output, defaults to `dist/apps/demos`), `ONLY` (comma separated scenario or experiment names), `REPS` / `REPS1` / `REPS4` (repetitions), `CPUS` (CPU throttling rates for round 1), `OUT` (result file).

Every run uses a fresh page, warms up the JIT, shuffles the variants and burns CPU by iteration count, so each variant does the same amount of work.
