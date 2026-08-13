/**
 * Event configuration (PRD §9), buyer profile (PRD §23) and run profiles
 * (PRD §48). Loaded from YAML, validated eagerly so that nothing is parsed on
 * the sale critical path (PRD §25 "Checkout Precomputation", §49).
 */

import { readFileSync } from "node:fs";
import { parse as parseYaml } from "yaml";
import { zonedTimeToEpochMs } from "../utils/time.js";

export interface TicketPreference {
  category: string;
  priority: number;
}

export interface EventConfig {
  name: string;
  provider: string;
  saleStart: {
    date: string; // YYYY-MM-DD
    time: string; // HH:MM:SS
    timezone: string; // IANA, e.g. Asia/Makassar
    epochMs: number; // precomputed (PRD §25)
  };
  ticket: {
    quantity: number;
    maxPrice: number;
  };
  preferences: TicketPreference[];
}

export interface BuyerProfile {
  name: string;
  email: string;
  phone: string;
  identity: { type: string; value: string };
  address?: string;
  city?: string;
  postalCode?: string;
}

export type RunProfile = "balanced" | "performance" | "debug";

export interface EngineConfig {
  event: EventConfig;
  buyer: BuyerProfile;
  runProfile: RunProfile;
  providerBaseUrl?: string;
  /** Polling windows (PRD §17). Keys are lower bounds in minutes. */
  polling: {
    over60MinMs: number;
    over30MinMs: number;
    over10MinMs: number;
    over2MinMs: number;
    under2MinMs: number;
  };
  retry: {
    baseDelayMs: number;
    jitterMs: number;
    budgets: Record<string, number>; // e.g. availability_check: 5
  };
  rateLimit: {
    capacity: number;
    refillPerSec: number;
  };
  concurrency: {
    availabilityWorkers: number;
    checkoutWorkers: number;
    telemetryWorkers: number;
    notificationWorkers: number;
  };
}

export function defaultPolling(): EngineConfig["polling"] {
  return { over60MinMs: 60_000, over30MinMs: 30_000, over10MinMs: 10_000, over2MinMs: 5_000, under2MinMs: 1_000 };
}

export function defaultEngineConfig(partial?: Partial<EngineConfig>): EngineConfig {
  return {
    event: partial?.event ?? (undefined as never),
    buyer: partial?.buyer ?? (undefined as never),
    runProfile: partial?.runProfile ?? "balanced",
    providerBaseUrl: partial?.providerBaseUrl,
    polling: partial?.polling ?? defaultPolling(),
    retry: partial?.retry ?? { baseDelayMs: 250, jitterMs: 100, budgets: { availability_check: 5, checkout_navigation: 3, reservation: 2 } },
    rateLimit: partial?.rateLimit ?? { capacity: 10, refillPerSec: 2 },
    concurrency: partial?.concurrency ?? { availabilityWorkers: 1, checkoutWorkers: 1, telemetryWorkers: 1, notificationWorkers: 2 },
  };
}

export function parseEventConfig(raw: unknown): EventConfig {
  if (!raw || typeof raw !== "object") throw new Error("Invalid event config");
  const e = raw as Record<string, unknown>;
  if (typeof e.name !== "string" || !e.name) throw new Error("event.name is required");
  if (typeof e.provider !== "string" || !e.provider) throw new Error("event.provider is required");

  const sale = e.saleStart as Record<string, unknown> | undefined;
  if (!sale || typeof sale.date !== "string" || typeof sale.time !== "string" || typeof sale.timezone !== "string") {
    throw new Error("event.saleStart.{date,time,timezone} are required");
  }
  const epochMs = zonedTimeToEpochMs(sale.date, sale.time, sale.timezone);

  const ticket = e.ticket as Record<string, unknown> | undefined;
  if (!ticket) throw new Error("event.ticket is required");
  const quantity = Number(ticket.quantity);
  const maxPrice = Number(ticket.maxPrice);
  if (!Number.isInteger(quantity) || quantity < 1) throw new Error("event.ticket.quantity must be a positive integer");
  if (!Number.isFinite(maxPrice) || maxPrice < 0) throw new Error("event.ticket.maxPrice must be a number");

  const prefs = Array.isArray(e.preferences) ? e.preferences : [];
  if (prefs.length === 0) throw new Error("event.preferences must not be empty");
  const preferences: TicketPreference[] = prefs.map((p, i) => {
    const pp = p as Record<string, unknown>;
    if (typeof pp.category !== "string" || typeof pp.priority !== "number") {
      throw new Error(`preferences[${i}] must have category + priority`);
    }
    return { category: pp.category, priority: pp.priority };
  });
  // Validate unique priorities
  const priorities = new Set(preferences.map((p) => p.priority));
  if (priorities.size !== preferences.length) throw new Error("preferences must have unique priorities");

  return {
    name: e.name,
    provider: e.provider,
    saleStart: { date: sale.date, time: sale.time, timezone: sale.timezone, epochMs },
    ticket: { quantity, maxPrice },
    preferences: preferences.sort((a, b) => a.priority - b.priority),
  };
}

