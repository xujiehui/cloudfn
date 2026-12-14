/** Trusted host admission. Waiting requests never own a VM or a database lease. */
export type SchedulerErrorCode = "EXECUTION_BUSY" | "QUEUE_TIMEOUT" | "EXECUTION_CANCELLED" | "EXECUTION_TIMEOUT" | "SERVICE_STOPPING";
const messages: Record<SchedulerErrorCode, string> = {
  EXECUTION_BUSY: "执行等待队列已满，请稍后重试。",
  QUEUE_TIMEOUT: "等待执行超过排队期限，请稍后重试。",
  EXECUTION_CANCELLED: "执行请求已取消。",
  EXECUTION_TIMEOUT: "函数运行环境超过宿主截止时间。",
  SERVICE_STOPPING: "服务正在停止接收执行请求。",
};
export class SchedulerError extends Error {
  constructor(readonly code: SchedulerErrorCode, readonly executionState: "not_started" | "unknown" = "not_started", readonly queueWaitMs = 0) {
    super(messages[code]); this.name = "SchedulerError";
  }
}
export interface SchedulerExecutionContext {
  /** A fresh execution deadline starts at dispatch, including lease acquisition. */
  readonly deadlineAt: number;
  readonly queueWaitMs: number;
  readonly signal: AbortSignal;
}
export type ReleaseExecutionLease = () => void | Promise<void>;
export interface ScheduledExecution<T> {
  /** Authenticated tenant identity, never read from a function event. */
  tenantId: string;
  /** UTF-8 source/input and other retained payload bytes, calculated by the host. */
  retainedBytes: number;
  signal?: AbortSignal;
  tryAcquire(context: SchedulerExecutionContext): Promise<ReleaseExecutionLease | null>;
  execute(context: SchedulerExecutionContext): Promise<T>;
}
export interface ScheduledResult<T> { value: T; queueWaitMs: number; deadlineAt: number }
export interface ExecutionSchedulerOptions {
  capacity: number;
  maxQueued?: number;
  maxQueuedPerTenant?: number;
  maxQueuedBytes?: number;
  maxQueueWaitMs?: number;
  maxActivePerTenant?: number;
  executionTimeoutMs?: number;
  leaseRetryMs?: number;
}
export interface ExecutionSchedulerSnapshot {
  capacity: number; active: number; acquiring: number; executing: number; releasing: number;
  queued: number; queuedBytes: number; activeTenants: number; queuedTenants: number; accepting: boolean;
  admitted: number; completed: number; rejected: number; queueExpired: number; cancelled: number; leaseDenied: number;
}
type Phase = "new" | "queued" | "acquiring" | "executing" | "releasing" | "settled";
type ExecutionPermit = Pick<SchedulerExecutionContext, "deadlineAt" | "queueWaitMs">;
interface Task {
  request: ScheduledExecution<unknown>;
  submittedAt: number; queueDeadlineAt: number; readyAt: number; phase: Phase;
  context?: ExecutionPermit; started: boolean;
  notifyCancellation?: () => void;
  stopped?: SchedulerError; queueTimer?: ReturnType<typeof setTimeout>; executionTimer?: ReturnType<typeof setTimeout>;
  retryTimer?: ReturnType<typeof setTimeout>;
  wake?: (permit: ExecutionPermit | null) => void;
  nextContext?: ExecutionPermit;
  onAbort?: () => void;
  resolve(value: ScheduledResult<unknown>): void; reject(error: unknown): void;
}

/** Bounded tenant round-robin queue in front of the shared database lease gate. */
export class ExecutionScheduler {
  private readonly config: Required<ExecutionSchedulerOptions>;
  // Map insertion order is the round-robin ring; each tenant appears once.
  private readonly queues = new Map<string, Task[]>();
  private readonly activeTasks = new Set<Task>();
  private readonly activeByTenant = new Map<string, number>();
  private queued = 0;
  private queuedBytes = 0;
  private accepting = true;
  private pumping = false;
  private readonly drained = new Set<() => void>();
  private readonly totals = { admitted: 0, completed: 0, rejected: 0, queueExpired: 0, cancelled: 0, leaseDenied: 0 };

