// EXPERIMENT: the current scheduler with native scheduling as an add-on.
//
// The min heap, the timer queue, the five priorities and the expiration times
// are the ones of `scheduler.ts`. What changes is how a slice of work is handed
// to the browser. Every change is behind an option and is feature detected, so
// with no options (or without `scheduler.postTask`) this behaves like
// `scheduler.ts`.
//
// Options are read from `globalThis.__RXA_HYBRID__`:
//
// - slice:      ms of work before yielding to input
// - frame:      ms of work before a regular task hop; slices in between end
//               with `scheduler.yield()`
// - expiry:     'block' (as today), 'yield' or 'promote'
// - boost:      high priority work starts in a `user-blocking` task
// - background: idle work runs in `background` tasks

import { ɵglobal } from '@angular/core';
import {
  peek,
  pop,
  push,
  ReactSchedulerTask,
  SchedulerTaskZone,
} from './schedulerMinHeap';
import { PriorityLevel } from './schedulerPriorities';

interface HybridOptions {
  /**
   * ms of work before the scheduler yields so input can be handled.
   * Defaults to the forced frame rate (10ms at 60fps).
   */
  slice?: number;
  /**
   * ms of work before the scheduler hops to a regular task, which lets the
   * browser paint and run other queued tasks. Slices in between end with
   * `scheduler.yield()`. 0: every slice ends with a regular hop, as today.
   */
  frame?: number;
  /**
   * What happens to work that is past its timeout.
   * - block: it no longer yields (as today)
   * - yield: it keeps yielding
   * - promote: it keeps yielding, in `user-blocking` tasks
   */
  expiry?: 'block' | 'yield' | 'promote';
  /** immediate and userBlocking work starts in a `user-blocking` task */
  boost?: boolean;
  /** idle work runs in `background` tasks */
  background?: boolean;
}

const options: HybridOptions = ɵglobal.__RXA_HYBRID__ ?? {};
const expiry = options.expiry ?? 'block';
const frameInterval = options.frame ?? 0;

const nativeScheduler = ɵglobal.scheduler;
const hasPostTask = typeof nativeScheduler?.postTask === 'function';
const hasYield = typeof nativeScheduler?.yield === 'function';

const getCurrentTime = () => ɵglobal.performance.now();

// Max 31 bit integer. The max integer size in V8 for 32-bit systems.
const maxSigned31BitInt = 1073741823;

const IMMEDIATE_PRIORITY_TIMEOUT = -1;
const USER_BLOCKING_PRIORITY_TIMEOUT = 250;
const NORMAL_PRIORITY_TIMEOUT = 5000;
const LOW_PRIORITY_TIMEOUT = 10000;
const IDLE_PRIORITY_TIMEOUT = maxSigned31BitInt;

const taskQueue = [];
const timerQueue = [];

let taskIdCounter = 1;

let currentTask: ReactSchedulerTask = null;

let isPerformingWork = false;
let isHostCallbackScheduled = false;
let isHostTimeoutScheduled = false;

const setTimeout = ɵglobal.setTimeout;
const clearTimeout = ɵglobal.clearTimeout;
const setImmediate = ɵglobal.setImmediate; // Node.js + jsdom
const messageChannel = ɵglobal.MessageChannel;

const defaultZone = {
  run: (fn) => fn(),
};

function advanceTimers(currentTime: number) {
  let timer = peek(timerQueue);
  while (timer !== null) {
    if (timer.callback === null) {
      pop(timerQueue);
    } else if (timer.startTime <= currentTime) {
      pop(timerQueue);
      timer.sortIndex = timer.expirationTime;
      push(taskQueue, timer);
    } else {
      return;
    }
    timer = peek(timerQueue);
  }
}

function handleTimeout(currentTime: number) {
  isHostTimeoutScheduled = false;
  advanceTimers(currentTime);

  if (!isHostCallbackScheduled) {
    if (peek(taskQueue) !== null) {
      isHostCallbackScheduled = true;
      requestHostCallback(flushWork);
    } else {
      const firstTimer = peek(timerQueue);
      if (firstTimer !== null) {
        requestHostTimeout(handleTimeout, firstTimer.startTime - currentTime);
      }
    }
  }
}