export function parseBuyerProfile(raw: unknown): BuyerProfile {
  if (!raw || typeof raw !== "object") throw new Error("Invalid buyer profile");
  const b = raw as Record<string, unknown>;
  if (typeof b.name !== "string" || !b.name) throw new Error("buyer.name is required");
  if (typeof b.email !== "string" || !b.email.includes("@")) throw new Error("buyer.email is required");
  if (typeof b.phone !== "string" || !b.phone) throw new Error("buyer.phone is required");
  const identity = b.identity as Record<string, unknown> | undefined;
  if (!identity || typeof identity.type !== "string" || typeof identity.value !== "string") {
    throw new Error("buyer.identity.{type,value} are required");
  }
  return {
    name: b.name,
    email: b.email,
    phone: b.phone,
    identity: { type: identity.type, value: identity.value },
    address: typeof b.address === "string" ? b.address : undefined,
    city: typeof b.city === "string" ? b.city : undefined,
    postalCode: typeof b.postalCode === "string" ? b.postalCode : undefined,
  };
}

export function parseEngineConfig(raw: unknown): EngineConfig {
  if (!raw || typeof raw !== "object") throw new Error("Invalid engine config");
  const e = raw as Record<string, unknown>;
  const event = parseEventConfig(e.event);
  const buyer = parseBuyerProfile(e.buyer);
  const runProfile: RunProfile =
    e.runProfile === "performance" || e.runProfile === "debug" || e.runProfile === "balanced"
      ? e.runProfile
      : "balanced";

  const cfg = defaultEngineConfig({ event, buyer, runProfile });
  if (typeof e.providerBaseUrl === "string") cfg.providerBaseUrl = e.providerBaseUrl;
  if (e.polling && typeof e.polling === "object") {
    const p = e.polling as Record<string, unknown>;
    cfg.polling = {
      over60MinMs: toNum(p.over60MinMs, cfg.polling.over60MinMs),
      over30MinMs: toNum(p.over30MinMs, cfg.polling.over30MinMs),
      over10MinMs: toNum(p.over10MinMs, cfg.polling.over10MinMs),
      over2MinMs: toNum(p.over2MinMs, cfg.polling.over2MinMs),
      under2MinMs: toNum(p.under2MinMs, cfg.polling.under2MinMs),
    };
  }
  if (e.retry && typeof e.retry === "object") {
    const r = e.retry as Record<string, unknown>;
    cfg.retry = {
      baseDelayMs: toNum(r.baseDelayMs, cfg.retry.baseDelayMs),
      jitterMs: toNum(r.jitterMs, cfg.retry.jitterMs),
      budgets: r.budgets && typeof r.budgets === "object" ? { ...cfg.retry.budgets, ...(r.budgets as Record<string, number>) } : cfg.retry.budgets,
    };
  }
  return cfg;
}

export function loadEngineConfig(path: string): EngineConfig {
  const content = readFileSync(path, "utf8");
  return parseEngineConfig(parseYaml(content));
}

function toNum(v: unknown, fallback: number): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}
