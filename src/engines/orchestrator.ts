/**
 * Ticket Orchestrator — Core Engine (PRD §8, §50, §49).
 *
 * Warm-up timeline (PRD §10):
 *   T-30 browser init → T-20 login → T-15 session validation → T-10 page
 *   preload → T-5 selector validation → T-2 availability service ready →
 *   T-30s high readiness → T-0 sale execution.
 *
 * Critical path on SALE_OPEN (PRD §49): availability → cached preference →
 * reserve → checkout → autofill. Heavy work (telemetry/notification) is
 * degraded during the critical path so it never slows the purchase flow.
 */

import { EventBus } from "../core/event-bus.js";
import type { EngineConfig } from "../core/config.js";
import { Logger } from "../utils/logger.js";
import { sleep, formatDuration } from "../utils/time.js";
import { RateLimiter } from "./rate-limiter.js";
import { retryWithBackoff, RetryBudgetExceededError, defaultRetryable } from "./retry.js";
import { SelectorCache } from "./selector-cache.js";
import { CircuitBreaker } from "./circuit-breaker.js";
import { SessionManager } from "./session-manager.js";
import { SaleDetector, type SaleStatus } from "./sale-detector.js";
import { TicketEngine, type CategoryAvailability } from "./ticket-engine.js";
import { CheckoutEngine, type CheckoutFailure } from "./checkout-engine.js";
import { AutofillEngine, FieldMappingCache } from "./autofill.js";
import { TelemetryEngine } from "./telemetry.js";
import { NotificationEngine } from "./notifications.js";
import { KillSwitch } from "./kill-switch.js";
import { PriorityRequestQueue, Priority } from "../core/priority-queue.js";
import {
  AuthError,
  CaptchaError,
  OutOfStockError,
  RateLimitError,
  SelectorError,
  TransientError,
  type TicketProvider,
} from "../providers/types.js";

export interface OrchestratorOptions {
  /** Auto-complete security challenges (used ONLY against the mock env / tests). */
  autoCompleteChallenge?: boolean;
  /** Time to wait for a user to finish a security challenge (ms). */
  userActionTimeoutMs?: number;
  /** Time to wait for the sale to start before giving up (ms). 0 = wait forever. */
  waitTimeoutMs?: number;
}

export interface RunReport {
  outcome: "success" | "sold_out" | "failed" | "killed" | "timeout" | "no_ticket";
  selectedCategory?: string;
  totalMs: number;
  phases: Record<string, number>;
  failure?: string;
}

export class Orchestrator {
  readonly bus: EventBus;
  readonly logger: Logger;
  readonly session: SessionManager;
  readonly saleDetector: SaleDetector;
  readonly ticketEngine: TicketEngine;
  readonly checkout: CheckoutEngine;
  readonly autofill: AutofillEngine;
  readonly fieldCache = new FieldMappingCache();
  readonly rateLimiter: RateLimiter;
  readonly telemetry: TelemetryEngine;
  readonly notifications: NotificationEngine;
  readonly circuitBreaker = new CircuitBreaker({ failureThreshold: 5, cooldownMs: 10_000 });
  readonly selectorCache = new SelectorCache();
  readonly killSwitch: KillSwitch;
  readonly requestQueue = new PriorityRequestQueue(1);

  private readonly provider: TicketProvider;
  private readonly cfg: EngineConfig;
  private readonly options: OrchestratorOptions;
  private availability: CategoryAvailability[] = [];
  private running = false;

  constructor(
    provider: TicketProvider,
    cfg: EngineConfig,
    options: OrchestratorOptions = {},
  ) {
    this.provider = provider;
    this.cfg = cfg;
    this.options = {
      autoCompleteChallenge: false,
      userActionTimeoutMs: 5 * 60_000,
      waitTimeoutMs: 0,
      ...options,
    };
    this.bus = new EventBus();
    this.logger = new Logger("ticketrush");
    this.logger.setLevel(cfg.runProfile === "debug" ? "debug" : "info");
    this.rateLimiter = new RateLimiter(cfg.rateLimit);
    this.session = new SessionManager(provider, this.bus, this.logger);
    this.saleDetector = new SaleDetector(provider, this.bus, this.logger, cfg);
    this.ticketEngine = new TicketEngine(cfg, this.bus, this.logger);
    this.checkout = new CheckoutEngine(this.bus, this.logger);
    this.autofill = new AutofillEngine(this.fieldCache, this.logger);
    this.telemetry = new TelemetryEngine(this.bus);
    this.notifications = new NotificationEngine(this.bus, this.logger);
    this.killSwitch = new KillSwitch(this.bus);
  }

