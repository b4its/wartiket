/**
 * Ticket preference + scoring engine (PRD §19, §20).
 *
 * - Selects the highest-priority category that is available and within budget.
 * - Within a preference tier, optional scoring refines the pick:
 *   score = priority_score + price_score + availability_score + seat_quality_score
 * - Emits TICKET_AVAILABLE / TICKET_SELECTED events.
 */

import { EventBus, type TicketrushEvent } from "../core/event-bus.js";
import { Logger } from "../utils/logger.js";
import type { TicketPreference, EngineConfig } from "../core/config.js";

export interface CategoryAvailability {
  category: string;
  price: number;
  seats: number;
  /** 0..100 seat quality (optional scoring input). */
  seatQuality?: number;
}

export interface SelectedTicket {
  category: string;
  price: number;
  seats: number;
  preferencePriority: number;
  score?: number;
}

export class TicketEngine {
  constructor(
    private readonly cfg: EngineConfig,
    private readonly bus: EventBus,
    private readonly logger: Logger,
  ) {}

  /**
   * Choose the best available category following the preference list (PRD §19
   * fallback) then scoring (PRD §20). Returns undefined when nothing fits.
   */
  selectBest(availability: CategoryAvailability[]): SelectedTicket | undefined {
    const prefs = [...this.cfg.event.preferences].sort((a, b) => a.priority - b.priority);
    const byCategory = new Map(availability.map((a) => [a.category, a]));
    const budget = this.cfg.event.ticket.maxPrice;

    for (const pref of prefs) {
      const cand = byCategory.get(pref.category);
      if (!cand) continue; // category not offered
      if (cand.seats <= 0) continue; // sold out (fallback, PRD §19)
      if (cand.price > budget) continue; // over budget
      const pick = this.scoreWithin(cand, pref, availability);
      this.logger.info("ticket_selected", {
        category: pick.category,
        price: pick.price,
        priority: pref.priority,
        score: pick.score,
      });
      this.bus.emit("TICKET_AVAILABLE", { category: pick.category, price: pick.price });
      this.bus.emit("TICKET_SELECTED", pick);
      return pick;
    }
    this.logger.warn("no_ticket_available", { availability: availability.map((a) => a.category) });
    return undefined;
  }

  private scoreWithin(
    base: CategoryAvailability,
    pref: TicketPreference,
    all: CategoryAvailability[],
  ): SelectedTicket & { score: number } {
    // Priority score: highest priority (1) → 100.
    const priorityScore = Math.max(0, 100 - (pref.priority - 1) * 10);
    const priceScore = this.priceScore(base.price, this.cfg.event.ticket.maxPrice);
    const availabilityScore = Math.min(100, base.seats * 5); // more seats = better margin
    const seatQuality = base.seatQuality ?? 80;
    const score = priorityScore + priceScore + availabilityScore + seatQuality;
    return {
      category: base.category,
      price: base.price,
      seats: base.seats,
      preferencePriority: pref.priority,
      score,
    };
  }

  private priceScore(price: number, maxPrice: number): number {
    if (maxPrice <= 0) return 100;
    return Math.max(0, Math.round(100 - (price / maxPrice) * 100));
  }
}

/** Exposed for unit tests: computes PRD §20 score breakdown. */
export function computeScore(input: {
  priorityScore: number;
  priceScore: number;
  availabilityScore: number;
  seatQualityScore: number;
}): number {
  return input.priorityScore + input.priceScore + input.availabilityScore + input.seatQualityScore;
}
