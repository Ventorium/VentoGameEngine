/**
 * 任务调度器。
 *
 * 目标（`docs/architecture/00-overview.md` §6）：避免所有系统每帧 60 次全量执行。
 *
 * 提供：
 * - 两个阶段：`fixed`（固定逻辑步进）与 `frame`（可变渲染步进）。
 * - 优先级：数值小的先执行；同优先级按注册顺序。
 * - 取消：任务可在运行中取消自己或他人。
 * - 帧预算：`frame` 阶段超出预算时，可推迟（deferrable）任务留到下一帧。
 *
 * 不提供（由上层负责）：跨帧的定时器、协程、异步任务链。
 */

export type SchedulerPhase = 'fixed' | 'frame';

export interface TaskContext {
  readonly phase: SchedulerPhase;
  /** 帧序号（每次 `frame` 阶段 +1）。 */
  readonly frame: number;
  /** 固定步进序号（每次 `fixed` 阶段 +1）。 */
  readonly fixedStep: number;
  /** 本阶段步长（毫秒）。`fixed` 阶段恒为固定步长。 */
  readonly dtMs: number;
  /** 引擎时间（毫秒）。 */
  readonly timeMs: number;
}

export type ScheduledTask = (ctx: TaskContext) => void;

export interface TaskOptions {
  readonly name?: string;
  /** 默认 `frame`。 */
  readonly phase?: SchedulerPhase;
  /** 数值小的先执行，默认 0。 */
  readonly priority?: number;
  /**
   * 帧预算耗尽时是否可推迟到下一帧。默认 `false`（必须执行）。
   * 仅对 `frame` 阶段生效。
   */
  readonly deferrable?: boolean;
}

export interface TaskHandle {
  readonly id: number;
  readonly name: string;
  readonly phase: SchedulerPhase;
  cancel(): void;
}

export interface SchedulerOptions {
  /** 时间来源，用于帧预算统计。默认 `Date.now`。 */
  readonly now?: () => number;
  /**
   * `frame` 阶段的时间预算（毫秒）。`undefined` 表示不设预算。
   * 预算只影响 `deferrable` 任务，不影响必须执行的任务。
   */
  readonly frameBudgetMs?: number;
}

export interface PhaseReport {
  readonly executed: number;
  /** 本次被推迟的任务名。 */
  readonly deferred: readonly string[];
  readonly elapsedMs: number;
  readonly budgetExceeded: boolean;
}

interface InternalTask {
  readonly id: number;
  readonly name: string;
  readonly phase: SchedulerPhase;
  readonly priority: number;
  readonly seq: number;
  readonly deferrable: boolean;
  readonly run: ScheduledTask;
  cancelled: boolean;
}

export class Scheduler {
  private readonly tasks: InternalTask[] = [];
  private readonly now: () => number;
  private readonly frameBudgetMs: number | undefined;

  private nextId = 1;
  private nextSeq = 1;
  private orderDirty = false;
  private frame = 0;
  private fixedStep = 0;

  constructor(options: SchedulerOptions = {}) {
    this.now = options.now ?? Date.now;
    this.frameBudgetMs = options.frameBudgetMs;
  }

  get size(): number {
    return this.tasks.length;
  }

  /** 已完成的帧数。 */
  get frameCount(): number {
    return this.frame;
  }

  /** 已完成的固定步进次数。 */
  get fixedStepCount(): number {
    return this.fixedStep;
  }

  add(task: ScheduledTask, options: TaskOptions = {}): TaskHandle {
    const internal: InternalTask = {
      id: this.nextId,
      name: options.name ?? `task-${this.nextId}`,
      phase: options.phase ?? 'frame',
      priority: options.priority ?? 0,
      seq: this.nextSeq,
      deferrable: options.deferrable ?? false,
      run: task,
      cancelled: false,
    };
    this.nextId += 1;
    this.nextSeq += 1;
    this.tasks.push(internal);
    this.orderDirty = true;

    return {
      id: internal.id,
      name: internal.name,
      phase: internal.phase,
      cancel: () => {
        internal.cancelled = true;
      },
    };
  }

  /** 移除任务。返回是否确实移除了一个未取消的任务。 */
  remove(handle: TaskHandle): boolean {
    const index = this.tasks.findIndex((t) => t.id === handle.id);
    if (index < 0) return false;
    this.tasks.splice(index, 1);
    return true;
  }

  /**
   * 执行一个阶段。
   *
   * 运行中新增的任务在本次执行中不生效（快照语义），取消立即生效。
   */
  run(phase: SchedulerPhase, dtMs: number, timeMs: number): PhaseReport {
    if (this.orderDirty) {
      this.sortTasks();
    }

    const snapshot = this.tasks.filter((t) => t.phase === phase && !t.cancelled);
    const startedAt = this.now();
    const deferred: string[] = [];
    let executed = 0;
    let budgetExceeded = false;

    if (phase === 'fixed') {
      this.fixedStep += 1;
    }

    for (const task of snapshot) {
      if (task.cancelled) continue;

      if (phase === 'frame' && this.frameBudgetMs !== undefined) {
        const elapsed = this.now() - startedAt;
        if (elapsed > this.frameBudgetMs) {
          budgetExceeded = true;
          if (task.deferrable) {
            deferred.push(task.name);
            continue;
          }
        }
      }

      task.run({
        phase,
        frame: this.frame,
        fixedStep: this.fixedStep,
        dtMs,
        timeMs,
      });
      executed += 1;
    }

    if (phase === 'frame') {
      this.frame += 1;
    }

    return {
      executed,
      deferred,
      elapsedMs: this.now() - startedAt,
      budgetExceeded,
    };
  }

  clear(): void {
    this.tasks.length = 0;
    this.orderDirty = false;
  }

  private sortTasks(): void {
    this.tasks.sort((a, b) => a.priority - b.priority || a.seq - b.seq);
    this.orderDirty = false;
  }
}