function flushWork(initialTime: number) {
  isHostCallbackScheduled = false;
  if (isHostTimeoutScheduled) {
    isHostTimeoutScheduled = false;
    cancelHostTimeout();
  }

  isPerformingWork = true;
  try {
    return workLoop(initialTime);
  } finally {
    currentTask = null;
    isPerformingWork = false;
  }
}

/** Whether the slice may end in front of this task. */
function mayYieldBefore(task: ReactSchedulerTask, currentTime: number) {
  if (expiry === 'block') {
    // overdue work runs to completion
    return task.expirationTime > currentTime;
  }
  // only immediate work never yields
  return task.priorityLevel !== PriorityLevel.ImmediatePriority;
}

function workLoop(initialTime: number, _currentTask?: ReactSchedulerTask) {
  let currentTime = initialTime;
  if (_currentTask) {
    currentTask = _currentTask;
  } else {
    advanceTimers(currentTime);
    currentTask = peek(taskQueue);
  }
  let zoneChanged = false;
  const hitDeadline = () =>
    currentTask &&
    mayYieldBefore(currentTask, currentTime) &&
    shouldYieldToHost();

  if (!hitDeadline()) {
    const ngZone = currentTask.ngZone || defaultZone;
    ngZone.run(() => {
      while (currentTask !== null && !zoneChanged) {
        if (hitDeadline()) {
          break;
        }
        const callback = currentTask.callback;
        if (typeof callback === 'function') {
          currentTask.callback = null;
          const didUserCallbackTimeout =
            currentTask.expirationTime <= currentTime;
          const continuationCallback = callback(didUserCallbackTimeout);
          currentTime = getCurrentTime();
          if (typeof continuationCallback === 'function') {
            currentTask.callback = continuationCallback;
          } else {
            if (currentTask === peek(taskQueue)) {
              pop(taskQueue);
            }
          }
          advanceTimers(currentTime);
        } else {
          pop(taskQueue);
        }
        currentTask = peek(taskQueue);
        zoneChanged =
          currentTask?.ngZone != null && currentTask.ngZone !== ngZone;
      }
    });
  }
  // leaving `NgZone` can add tasks to the queue, see `scheduler.ts`
  currentTask = currentTask ?? peek(taskQueue);
  currentTime = getCurrentTime();
  if (zoneChanged || (currentTask && !hitDeadline())) {
    return workLoop(currentTime, currentTask);
  }
  if (currentTask !== null) {
    return true;
  } else {
    const firstTimer = peek(timerQueue);
    if (firstTimer !== null) {
      requestHostTimeout(handleTimeout, firstTimer.startTime - currentTime);
    }
    return false;
  }
}

interface ScheduleCallbackOptions {
  delay?: number;
  ngZone?: SchedulerTaskZone;
}

export function scheduleCallback(
  priorityLevel: PriorityLevel,
  callback: VoidFunction,
  scheduleOptions?: ScheduleCallbackOptions,
): ReactSchedulerTask {
  const currentTime = getCurrentTime();

  let startTime = currentTime;
  const delay = scheduleOptions?.delay;
  if (typeof delay === 'number' && delay > 0) {
    startTime = currentTime + delay;
  }

  let timeout: number;
  switch (priorityLevel) {
    case PriorityLevel.ImmediatePriority:
      timeout = IMMEDIATE_PRIORITY_TIMEOUT;
      break;
    case PriorityLevel.UserBlockingPriority:
      timeout = USER_BLOCKING_PRIORITY_TIMEOUT;
      break;
    case PriorityLevel.IdlePriority:
      timeout = IDLE_PRIORITY_TIMEOUT;
      break;
    case PriorityLevel.LowPriority:
      timeout = LOW_PRIORITY_TIMEOUT;
      break;
    case PriorityLevel.NormalPriority:
    default:
      timeout = NORMAL_PRIORITY_TIMEOUT;
      break;
  }

  const expirationTime = startTime + timeout;

  const newTask: ReactSchedulerTask = {
    id: taskIdCounter++,
    callback,
    priorityLevel,
    startTime,
    expirationTime,
    sortIndex: -1,
    ngZone: scheduleOptions?.ngZone || null,
  };

  if (startTime > currentTime) {
    newTask.sortIndex = startTime;
    push(timerQueue, newTask);
    if (peek(taskQueue) === null && newTask === peek(timerQueue)) {
      if (isHostTimeoutScheduled) {
        cancelHostTimeout();
      } else {
        isHostTimeoutScheduled = true;
      }
      requestHostTimeout(handleTimeout, startTime - currentTime);
    }
  } else {
    newTask.sortIndex = expirationTime;
    push(taskQueue, newTask);
    if (!isHostCallbackScheduled && !isPerformingWork) {
      isHostCallbackScheduled = true;
      requestHostCallback(flushWork);
    }
  }

  return newTask;
}

