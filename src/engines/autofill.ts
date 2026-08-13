/**
 * Fast autofill engine (PRD §23, §24).
 *
 * - Field mapping cache: buyer.name → input[name="full_name"], etc. Mapping is
 *   discovered once and cached, so field discovery is never repeated on the
 *   critical path (PRD §24, §25).
 * - Target: <200ms internal autofill overhead.
 * - Sensitive payment data (CVV/OTP/raw card) is never handled here (PRD §40).
 */

import type { BuyerProfile } from "../core/config.js";
import { Logger } from "../utils/logger.js";

export interface FieldMap {
  [logicalField: string]: string[]; // ordered selectors
}

export interface AutofillTarget {
  /** Fill a single field; returns true on success. */
  fill(field: string, value: string): Promise<boolean>;
  /** Continue/submit the checkout form. */
  continue(): Promise<void>;
}

export const BUYER_FIELDS = ["name", "email", "phone", "identityType", "identityValue", "address", "city", "postalCode"] as const;
export type BuyerField = (typeof BUYER_FIELDS)[number];

export class FieldMappingCache {
  private maps = new Map<string, FieldMap>();

  /** Set/override the field map for a provider (PRD §24). */
  set(provider: string, map: FieldMap): void {
    this.maps.set(provider, map);
  }

  get(provider: string): FieldMap | undefined {
    return this.maps.get(provider);
  }

  /** Discover a map once for a provider using a probe; cached afterwards. */
  async ensure(provider: string, probe: (logical: BuyerField) => Promise<string[] | undefined>): Promise<FieldMap> {
    const existing = this.maps.get(provider);
    if (existing) return existing;
    const map: FieldMap = {};
    for (const field of BUYER_FIELDS) {
      const selectors = await probe(field);
      if (selectors && selectors.length > 0) map[field] = selectors;
    }
    this.maps.set(provider, map);
    return map;
  }
}

export class AutofillEngine {
  constructor(
    private readonly fieldCache: FieldMappingCache,
    private readonly logger: Logger,
  ) {}

  /**
   * Fill the buyer profile into the checkout form via the target. Returns the
   * elapsed internal overhead (target <200ms).
   */
  async fill(provider: string, buyer: BuyerProfile, target: AutofillTarget): Promise<number> {
    const start = performance.now();
    const map = this.fieldCache.get(provider);
    if (!map) throw new Error(`No field mapping cached for provider "${provider}"`);

    const values: Record<BuyerField, string> = {
      name: buyer.name,
      email: buyer.email,
      phone: buyer.phone,
      identityType: buyer.identity.type,
      identityValue: buyer.identity.value,
      address: buyer.address ?? "",
      city: buyer.city ?? "",
      postalCode: buyer.postalCode ?? "",
    };

    for (const field of BUYER_FIELDS) {
      const selectors = map[field];
      if (!selectors || selectors.length === 0) continue;
      const value = values[field];
      if (!value) continue;
      for (const sel of selectors) {
        if (await target.fill(sel, value)) break;
      }
    }
    await target.continue();
    const elapsed = performance.now() - start;
    this.logger.debug("autofill_done", { elapsedMs: Math.round(elapsed) });
    return elapsed;
  }
}