  get availabilitySnapshot(): CategoryAvailability[] {
    return [...this.availability];
  }

  /**
   * Full warm-up sequence (PRD §10). Returns when the engine is in
   * high-readiness mode, just before sale start.
   */
  async warmUp(): Promise<void> {
    const t0 = Date.now();
    this.logger.info("warmup_start", { event: this.cfg.event.name, provider: this.provider.id });

    // T-30 equivalent: session login
    if (!this.session.isActive) {
      await this.session.login();
      if (!this.session.isActive) {
        this.logger.warn("warmup_login_not_ready");
      }
    }

    // T-15: session validation
    await this.session.validate();

    // T-10: preload sale page + selector validation (best-effort, PRD §13/§15)
    await this.preloadPage();

    // T-2: availability service ready (probe, never on critical path)
    await this.probeAvailability();

    // T-30s: high-readiness
    this.logger.info("warmup_done", { elapsedMs: Date.now() - t0, session: this.session.state });
  }

  /** Run the full war: warm-up → wait for sale → execute purchase. */
  async run(): Promise<RunReport> {
    if (this.running) throw new Error("orchestrator already running");
    this.running = true;
    const t0 = Date.now();
    const phases: Record<string, number> = {};
    try {
      this.killSwitch.arm();
      this.checkout.arm();

      // Warm session (PRD §10).
      let p = performance.now();
      await this.warmUp();
      phases.warmup = performance.now() - p;

      // Wait for sale (adaptive polling, PRD §16/§17).
      p = performance.now();
      const status = await this.waitForSale();
      phases.waitForSale = performance.now() - p;
      if (this.killSwitch.isKilled()) {
        return { outcome: "killed", totalMs: Date.now() - t0, phases, failure: "kill switch engaged" };
      }
      if (status !== "OPEN") {
        return {
          outcome: status === "SOLD_OUT" ? "sold_out" : "failed",
          totalMs: Date.now() - t0,
          phases,
          failure: `sale status ${status}`,
        };
      }

      // Critical path (PRD §49).
      this.logger.setCriticalPath(true);
      p = performance.now();
      const result = await this.executePurchase();
      phases.purchase = performance.now() - p;
      this.logger.setCriticalPath(false);

      return { ...result, totalMs: Date.now() - t0, phases };
    } finally {
      this.running = false;
      this.logger.setCriticalPath(false);
    }
  }

  /** Adaptive polling until OPEN/SOLD_OUT (PRD §17). */
  private async waitForSale(): Promise<SaleStatus> {
    const saleStart = this.cfg.event.saleStart.epochMs;
    const now = Date.now();
    if (now >= saleStart) {
      // Sale already started (or configured to start in the past for tests).
      const status = await this.safeSaleCheck();
      return status;
    }
    this.logger.info("waiting_for_sale", { startsIn: formatDuration(saleStart - now) });
    const timeout = this.options.waitTimeoutMs ?? 0;
    const deadline = timeout > 0 ? now + timeout : Infinity;
    const poll = async (): Promise<SaleStatus> => {
      // eslint-disable-next-line no-constant-condition
      while (true) {
        if (this.killSwitch.isKilled()) return "PAUSED";
        if (Date.now() > deadline) return "PAUSED";
        const status = await this.safeSaleCheck();
        if (status === "OPEN" || status === "SOLD_OUT") return status;
        // Adaptive interval already handled inside SaleDetector; here we use
        // the detector's helper for consistency.
        await sleep(this.adaptiveInterval(saleStart));
      }
    };
    const detected = await this.saleDetector.run(saleStart).catch(() => undefined);
    if (detected === "OPEN" || detected === "SOLD_OUT") return detected;
    return poll();
  }

  private async safeSaleCheck(): Promise<SaleStatus> {
    if (!this.circuitBreaker.allowRequest()) return "UNKNOWN";
    try {
      const status = await this.provider.checkSaleStatus();
      this.circuitBreaker.recordSuccess();
      this.saleDetector.handlePushUpdate(status);
      return status;
    } catch (err) {
      this.circuitBreaker.recordFailure();
      this.logger.warn("sale_status_error", { message: (err as Error).message });
      return "UNKNOWN";
    }
  }

