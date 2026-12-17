// EXPERIMENT: pick the scheduler implementation at runtime so one build can be
// benchmarked against all of them. Set `globalThis.__RXA_SCHEDULER__` before
// the bundle evaluates:
//
// - 'legacy' (default): the React based scheduler pumped by a MessageChannel
// - 'native-task': one `scheduler.postTask()` per unit of work
// - 'native-yield': native priority lanes, sliced with `scheduler.yield()`
// - 'native-repost': the same lanes, sliced by posting a new task
// - 'hybrid': the React based scheduler with native add-ons, configured with
//   `globalThis.__RXA_HYBRID__`

import { ɵglobal } from '@angular/core';
import * as legacy from './lib/scheduler';
import * as hybrid from './lib/scheduler-hybrid';
import * as nativeTask from './lib/scheduler-native-task';
import * as nativeYield from './lib/scheduler-native-yield';
import { PriorityLevel } from './lib/schedulerPriorities';

export * from './lib/schedulerPriorities';

interface SchedulerImplementation {
  scheduleCallback(
    priorityLevel: PriorityLevel,
    callback: VoidFunction,
    options?: { delay?: number; ngZone?: { run<T>(fn: () => T): T } },
  ): unknown;
  cancelCallback(task: unknown): void;
  forceFrameRate(fps: number): void;
}

const hasNativeScheduler =
  typeof ɵglobal.scheduler === 'object' &&
  typeof ɵglobal.scheduler?.postTask === 'function';

function pickImplementation(): SchedulerImplementation {
  const requested = ɵglobal.__RXA_SCHEDULER__;
  if (requested === 'hybrid') {
    // feature detects on its own
    return hybrid;
  }
  if (hasNativeScheduler && requested === 'native-task') {
    return nativeTask;
  }
  if (
    hasNativeScheduler &&
    (requested === 'native-yield' || requested === 'native-repost')
  ) {
    return nativeYield;
  }
  return legacy;
}

const implementation = pickImplementation();

export const activeScheduler:
  | 'legacy'
  | 'native-task'
  | 'native-yield'
  | 'native-repost'
  | 'hybrid' =
  implementation === nativeTask
    ? 'native-task'
    : implementation === hybrid
      ? 'hybrid'
      : implementation === nativeYield
        ? ɵglobal.__RXA_SCHEDULER__
        : 'legacy';

export const scheduleCallback = implementation.scheduleCallback;
export const cancelCallback = implementation.cancelCallback;
export const forceFrameRate = implementation.forceFrameRate;
