import { describe, expect, it } from "vitest";
import { TicketEngine, computeScore } from "../src/engines/ticket-engine.js";
import { EventBus } from "../src/core/event-bus.js";
import { Logger } from "../src/utils/logger.js";
import { defaultEngineConfig, type EngineConfig } from "../src/core/config.js";

function cfg(overrides?: Partial<EngineConfig>): EngineConfig {
  const base = defaultEngineConfig({
    event: {
      name: "E",
      provider: "mock",
      saleStart: { date: "2026-01-01", time: "10:00:00", timezone: "UTC", epochMs: 0 },
      ticket: { quantity: 2, maxPrice: 3_000_000 },
      preferences: [
        { category: "VIP A", priority: 1 },
        { category: "VIP B", priority: 2 },
        { category: "CAT 1", priority: 3 },
      ],
    },
    buyer: { name: "U", email: "u@e.com", phone: "+62", identity: { type: "ID", value: "x" } },
  });
  return overrides ? { ...base, ...overrides } : base;
}

describe("Ticket preference engine (PRD §19)", () => {
  it("selects the highest-priority available category within budget", () => {
    const engine = new TicketEngine(cfg(), new EventBus(), new Logger());
    const pick = engine.selectBest([
      { category: "VIP A", price: 2_500_000, seats: 0, seatQuality: 95 },
      { category: "VIP B", price: 2_000_000, seats: 80, seatQuality: 90 },
      { category: "CAT 1", price: 1_500_000, seats: 200, seatQuality: 75 },
    ]);
    expect(pick?.category).toBe("VIP B");
  });

  it("falls back automatically when the first preference is sold out (PRD §19)", () => {
    const engine = new TicketEngine(cfg(), new EventBus(), new Logger());
    const pick = engine.selectBest([
      { category: "VIP A", price: 2_500_000, seats: 0 },
      { category: "VIP B", price: 2_000_000, seats: 0 },
      { category: "CAT 1", price: 1_500_000, seats: 5 },
    ]);
    expect(pick?.category).toBe("CAT 1");
  });

  it("skips categories over budget", () => {
    const engine = new TicketEngine(cfg(), new EventBus(), new Logger());
    const pick = engine.selectBest([
      { category: "VIP A", price: 5_000_000, seats: 10 },
      { category: "CAT 1", price: 1_500_000, seats: 2 },
    ]);
    expect(pick?.category).toBe("CAT 1");
  });

  it("returns undefined when nothing matches", () => {
    const engine = new TicketEngine(cfg(), new EventBus(), new Logger());
    const pick = engine.selectBest([{ category: "VIP A", price: 2_500_000, seats: 0 }]);
    expect(pick).toBeUndefined();
  });

  it("emits TICKET_AVAILABLE + TICKET_SELECTED events", () => {
    const bus = new EventBus();
    const events: string[] = [];
    bus.on("TICKET_AVAILABLE", () => events.push("available"));
    bus.on("TICKET_SELECTED", () => events.push("selected"));
    const engine = new TicketEngine(cfg(), bus, new Logger());
    engine.selectBest([{ category: "CAT 1", price: 1_000_000, seats: 10 }]);
    expect(events).toEqual(["available", "selected"]);
  });
});

describe("Ticket scoring engine (PRD §20)", () => {
  it("score = priority + price + availability + seat quality", () => {
    expect(computeScore({ priorityScore: 100, priceScore: 75, availabilityScore: 40, seatQualityScore: 95 })).toBe(310);
  });

  it("scores correctly inside selection", () => {
    const engine = new TicketEngine(cfg(), new EventBus(), new Logger());
    const pick = engine.selectBest([{ category: "VIP A", price: 1_000_000, seats: 20, seatQuality: 95 }]);
    expect(pick?.score).toBeDefined();
    // priority 100 + price (100 - 1/3*100 = 67) + availability (20*5 = 100) + seat 95 = 362
    expect(pick?.score).toBe(362);
  });
});