  private adaptiveInterval(saleStart: number): number {
    const { polling } = this.cfg;
    const min = (saleStart - Date.now()) / 60_000;
    if (min > 60) return polling.over60MinMs;
    if (min > 30) return polling.over30MinMs;
    if (min > 10) return polling.over10MinMs;
    if (min > 2) return polling.over2MinMs;
    return polling.under2MinMs;
  }

  /** Critical purchase path (PRD §49): availability → select → reserve → checkout → autofill → pay. */
  private async executePurchase(): Promise<Omit<RunReport, "totalMs" | "phases">> {
    try {
      this.checkout.startSearch(); // WAITING → SALE_OPEN → SEARCHING

      // 1. Availability (P2 via queue, retry budget per PRD §32).
      const availability = await this.fetchAvailability();
      this.telemetry.setAvailability(availability);

      // 2. Select best ticket by preference + scoring (PRD §19/§20).
      const selected = this.ticketEngine.selectBest(availability);
      if (!selected) {
        this.checkout.fail("OUT_OF_STOCK");
        return { outcome: "no_ticket", failure: "no available category within budget/preference" };
      }
      this.checkout.onTicketSelected();

      // 3. Reserve with fallback to next preference on OUT_OF_STOCK (PRD §19, §36).
      const reserved = await this.reserveWithFallback(selected.category);
      if (!reserved.ok) {
        this.checkout.fail(reserved.failure ?? "OUT_OF_STOCK");
        return { outcome: "no_ticket", failure: reserved.failure ?? "reservation failed" };
      }

      // 4. Open checkout + autofill (PRD §22/§23).
      const checkoutReady = await this.openAndAutofill(reserved.reservationId ?? "");
      if (!checkoutReady.ok) {
        this.checkout.fail(checkoutReady.failure ?? "CHECKOUT_FAILED");
        return { outcome: "failed", failure: checkoutReady.failure };
      }
      await this.checkout.autofill(async () => true); // AUTOFILL → VALIDATION

      // 5. Submit checkout; handle security challenge handoff (PRD §39).
      const submitOk = await this.submitWithChallengeHandoff();
      if (!submitOk) {
        this.checkout.fail("CHECKOUT_FAILED");
        return { outcome: "failed", failure: "checkout submit failed" };
      }

      // 6. Payment (PRD §40): VALIDATION → SECURITY_CHECK → PAYMENT.
      this.checkout.proceedToPayment();
      const paid = await this.pay();
      if (!paid) {
        this.checkout.fail("PAYMENT_ERROR");
        return { outcome: "failed", failure: "payment failed" };
      }

      this.checkout.markPaid();
      this.logger.info("purchase_success", { category: reserved.category });
      return { outcome: "success", selectedCategory: reserved.category };
    } catch (err) {
      this.circuitBreaker.recordFailure();
      const failure = this.classifyFailure(err);
      this.checkout.fail(failure);
      this.logger.error("purchase_failed", { failure, message: (err as Error).message });
      return { outcome: "failed", failure };
    }
  }

  private async fetchAvailability(): Promise<CategoryAvailability[]> {
    const budget = this.cfg.retry.budgets["availability_check"] ?? 5;
    const list = await retryWithBackoff(
      "availability_check",
      async () => {
        if (this.killSwitch.isKilled()) throw new RetryBudgetExceededError("availability_check", 0);
        await this.rateLimiter.acquire("availability");
        this.telemetry.recordRequest();
        const start = performance.now();
        try {
          const result = await this.provider.getAvailability();
          this.telemetry.recordLatency(performance.now() - start);
          this.circuitBreaker.recordSuccess();
          return result;
        } catch (err) {
          this.telemetry.recordLatency(performance.now() - start);
          throw err;
        }
      },
      {
        baseDelayMs: this.cfg.retry.baseDelayMs,
        jitterMs: this.cfg.retry.jitterMs,
        maxAttempts: budget,
        classifier: defaultRetryable,
        signal: { isKilled: () => this.killSwitch.isKilled() },
        onRetry: (attempt, delayMs, err) => {
          this.telemetry.recordRetry("availability_check");
          this.logger.warn("availability_retry", { attempt, delayMs, message: (err as Error).message });
        },
      },
    );
    this.availability = list;
    return list;
  }

