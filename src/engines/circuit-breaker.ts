/**
 * Circuit breaker (PRD §37).
 *
 * 5 consecutive failures → CIRCUIT OPEN → cooldown → HALF OPEN → test request.
 * Reduces unnecessary retries against a failing provider.
 */

export type CircuitState = "CLOSED" | "OPEN" | "HALF_OPEN";

export interface CircuitBreakerOptions {
  failureThreshold: number;
  cooldownMs: number;
}

export class CircuitBreaker {
  private state: CircuitState = "CLOSED";
  private consecutiveFailures = 0;
  private openedAt = 0;
  private readonly options: CircuitBreakerOptions;

  constructor(options?: Partial<CircuitBreakerOptions>) {
    this.options = {
      failureThreshold: options?.failureThreshold ?? 5,
      cooldownMs: options?.cooldownMs ?? 10_000,
    };
  }

  get current(): CircuitState {
    if (this.state === "OPEN" && Date.now() - this.openedAt >= this.options.cooldownMs) {
      this.state = "HALF_OPEN";
    }
    return this.state;
  }

  /** May the caller issue a request? */
  allowRequest(): boolean {
    const s = this.current;
    return s === "CLOSED" || s === "HALF_OPEN";
  }

  recordSuccess(): void {
    this.consecutiveFailures = 0;
    this.state = "CLOSED";
  }

  recordFailure(): void {
    this.consecutiveFailures++;
    if (this.state === "HALF_OPEN") {
      this.state = "OPEN";
      this.openedAt = Date.now();
      return;
    }
    if (this.consecutiveFailures >= this.options.failureThreshold) {
      this.state = "OPEN";
      this.openedAt = Date.now();
    }
  }

  reset(): void {
    this.consecutiveFailures = 0;
    this.state = "CLOSED";
  }

  getStats() {
    return { state: this.current, consecutiveFailures: this.consecutiveFailures };
  }
}