  constructor(options: ExecutionSchedulerOptions) {
    this.config = { maxQueued: 8, maxQueuedPerTenant: 2, maxQueuedBytes: 2 * 1024 * 1024,
      maxQueueWaitMs: 500, maxActivePerTenant: 2, executionTimeoutMs: 6000, leaseRetryMs: 50, ...options };
    const integer = (value: number, min: number, max: number) => Number.isInteger(value) && value >= min && value <= max;
    if (!integer(this.config.capacity, 1, 8) || !integer(this.config.maxActivePerTenant, 1, 2)
      || !integer(this.config.maxQueued, 0, 1024) || !integer(this.config.maxQueuedPerTenant, 0, 1024)
      || !integer(this.config.maxQueuedBytes, 0, 64 * 1024 * 1024) || !integer(this.config.maxQueueWaitMs, 0, 60_000)
      || !integer(this.config.executionTimeoutMs, 1, 60_000) || !integer(this.config.leaseRetryMs, 10, 1000)) {
      throw new Error("INVALID_EXECUTION_SCHEDULER_CONFIGURATION");
    }
  }

  snapshot(): ExecutionSchedulerSnapshot {
    const phases = [...this.activeTasks].map(task => task.phase);
    return { capacity: this.config.capacity, active: this.activeTasks.size,
      acquiring: phases.filter(phase => phase === "acquiring").length,
      executing: phases.filter(phase => phase === "executing").length,
      releasing: phases.filter(phase => phase === "releasing").length,
      queued: this.queued, queuedBytes: this.queuedBytes, activeTenants: this.activeByTenant.size,
      queuedTenants: this.queues.size, accepting: this.accepting, ...this.totals };
  }

  run<T>(request: ScheduledExecution<T>): Promise<ScheduledResult<T>> {
    if (typeof request.tenantId !== "string" || !request.tenantId || request.tenantId.length > 200
      || !Number.isSafeInteger(request.retainedBytes) || request.retainedBytes < 0) return Promise.reject(new TypeError("Invalid execution admission"));
    if (!this.accepting) { this.totals.rejected++; return Promise.reject(new SchedulerError("SERVICE_STOPPING")); }
    if (request.signal?.aborted) { this.totals.cancelled++; return Promise.reject(new SchedulerError("EXECUTION_CANCELLED")); }
    return new Promise<ScheduledResult<T>>((resolve, reject) => {
      const submittedAt = Date.now();
      const task: Task = { request: request as ScheduledExecution<unknown>, submittedAt,
        queueDeadlineAt: submittedAt + this.config.maxQueueWaitMs, readyAt: submittedAt, phase: "new", started: false,
        resolve: value => resolve(value as ScheduledResult<T>), reject };
      task.onAbort = () => this.cancel(task, "EXECUTION_CANCELLED");
      request.signal?.addEventListener("abort", task.onAbort, { once: true });
      // Attach this continuation in the originating request's I/O context.
      // Another request may grant a permit, but must never perform this one's I/O.
      void this.runInRequestContext(task);
      // Drain older eligible tenants first. A tenant's new call cannot pass its own queue.
      this.pump();
      if (this.hasCapacity(request.tenantId) && !this.queues.has(request.tenantId)) this.start(task);
      else this.enqueue(task);
    });
  }

  /** Reject new/waiting work; preserve already reserved/executing work for graceful drain. */
  stopAccepting(): void {
    if (!this.accepting) return;
    this.accepting = false;
    for (const task of [...this.queues.values()].flat()) this.settle(task, new SchedulerError("SERVICE_STOPPING", "not_started", this.waited(task)));
    this.notifyDrained();
  }

  /** Abort active work, but retain capacity until the real operation and lease cleanup finish. */
  async shutdown(): Promise<void> {
    this.stopAccepting();
    for (const task of this.activeTasks) this.cancel(task, "SERVICE_STOPPING");
    if (this.activeTasks.size) await new Promise<void>(resolve => this.drained.add(resolve));
  }

