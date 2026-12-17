import { readFileSync, writeFileSync } from 'node:fs';
const file = process.argv[2];
const rows = readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
const med = (a) => {
  const s = a.filter((v) => v != null).sort((x, y) => x - y);
  if (!s.length) return null;
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const pct = (a, p) => {
  const s = [...a].sort((x, y) => x - y);
  if (!s.length) return null;
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1))];
};
const r1 = (n) => (n == null ? null : Math.round(n * 10) / 10);
const groups = new Map();
for (const r of rows) {
  const k = `${r.experiment}|${r.variant}`;
  if (!groups.has(k)) groups.set(k, []);
  groups.get(k).push(r);
}
const summary = {};
let last = '';
for (const [k, g] of groups) {
  const [experiment, variant] = k.split('|');
  const d = g.map((r) => r.duration);
  const input = g.flatMap((r) => r.inputDelay.samples ?? []);
  const s = {
    n: g.length,
    duration: r1(med(d)),
    durationMin: r1(Math.min(...d)),
    durationMax: r1(Math.max(...d)),
    painted: r1(med(g.map((r) => r.painted))),
    paintedMin: r1(Math.min(...g.map((r) => r.painted))),
    paintedMax: r1(Math.max(...g.map((r) => r.painted))),
    fps: r1(med(g.map((r) => r.frames.fps))),
    maxFrame: r1(med(g.map((r) => r.frames.max))),
    longTaskMax: r1(med(g.map((r) => r.longTasks.max))),
    timerP95: r1(med(g.map((r) => r.timers.p95))),
    timerMax: r1(med(g.map((r) => r.timers.max))),
    fetch: r1(med(g.map((r) => r.fetchLatency))),
    inputN: input.length,
    inputP50: r1(pct(input, 50)),
    inputP95: r1(pct(input, 95)),
    inputMax: r1(input.length ? Math.max(...input) : null),
    backlogDone: r1(med(g.map((r) => r.load.backlogDone))),
    jobDone: r1(med(g.map((r) => r.load.jobDone))),
    jobSteps: r1(med(g.map((r) => r.load.jobSteps))),
    jobMaxGap: r1(med(g.map((r) => r.load.jobMaxGap))),
    sched: g[0].sched
      ? {
          hops: med(g.map((r) => r.sched.hops)),
          yields: med(g.map((r) => r.sched.yields)),
          hopWait: r1(med(g.map((r) => r.sched.hopWait))),
          yieldWait: r1(med(g.map((r) => r.sched.yieldWait))),
          work: r1(med(g.map((r) => r.sched.work))),
        }
      : null,
  };
  if (g[0].strategies) {
    s.strategies = {};
    for (const name of Object.keys(g[0].strategies)) {
      s.strategies[name] = {
        first: r1(med(g.map((r) => r.strategies[name].first))),
        last: r1(med(g.map((r) => r.strategies[name].last))),
      };
    }
  }
  (summary[experiment] ??= {})[variant] = s;
  if (experiment !== last) {
    console.log(`\n== ${experiment}`);
    console.log('variant      n  duration (min-max)       painted  fps    maxFrame LTmax  timerP95 fetch   input p50/p95/max (n)      job done/steps/gap     backlog  sched hops/yields/hopWait/yieldWait/work');
    last = experiment;
  }
  console.log(
    `${variant.padEnd(12)} ${s.n}  ${String(s.duration).padStart(7)} (${s.durationMin}-${s.durationMax})`.padEnd(42) +
      `${String(s.painted).padEnd(8)} ${String(s.fps).padEnd(6)} ${String(s.maxFrame).padEnd(8)} ${String(s.longTaskMax).padEnd(6)} ${String(s.timerP95).padEnd(8)} ${String(s.fetch).padEnd(7)} ` +
      `${s.inputP50}/${s.inputP95}/${s.inputMax} (${s.inputN})`.padEnd(27) +
      `${s.jobDone}/${s.jobSteps}/${s.jobMaxGap}`.padEnd(23) +
      `${String(s.backlogDone).padEnd(8)} ` +
      (s.sched ? `${s.sched.hops}/${s.sched.yields}/${s.sched.hopWait}/${s.sched.yieldWait}/${s.sched.work}` : '-'),
  );
  if (s.strategies) console.log('   ', Object.entries(s.strategies).map(([n, t]) => `${n} ${t.first}→${t.last}`).join(' | '));
}
writeFileSync(file.replace(/\.jsonl$/, '.summary.json'), JSON.stringify(summary));
