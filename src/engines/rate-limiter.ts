/**
 * Centralized rate limiter (PRD §33, §35).
 *
 * Token bucket per operation key so all provider requests are throttled and the
 * bot never hammers a provider. Provides `tryAcquire` for non-blocking checks
 * and `acquire` that resolves once a token is available (respecting the bucket
 * capacity and refill rate).
 */

export interface RateLimitPolicy {
  capacity: number;
  refillPerSec: number;
}

interface Bucket {
  tokens: number;
  lastRefill: number;
}

export class RateLimiter {
  private buckets = new Map<string, Bucket>();
  private readonly defaultPolicy: RateLimitPolicy;
  private waiting: { key: string; tokens: number; resolve: () => void }[] = [];
  private timer: ReturnType<typeof setInterval>;

  constructor(policy: RateLimitPolicy) {
    this.defaultPolicy = { ...policy };
    // Background refill ticker wakes waiters as tokens become available.
    this.timer = setInterval(() => this.tick(), 50);
    this.timer.unref?.();
  }

  close(): void {
    clearInterval(this.timer);
  }

  getState(key: string): { tokens: number; capacity: number; refillPerSec: number } {
    const b = this.getBucket(key);
    return { tokens: b.tokens, capacity: this.defaultPolicy.capacity, refillPerSec: this.defaultPolicy.refillPerSec };
  }

  tryAcquire(key: string, tokens = 1, policy: RateLimitPolicy = this.defaultPolicy): boolean {
    const bucket = this.getBucket(key);
    if (bucket.tokens >= tokens) {
      bucket.tokens -= tokens;
      return true;
    }
    return false;
  }

  /** Resolves when a token is available. The background ticker grants it. */
  async acquire(key: string, tokens = 1, policy: RateLimitPolicy = this.defaultPolicy): Promise<void> {
    if (this.tryAcquire(key, tokens, policy)) return;
    await new Promise<void>((resolve) => {
      this.waiting.push({ key, tokens, resolve });
    });
  }

  private getBucket(key: string): Bucket {
    let b = this.buckets.get(key);
    if (!b) {
      b = { tokens: this.defaultPolicy.capacity, lastRefill: Date.now() };
      this.buckets.set(key, b);
    }
    const now = Date.now();
    const elapsedSec = (now - b.lastRefill) / 1000;
    b.tokens = Math.min(this.defaultPolicy.capacity, b.tokens + elapsedSec * this.defaultPolicy.refillPerSec);
    b.lastRefill = now;
    return b;
  }

  /** Called by a background ticker to wake waiters. */
  tick(): void {
    if (this.waiting.length === 0) return;
    const still: typeof this.waiting = [];
    for (const w of this.waiting) {
      if (this.tryAcquire(w.key, w.tokens)) w.resolve();
      else still.push(w);
    }
    this.waiting = still;
  }
}
