import { describe, expect, it, vi } from "vitest";
import { retryWithBackoff, backoffDelay, defaultRetryable, RetryBudgetExceededError } from "../src/engines/retry.js";
import { TransientError, RateLimitError, AuthError, CaptchaError } from "../src/providers/types.js";
import { sleep } from "../src/utils/time.js";

describe("Retry engine (PRD §30–§32)", () => {
  it("retries transient failures and succeeds", async () => {
    let calls = 0;
    const result = await retryWithBackoff(
      "op",
      async () => {
        calls++;
        if (calls < 3) throw new TransientError("connection reset");
        return "ok";
      },
      { baseDelayMs: 1, jitterMs: 0, maxAttempts: 5 },
    );
    expect(result).toBe("ok");
    expect(calls).toBe(3);
  });

  it("does NOT retry non-transient failures (403/CAPTCHA/auth/rate-limit)", async () => {
    for (const err of [new RateLimitError("429"), new AuthError("401"), new CaptchaError("captcha"), new Error("403 Forbidden")]) {
      let calls = 0;
      await expect(
        retryWithBackoff(
          "op",
          async () => {
            calls++;
            throw err;
          },
          { baseDelayMs: 1, jitterMs: 0, maxAttempts: 5 },
        ),
      ).rejects.toThrow();
      expect(calls).toBe(1);
    }
  });

  it("classifies 5xx and timeouts as retryable, 4xx as not", () => {
    expect(defaultRetryable(new Error("HTTP 500 internal server error"))).toBe(true);
    expect(defaultRetryable(new Error("request timed out"))).toBe(true);
    expect(defaultRetryable(new Error("HTTP 403 Forbidden"))).toBe(false);
    expect(defaultRetryable(new Error("HTTP 429 Too Many Requests"))).toBe(false);
  });

  it("enforces the retry budget (PRD §32)", async () => {
    let calls = 0;
    await expect(
      retryWithBackoff(
        "availability_check",
        async () => {
          calls++;
          throw new TransientError("timeout");
        },
        { baseDelayMs: 1, jitterMs: 0, maxAttempts: 3 },
      ),
    ).rejects.toBeInstanceOf(TransientError);
    expect(calls).toBe(3); // 1 initial + 2 retries, then budget exhausted
  });

  it("computes adaptive backoff: base × 2^attempt + jitter (PRD §31)", () => {
    vi.spyOn(Math, "random").mockReturnValue(0);
    expect(backoffDelay(250, 1)).toBe(250);
    expect(backoffDelay(250, 2)).toBe(500);
    expect(backoffDelay(250, 3)).toBe(1000);
    expect(backoffDelay(250, 4)).toBe(2000);
    vi.restoreAllMocks();
  });

  it("aborts immediately when the kill switch is engaged", async () => {
    let calls = 0;
    await expect(
      retryWithBackoff(
        "op",
        async () => {
          calls++;
          throw new TransientError("timeout");
        },
        {
          baseDelayMs: 1000,
          jitterMs: 0,
          maxAttempts: 5,
          signal: { isKilled: () => true },
        },
      ),
    ).rejects.toBeInstanceOf(RetryBudgetExceededError);
    expect(calls).toBe(0); // never runs once killed
  });

  it("sleeps between retries using the backoff formula", async () => {
    const start = Date.now();
    let calls = 0;
    await retryWithBackoff(
      "op",
      async () => {
        calls++;
        if (calls < 3) throw new TransientError("temporary 5xx");
        return 1;
      },
      { baseDelayMs: 30, jitterMs: 0, maxAttempts: 4 },
    );
    expect(Date.now() - start).toBeGreaterThanOrEqual(80); // 30 + 60
    await sleep(0);
  });
});
