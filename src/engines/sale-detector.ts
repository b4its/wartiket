/**
 * Sale detection engine + adaptive polling (PRD §16, §17).
 *
 * Sale statuses: NOT_STARTED, PREPARING, OPEN, SOLD_OUT, PAUSED, UNKNOWN.
 *
 * Polling interval adapts to the time remaining until sale start:
 *   >60 min → 60s, 30–60 → 30s, 10–30 → 10s, 2–10 → 5s, <2 → provider-limited.
 *
 * If the provider supports push/event mechanisms, the orchestrator can call
 * `handlePushUpdate` instead of polling (PRD §17).
 */

import { EventBus, type TicketrushEvent } from "../core/event-bus.js";
import { Logger } from "../utils/logger.js";
import { sleep } from "../utils/time.js";
import type { EngineConfig } from "../core/config.js";

export type SaleStatus = "NOT_STARTED" | "PREPARING" | "OPEN" | "SOLD_OUT" | "PAUSED" | "UNKNOWN";

export interface SaleStatusProvider {
  checkSaleStatus(): Promise<SaleStatus>;
}

export function isOpen(status: SaleStatus): boolean {
  return status === "OPEN";
}

/** PRD §17 adaptive interval based on ms until sale start. */
export function adaptivePollInterval(msUntilSale: number, cfg: EngineConfig["polling"]): number {
  const min = msUntilSale / 60_000;
  if (min > 60) return cfg.over60MinMs;
  if (min > 30) return cfg.over30MinMs;
  if (min > 10) return cfg.over10MinMs;
  if (min > 2) return cfg.over2MinMs;
  return cfg.under2MinMs;
}

export class SaleDetector {
  private status: SaleStatus = "UNKNOWN";
  private running = false;
  private killed = false;
  private lastCheckMs = 0;

  constructor(
    private readonly provider: SaleStatusProvider,
    private readonly bus: EventBus,
    private readonly logger: Logger,
    private readonly cfg: EngineConfig,
  ) {}

  get currentStatus(): SaleStatus {
    return this.status;
  }

  /** Event-driven update path (PRD §17: prefer push when available). */
  handlePushUpdate(status: SaleStatus): void {
    this.update(status);
  }

  /**
   * Start adaptive polling until SALE_OPEN, SOLD_OUT, or kill switch.
   * Returns the final detected status.
   */
  async run(until: number): Promise<SaleStatus> {
    this.running = true;
    this.killed = false;
    try {
      // eslint-disable-next-line no-constant-condition
      while (true) {
        if (this.killed) return this.status;
        const status = await this.provider.checkSaleStatus();
        this.lastCheckMs = Date.now();
        this.update(status);
        if (status === "OPEN" || status === "SOLD_OUT") return status;
        const interval = adaptivePollInterval(until - Date.now(), this.cfg.polling);
        await sleep(interval);
      }
    } finally {
      this.running = false;
    }
  }

  stop(): void {
    this.killed = true;
  }

  get isRunning(): boolean {
    return this.running;
  }

  get lastCheckTimestamp(): number {
    return this.lastCheckMs;
  }

  private update(status: SaleStatus): void {
    const prev = this.status;
    this.status = status;
    if (prev !== status) {
      this.bus.emit("SALE_STATUS", { from: prev, to: status });
      this.logger.info("sale_status", { from: prev, to: status });
    }
    if (status === "OPEN" && prev !== "OPEN") {
      this.bus.emit("SALE_OPEN", { at: Date.now() });
      this.bus.emit("SALE_DETECTED", { status });
      this.logger.info("sale_open_detected");
    }
  }
}