  private async reserveWithFallback(firstCategory: string): Promise<{ ok: boolean; category?: string; reservationId?: string; failure?: CheckoutFailure }> {
    const prefs = [...this.cfg.event.preferences].sort((a, b) => a.priority - b.priority);
    const order = [firstCategory, ...prefs.map((p) => p.category).filter((c) => c !== firstCategory)];
    const budget = this.cfg.retry.budgets["reservation"] ?? 2;

    for (const category of order) {
      if (this.killSwitch.isKilled()) return { ok: false, failure: "CHECKOUT_FAILED" };
      try {
        const result = await retryWithBackoff(
          "reservation",
          async () => {
            await this.rateLimiter.acquire("reservation");
            this.telemetry.recordRequest();
            return this.provider.reserve(category, this.cfg.event.ticket.quantity);
          },
          {
            baseDelayMs: this.cfg.retry.baseDelayMs,
            jitterMs: this.cfg.retry.jitterMs,
            maxAttempts: budget,
            classifier: (err) => err instanceof TransientError || defaultRetryable(err),
            signal: { isKilled: () => this.killSwitch.isKilled() },
            onRetry: (attempt, delayMs) => {
              this.telemetry.recordRetry("reservation");
              this.logger.warn("reserve_retry", { category, attempt, delayMs });
            },
          },
        );
        if (result.status === "reserved") {
          this.logger.info("reserved", { category, quantity: this.cfg.event.ticket.quantity });
          this.checkout.markReserved();
          return { ok: true, category, reservationId: result.reservationId };
        }
        if (result.status === "sold_out") {
          this.logger.warn("category_sold_out", { category }); // fallback to next preference (PRD §19)
          continue;
        }
      } catch (err) {
        if (err instanceof OutOfStockError) {
          this.logger.warn("category_sold_out", { category });
          continue;
        }
        if (err instanceof RateLimitError) {
          await sleep(err.retryAfterMs); // pause per provider (PRD §47)
          continue;
        }
        if (err instanceof AuthError) {
          const recovered = await this.session.recover();
          if (!recovered) return { ok: false, failure: "SESSION_EXPIRED" };
          continue;
        }
        this.logger.warn("reserve_error", { category, message: (err as Error).message });
      }
    }
    return { ok: false, failure: "OUT_OF_STOCK" };
  }

  private async openAndAutofill(reservationId: string): Promise<{ ok: boolean; failure?: CheckoutFailure }> {
    const budget = this.cfg.retry.budgets["checkout_navigation"] ?? 3;
    try {
      await retryWithBackoff(
        "checkout_navigation",
        async () => {
          if (this.killSwitch.isKilled()) throw new RetryBudgetExceededError("checkout_navigation", 0);
          await this.rateLimiter.acquire("checkout", 2); // checkout is P0, bigger share (PRD §34)
          this.telemetry.recordRequest();
          const info = await this.provider.openCheckout(reservationId);
          // Cache field mapping for fast autofill (PRD §24).
          const map: Record<string, string[]> = {};
          for (const f of info.fields) map[f.logical] = f.selectors;
          this.fieldCache.set(this.provider.id, map);
          this.checkout.openCheckout();
          this.checkout.checkoutLoaded();
        },
        {
          baseDelayMs: this.cfg.retry.baseDelayMs,
          jitterMs: this.cfg.retry.jitterMs,
          maxAttempts: budget,
          classifier: (err) => err instanceof TransientError || defaultRetryable(err),
          signal: { isKilled: () => this.killSwitch.isKilled() },
          onRetry: (attempt, delayMs, err) => {
            this.telemetry.recordRetry("checkout_navigation");
            this.logger.warn("checkout_nav_retry", { attempt, delayMs, message: (err as Error).message });
          },
        },
      );
    } catch (err) {
      return { ok: false, failure: this.classifyFailure(err) };
    }

    // Fast autofill (PRD §23, target <200ms internal overhead).
    try {
      const elapsed = await this.autofill.fill(this.provider.id, this.cfg.buyer, {
        fill: (selector, value) =>
          retryWithBackoff(
            "autofill_field",
            () => this.provider.fillField(selector, value),
            {
              baseDelayMs: 50,
              jitterMs: 25,
              maxAttempts: 3,
              classifier: defaultRetryable,
              signal: { isKilled: () => this.killSwitch.isKilled() },
              onRetry: (attempt, delayMs, err) => {
                this.telemetry.recordRetry("autofill_field");
                this.logger.warn("autofill_retry", { attempt, delayMs, message: (err as Error).message });
              },
            },
          ),
        continue: async () => {
          /* submit happens in the next step */
        },
      });
      this.logger.info("autofill_complete", { elapsedMs: Math.round(elapsed) });
      return { ok: true };
    } catch (err) {
      return { ok: false, failure: this.classifyFailure(err) };
    }
  }

