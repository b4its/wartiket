import { describe, expect, it } from "vitest";
import { RateLimiter } from "../src/engines/rate-limiter.js";
import { sleep } from "../src/utils/time.js";

describe("RateLimiter (PRD §33)", () => {
  it("allows up to capacity tokens immediately", () => {
    const rl = new RateLimiter({ capacity: 5, refillPerSec: 1 });
    for (let i = 0; i < 5; i++) expect(rl.tryAcquire("a")).toBe(true);
    expect(rl.tryAcquire("a")).toBe(false);
  });

  it("refills tokens over time", async () => {
    const rl = new RateLimiter({ capacity: 2, refillPerSec: 2 });
    rl.tryAcquire("a");
    rl.tryAcquire("a");
    expect(rl.tryAcquire("a")).toBe(false);
    await sleep(600);
    expect(rl.tryAcquire("a")).toBe(true);
  });

  it("acquire() resolves once a token is available", async () => {
    const rl = new RateLimiter({ capacity: 1, refillPerSec: 10 });
    rl.tryAcquire("b");
    const t0 = Date.now();
    await rl.acquire("b");
    expect(Date.now() - t0).toBeGreaterThanOrEqual(90); // ~1/10s refill
  });

  it("keeps per-key isolation", () => {
    const rl = new RateLimiter({ capacity: 1, refillPerSec: 1 });
    expect(rl.tryAcquire("x")).toBe(true);
    expect(rl.tryAcquire("x")).toBe(false);
    expect(rl.tryAcquire("y")).toBe(true);
  });
});
