import { describe, expect, it } from "vitest";
import { SelectorCache } from "../src/engines/selector-cache.js";

describe("SelectorCache + failover (PRD §14, §15)", () => {
  it("registers primary + fallback selectors with default health (100/80/65)", () => {
    const sc = new SelectorCache();
    sc.register("checkout_button", ["button[data-action=checkout]", "button.checkout", "text=Checkout"]);
    const health = sc.getHealth();
    expect(health.map((h) => h.score)).toEqual([100, 80, 65]);
  });

  it("fails over primary → fallback when the primary is missing (PRD §15)", async () => {
    const sc = new SelectorCache();
    sc.register("checkout_button", ["button#primary", "button.fallback"]);
    const found = await sc.resolve("checkout_button", async (sel) => sel === "button.fallback");
    expect(found).toBe("button.fallback");
  });

  it("promotes the most stable selector and records health", async () => {
    const sc = new SelectorCache();
    sc.register("btn", ["#a", "#b"]);
    // #a fails repeatedly, #b works
    for (let i = 0; i < 5; i++) {
      await sc.resolve("btn", async (sel) => sel === "#b");
    }
    const ordered = sc.getOrdered("btn");
    expect(ordered).toEqual(["#b", "#a"]);
    expect(sc.hitRate).toBeGreaterThan(0.7); // stabilised on the reliable selector
    const health = sc.getHealth();
    expect(health.find((h) => h.selector === "#b")!.score).toBeGreaterThan(
      health.find((h) => h.selector === "#a")!.score,
    );
  });

  it("returns undefined for unknown elements and empty sets throw", () => {
    const sc = new SelectorCache();
    expect(sc.resolve("missing", async () => true)).resolves.toBeUndefined();
    expect(() => sc.register("empty", [])).toThrow();
  });

  it("cached lookup is fast (target <10ms)", async () => {
    const sc = new SelectorCache();
    sc.register("x", ["#x"]);
    await sc.resolve("x", async () => true);
    const t0 = performance.now();
    for (let i = 0; i < 1000; i++) await sc.resolve("x", async () => true);
    const per = (performance.now() - t0) / 1000;
    expect(per).toBeLessThan(10);
  });
});