  private waited(task: Task): number { return Math.max(0, Date.now() - task.submittedAt); }
  private hasCapacity(tenantId: string): boolean {
    return this.activeTasks.size < this.config.capacity && (this.activeByTenant.get(tenantId) ?? 0) < this.config.maxActivePerTenant;
  }
  private enqueue(task: Task, retry = false): void {
    if (!this.accepting) { this.settle(task, new SchedulerError("SERVICE_STOPPING", "not_started", this.waited(task))); return; }
    if (task.stopped || task.request.signal?.aborted) { this.settle(task, task.stopped ?? new SchedulerError("EXECUTION_CANCELLED", "not_started", this.waited(task))); return; }
    const remaining = task.queueDeadlineAt - Date.now();
    if (retry && remaining <= 0) { this.settle(task, new SchedulerError("QUEUE_TIMEOUT", "not_started", this.waited(task))); return; }
    const queue = this.queues.get(task.request.tenantId) ?? [];
    if (remaining <= 0 || this.queued >= this.config.maxQueued || queue.length >= this.config.maxQueuedPerTenant
      || task.request.retainedBytes > this.config.maxQueuedBytes - this.queuedBytes) {
      this.settle(task, new SchedulerError("EXECUTION_BUSY", "not_started", this.waited(task))); return;
    }
    task.phase = "queued";
    // A denied lease retains the original tenant FIFO position and queue deadline.
    if (retry) queue.unshift(task); else queue.push(task);
    this.queues.set(task.request.tenantId, queue);
    this.queued++; this.queuedBytes += task.request.retainedBytes;
    task.queueTimer = setTimeout(() => {
      if (task.phase === "queued") { this.settle(task, new SchedulerError("QUEUE_TIMEOUT", "not_started", this.waited(task))); this.pump(); }
    }, remaining);
    // This timer is created by this task's own runner, not another request's pump.
    if (retry) task.retryTimer = setTimeout(() => { task.retryTimer = undefined; this.pump(); }, Math.max(1, task.readyAt - Date.now()));
    this.pump();
  }
  private removeQueued(task: Task): void {
    if (task.phase !== "queued") return;
    const queue = this.queues.get(task.request.tenantId);
    const index = queue?.indexOf(task) ?? -1;
    if (index >= 0) {
      queue!.splice(index, 1); this.queued--; this.queuedBytes -= task.request.retainedBytes;
      if (!queue!.length) this.queues.delete(task.request.tenantId);
    }
    if (task.queueTimer !== undefined) clearTimeout(task.queueTimer);
    if (task.retryTimer !== undefined) clearTimeout(task.retryTimer);
    task.retryTimer = undefined;
    task.queueTimer = undefined; task.phase = "new";
  }
  private pump(): void {
    if (this.pumping || !this.accepting) return;
    this.pumping = true;
    try {
      while (this.activeTasks.size < this.config.capacity) {
        let next: Task | undefined;
        for (const [tenantId, queue] of this.queues) {
          while (queue[0] && Date.now() >= queue[0].queueDeadlineAt) {
            const expired = queue[0]; this.settle(expired, new SchedulerError("QUEUE_TIMEOUT", "not_started", this.waited(expired)));
          }
          const head = queue[0];
          if (!head) continue;
          if (this.hasCapacity(tenantId) && head.readyAt <= Date.now()) { next = head; break; }
        }
        if (!next) break;
        const tenantId = next.request.tenantId;
        this.removeQueued(next);
        const remaining = this.queues.get(tenantId);
        if (remaining) { this.queues.delete(tenantId); this.queues.set(tenantId, remaining); }
        this.start(next);
      }
    } finally { this.pumping = false; }
  }
  private start(task: Task): void {
    // These reservations happen synchronously, before tryAcquire can yield.
    task.phase = "acquiring";
    this.activeTasks.add(task);
    this.activeByTenant.set(task.request.tenantId, (this.activeByTenant.get(task.request.tenantId) ?? 0) + 1);
    // Cross-request scheduling carries only numbers. AbortController/Signal are
    // request-owned I/O in workerd and must be created by the resumed request.
    const permit = { deadlineAt: Date.now() + this.config.executionTimeoutMs, queueWaitMs: this.waited(task) };
    if (task.wake) { const wake = task.wake; task.wake = undefined; wake(permit); }
    else task.nextContext = permit;
  }
  private async runInRequestContext(task: Task): Promise<void> {
    while (task.phase !== "settled") {
      const permit = await new Promise<ExecutionPermit | null>(resolve => {
        if (task.nextContext) { const next = task.nextContext; task.nextContext = undefined; resolve(next); }
        else task.wake = resolve;
      });
      if (!permit) return;
      const controller = new AbortController();
      const context = { ...permit, signal: controller.signal };
      task.context = permit;
      // Cancellation may be requested by a shutdown/control request. Only this
      // request's continuation may touch its own workerd AbortController.
      let notify!: () => void;
      const notification = new Promise<void>(resolve => { notify = resolve; });
      const observed = notification.then(() => { if (task.stopped) controller.abort(task.stopped); });
      task.notifyCancellation = notify;
      if (task.stopped) notify();
      try { await this.perform(task, context); }
      finally { task.notifyCancellation = undefined; notify(); await observed; }
    }
  }
  private async perform(task: Task, context: SchedulerExecutionContext): Promise<void> {
    let release: ReleaseExecutionLease | null = null;
    let retry = false; let failure: unknown; let value: unknown;
    try {
      if (Date.now() >= context.deadlineAt) this.cancel(task, "EXECUTION_TIMEOUT");
      if (task.stopped) throw task.stopped;
      task.executionTimer = setTimeout(() => this.cancel(task, "EXECUTION_TIMEOUT"), Math.max(0, context.deadlineAt - Date.now()));
      release = await task.request.tryAcquire(context);
      if (Date.now() >= context.deadlineAt) this.cancel(task, "EXECUTION_TIMEOUT");
      if (task.stopped) throw task.stopped;
      if (!release) { this.totals.leaseDenied++; retry = true; }
      else {
        task.phase = "executing"; task.started = true; this.totals.admitted++;
        value = await task.request.execute(context);
        if (task.stopped) throw task.stopped;
      }
    } catch (error) { failure = error; }
    finally {
      if (release) {
        task.phase = "releasing";
        try { await release(); } catch (error) { failure ??= error; }
      }
      if (task.executionTimer !== undefined) clearTimeout(task.executionTimer);
      task.executionTimer = undefined;
      if (task.stopped) failure = task.stopped;
      this.activeTasks.delete(task);
      const tenantId = task.request.tenantId;
      const remaining = (this.activeByTenant.get(tenantId) ?? 1) - 1;
      if (remaining) this.activeByTenant.set(tenantId, remaining); else this.activeByTenant.delete(tenantId);
      task.phase = "new";
      if (retry && failure === undefined) { task.readyAt = Date.now() + this.config.leaseRetryMs; this.enqueue(task, true); }
      else this.settle(task, failure, { value, queueWaitMs: context.queueWaitMs, deadlineAt: context.deadlineAt });
      this.pump(); this.notifyDrained();
    }
  }
  private cancel(task: Task, code: "EXECUTION_CANCELLED" | "EXECUTION_TIMEOUT" | "SERVICE_STOPPING"): void {
    if (task.phase === "settled" || task.stopped) return;
    const queueWaitMs = task.phase === "queued" || task.phase === "new" ? this.waited(task) : task.context?.queueWaitMs ?? this.waited(task);
    task.stopped = new SchedulerError(code, task.started ? "unknown" : "not_started", queueWaitMs);
    task.notifyCancellation?.();
    if (task.phase === "queued" || task.phase === "new") { this.settle(task, task.stopped); this.pump(); }
  }
  private settle(task: Task, error?: unknown, value?: ScheduledResult<unknown>): void {
    if (task.phase === "settled") return;
    this.removeQueued(task); task.phase = "settled";
    if (task.wake) { const wake = task.wake; task.wake = undefined; wake(null); }
    task.nextContext = undefined;
    if (task.onAbort) task.request.signal?.removeEventListener("abort", task.onAbort);
    if (error !== undefined) {
      this.totals.rejected++;
      if (error instanceof SchedulerError && error.code === "QUEUE_TIMEOUT") this.totals.queueExpired++;
      if (error instanceof SchedulerError && error.code === "EXECUTION_CANCELLED") this.totals.cancelled++;
      task.reject(error);
    } else { this.totals.completed++; task.resolve(value!); }
  }
  private notifyDrained(): void {
    if (this.activeTasks.size || this.queued) return;
    for (const resolve of this.drained) resolve();
    this.drained.clear();
  }
}