export function cancelCallback(task: ReactSchedulerTask) {
  task.callback = null;
}

let yieldInterval = 16;
let sliceStartTime = -1;

function sliceInterval() {
  return options.slice ?? yieldInterval;
}

function shouldYieldToHost() {
  return getCurrentTime() - sliceStartTime >= sliceInterval();
}

export function forceFrameRate(fps: number) {
  if (fps < 0 || fps > 125) {
    return;
  }
  yieldInterval = fps > 0 ? Math.floor(1000 / fps) : 5;
  // be aware of browser housekeeping work (~6ms per frame)
  yieldInterval = Math.max(5, yieldInterval - 6);
}

// --- handing slices to the browser ------------------------------------------

/** The browser priority a hop is posted with. Higher wins. */
const enum HopRank {
  None = 0,
  Background = 1,
  Regular = 2,
  UserBlocking = 3,
}

let isLoopRunning = false;
let scheduledHostCallback: (initialTime: number) => boolean = null;
let taskTimeoutID = -1;

// Invalidates a hop that was replaced by one of a higher rank.
let hopToken = 0;
// Rank of the hop or yield the loop is waiting on, `None` while it works.
let pendingRank = HopRank.None;
// Rank of the hop the current slices belong to.
let currentRank = HopRank.Regular;
// When the last hop started, i.e. when the browser last had the chance to
// paint and to run other tasks.
let frameStartTime = -1;

/** Where the time between the first and the last slice went, for the bench. */
const stats = {
  /** regular, `user-blocking` and `background` hops */
  hops: 0,
  yields: 0,
  /** ms spent waiting for a hop to start */
  hopWait: 0,
  /** ms spent waiting for `scheduler.yield()` to resume */
  yieldWait: 0,
  /** ms spent inside slices */
  work: 0,
};
ɵglobal.__RXA_HYBRID_STATS__ = stats;
let waitStartTime = -1;
let waitIsYield = false;

function reportError(error: unknown) {
  // Errors thrown inside `postTask` or after `yield` reject a promise.
  // Re-throw them in a regular task so they surface as uncaught errors.
  setTimeout(() => {
    throw error;
  });
}

/**
 * @param fresh work was scheduled while the loop was idle or waiting, as
 * opposed to the loop asking for its next slice
 */
function rankOfNextHop(fresh: boolean): HopRank {
  if (!hasPostTask) {
    return HopRank.Regular;
  }
  const head = peek(taskQueue);
  if (head === null) {
    return HopRank.Regular;
  }
  const level = head.priorityLevel;
  if (
    expiry === 'promote' &&
    level !== PriorityLevel.ImmediatePriority &&
    head.expirationTime <= getCurrentTime()
  ) {
    // Overdue: jump the browser's queue instead of blocking it.
    return HopRank.UserBlocking;
  }
  if (
    options.boost &&
    fresh &&
    (level === PriorityLevel.ImmediatePriority ||
      level === PriorityLevel.UserBlockingPriority)
  ) {
    // Only the first slice. `user-blocking` outranks rendering, staying on it
    // would starve painting.
    return HopRank.UserBlocking;
  }
  if (options.background && level === PriorityLevel.IdlePriority) {
    return HopRank.Background;
  }
  return HopRank.Regular;
}

