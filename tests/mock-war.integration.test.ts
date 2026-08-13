/**
 * Integration test against the Mock War Ticket Environment (PRD §57, §66).
 *
 * Scenarios covered (PRD §56):
 *   - sale closed → open (adaptive polling detects SALE_OPEN)
 *   - sale open + purchase success with autofill + rate limit + transient 5xx
 *   - sold out → automatic category fallback
 *   - CAPTCHA mock → user handoff / auto-complete
 *   - kill switch stops automation mid-wait
 *   - session expiry → re-login (AuthError path)
 */

import { describe, expect, it } from "vitest";
import { MockTicketProviderServer, type MockProviderOptions } from "../src/providers/mock/mock-server.js";
import { HttpTicketProvider } from "../src/providers/http-provider.js";
import { Orchestrator } from "../src/engines/orchestrator.js";
import { defaultEngineConfig, type EngineConfig } from "../src/core/config.js";

const CATEGORIES = [
  { category: "VIP A", price: 2_500_000, seats: 50, seatQuality: 95 },
  { category: "VIP B", price: 2_000_000, seats: 80, seatQuality: 90 },
  { category: "CAT 1", price: 1_500_000, seats: 200, seatQuality: 75 },
];

function makeConfig(saleStartEpochMs: number, overrides: Partial<EngineConfig> = {}): EngineConfig {
  return defaultEngineConfig({
    event: {
      name: "Mock War Test",
      provider: "mock",
      saleStart: {
        date: new Date(saleStartEpochMs).toISOString().slice(0, 10),
        time: new Date(saleStartEpochMs).toISOString().slice(11, 19),
        timezone: "UTC",
        epochMs: saleStartEpochMs,
      },
      ticket: { quantity: 2, maxPrice: 3_000_000 },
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
      identity: { type: "ID", value: "3171xxxxxxxxxxxx" },
      address: "Jl. Test 1",
      city: "Jakarta",
      postalCode: "12345",
    },
    ...overrides,
  });
}

async function setup(
  saleStartEpochMs: number,
  mockOpts: Partial<MockProviderOptions> = {},
  engineOverrides: Partial<EngineConfig> = {},
) {
  const server = new MockTicketProviderServer({
    categories: CATEGORIES,
    saleStartEpochMs,
    latencyRangeMs: [5, 30],
    transientFailureEveryNth: 7, // deterministic: exercises retry on transient 5xx
    rateLimitPerWindow: 30,
    rateLimitWindowMs: 1000,
    captchaProbability: 0.5,
    requireAuth: true,
    ...mockOpts,
  });
  await server.start();
  const provider = new HttpTicketProvider("mock", {
    baseUrl: server.baseUrl,
    login: { email: "user@example.com", password: "pw" },
  });
  const config = makeConfig(saleStartEpochMs, engineOverrides);
  const orchestrator = new Orchestrator(provider, config, { autoCompleteChallenge: true, waitTimeoutMs: 30_000 });
  return { server, provider, orchestrator, config };
}

describe("Mock war environment — happy path (PRD §57)", () => {
  it("warm session → detects SALE_OPEN → reserves → autofills → pays (success)", async () => {
    const saleStart = Date.now() + 2500;
    const { server, orchestrator } = await setup(saleStart);

    const events: string[] = [];
    for (const ev of ["SALE_OPEN", "TICKET_AVAILABLE", "RESERVATION_SUCCESS", "CHECKOUT_READY", "PURCHASE_SUCCESS"] as const) {
      orchestrator.bus.on(ev, () => events.push(ev));
    }

    const report = await orchestrator.run();

    expect(report.outcome).toBe("success");
    expect(report.selectedCategory).toBe("VIP A"); // highest preference
    expect(events).toContain("SALE_OPEN");
    expect(events).toContain("TICKET_AVAILABLE");
    expect(events).toContain("RESERVATION_SUCCESS");
    expect(events).toContain("CHECKOUT_READY");
    expect(events).toContain("PURCHASE_SUCCESS");

    const telemetry = orchestrator.telemetry.snapshot();
    expect(telemetry.sessionState).toBe("ACTIVE");
    expect(telemetry.checkoutState).toBe("SUCCESS");
    expect(telemetry.requestCount).toBeGreaterThan(0);

    await server.close();
  }, 30_000);
});

describe("Mock war environment — fallback (PRD §19, §36)", () => {
  it("falls back to the next preference when the first is sold out", async () => {
    const saleStart = Date.now() + 1500;
    const { server, orchestrator } = await setup(saleStart);
    // Force VIP A sold out before the sale opens; keep others available.
    server.setSeats("VIP A", 0);

    const report = await orchestrator.run();
    expect(report.outcome).toBe("success");
    expect(report.selectedCategory).toBe("VIP B"); // priority 2 fallback
    await server.close();
  }, 30_000);

  it("reports no_ticket when every preference is sold out", async () => {
    const saleStart = Date.now() + 1500;
    const { server, orchestrator } = await setup(saleStart, { forceSoldOut: true });
    const report = await orchestrator.run();
    expect(["no_ticket", "sold_out"]).toContain(report.outcome);
    await server.close();
  }, 30_000);
});

describe("Mock war environment — security challenge (PRD §39, §57)", () => {
  it("hands off to the user, then resumes and completes purchase", async () => {
    const saleStart = Date.now() + 1500;
    // Force a challenge on every checkout submit.
    const { server, orchestrator } = await setup(saleStart, { captchaProbability: 1 });
    let challenged = 0;
    orchestrator.bus.on("SECURITY_CHALLENGE", () => challenged++);

    const report = await orchestrator.run();
    expect(report.outcome).toBe("success");
    expect(challenged).toBeGreaterThanOrEqual(1);
    expect(orchestrator.checkout.succeeded).toBe(true);
    await server.close();
  }, 30_000);
});

describe("Mock war environment — kill switch (PRD §45)", () => {
  it("STOP ALL AUTOMATION stops a pending wait", async () => {
    const saleStart = Date.now() + 60_000; // far in the future
    const { server, orchestrator } = await setup(saleStart);

    let killedEvent = 0;
    orchestrator.bus.on("KILLED", () => killedEvent++);

    const runPromise = orchestrator.run();
    setTimeout(() => orchestrator.stopAll(), 800);

    const report = await runPromise;
    expect(report.outcome).toBe("killed");
    expect(killedEvent).toBe(1);
    await server.close();
  }, 30_000);
});

describe("Mock war environment — session expiry recovery (PRD §11, §47)", () => {
  it("re-authenticates after an AuthError and continues", async () => {
    const saleStart = Date.now() + 1500;
    const { server, provider, orchestrator } = await setup(saleStart);
    // Break the session after warm-up so reservation hits a 401 once.
    let sabotage = false;
    const origReserve = provider.reserve.bind(provider);
    provider.reserve = async (category, quantity) => {
      if (!sabotage) {
        sabotage = true;
        throw new (await import("../src/providers/types.js")).AuthError("session expired");
      }
      return origReserve(category, quantity);
    };

    const report = await orchestrator.run();
    expect(report.outcome).toBe("success");
    expect(orchestrator.session.isActive).toBe(true);
    await server.close();
  }, 30_000);
});
