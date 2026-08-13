import { describe, expect, it } from "vitest";
import { parseEngineConfig, parseEventConfig, parseBuyerProfile } from "../src/core/config.js";
import { adaptivePollInterval } from "../src/engines/sale-detector.js";

describe("Configuration (PRD §9, §25 precomputation)", () => {
  const validYaml = {
    event: {
      name: "Concert XYZ",
      provider: "ProviderA",
      saleStart: { date: "2026-10-01", time: "10:00:00", timezone: "Asia/Makassar" },
      ticket: { quantity: 2, maxPrice: 3000000 },
      preferences: [
        { category: "VIP A", priority: 1 },
        { category: "VIP B", priority: 2 },
        { category: "CAT 1", priority: 3 },
      ],
    },
    buyer: {
      name: "User Name",
      email: "user@example.com",
      phone: "+6281234567890",
      identity: { type: "ID", value: "encrypted" },
    },
  };

  it("parses and validates a valid config, precomputing sale epochMs", () => {
    const cfg = parseEngineConfig(validYaml);
    expect(cfg.event.name).toBe("Concert XYZ");
    expect(cfg.event.preferences[0]).toEqual({ category: "VIP A", priority: 1 });
    expect(cfg.event.saleStart.epochMs).toBeGreaterThan(0);
    expect(cfg.event.ticket.quantity).toBe(2);
  });

  it("sorts preferences by priority", () => {
    const cfg = parseEngineConfig({
      ...validYaml,
      event: { ...validYaml.event, preferences: [{ category: "CAT 1", priority: 3 }, { category: "VIP A", priority: 1 }] },
    });
    expect(cfg.event.preferences.map((p) => p.category)).toEqual(["VIP A", "CAT 1"]);
  });

  it("rejects missing/invalid fields", () => {
    expect(() => parseEventConfig({ name: "X" })).toThrow();
    expect(() => parseEventConfig({ name: "X", provider: "P", saleStart: {}, ticket: {}, preferences: [] })).toThrow();
    expect(() => parseBuyerProfile({ name: "X" })).toThrow();
    expect(() =>
      parseEngineConfig({
        ...validYaml,
        event: { ...validYaml.event, preferences: [{ category: "A", priority: 1 }, { category: "B", priority: 1 }] },
      }),
    ).toThrow(/unique priorities/);
  });

  it("applies polling configuration", () => {
    const cfg = parseEngineConfig({
      ...validYaml,
      polling: { over60MinMs: 5000, over30MinMs: 3000, over10MinMs: 2000, over2MinMs: 1000, under2MinMs: 250 },
    });
    expect(cfg.polling.over60MinMs).toBe(5000);
  });
});

describe("Adaptive polling (PRD §17)", () => {
  const polling = { over60MinMs: 60000, over30MinMs: 30000, over10MinMs: 10000, over2MinMs: 5000, under2MinMs: 1000 };

  it("uses the right interval per time bucket", () => {
    expect(adaptivePollInterval(61 * 60_000, polling)).toBe(60_000);
    expect(adaptivePollInterval(45 * 60_000, polling)).toBe(30_000);
    expect(adaptivePollInterval(20 * 60_000, polling)).toBe(10_000);
    expect(adaptivePollInterval(5 * 60_000, polling)).toBe(5_000);
    expect(adaptivePollInterval(90_000, polling)).toBe(1_000);
  });
});
