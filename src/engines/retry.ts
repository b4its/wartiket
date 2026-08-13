/**
 * Retry engine (PRD §30–§32).
 *
 * - Retries ONLY transient failures (network timeout, temporary 5xx, connection
 *   reset, temporary navigation failure).
 * - Never retries 403/CAPTCHA/queue/rate-limit instruction/auth failures.
 * - Adaptive delay: base × 2^attempt + random jitter (PRD §31).
 * - Per-operation retry budgets avoid retry storms (PRD §32).
 */

import { sleep } from "../utils/time.js";
import { TransientError } from "../providers/types.js";

export class RetryBudgetExceededError extends Error {
  constructor(op: string, attempts: number) {
    super(`retry budget exceeded for "${op}" after ${attempts} attempts`);
    this.name = "RetryBudgetExceededError";
  }
}

export type RetryableClassifier = (err: unknown, attempt?: number) => boolean;

/** Default classifier: transient network/server errors only (PRD §30). */
export const defaultRetryable: RetryableClassifier = (err) => {
  if (err instanceof TransientError) return true;
  const msg = err instanceof Error ? err.message : String(err);
  const code = (err as { code?: string })?.code ?? "";
  const lower = msg.toLowerCase();
  if (code === "ECONNRESET" || code === "ECONNREFUSED" || code === "ETIMEDOUT" || code === "UND_ERR_CONNECT_TIMEOUT") return true;
  if (lower.includes("timeout") || lower.includes("timed out") || lower.includes("temporarily unavailable")) return true;
  // 5xx server errors are retryable; 4xx (403, 429, auth) are NOT.
  if (/5\d\d/.test(msg)) return true;
  if (lower.includes("temporary browser navigation failure")) return true;
  return false;
};

export interface RetryOptions {
  baseDelayMs: number;
  jitterMs: number;
  maxAttempts: number;
  classifier?: RetryableClassifier;
  onRetry?: (attempt: number, delayMs: number, err: unknown) => void;
  signal?: { isKilled(): boolean };
}

export async function retryWithBackoff<T>(
  op: string,
  fn: () => Promise<T>,
  options: RetryOptions,
): Promise<T> {
  const { baseDelayMs, jitterMs, maxAttempts, classifier = defaultRetryable, onRetry, signal } = options;
  let attempt = 0;
  // eslint-disable-next-line no-constant-condition
  while (true) {
    if (signal?.isKilled()) throw new RetryBudgetExceededError(op, attempt);
    try {
      return await fn();
    } catch (err) {
      attempt++;
      if (attempt >= maxAttempts || !classifier(err, attempt)) throw err;
      const delay = baseDelayMs * 2 ** (attempt - 1) + Math.random() * jitterMs;
      onRetry?.(attempt, delay, err);
      await sleep(delay);
      if (signal?.isKilled()) throw new RetryBudgetExceededError(op, attempt);
    }
  }
}

/**
 * Compute the backoff delay for an attempt number (exposed for tests,
 * PRD §31 example: 250, 500, 1000, 2000 ...).
 */
export function backoffDelay(baseDelayMs: number, attempt: number, jitterMs = 0): number {
  return baseDelayMs * 2 ** (attempt - 1) + Math.random() * jitterMs;
}