function runHop(token: number, rank: HopRank) {
  if (token !== hopToken) {
    // replaced by a hop of a higher rank
    return;
  }
  currentRank = rank;
  frameStartTime = getCurrentTime();
  performWorkUntilDeadline();
}

let postRegularHop: (token: number) => void;
if (typeof setImmediate === 'function') {
  postRegularHop = (token) => {
    setImmediate(() => runHop(token, HopRank.Regular));
  };
} else if (typeof messageChannel !== 'undefined') {
  const channel: MessageChannel = new messageChannel();
  const port = channel.port2;
  channel.port1.onmessage = (event) => runHop(event.data, HopRank.Regular);
  postRegularHop = (token) => {
    port.postMessage(token);
  };
} else {
  postRegularHop = (token) => {
    setTimeout(() => runHop(token, HopRank.Regular), 0);
  };
}

function scheduleHop(rank: HopRank) {
  const token = ++hopToken;
  pendingRank = rank;
  waitStartTime = getCurrentTime();
  waitIsYield = false;
  if (rank === HopRank.Regular) {
    postRegularHop(token);
    return;
  }
  nativeScheduler
    .postTask(() => runHop(token, rank), {
      priority: rank === HopRank.UserBlocking ? 'user-blocking' : 'background',
    })
    .catch(reportError);
}

function scheduleYield() {
  const token = ++hopToken;
  pendingRank = currentRank;
  waitStartTime = getCurrentTime();
  waitIsYield = true;
  // Resumes in front of other tasks of the hop's priority. Input is still
  // handled first.
  nativeScheduler
    .yield()
    .then(() => {
      if (token === hopToken) {
        performWorkUntilDeadline();
      }
    })
    .catch(reportError);
}

function scheduleNextSlice() {
  const rank = rankOfNextHop(false);
  if (
    hasYield &&
    rank === currentRank &&
    // another slice still fits in before the browser is due a regular hop
    getCurrentTime() - frameStartTime + sliceInterval() <= frameInterval
  ) {
    scheduleYield();
  } else {
    scheduleHop(rank);
  }
}

function performWorkUntilDeadline() {
  pendingRank = HopRank.None;
  if (scheduledHostCallback !== null) {
    const currentTime = getCurrentTime();
    sliceStartTime = currentTime;
    if (waitIsYield) {
      stats.yields++;
      stats.yieldWait += currentTime - waitStartTime;
    } else {
      stats.hops++;
      stats.hopWait += currentTime - waitStartTime;
    }
    // If a task throws, `hasMoreWork` stays true and the loop continues.
    let hasMoreWork = true;
    try {
      hasMoreWork = scheduledHostCallback(currentTime);
    } finally {
      stats.work += getCurrentTime() - currentTime;
      if (hasMoreWork) {
        scheduleNextSlice();
      } else {
        isLoopRunning = false;
        scheduledHostCallback = null;
      }
    }
  } else {
    isLoopRunning = false;
  }
}

function requestHostCallback(callback: (initialTime: number) => boolean) {
  scheduledHostCallback = callback;
  const rank = rankOfNextHop(true);
  if (!isLoopRunning) {
    isLoopRunning = true;
    scheduleHop(rank);
  } else if (pendingRank !== HopRank.None && rank > pendingRank) {
    // The loop waits on a hop the browser may hold back for a long time, e.g.
    // a `background` task. Do not make more important work wait for it.
    scheduleHop(rank);
  }
}

function requestHostTimeout(callback: (time: number) => void, ms: number) {
  taskTimeoutID = setTimeout(() => {
    callback(getCurrentTime());
  }, ms);
}

function cancelHostTimeout() {
  clearTimeout(taskTimeoutID);
  taskTimeoutID = -1;
}
