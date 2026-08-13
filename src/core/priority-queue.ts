/**
 * Priority request queue (PRD §34, §35).
 *
 * P0 checkout
 * P1 reservation
 * P2 availability
 * P3 telemetry
 * P4 background refresh
 *
 * Bounded concurrency: only a limited number of requests leave the queue at a
 * time so the app never fires tens/hundreds of concurrent requests at a
 * provider (PRD §35).
 */

export enum Priority {
  P0_CHECKOUT = 0,
  P1_RESERVATION = 1,
  P2_AVAILABILITY = 2,
  P3_TELEMETRY = 3,
  P4_BACKGROUND = 4,
}

export interface QueueTask<T = unknown> {
  priority: Priority;
  label: string;
  run: () => Promise<T> | T;
  createdAt: number;
}

export class PriorityRequestQueue {
  private buckets: QueueTask[][] = [[], [], [], [], []];
  private active = 0;
  private readonly maxConcurrency: number;

  constructor(maxConcurrency = 1) {
    this.maxConcurrency = maxConcurrency;
  }

  get pendingCount(): number {
    return this.buckets.reduce((n, b) => n + b.length, 0);
  }

  get activeCount(): number {
    return this.active;
  }

  push<T>(priority: Priority, label: string, run: () => Promise<T> | T): void {
    this.buckets[priority]!.push({ priority, label, run, createdAt: Date.now() });
    void this.drain();
  }

  /** Wait for all currently queued + in-flight tasks to finish. */
  async idle(): Promise<void> {
    while (this.pendingCount > 0 || this.activeCount > 0) {
      await new Promise((r) => setTimeout(r, 5));
    }
  }

  private drain(): void {
    if (this.active >= this.maxConcurrency) return;
    // Defer picking to a microtask so tasks pushed in the same tick all land in
    // the queue before one starts — higher priorities jump ahead (PRD §34).
    queueMicrotask(() => {
      if (this.active >= this.maxConcurrency) return;
      const task = this.nextTask();
      if (!task) return;
      this.active++;
      Promise.resolve()
        .then(() => task.run())
        .catch(() => {
          /* errors are handled by the caller-provided task */
        })
        .finally(() => {
          this.active--;
          this.drain();
        });
    });
  }

  private nextTask(): QueueTask | undefined {
    for (const bucket of this.buckets) {
      if (bucket.length > 0) return bucket.shift();
    }
    return undefined;
  }

  /** Kill switch support: drop all queued (not yet running) tasks (PRD §45). */
  clear(): void {
    for (const bucket of this.buckets) bucket.length = 0;
  }
}
