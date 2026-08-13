import { describe, expect, it } from "vitest";
import { FieldMappingCache, AutofillEngine, BUYER_FIELDS } from "../src/engines/autofill.js";
import { Logger } from "../src/utils/logger.js";
import type { BuyerProfile } from "../src/core/config.js";

const buyer: BuyerProfile = {
  name: "User Name",
  email: "user@example.com",
  phone: "+6281234567890",
  identity: { type: "ID", value: "3171xxxxxxxx" },
  address: "Jl. Example 1",
  city: "Jakarta",
  postalCode: "12345",
};

describe("Fast autofill (PRD §23, §24)", () => {
  it("fills every mapped field and continues", async () => {
    const cache = new FieldMappingCache();
    cache.set("mock", {
      name: ['input[name="full_name"]'],
      email: ['input[type="email"]'],
      phone: ['input[name="phone"]'],
      identityType: ['select[name="id_type"]'],
      identityValue: ['input[name="id_number"]'],
      address: ['input[name="address"]'],
      city: ['input[name="city"]'],
      postalCode: ['input[name="postal_code"]'],
    });
    const filled: Record<string, string> = {};
    let continued = false;
    const target = {
      fill: async (sel: string, value: string) => {
        filled[sel] = value;
        return true;
      },
      continue: async () => {
        continued = true;
      },
    };
    const engine = new AutofillEngine(cache, new Logger());
    const elapsed = await engine.fill("mock", buyer, target);
    expect(filled['input[name="full_name"]']).toBe("User Name");
    expect(filled['input[type="email"]']).toBe("user@example.com");
    expect(filled['input[name="id_number"]']).toBe("3171xxxxxxxx");
    expect(continued).toBe(true);
    // Target <200ms internal overhead (PRD §23, §64).
    expect(elapsed).toBeLessThan(200);
  });

  it("tries fallback selectors when the primary is missing", async () => {
    const cache = new FieldMappingCache();
    cache.set("mock", { name: ["#missing", 'input[name="full_name"]'] });
    const filled: string[] = [];
    const engine = new AutofillEngine(cache, new Logger());
    await engine.fill("mock", buyer, {
      fill: async (sel) => {
        filled.push(sel);
        return sel === 'input[name="full_name"]';
      },
      continue: async () => {},
    });
    expect(filled).toEqual(["#missing", 'input[name="full_name"]']);
  });

  it("discovers and caches field mappings once (PRD §24)", async () => {
    const cache = new FieldMappingCache();
    let probes = 0;
    const map = await cache.ensure("p1", async (field) => {
      probes++;
      if (field === "name") return ['input[name="full_name"]'];
      if (field === "email") return ['input[type="email"]'];
      return undefined;
    });
    const afterFirst = probes;
    const again = await cache.ensure("p1", async () => {
      probes++;
      return [];
    });
    expect(map.name).toEqual(['input[name="full_name"]']);
    expect(again).toBe(map); // cached, no re-discovery
    expect(afterFirst).toBe(BUYER_FIELDS.length); // every logical field probed once
    expect(probes).toBe(afterFirst); // second ensure hit the cache (0 extra probes)
    expect(BUYER_FIELDS.length).toBeGreaterThan(0);
  });
});
