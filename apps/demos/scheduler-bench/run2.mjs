// Round 2: the current scheduler vs the same scheduler with native add-ons.
import puppeteer from 'puppeteer-core';
import { appendFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { serve } from './server.mjs';

// build output of the demos app, see README.md
const ROOT = process.env.ROOT ?? fileURLToPath(new URL('../../../dist/apps/demos', import.meta.url));
const CHROME = process.env.CHROME ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const OUT = process.env.OUT ?? new URL('./hybrid.jsonl', import.meta.url).pathname;
const REPS = +(process.env.REPS ?? 6);
const ONLY = process.env.ONLY?.split(',');
const CPU = +(process.env.CPU ?? 1);

const today = { scheduler: 'legacy' };
const H = (hybrid) => ({ scheduler: 'hybrid', hybrid });
const ALL = { slice: 3, frame: 10, expiry: 'promote', boost: true, background: true };

// scenario functions run in the page: (bench, burn iterations per ms)
const HEAVY = (extra = '') => `(b, ms) => b.mountList({ count: 1500, burn: ms, strategy: 'normal'${extra} })`;
const HEAVY_UB = (extra = '') => `(b, ms) => b.mountList({ count: 1500, burn: ms, strategy: 'userBlocking'${extra} })`;
const JOB = `, load: { job: { steps: 0, burn: ms * 3 } }`;
const SMALL_UB = (extra) => `(b, ms) => b.mountList({ count: 30, burn: Math.round(ms / 5), strategy: 'userBlocking'${extra} })`;
const BACKLOG = `, load: { backlog: { count: 40, burn: ms * 5 } }`;
const PAINT = {
  today,
  'frame-33': H({ frame: 33 }),
  'frame-50': H({ frame: 50 }),
  'frame-100': H({ frame: 100 }),
  never: H({ frame: 1e9 }),
};
const EXPIRY = { today, yield: H({ expiry: 'yield' }), promote: H({ expiry: 'promote' }) };

// scenario sources run in the page: (bench, burn iterations per ms)
// clicks: ms between clicks on the probe button, 0 for none, 'trigger' for one click that starts the render
const EXPERIMENTS = {
  sanity: { scenario: HEAVY(), clicks: 0, variants: { today, off: H({}) } },

  // 1. smaller slices
  slice: {
    scenario: HEAVY(),
    clicks: 150,
    variants: {
      today,
      'hop-5': H({ slice: 5 }),
      'hop-3': H({ slice: 3 }),
      'hop-1': H({ slice: 1 }),
      'yield-5': H({ slice: 5, frame: 10 }),
      'yield-3': H({ slice: 3, frame: 10 }),
      'yield-1': H({ slice: 1, frame: 10 }),
    },
  },
  'slice-stress': {
    scenario: HEAVY(),
    clicks: 25,
    variants: { today, 'hop-3': H({ slice: 3 }), 'yield-3': H({ slice: 3, frame: 10 }) },
  },
  'slice-busy': {
    scenario: HEAVY(JOB),
    clicks: 150,
    variants: { today, 'hop-3': H({ slice: 3 }), 'yield-3': H({ slice: 3, frame: 10 }) },
  },

  // 2. overdue work
  expiry: { scenario: HEAVY_UB(), clicks: 0, variants: EXPIRY },
  'expiry-input': { scenario: HEAVY_UB(), clicks: 150, variants: EXPIRY },
  'expiry-busy': { scenario: HEAVY_UB(JOB), clicks: 150, variants: EXPIRY },

  // 3. high priority work on a busy main thread
  boost: { scenario: SMALL_UB(BACKLOG), clicks: 0, variants: { today, boost: H({ boost: true }) } },
  'boost-click': {
    scenario: SMALL_UB(BACKLOG + `, trigger: 'click'`),
    clicks: 'trigger',
    variants: { today, boost: H({ boost: true }) },
  },
  'boost-job': {
    scenario: SMALL_UB(`, load: { job: { steps: 40, burn: ms * 5 } }`),
    clicks: 0,
    variants: { today, boost: H({ boost: true }) },
  },

  // 4. idle work next to other work
  background: {
    scenario: `(b, ms) => b.mountList({ count: 1000, burn: ms, strategy: 'idle', load: { job: { steps: 60, burn: ms * 3 } } })`,
    clicks: 0,
    variants: { today, background: H({ background: true }) },
  },
  'background-alone': {
    scenario: `(b, ms) => b.mountList({ count: 1000, burn: ms, strategy: 'idle' })`,
    clicks: 0,
    variants: { today, background: H({ background: true }) },
  },

  // 5. paint less often
  paint: { scenario: `(b) => b.mountList({ count: 20000, burn: 0, strategy: 'normal' })`, clicks: 0, variants: PAINT },
  'paint-heavy': { scenario: HEAVY(), clicks: 0, variants: PAINT },

  // everything except "paint less" together, on the scenarios of round 1
  'all-light': {
    scenario: `(b) => b.mountList({ count: 20000, burn: 0, strategy: 'normal' })`,
    clicks: 0,
    variants: { today, all: H(ALL) },
  },
  'all-heavy': { scenario: HEAVY(), clicks: 150, variants: { today, all: H(ALL) } },
  'all-heavy-ub': { scenario: HEAVY_UB(), clicks: 150, variants: { today, all: H(ALL) } },
  'all-mix': {
    scenario: `async (b, ms) => {
      await b.mountCells({ count: 5000, burn: Math.round(ms / 5), strategies: ['immediate', 'userBlocking', 'normal', 'low', 'idle'] });
      return b.tickCells();
    }`,
    clicks: 0,
    variants: { today, all: H(ALL) },
  },
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const shuffle = (a) => a.map((v) => [Math.random(), v]).sort((x, y) => x[0] - y[0]).map((x) => x[1]);
let PER_MS = 0;

const server = await serve(ROOT, 0);
const PORT = server.address().port;
let browser;
const launch = () =>
  puppeteer.launch({
    executablePath: CHROME,
    headless: true,
    args: ['--window-size=1280,900', '--disable-extensions', '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows'],
    defaultViewport: { width: 1280, height: 900 },
  });

async function openPage(variant) {
  const page = await browser.newPage();
  page.on('pageerror', (e) => console.log('PAGEERROR', JSON.stringify(variant), e.message));
  await page.evaluateOnNewDocument((v) => {
    globalThis.__RXA_SCHEDULER__ = v.scheduler;
    globalThis.__RXA_HYBRID__ = v.hybrid;
  }, variant);
  await page.goto(`http://127.0.0.1:${PORT}/demos/scheduler-bench`, { waitUntil: 'networkidle0' });
  await page.waitForFunction(() => !!window.__bench);
  await page.bringToFront();
  return page;
}

async function runOnce(experiment, variant) {
  const page = await openPage(variant);
  try {
    const active = await page.evaluate(() => window.__bench.scheduler);
    if (active !== variant.scheduler) throw new Error(`expected ${variant.scheduler}, page runs ${active}`);
    await page.evaluate(async () => {
      const b = window.__bench;
      await b.mountList({ count: 1500, burn: 2000, strategy: 'normal' });
      await b.updateList();
      await b.clearList();
      await b.mountCells({ count: 500, burn: 2000, strategies: ['normal'] });
      await b.tickCells();
      await b.clearCells();
    });
    const cdp = await page.createCDPSession();
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: CPU });
    const probe = await page.evaluate(() => {
      const r = document.querySelector('.probe').getBoundingClientRect();
      const x = r.x + r.width / 2;
      const y = r.y + r.height / 2;
      return { x, y, hit: document.elementFromPoint(x, y)?.className };
    });
    if (probe.hit !== 'probe') throw new Error('probe button is covered: ' + JSON.stringify(probe));
    let done = false;
    const run = page
      .evaluate(`(${experiment.scenario})(window.__bench, ${PER_MS})`)
      .finally(() => (done = true));
    (async () => {
      if (experiment.clicks === 'trigger') {
        await page.waitForSelector('.probe[data-armed]');
        await sleep(200);
        await page.mouse.click(probe.x, probe.y);
        return;
      }
      while (!done && experiment.clicks) {
        try {
          await page.mouse.click(probe.x, probe.y);
        } catch {}
        await sleep(experiment.clicks);
      }
    })();
    return await Promise.race([
      run,
      sleep(120000).then(() => {
        throw new Error('timeout');
      }),
    ]);
  } finally {
    await page.close().catch(() => {});
  }
}

