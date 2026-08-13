/**
 * Telemetry engine (PRD §42, §43).
 *
 * Tracks: sale status, session status, browser status, provider latency,
 * request count, retry count, ticket availability, checkout progress,
 * selector health, rate-limit state.
 */

import { EventBus, type TicketrushEvent } from "../core/event-bus.js";
import type { SaleStatus } from "./sale-detector.js";
import type { SessionState } from "./session-manager.js";
import type { CheckoutState } from "./checkout-engine.js";

export interface LatencyStats {
  current: number;
  average: number;
  p95: number;
  p99: number;
  samples: number;
}

export interface TelemetrySnapshot {
  saleStatus: SaleStatus;
  sessionState: SessionState;
  checkoutState: CheckoutState;
  engineState: string;
  latency: LatencyStats;
  requestCount: number;
  retryCount: number;
  availability: { category: string; price: number; seats: number }[];
  selectorHitRate: number;
  rateLimit: { key: string; tokens: number }[];
  retriesByOp: Record<string, number>;
  startedAt: number;
}

export class TelemetryEngine {
  private saleStatus: SaleStatus = "UNKNOWN";
  private sessionState: SessionState = "UNKNOWN";
  private checkoutState: CheckoutState = "IDLE";
  private engineState = "IDLE";
  private latencies: number[] = [];
  private requestCount = 0;
  private retriesByOp: Record<string, number> = {};
  private availability: { category: string; price: number; seats: number }[] = [];
  private selectorHitRate = 1;
  private rateLimit: { key: string; tokens: number }[] = [];
  readonly startedAt = Date.now();
  private lastSnapshot?: TelemetrySnapshot;

  constructor(bus: EventBus) {
    bus.on("SALE_STATUS", (e) => {
      this.saleStatus = (e.payload as { to: SaleStatus }).to;
    });
    bus.on("SESSION_STATUS", (e) => {
      this.sessionState = (e.payload as { to: SessionState }).to;
    });
    bus.on("ENGINE_STATE", (e) => {
      const p = e.payload as { engine: string; from: string; to: string };
      if (p.engine === "checkout") this.checkoutState = p.to as CheckoutState;
      else this.engineState = p.to;
    });
  }

  recordLatency(ms: number): void {
    this.latencies.push(ms);
    if (this.latencies.length > 1000) this.latencies.shift();
  }

  recordRequest(): void {
    this.requestCount++;
  }

  recordRetry(op: string): void {
    this.retriesByOp[op] = (this.retriesByOp[op] ?? 0) + 1;
  }

  setAvailability(a: { category: string; price: number; seats: number }[]): void {
    this.availability = a;
  }

  setSelectorHitRate(rate: number): void {
    this.selectorHitRate = rate;
  }

  setRateLimit(state: { key: string; tokens: number }[]): void {
    this.rateLimit = state;
  }

  snapshot(): TelemetrySnapshot {
    const sorted = [...this.latencies].sort((a, b) => a - b);
    const avg = sorted.length ? sorted.reduce((a, b) => a + b, 0) / sorted.length : 0;
    const pct = (p: number) => {
      if (sorted.length === 0) return 0;
      return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] ?? 0;
    };
    this.lastSnapshot = {
      saleStatus: this.saleStatus,
      sessionState: this.sessionState,
      checkoutState: this.checkoutState,
      engineState: this.engineState,
      latency: {
        current: sorted.length ? sorted[sorted.length - 1] ?? 0 : 0,
        average: Math.round(avg * 10) / 10,
        p95: Math.round(pct(0.95) * 10) / 10,
        p99: Math.round(pct(0.99) * 10) / 10,
        samples: sorted.length,
      },
      requestCount: this.requestCount,
      retryCount: Object.values(this.retriesByOp).reduce((a, b) => a + b, 0),
      availability: [...this.availability],
      selectorHitRate: this.selectorHitRate,
      rateLimit: [...this.rateLimit],
      retriesByOp: { ...this.retriesByOp },
      startedAt: this.startedAt,
    };
    return this.lastSnapshot;
  }
}
