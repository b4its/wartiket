/**
 * Selector cache + failover (PRD §14, §15, §24).
 *
 * Maps logical elements to an ordered list of selectors (primary + fallbacks).
 * Each selector keeps a health score. Lookups are cached so the browser never
 * re-discovers the DOM on the critical path (<10ms cached, >95% hit target).
 *
 * This module is provider-agnostic: it stores selector strings + health; the
 * browser/provider layer resolves them against the real page.
 */

export interface SelectorSet {
  /** Logical element name, e.g. "checkout_button". */
  element: string;
  selectors: string[];
}

export interface SelectorHealth {
  element: string;
  selector: string;
  score: number;
  hits: number;
  misses: number;
}

const DEFAULT_HEALTH: Record<number, number> = { 0: 100, 1: 80, 2: 65 };

export class SelectorCache {
  private cache = new Map<string, SelectorSet>();
  private health = new Map<string, SelectorHealth>();

  register(element: string, selectors: string[]): void {
    if (selectors.length === 0) throw new Error(`Selector "${element}" needs at least one selector`);
    this.cache.set(element, { element, selectors });
    selectors.forEach((sel, i) => {
      const key = `${element}::${sel}`;
      if (!this.health.has(key)) {
        this.health.set(key, { element, selector: sel, score: DEFAULT_HEALTH[i] ?? 50, hits: 0, misses: 0 });
      }
    });
  }

  /** Ordered selectors for a logical element, most stable first (PRD §15). */
  getOrdered(element: string): string[] | undefined {
    const set = this.cache.get(element);
    if (!set) return undefined;
    return [...set.selectors].sort(
      (a, b) => (this.health.get(`${element}::${b}`)?.score ?? 0) - (this.health.get(`${element}::${a}`)?.score ?? 0),
    );
  }

  recordHit(element: string, selector: string): void {
    const key = `${element}::${selector}`;
    const h = this.health.get(key);
    if (!h) return;
    h.hits++;
    h.score = Math.min(100, h.score + 1);
  }

  recordMiss(element: string, selector: string): void {
    const key = `${element}::${selector}`;
    const h = this.health.get(key);
    if (!h) return;
    h.misses++;
    h.score = Math.max(0, h.score - 10);
  }

  getHealth(): SelectorHealth[] {
    return [...this.health.values()];
  }

  get hitRate(): number {
    let hits = 0;
    let total = 0;
    for (const h of this.health.values()) {
      hits += h.hits;
      total += h.hits + h.misses;
    }
    return total === 0 ? 1 : hits / total;
  }

  /** Resolve a logical element by trying selectors in order (PRD §15 failover). */
  async resolve(
    element: string,
    probe: (selector: string) => Promise<boolean>,
  ): Promise<string | undefined> {
    const ordered = this.getOrdered(element);
    if (!ordered) return undefined;
    for (const sel of ordered) {
      const ok = await probe(sel);
      if (ok) {
        this.recordHit(element, sel);
        return sel;
      }
      this.recordMiss(element, sel);
    }
    return undefined;
  }
}
