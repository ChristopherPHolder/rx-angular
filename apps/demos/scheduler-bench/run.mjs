import puppeteer from 'puppeteer-core';
import { appendFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { serve } from './server.mjs';

// build output of the demos app, see README.md
const ROOT = process.env.ROOT ?? fileURLToPath(new URL('../../../dist/apps/demos', import.meta.url));
const CHROME = process.env.CHROME ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const OUT = process.env.OUT ?? new URL('./results.jsonl', import.meta.url).pathname;

const VARIANTS = ['legacy', 'native-task', 'native-yield', 'native-repost'];
const CPUS = (process.env.CPUS ?? '1,4').split(',').map(Number);
const REPS = { 1: +(process.env.REPS1 ?? 7), 4: +(process.env.REPS4 ?? 5) };
const ONLY = process.env.ONLY?.split(',');
const CLICKS = process.env.CLICKS !== '0';
const SCALE = +(process.env.SCALE ?? 1);

// burn iterations per millisecond at 1x, measured once so every run does the same work
let PER_MS = 0;

const SCENARIOS = {
  'mount-light': (b, ms, k) => b.mountList({ count: Math.round(20000 * k), burn: 0, strategy: 'normal' }),
  'update-light': async (b, ms, k) => {
    await b.mountList({ count: Math.round(20000 * k), burn: 0, strategy: 'normal' });
    return b.updateList();
  },
  'fanout-light': async (b, ms, k) => {
    await b.mountCells({ count: Math.round(10000 * k), burn: 0, strategies: ['normal'] });
    return b.tickCells();
  },
  'mount-heavy': (b, ms, k) => b.mountList({ count: Math.round(1500 * k), burn: ms, strategy: 'normal' }),
  'mount-heavy-userBlocking': (b, ms, k) =>
    b.mountList({ count: Math.round(1500 * k), burn: ms, strategy: 'userBlocking' }),
  'priority-mix': async (b, ms, k) => {
    await b.mountCells({
      count: Math.round(5000 * k),
      burn: Math.round(ms / 5),
      strategies: ['immediate', 'userBlocking', 'normal', 'low', 'idle'],
    });
    return b.tickCells();
  },
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const shuffle = (a) => a.map((v) => [Math.random(), v]).sort((x, y) => x[0] - y[0]).map((x) => x[1]);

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
  page.on('pageerror', (e) => console.log('PAGEERROR', variant, e.message));
  await page.evaluateOnNewDocument((v) => (globalThis.__RXA_SCHEDULER__ = v), variant);
  await page.goto(`http://127.0.0.1:${PORT}/demos/scheduler-bench`, { waitUntil: 'networkidle0' });
  await page.waitForFunction(() => !!window.__bench);
  await page.bringToFront();
  return page;
}

async function runOnce(variant, scenario, cpu) {
  const page = await openPage(variant);
  try {
    const active = await page.evaluate(() => window.__bench.scheduler);
    if (active !== variant) throw new Error(`expected ${variant}, page runs ${active}`);
    // warm up the JIT on the same code paths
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
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: cpu });
    const probe = await page.evaluate(() => {
      const r = document.querySelector('.probe').getBoundingClientRect();
      const x = r.x + r.width / 2;
      const y = r.y + r.height / 2;
      return { x, y, hit: document.elementFromPoint(x, y)?.className };
    });
    if (probe.hit !== 'probe') throw new Error('probe button is covered: ' + JSON.stringify(probe));
    let done = false;
    const run = page
      .evaluate(`(${SCENARIOS[scenario].toString()})(window.__bench, ${PER_MS}, ${SCALE})`)
      .finally(() => (done = true));
    // keep interacting with the page while it renders
    (async () => {
      while (!done && CLICKS) {
        try {
          await page.mouse.click(probe.x, probe.y);
        } catch {}
        await sleep(40);
      }
    })();
    const metrics = await Promise.race([
      run,
      sleep(120000).then(() => {
        throw new Error('timeout');
      }),
    ]);
    return metrics;
  } finally {
    await page.close().catch(() => {});
  }
}

try {
  browser = await launch();
  {
    const page = await openPage('legacy');
    const samples = [];
    for (let i = 0; i < 5; i++) samples.push(await page.evaluate(() => window.__bench.calibrate()));
    samples.sort((a, b) => a - b);
    PER_MS = samples[2];
    await page.close();
    console.log('burn iterations per ms at 1x:', PER_MS, samples.join(','));
  }
  if (!process.env.APPEND) writeFileSync(OUT, '');
  for (const cpu of CPUS) {
    for (let rep = 0; rep < REPS[cpu]; rep++) {
      await browser.close().catch(() => {});
      browser = await launch();
      for (const scenario of Object.keys(SCENARIOS)) {
        if (ONLY && !ONLY.includes(scenario)) continue;
        for (const variant of shuffle(VARIANTS)) {
          const t = Date.now();
          try {
            const metrics = await runOnce(variant, scenario, cpu);
            appendFileSync(OUT, JSON.stringify({ variant, scenario, cpu, rep, clicks: CLICKS, scale: SCALE, ...metrics }) + '\n');
            console.log(
              `${cpu}x #${rep} ${scenario.padEnd(26)} ${variant.padEnd(13)} ${String(metrics.duration).padStart(9)}ms  fps ${String(metrics.frames.fps).padStart(6)}  maxFrame ${String(metrics.frames.max).padStart(7)}  LT ${metrics.longTasks.count}/${metrics.longTasks.max}  timerMax ${metrics.timers.max}  fetch ${metrics.fetchLatency}  input p95 ${metrics.inputDelay.p95} (${metrics.inputDelay.count})  inter p95 ${metrics.interaction.p95} (${metrics.interaction.count})  [${Date.now() - t}ms]`,
            );
          } catch (e) {
            console.log(`${cpu}x #${rep} ${scenario} ${variant} FAILED ${e.message}`);
          }
        }
      }
    }
  }
} finally {
  await browser.close();
  server.close();
}
