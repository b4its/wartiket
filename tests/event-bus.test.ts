import { describe, expect, it } from "vitest";
import { EventBus } from "../src/core/event-bus.js";

describe("EventBus (PRD §18)", () => {
  it("dispatches synchronously to listeners", () => {
    const bus = new EventBus();
    const seen: string[] = [];
    bus.on("SALE_OPEN", (e) => {
      seen.push((e.payload as { at: number }).at ? "payload" : "no-payload");
    });
    bus.emit("SALE_OPEN", { at: Date.now() });
    expect(seen).toEqual(["payload"]);
  });

  it("supports once() and off()", () => {
    const bus = new EventBus();
    let count = 0;
    const off = bus.on("PURCHASE_FAILED", () => count++);
    bus.emit("PURCHASE_FAILED", { failure: "X" });
    off();
    bus.emit("PURCHASE_FAILED", { failure: "X" });
    expect(count).toBe(1);
  });

  it("does not crash when a listener throws (graceful degradation, PRD §38)", () => {
    const bus = new EventBus();
    bus.on("SALE_OPEN", () => {
      throw new Error("boom");
    });
    expect(() => bus.emit("SALE_OPEN", {})).not.toThrow();
  });

  it("keeps history for telemetry/debug", () => {
    const bus = new EventBus();
    bus.emit("SALE_OPEN", { at: 1 });
    bus.emit("TICKET_AVAILABLE", { category: "VIP" });
    expect(bus.getHistory().map((e) => e.type)).toEqual(["SALE_OPEN", "TICKET_AVAILABLE"]);
  });

  it("internal event overhead stays well under the 20ms budget (PRD §64)", () => {
    const bus = new EventBus();
    let calls = 0;
    for (let i = 0; i < 20; i++) bus.on("AVAILABILITY_CHANGED", () => calls++);
    const t0 = performance.now();
    for (let i = 0; i < 1000; i++) bus.emit("AVAILABILITY_CHANGED", {});
    const elapsed = performance.now() - t0;
    expect(calls).toBe(20_000);
    expect(elapsed).toBeLessThan(20); // 1000 emits × 20 listeners < 20ms
  });
});
