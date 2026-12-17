// EXPERIMENT: native priorities, userland batching.
//
// Work is kept in plain FIFO queues, one lane per native priority. Each lane
// is drained by a single `scheduler.postTask()` task that runs work until the
// slice is used up and then hands control back with `scheduler.yield()`.
//
// Compared to the React based scheduler this drops the min heap, the timer
// queue, the expiration times and the MessageChannel pump. The browser decides
// how the lanes interleave with each other, with input and with rendering.

import { ɵglobal } from '@angular/core';
import { SchedulerTaskZone } from './schedulerMinHeap';
import { PriorityLevel } from './schedulerPriorities';

type NativePriority = 'user-blocking' | 'user-visible' | 'background';

export interface NativeTask {
  callback: VoidFunction | null;
  priorityLevel: PriorityLevel;
  ngZone: SchedulerTaskZone | null;
  timeoutId: number;
}

interface ScheduleCallbackOptions {
  delay?: number;
  ngZone?: SchedulerTaskZone;
}

/** FIFO queue that does not pay for `Array.prototype.shift`. */
class TaskQueue {
  private tasks: NativeTask[] = [];
  private head = 0;

  push(task: NativeTask) {
    this.tasks.push(task);
  }

  peek(): NativeTask | null {
    return this.head < this.tasks.length ? this.tasks[this.head] : null;
  }

  shift() {
    this.tasks[this.head++] = undefined;
    if (this.head === this.tasks.length) {
      this.tasks = [];
      this.head = 0;
    }
  }
}

interface Lane {
  priority: NativePriority;
  // drained in order: a later queue only runs when the earlier ones are empty
  queues: TaskQueue[];
  running: boolean;
}

const scheduler = ɵglobal.scheduler;
const setTimeout = ɵglobal.setTimeout;
const clearTimeout = ɵglobal.clearTimeout;
const getCurrentTime = () => ɵglobal.performance.now();

const defaultZone: SchedulerTaskZone = { run: (fn) => fn() };

const immediateQueue = new TaskQueue();
const userBlockingQueue = new TaskQueue();
const normalQueue = new TaskQueue();
const lowQueue = new TaskQueue();
const idleQueue = new TaskQueue();

// Five strategy priorities on three native ones.
const userBlockingLane: Lane = {
  priority: 'user-blocking',
  queues: [immediateQueue, userBlockingQueue],
  running: false,
};
const userVisibleLane: Lane = {
  priority: 'user-visible',
  queues: [normalQueue, lowQueue],
  running: false,
};
const backgroundLane: Lane = {
  priority: 'background',
  queues: [idleQueue],
  running: false,
};

function queueOf(priorityLevel: PriorityLevel): TaskQueue {
  switch (priorityLevel) {
    case PriorityLevel.ImmediatePriority:
      return immediateQueue;
    case PriorityLevel.UserBlockingPriority:
      return userBlockingQueue;
    case PriorityLevel.LowPriority:
      return lowQueue;
    case PriorityLevel.IdlePriority:
      return idleQueue;
    case PriorityLevel.NormalPriority:
    default:
      return normalQueue;
  }
}

function laneOf(priorityLevel: PriorityLevel): Lane {
  switch (priorityLevel) {
    case PriorityLevel.ImmediatePriority:
    case PriorityLevel.UserBlockingPriority:
      return userBlockingLane;
    case PriorityLevel.IdlePriority:
      return backgroundLane;
    case PriorityLevel.LowPriority:
    case PriorityLevel.NormalPriority:
    default:
      return userVisibleLane;
  }
}

let yieldInterval = 5;

function reportError(error: unknown) {
  // Re-throw in a regular task so it surfaces as an uncaught error and not as
  // an unhandled rejection of the `postTask`/`yield` promise.
  setTimeout(() => {
    throw error;
  });
}

function peekQueue(lane: Lane): TaskQueue | null {
  const queues = lane.queues;
  for (let i = 0; i < queues.length; i++) {
    if (queues[i].peek() !== null) {
      return queues[i];
    }
  }
  return null;
}

function startLane(lane: Lane) {
  lane.running = true;
  scheduler
    .postTask(() => drain(lane), { priority: lane.priority })
    .catch(reportError);
}

// 'native-repost' ends a slice by posting a fresh task instead of yielding.
// The lane then queues up behind other tasks of its priority, the way the
// MessageChannel pump does.
const continueWithYield =
  typeof scheduler?.yield === 'function' &&
  ɵglobal.__RXA_SCHEDULER__ !== 'native-repost';

function continueLane(lane: Lane) {
  if (continueWithYield) {
    // Inherits the priority of the lane's `postTask` and is put in front of
    // other tasks of that priority.
    scheduler
      .yield()
      .then(() => drain(lane))
      .catch(reportError);
  } else {
    startLane(lane);
  }
}

function drain(lane: Lane) {
  const deadline = getCurrentTime() + yieldInterval;
  let hasMoreWork = true;
  try {
    let queue = peekQueue(lane);
    let outOfTime = false;
    while (queue !== null && !outOfTime) {
      const zone = queue.peek().ngZone || defaultZone;
      // Run consecutive tasks of the same zone inside one `zone.run`, so that
      // a zone-full app gets one change detection per slice, not one per task.
      zone.run(() => {
        do {
          const task = queue.peek();
          queue.shift();
          const callback = task.callback;
          if (callback !== null) {
            task.callback = null;
            callback();
          }
          queue = peekQueue(lane);
          // Immediate work never yields, as before.
          outOfTime =
            queue !== null &&
            queue !== immediateQueue &&
            getCurrentTime() >= deadline;
        } while (
          queue !== null &&
          !outOfTime &&
          (queue.peek().ngZone || defaultZone) === zone
        );
      });
      // leaving the zone can schedule new work, look again
      queue = peekQueue(lane);
    }
    hasMoreWork = queue !== null;
  } finally {
    // also reached when a task throws: keep the lane alive
    if (hasMoreWork && peekQueue(lane) !== null) {
      continueLane(lane);
    } else {
      lane.running = false;
    }
  }
}

function enqueue(task: NativeTask) {
  queueOf(task.priorityLevel).push(task);
  const lane = laneOf(task.priorityLevel);
  if (!lane.running) {
    startLane(lane);
  }
}

export function scheduleCallback(
  priorityLevel: PriorityLevel,
  callback: VoidFunction,
  options?: ScheduleCallbackOptions,
): NativeTask {
  const task: NativeTask = {
    callback,
    priorityLevel,
    ngZone: options?.ngZone || null,
    timeoutId: -1,
  };
  const delay = options?.delay;
  if (typeof delay === 'number' && delay > 0) {
    task.timeoutId = setTimeout(() => {
      task.timeoutId = -1;
      enqueue(task);
    }, delay);
  } else {
    enqueue(task);
  }
  return task;
}

export function cancelCallback(task: NativeTask) {
  task.callback = null;
  if (task.timeoutId !== -1) {
    clearTimeout(task.timeoutId);
    task.timeoutId = -1;
  }
}

export function forceFrameRate(fps: number) {
  if (fps < 0 || fps > 125) {
    return;
  }
  yieldInterval = fps > 0 ? Math.floor(1000 / fps) : 5;
  // same ~6ms of browser housekeeping per frame the current scheduler leaves
  yieldInterval = Math.max(5, yieldInterval - 6);
}
