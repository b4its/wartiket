import { describe, expect, it, vi } from "vitest";
import { CircuitBreaker } from "../src/engines/circuit-breaker.js";

describe("Circuit breaker (PRD §37)", () => {
  it("opens after 5 consecutive failures", () => {
    const cb = new CircuitBreaker({ failureThreshold: 5, cooldownMs: 10_000 });
    expect(cb.allowRequest()).toBe(true);
    for (let i = 0; i < 5; i++) cb.recordFailure();
    expect(cb.current).toBe("OPEN");
    expect(cb.allowRequest()).toBe(false);
  });

  it("half-opens after cooldown and closes on success", () => {
    vi.useFakeTimers();
    try {
      const cb = new CircuitBreaker({ failureThreshold: 5, cooldownMs: 10_000 });
      for (let i = 0; i < 5; i++) cb.recordFailure();
      expect(cb.current).toBe("OPEN");
      vi.advanceTimersByTime(10_001);
      expect(cb.current).toBe("HALF_OPEN");
      expect(cb.allowRequest()).toBe(true);
      cb.recordSuccess();
      expect(cb.current).toBe("CLOSED");
    } finally {
      vi.useRealTimers();
    }
  });

  it("stays open after a half-open probe failure", () => {
    vi.useFakeTimers();
    try {
      const cb = new CircuitBreaker({ failureThreshold: 5, cooldownMs: 1000 });
      for (let i = 0; i < 5; i++) cb.recordFailure();
      vi.advanceTimersByTime(1001);
      cb.recordFailure();
      expect(cb.current).toBe("OPEN");
    } finally {
      vi.useRealTimers();
    }
  });

  it("reset() restores to closed", () => {
    const cb = new CircuitBreaker({ failureThreshold: 2, cooldownMs: 1000 });
    cb.recordFailure();
    cb.recordFailure();
    expect(cb.current).toBe("OPEN");
    cb.reset();
    expect(cb.current).toBe("CLOSED");
    expect(cb.allowRequest()).toBe(true);
  });
});
