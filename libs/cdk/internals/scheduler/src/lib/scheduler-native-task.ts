// EXPERIMENT: the "delete the scheduler" variant.
//
// Every unit of work becomes one native task posted with
// `scheduler.postTask()`. There is no queue, no work loop and no time slicing
// in userland: ordering, yielding to input and yielding to rendering are all
// left to the browser.

import { ɵglobal } from '@angular/core';
import { SchedulerTaskZone } from './schedulerMinHeap';
import { PriorityLevel } from './schedulerPriorities';

type NativePriority = 'user-blocking' | 'user-visible' | 'background';

export interface NativeTask {
  callback: VoidFunction | null;
  ngZone: SchedulerTaskZone | null;
}

interface ScheduleCallbackOptions {
  delay?: number;
  ngZone?: SchedulerTaskZone;
}

const scheduler = ɵglobal.scheduler;

// The native API knows three priorities, the render strategies know five.
function toNativePriority(priorityLevel: PriorityLevel): NativePriority {
  switch (priorityLevel) {
    case PriorityLevel.ImmediatePriority:
    case PriorityLevel.UserBlockingPriority:
      return 'user-blocking';
    case PriorityLevel.IdlePriority:
      return 'background';
    case PriorityLevel.LowPriority:
    case PriorityLevel.NormalPriority:
    default:
      return 'user-visible';
  }
}

function reportError(error: unknown) {
  // Errors thrown inside `postTask` reject its promise. Re-throw them in a
  // regular task so they surface as uncaught errors, not unhandled rejections.
  ɵglobal.setTimeout(() => {
    throw error;
  });
}

function runTask(task: NativeTask) {
  const callback = task.callback;
  if (callback === null) {
    // cancelled
    return;
  }
  task.callback = null;
  if (task.ngZone) {
    task.ngZone.run(callback);
  } else {
    callback();
  }
}

export function scheduleCallback(
  priorityLevel: PriorityLevel,
  callback: VoidFunction,
  options?: ScheduleCallbackOptions,
): NativeTask {
  const task: NativeTask = { callback, ngZone: options?.ngZone || null };
  const delay = options?.delay;
  scheduler
    .postTask(
      () => runTask(task),
      typeof delay === 'number' && delay > 0
        ? { priority: toNativePriority(priorityLevel), delay }
        : { priority: toNativePriority(priorityLevel) },
    )
    .catch(reportError);
  return task;
}

export function cancelCallback(task: NativeTask) {
  // Flagging is cheaper than one AbortController per task. The native task
  // still runs, as a no-op.
  task.callback = null;
}

export function forceFrameRate(_fps: number) {
  // There is no slice to size: every task is its own slice.
}
