// Main thread probes that run while a scenario renders.

export interface BenchMetrics {
  /** trigger -> last scheduled render task done */
  duration: number;
  frames: {
    count: number;
    fps: number;
    p50: number;
    p95: number;
    max: number;
    /** frame intervals longer than 50ms */
    janky: number;
  };
  longTasks: { count: number; max: number; totalBlockingTime: number };
  /** how late `setTimeout(0)` callbacks fired, i.e. how long other macrotasks waited */
  timers: { count: number; p50: number; p95: number; max: number };
  /** how long a small `fetch()` issued when the scenario starts takes to resolve */
  fetchLatency: number;
  /** `performance.now() - event.timeStamp` inside the click handler of the probe button */
  inputDelay: {
    count: number;
    p50: number;
    p95: number;
    max: number;
    samples: number[];
  };
  /** Event Timing durations (input -> next paint) of the probe clicks, 8ms granularity */
  interaction: { count: number; p50: number; p95: number; max: number };
  /** trigger -> first animation frame after the last render task */
  painted: number;
  /** the other work on the main thread, see `BenchLoad` */
  load: {
    /** trigger -> last task of the backlog, -1 without one */
    backlogDone: number;
    /** trigger -> last step of the job, -1 if it has no end */
    jobDone: number;
    /** steps of the job that ran before the render was done */
    jobSteps: number;
    /** longest wait between two steps of the job */
    jobMaxGap: number;
  };
  /** counters of the hybrid scheduler, see `scheduler-hybrid.ts` */
  sched?: {
    hops: number;
    yields: number;
    hopWait: number;
    yieldWait: number;
    work: number;
  };
}

/** Other work on the main thread while a scenario renders. */
export interface BenchLoad {
  /**
   * Tasks that are already queued when the render is triggered, e.g. responses
   * and timers that came in during a long task.
   */
  backlog?: { count: number; burn: number };
  /**
   * A chunked job that yields with a regular task between steps, e.g. data
   * processing or another library's scheduler. `steps: 0` runs until the
   * render is done.
   */
  job?: { steps: number; burn: number };
}

let sink = 0;

/** Deterministic CPU work, scales with CPU throttling unlike a time based loop. */
export function burn(iterations: number): void {
  let x = 1;
  for (let i = 0; i < iterations; i++) {
    x = (Math.imul(x, 1664525) + 1013904223) | 0;
  }
  sink ^= x;
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) {
    return 0;
  }
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((p / 100) * sorted.length) - 1),
  );
  return sorted[idx];
}

function summarize(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  return {
    count: sorted.length,
    p50: round(percentile(sorted, 50)),
    p95: round(percentile(sorted, 95)),
    max: round(sorted.length ? sorted[sorted.length - 1] : 0),
  };
}

const round = (n: number) => Math.round(n * 100) / 100;

export const nextFrame = () =>
  new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

export const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Let pending renders, timers and GC settle before a timed phase. */
export async function settle() {
  await nextFrame();
  await nextFrame();
  await sleep(100);
  await nextFrame();
}

