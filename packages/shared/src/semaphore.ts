/**
 * Priority semaphore with runtime-adjustable capacity and optional priority aging
 * so lower-priority background tasks are never permanently starved.
 */
interface Waiter {
  priority: number;
  enqueuedAt: number;
  seq: number;
  resolve: () => void;
  reject: (err: Error) => void;
  cleanup?: () => void;
}

export class Semaphore {
  private active = 0;
  private queue: Waiter[] = [];
  private seq = 0;

  constructor(
    private limit: number,
    private agingMs = 60_000,
  ) {
    this.limit = Math.max(1, Math.floor(limit));
  }

  get running(): number {
    return this.active;
  }
  get waiting(): number {
    return this.queue.length;
  }
  get capacity(): number {
    return this.limit;
  }

  queueByPriority(): Record<number, number> {
    const out: Record<number, number> = {};
    for (const w of this.queue) out[w.priority] = (out[w.priority] ?? 0) + 1;
    return out;
  }

  setLimit(limit: number): void {
    this.limit = Math.max(1, Math.floor(limit));
    this.drain();
  }

  acquire(priority = 0, signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) {
      return Promise.reject(new Error("Aborted while waiting for slot"));
    }
    return new Promise((resolve, reject) => {
      const waiter: Waiter = {
        priority,
        enqueuedAt: Date.now(),
        seq: this.seq++,
        resolve: () => {
          waiter.cleanup?.();
          resolve(this.releaser());
        },
        reject: (err: Error) => {
          waiter.cleanup?.();
          reject(err);
        },
      };

      if (signal) {
        const onAbort = () => {
          const idx = this.queue.indexOf(waiter);
          if (idx >= 0) {
            this.queue.splice(idx, 1);
            waiter.reject(new Error("Aborted while waiting for slot"));
          }
        };
        signal.addEventListener("abort", onAbort, { once: true });
        waiter.cleanup = () => signal.removeEventListener("abort", onAbort);
      }

      this.queue.push(waiter);
      this.drain();
    });
  }

  async run<T>(fn: () => Promise<T>, priority = 0, signal?: AbortSignal): Promise<T> {
    const release = await this.acquire(priority, signal);
    try {
      return await fn();
    } finally {
      release();
    }
  }

  private releaser(): () => void {
    let done = false;
    return () => {
      if (done) return;
      done = true;
      this.active--;
      this.drain();
    };
  }

  private effectivePriority(w: Waiter, now: number): number {
    if (this.agingMs <= 0) return w.priority;
    return w.priority + Math.floor((now - w.enqueuedAt) / this.agingMs);
  }

  private drain(): void {
    if (this.queue.length > 1) {
      const now = Date.now();
      this.queue.sort((a, b) => this.effectivePriority(b, now) - this.effectivePriority(a, now) || a.seq - b.seq);
    }
    while (this.active < this.limit && this.queue.length) {
      const next = this.queue.shift()!;
      this.active++;
      next.resolve();
    }
  }
}

/** Mutual exclusion lock for async critical sections (e.g. git merge per project). */
export class Mutex {
  private tail: Promise<void> = Promise.resolve();

  async run<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.tail;
    let release!: () => void;
    this.tail = new Promise((r) => (release = r));
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }
}