  private async submitWithChallengeHandoff(): Promise<boolean> {
    try {
      const result = await retryWithBackoff(
        "checkout_submit",
        () => this.provider.submitCheckout(),
        {
          baseDelayMs: 100,
          jitterMs: 50,
          maxAttempts: 3,
          classifier: defaultRetryable,
          signal: { isKilled: () => this.killSwitch.isKilled() },
          onRetry: (attempt, delayMs, err) => {
            this.telemetry.recordRetry("checkout_submit");
            this.logger.warn("submit_retry", { attempt, delayMs, message: (err as Error).message });
          },
        },
      );
      if (result.status === "ok") return true;
      if (result.status === "challenge") {
        return this.handleChallenge();
      }
      return false;
    } catch (err) {
      if (err instanceof CaptchaError) return this.handleChallenge();
      if (err instanceof RateLimitError) {
        await sleep(err.retryAfterMs);
        return this.submitWithChallengeHandoff();
      }
      this.logger.warn("submit_error", { message: (err as Error).message });
      return false;
    }
  }

  /** Security challenge handoff (PRD §39): automation pauses for the user. */
  private async handleChallenge(): Promise<boolean> {
    this.checkout.challenge(); // → WAITING_FOR_USER
    if (this.options.autoCompleteChallenge) {
      // Mock env / tests only: simulate the user completing the challenge.
      await this.provider.completeChallenge().catch(() => {});
      await sleep(50);
      this.checkout.userActionDone();
      const again = await this.provider.submitCheckout().catch(() => ({ status: "ok" as const }));
      return again.status === "ok" || again.status === "challenge";
    }
    // Real usage: wait for the user, then resume the engine.
    const deadline = Date.now() + (this.options.userActionTimeoutMs ?? 5 * 60_000);
    while (Date.now() < deadline) {
      if (this.killSwitch.isKilled()) return false;
      const challenge = await this.provider.detectSecurityChallenge().catch(() => undefined);
      if (!challenge) {
        this.checkout.userActionDone();
        return true;
      }
      await sleep(500);
    }
    return false;
  }

  private async pay(): Promise<boolean> {
    try {
      const result = await retryWithBackoff(
        "payment",
        () => this.provider.pay("saved_default"),
        {
          baseDelayMs: 100,
          jitterMs: 50,
          maxAttempts: 3,
          classifier: defaultRetryable,
          signal: { isKilled: () => this.killSwitch.isKilled() },
          onRetry: (attempt, delayMs, err) => {
            this.telemetry.recordRetry("payment");
            this.logger.warn("payment_retry", { attempt, delayMs, message: (err as Error).message });
          },
        },
      );
      return result.status === "paid";
    } catch (err) {
      if (err instanceof RateLimitError) {
        await sleep(err.retryAfterMs);
        return this.pay();
      }
      this.logger.warn("payment_error", { message: (err as Error).message });
      return false;
    }
  }

  private async preloadPage(): Promise<void> {
    // For HTTP providers the "page" is the API origin; a lightweight warm
    // request ensures the connection + DNS are ready (PRD §12/§29).
    try {
      await this.provider.checkSaleStatus();
      this.circuitBreaker.recordSuccess();
    } catch {
      /* best-effort */
    }
  }

  private async probeAvailability(): Promise<void> {
    try {
      await this.provider.getAvailability();
    } catch {
      /* best-effort before sale */
    }
  }

  private classifyFailure(err: unknown): CheckoutFailure {
    if (err instanceof AuthError) return "SESSION_EXPIRED";
    if (err instanceof OutOfStockError) return "OUT_OF_STOCK";
    if (err instanceof RateLimitError) return "RATE_LIMITED";
    if (err instanceof SelectorError) return "SELECTOR_ERROR";
    if (err instanceof TransientError) return "NETWORK_ERROR";
    return "PROVIDER_ERROR";
  }

  /** STOP ALL AUTOMATION (PRD §45). */
  stopAll(): void {
    this.logger.warn("kill_switch_engaged");
    this.killSwitch.stop();
    this.saleDetector.stop();
    this.requestQueue.clear();
  }
}
