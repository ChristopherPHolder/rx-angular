import {
  ChangeDetectionStrategy,
  ChangeDetectorRef,
  Component,
  ElementRef,
  inject,
  OnDestroy,
  viewChild,
} from '@angular/core';
import { activeScheduler } from '@rx-angular/cdk/internals/scheduler';
import { RxFor } from '@rx-angular/template/for';
import { RxLet } from '@rx-angular/template/let';
import { BehaviorSubject, firstValueFrom, Subject } from 'rxjs';
import {
  BenchLoad,
  BenchMetrics,
  burn,
  measure,
  settle,
} from './bench-metrics';

interface Row {
  id: number;
  label: string;
  value: number;
  burn: number;
}

interface Cell {
  id: number;
  strategy: string;
  burn: number;
  rendered: { next: () => void };
}

interface StrategyTiming {
  first: number;
  last: number;
  count: number;
}

/**
 * Drives the concurrent strategies through `rxFor` and `rxLet` so the scheduler
 * implementations can be compared. Meant to be automated: see `window.__bench`.
 */
@Component({
  selector: 'rxa-scheduler-bench',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [RxFor, RxLet],
  template: `
    <button #probe class="probe" type="button">probe 0</button>
    <h2>Scheduler bench</h2>
    <p>
      scheduler: <strong class="active-scheduler">{{ scheduler }}</strong>
    </p>

    <div class="list">
      <div
        class="row"
        *rxFor="
          let item of rows$;
          trackBy: trackById;
          strategy: listStrategy$;
          renderCallback: listRendered$
        "
      >
        <span class="c">{{ item.id }}</span>
        <span class="c">{{ item.label }}</span>
        <span class="c" [class.even]="item.value % 2 === 0">{{
          item.value
        }}</span>
        <span class="c">{{ item.value * 2 }}</span>
        <span class="c">{{ work(item.burn) }}</span>
      </div>
    </div>

    <div class="cells">
      @for (cell of cells; track cell.id) {
        <div
          class="cell"
          *rxLet="
            tick$;
            let tick;
            strategy: cell.strategy;
            renderCallback: cell.rendered
          "
          [attr.data-strategy]="cell.strategy"
        >
          {{ tick }}{{ work(cell.burn) }}
        </div>
      }
    </div>
  `,
  styles: `
    :host {
      display: block;
      padding: 16px;
    }
    .probe {
      width: 120px;
      height: 40px;
    }
    .list {
      height: 400px;
      overflow: auto;
      border: 1px solid #8884;
    }
    .row {
      display: flex;
      gap: 8px;
      height: 20px;
    }
    .c {
      width: 120px;
    }
    .even {
      font-weight: bold;
    }
    .cells {
      display: flex;
      flex-wrap: wrap;
      max-height: 300px;
      overflow: auto;
    }
    .cell {
      width: 24px;
      height: 14px;
      font-size: 10px;
    }
    .cell[data-strategy='immediate'] {
      background: #e5393544;
    }
    .cell[data-strategy='userBlocking'] {
      background: #fb8c0044;
    }
    .cell[data-strategy='normal'] {
      background: #43a04744;
    }
    .cell[data-strategy='low'] {
      background: #1e88e544;
    }
    .cell[data-strategy='idle'] {
      background: #8e24aa44;
    }
  `,
})
export class SchedulerBenchComponent implements OnDestroy {
  private readonly cdRef = inject(ChangeDetectorRef);
  private readonly probe = viewChild.required<ElementRef<HTMLElement>>('probe');

  readonly scheduler = activeScheduler;

  readonly rows$ = new BehaviorSubject<Row[]>([]);
  readonly listStrategy$ = new BehaviorSubject<string>('normal');
  readonly listRendered$ = new Subject<unknown>();

  cells: Cell[] = [];
  readonly tick$ = new BehaviorSubject<number>(0);

  private nextRowId = 0;

  constructor() {
    (window as any).__bench = {
      scheduler: activeScheduler,
      calibrate: () => this.calibrate(),
      mountList: (o: {
        count: number;
        burn: number;
        strategy: string;
        load?: BenchLoad;
        trigger?: 'click';
      }) => this.mountList(o),
      updateList: () => this.updateList(),
      clearList: () => this.clearList(),
      mountCells: (o: { count: number; burn: number; strategies: string[] }) =>
        this.mountCells(o),
      tickCells: () => this.tickCells(),
      clearCells: () => this.clearCells(),
    };
  }

  ngOnDestroy() {
    delete (window as any).__bench;
  }

  trackById = (_: number, row: Row) => row.id;

  work(iterations: number): string {
    if (iterations > 0) {
      burn(iterations);
    }
    return '';
  }

