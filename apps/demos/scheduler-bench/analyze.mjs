import { readFileSync, writeFileSync } from 'node:fs';
const file = process.argv[2];
const rows = readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
const med = (a) => { const s = [...a].sort((x, y) => x - y); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const r1 = (n) => Math.round(n * 10) / 10;
const VARIANTS = ['legacy', 'native-repost', 'native-yield', 'native-task'];
const groups = new Map();
for (const r of rows) {
  const k = `${r.cpu}|${r.scenario}|${r.variant}`;
  if (!groups.has(k)) groups.set(k, []);
  groups.get(k).push(r);
}
const scenarios = [...new Set(rows.map((r) => r.scenario))];
const cpus = [...new Set(rows.map((r) => r.cpu))];
const summary = [];
for (const cpu of cpus) {
  for (const scenario of scenarios) {
    console.log(`\n== ${cpu}x ${scenario}`);
    console.log('variant        n  duration(min-max)        vs legacy  fps   maxFrame  LTmax   TBT    timerMax  fetch   inputP95  interP95');
    const base = groups.get(`${cpu}|${scenario}|legacy`);
    const baseDur = base ? med(base.map((r) => r.duration)) : NaN;
    for (const variant of VARIANTS) {
      const g = groups.get(`${cpu}|${scenario}|${variant}`);
      if (!g) continue;
      const d = g.map((r) => r.duration);
      const s = {
        cpu, scenario, variant, n: g.length,
        duration: r1(med(d)), durationMin: r1(Math.min(...d)), durationMax: r1(Math.max(...d)),
        vsLegacy: r1((med(d) / baseDur - 1) * 100),
        fps: r1(med(g.map((r) => r.frames.fps))),
        maxFrame: r1(med(g.map((r) => r.frames.max))),
        longTaskMax: r1(med(g.map((r) => r.longTasks.max))),
        tbt: r1(med(g.map((r) => r.longTasks.totalBlockingTime))),
        timerMax: r1(med(g.map((r) => r.timers.max))),
        fetch: r1(med(g.map((r) => r.fetchLatency))),
        inputP95: r1(med(g.map((r) => r.inputDelay.p95))),
        inputMax: r1(med(g.map((r) => r.inputDelay.max))),
        interP95: r1(med(g.map((r) => r.interaction.p95))),
      };
      if (g[0].strategies) {
        s.strategies = {};
        for (const name of Object.keys(g[0].strategies)) {
          s.strategies[name] = { first: r1(med(g.map((r) => r.strategies[name].first))), last: r1(med(g.map((r) => r.strategies[name].last))) };
        }
      }
      summary.push(s);
      console.log(
        `${variant.padEnd(14)} ${s.n}  ${String(s.duration).padStart(7)} (${s.durationMin}-${s.durationMax})`.padEnd(46) +
          `${(s.vsLegacy >= 0 ? '+' : '') + s.vsLegacy}%`.padEnd(9) +
          ` ${String(s.fps).padEnd(5)} ${String(s.maxFrame).padEnd(9)} ${String(s.longTaskMax).padEnd(7)} ${String(s.tbt).padEnd(6)} ${String(s.timerMax).padEnd(9)} ${String(s.fetch).padEnd(7)} ${String(s.inputP95).padEnd(9)} ${s.interP95}`,
      );
      if (s.strategies) console.log('   ', Object.entries(s.strategies).map(([n, t]) => `${n} ${t.first}→${t.last}`).join(' | '));
    }
  }
}
writeFileSync(file.replace(/\.jsonl$/, '.summary.json'), JSON.stringify(summary, null, 1));