export async function measure<T>(
  probe: HTMLElement,
  run: () => Promise<T>,
  load: BenchLoad = {},
): Promise<{ metrics: BenchMetrics; result: T }> {
  // frames
  const frames: number[] = [];
  let rafId = requestAnimationFrame(function onFrame() {
    frames.push(performance.now());
    rafId = requestAnimationFrame(onFrame);
  });

  // long tasks
  const longTasks: number[] = [];
  const longTaskObserver = new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) {
      longTasks.push(entry.duration);
    }
  });
  longTaskObserver.observe({ type: 'longtask', buffered: false });

  // other macrotasks
  const timerLateness: number[] = [];
  let timerId: ReturnType<typeof setTimeout>;
  let timerScheduledAt = performance.now();
  const onTimer = () => {
    const now = performance.now();
    // nested timers are clamped to 4ms
    timerLateness.push(Math.max(0, now - timerScheduledAt - 4));
    timerScheduledAt = now;
    timerId = setTimeout(onTimer, 0);
  };
  timerId = setTimeout(onTimer, 0);

  // input
  const inputDelays: number[] = [];
  let clicks = 0;
  const onClick = (event: Event) => {
    inputDelays.push(performance.now() - event.timeStamp);
    probe.textContent = `probe ${++clicks}`;
  };
  probe.addEventListener('click', onClick);
  const interactions: number[] = [];
  const eventObserver = new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) {
      if (entry.name === 'click') {
        interactions.push(entry.duration);
      }
    }
  });
  eventObserver.observe({
    type: 'event',
    durationThreshold: 16,
    buffered: false,
  } as PerformanceObserverInit);

  const schedStats = (globalThis as any).__RXA_HYBRID_STATS__;
  const schedBefore = schedStats ? { ...schedStats } : null;
  const start = performance.now();
  // data that arrives while the scenario renders
  let fetchLatency = -1;
  const fetched = fetch('favicon.ico', { cache: 'no-store' })
    .then((response) => response.arrayBuffer())
    .then(() => {
      fetchLatency = performance.now() - start;
    })
    .catch(() => undefined);

  // other work on the main thread, queued before the render is triggered
  let backlogDone = -1;
  let backlogFinished = Promise.resolve();
  if (load.backlog) {
    const { count, burn: iterations } = load.backlog;
    backlogFinished = new Promise((resolve) => {
      let ran = 0;
      for (let i = 0; i < count; i++) {
        setTimeout(() => {
          burn(iterations);
          if (++ran === count) {
            backlogDone = performance.now() - start;
            resolve();
          }
        }, 0);
      }
    });
  }
  let jobDone = -1;
  let jobSteps = 0;
  let jobMaxGap = 0;
  let jobStopped = false;
  let jobFinished = Promise.resolve();
  if (load.job) {
    const { steps, burn: iterations } = load.job;
    const channel = new MessageChannel();
    let lastStep = start;
    jobFinished = new Promise((resolve) => {
      channel.port1.onmessage = () => {
        if (jobStopped) {
          resolve();
          return;
        }
        jobMaxGap = Math.max(jobMaxGap, performance.now() - lastStep);
        burn(iterations);
        lastStep = performance.now();
        jobSteps++;
        if (steps > 0 && jobSteps >= steps) {
          jobDone = lastStep - start;
          resolve();
          return;
        }
        channel.port2.postMessage(null);
      };
    });
    channel.port2.postMessage(null);
  }

  const result = await run();
  const end = performance.now();
  const sched = schedBefore
    ? {
        hops: schedStats.hops - schedBefore.hops,
        yields: schedStats.yields - schedBefore.yields,
        hopWait: round(schedStats.hopWait - schedBefore.hopWait),
        yieldWait: round(schedStats.yieldWait - schedBefore.yieldWait),
        work: round(schedStats.work - schedBefore.work),
      }
    : undefined;
  const stepsWhileRendering = jobSteps;
  const paintedAt = nextFrame().then(() => performance.now() - start);
  if (load.job && load.job.steps === 0) {
    jobStopped = true;
  }
  await Promise.all([fetched, backlogFinished, jobFinished, paintedAt]);
  const painted = await paintedAt;

  // let the last frame and the observers catch up
  await nextFrame();
  await sleep(60);

  cancelAnimationFrame(rafId);
  clearTimeout(timerId);
  probe.removeEventListener('click', onClick);
  for (const entry of longTaskObserver.takeRecords()) {
    longTasks.push(entry.duration);
  }
  longTaskObserver.disconnect();
  for (const entry of eventObserver.takeRecords()) {
    if (entry.name === 'click') {
      interactions.push(entry.duration);
    }
  }
  eventObserver.disconnect();

  const frameTimes = frames.filter((t) => t >= start && t <= end + 34);
  const intervals: number[] = [];
  for (let i = 1; i < frameTimes.length; i++) {
    intervals.push(frameTimes[i] - frameTimes[i - 1]);
  }
  // the wait for the first frame counts as well
  if (frameTimes.length) {
    intervals.unshift(frameTimes[0] - start);
  } else {
    intervals.push(end - start);
  }
  const frameSummary = summarize(intervals);
  const duration = end - start;

  return {
    result,
    metrics: {
      duration: round(duration),
      frames: {
        count: frameTimes.length,
        fps: round((frameTimes.length / duration) * 1000),
        p50: frameSummary.p50,
        p95: frameSummary.p95,
        max: frameSummary.max,
        janky: intervals.filter((i) => i > 50).length,
      },
      longTasks: {
        count: longTasks.length,
        max: round(longTasks.length ? Math.max(...longTasks) : 0),
        totalBlockingTime: round(
          longTasks.reduce((sum, d) => sum + Math.max(0, d - 50), 0),
        ),
      },
      timers: summarize(timerLateness),
      fetchLatency: round(fetchLatency),
      inputDelay: {
        ...summarize(inputDelays),
        samples: inputDelays.map(round),
      },
      interaction: summarize(interactions),
      painted: round(painted),
      sched,
      load: {
        backlogDone: round(backlogDone),
        jobDone: round(jobDone),
        jobSteps: stepsWhileRendering,
        jobMaxGap: round(jobMaxGap),
      },
    },
  };
}