  /** `burn` iterations per millisecond on this machine at the current CPU rate. */
  calibrate(): number {
    burn(5_000_000);
    const iterations = 50_000_000;
    const start = performance.now();
    burn(iterations);
    return Math.round(iterations / (performance.now() - start));
  }

  /** N rows are inserted, one scheduled task per row. */
  async mountList(o: {
    count: number;
    burn: number;
    strategy: string;
    load?: BenchLoad;
    /** render from inside the click handler of the probe button */
    trigger?: 'click';
  }): Promise<BenchMetrics> {
    this.listStrategy$.next(o.strategy);
    await settle();
    const rows = this.createRows(o.count, o.burn);
    if (o.trigger === 'click') {
      const probe = this.probe().nativeElement;
      probe.dataset['armed'] = 'true';
      // resumes in a microtask, still inside the task of the click
      await new Promise((resolve) =>
        probe.addEventListener('click', resolve, { once: true }),
      );
      delete probe.dataset['armed'];
    }
    const { metrics } = await measure(
      this.probe().nativeElement,
      () => {
        const rendered = firstValueFrom(this.listRendered$);
        this.rows$.next(rows);
        return rendered;
      },
      o.load,
    );
    return metrics;
  }

  /** Every rendered row gets a new value, one scheduled task per row. */
  async updateList(): Promise<BenchMetrics> {
    await settle();
    const rows = this.rows$
      .getValue()
      .map((row) => ({ ...row, value: row.value + 1 }));
    const { metrics } = await measure(this.probe().nativeElement, () => {
      const rendered = firstValueFrom(this.listRendered$);
      this.rows$.next(rows);
      return rendered;
    });
    return metrics;
  }

  async clearList(): Promise<void> {
    if (this.rows$.getValue().length === 0) {
      return;
    }
    const rendered = firstValueFrom(this.listRendered$);
    this.rows$.next([]);
    await rendered;
    await settle();
  }

  /**
   * N independent `rxLet` are created, spread round robin over the given
   * strategies. Not timed: creating the directives is synchronous Angular work.
   */
  async mountCells(o: {
    count: number;
    burn: number;
    strategies: string[];
  }): Promise<void> {
    const pending = this.trackCells();
    this.cells = Array.from({ length: o.count }, (_, id) => {
      const strategy = o.strategies[id % o.strategies.length];
      return {
        id,
        strategy,
        // the initial render does no synthetic work
        burn: 0,
        rendered: { next: () => this.cellRendered(strategy) },
      };
    });
    this.cdRef.detectChanges();
    await pending;
    for (const cell of this.cells) {
      cell.burn = o.burn;
    }
    await settle();
  }

  /** One emission re-renders every cell, one scheduled task per cell. */
  async tickCells(): Promise<
    BenchMetrics & { strategies: Record<string, StrategyTiming> }
  > {
    await settle();
    let start = 0;
    const { metrics, result } = await measure(
      this.probe().nativeElement,
      () => {
        const pending = this.trackCells();
        start = performance.now();
        this.tick$.next(this.tick$.getValue() + 1);
        return pending;
      },
    );
    const strategies: Record<string, StrategyTiming> = {};
    for (const [name, timing] of Object.entries(result)) {
      strategies[name] = {
        count: timing.count,
        first: Math.round((timing.first - start) * 100) / 100,
        last: Math.round((timing.last - start) * 100) / 100,
      };
    }
    return { ...metrics, strategies };
  }

  async clearCells(): Promise<void> {
    this.cells = [];
    this.cdRef.detectChanges();
    await settle();
  }

  private cellTimings: Record<string, StrategyTiming> = {};
  private cellsPending = 0;
  private cellsDone: (timings: Record<string, StrategyTiming>) => void = null;

  /** Resolves once every cell reported a render. Call before triggering it. */
  private trackCells(): Promise<Record<string, StrategyTiming>> {
    return new Promise((resolve) => {
      this.cellTimings = {};
      // `this.cells` is replaced right after, so count lazily
      this.cellsPending = -1;
      this.cellsDone = resolve;
    });
  }

  private cellRendered(strategy: string) {
    if (this.cellsDone === null) {
      return;
    }
    if (this.cellsPending === -1) {
      this.cellsPending = this.cells.length;
    }
    const now = performance.now();
    const timing = (this.cellTimings[strategy] ??= {
      first: now,
      last: now,
      count: 0,
    });
    timing.last = now;
    timing.count++;
    if (--this.cellsPending === 0) {
      const done = this.cellsDone;
      this.cellsDone = null;
      done(this.cellTimings);
    }
  }

  private createRows(count: number, burnIterations: number): Row[] {
    return Array.from({ length: count }, () => {
      const id = this.nextRowId++;
      return { id, label: `row ${id}`, value: id, burn: burnIterations };
    });
  }
}