try {
  browser = await launch();
  {
    const page = await openPage(today);
    const samples = [];
    for (let i = 0; i < 5; i++) samples.push(await page.evaluate(() => window.__bench.calibrate()));
    samples.sort((a, b) => a - b);
    PER_MS = samples[2];
    await page.close();
    console.log('burn iterations per ms at 1x:', PER_MS, samples.join(','));
  }
  if (!process.env.APPEND) writeFileSync(OUT, '');
  for (let rep = 0; rep < REPS; rep++) {
    await browser.close().catch(() => {});
    browser = await launch();
    for (const [name, experiment] of Object.entries(EXPERIMENTS)) {
      if (ONLY && !ONLY.includes(name)) continue;
      for (const label of shuffle(Object.keys(experiment.variants))) {
        const t = Date.now();
        try {
          const m = await runOnce(experiment, experiment.variants[label]);
          appendFileSync(OUT, JSON.stringify({ experiment: name, variant: label, cpu: CPU, rep, clicks: experiment.clicks, ...m }) + '\n');
          console.log(
            `#${rep} ${name.padEnd(17)} ${label.padEnd(11)} ${String(m.duration).padStart(8)}ms painted ${String(m.painted).padStart(8)}  fps ${String(m.frames.fps).padStart(6)}  maxFrame ${String(m.frames.max).padStart(7)}  LTmax ${String(m.longTasks.max).padStart(6)}  timerP95 ${m.timers.p95}  fetch ${m.fetchLatency}  input p50/p95/max ${m.inputDelay.p50}/${m.inputDelay.p95}/${m.inputDelay.max} (${m.inputDelay.count})  load backlog ${m.load.backlogDone} job ${m.load.jobDone} steps ${m.load.jobSteps} gap ${m.load.jobMaxGap}  sched ${m.sched ? `hops ${m.sched.hops} yields ${m.sched.yields} hopWait ${m.sched.hopWait} yieldWait ${m.sched.yieldWait} work ${m.sched.work}` : '-'}  [${Date.now() - t}ms]`,
          );
        } catch (e) {
          console.log(`#${rep} ${name} ${label} FAILED ${e.message}`);
        }
      }
    }
  }
} finally {
  await browser.close();
  server.close();
}
