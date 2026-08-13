/**
 * Playwright provider adapter (PRD §54, §51).
 *
 * Drives a real provider website through the persistent browser context using
 * cached selectors (PRD §14, §15). Requires installed Playwright browsers
 * (`npx playwright install chromium`). Safe to keep as a compile-time unit in
 * environments without browsers — the mock/HTTP path does not need it.
 */

import type { Page } from "playwright";
import type { SaleStatus } from "../engines/sale-detector.js";
import type { CategoryAvailability } from "../engines/ticket-engine.js";
import { SelectorCache } from "../engines/selector-cache.js";
import {
  AuthError,
  CaptchaError,
  OutOfStockError,
  SelectorError,
  TransientError,
  type ChallengeInfo,
  type CheckoutInfo,
  type PaymentResult,
  type ReservationResult,
  type SubmitResult,
  type TicketProvider,
} from "./types.js";

export interface PlaywrightProviderConfig {
  url: string;
  /** Logical element → ordered selectors (PRD §14). */
  selectors: Record<string, string[]>;
  fieldSelectors: Record<string, string[]>;
  login?: { usernameSelector: string; passwordSelector: string; submitSelector: string; username: string; password: string };
}

export class PlaywrightTicketProvider implements TicketProvider {
  readonly id: string;
  readonly selectors = new SelectorCache();
  private readonly config: PlaywrightProviderConfig;
  private page: Page;

  constructor(id: string, page: Page, config: PlaywrightProviderConfig) {
    this.id = id;
    this.page = page;
    this.config = config;
    for (const [element, sels] of Object.entries(config.selectors)) this.selectors.register(element, sels);
  }

  private async find(element: string): Promise<string> {
    const selector = await this.selectors.resolve(element, async (sel) => {
      try {
        return (await this.page.locator(sel).count()) > 0;
      } catch {
        return false;
      }
    });
    if (!selector) throw new SelectorError(`logical element "${element}" not found`);
    return selector;
  }

  private async click(element: string): Promise<void> {
    const sel = await this.find(element);
    await this.page.locator(sel).first().click();
  }

  async authenticate(): Promise<void> {
    const { login } = this.config;
    if (!login) return;
    await this.click("login_button").catch(() => undefined);
    await this.page.locator(login.usernameSelector).fill(login.username);
    await this.page.locator(login.passwordSelector).fill(login.password);
    await this.page.locator(login.submitSelector).click();
  }

  async validateSession(): Promise<boolean> {
    try {
      const sel = await this.find("logged_in_indicator");
      return sel !== undefined;
    } catch {
      return false;
    }
  }

  async isLoggedIn(): Promise<boolean> {
    return this.validateSession();
  }

  async checkSaleStatus(): Promise<SaleStatus> {
    const sel = await this.find("sale_status");
    const text = (await this.page.locator(sel).first().textContent())?.toLowerCase() ?? "";
    if (text.includes("open") || text.includes("tersedia")) return "OPEN";
    if (text.includes("sold out") || text.includes("habis")) return "SOLD_OUT";
    if (text.includes("prepar")) return "PREPARING";
    if (text.includes("pause") || text.includes("pause")) return "PAUSED";
    return "NOT_STARTED";
  }

  async getAvailability(): Promise<CategoryAvailability[]> {
    const sel = await this.find("availability_rows");
    const rows = this.page.locator(sel);
    const count = await rows.count();
    const out: CategoryAvailability[] = [];
    for (let i = 0; i < count; i++) {
      const row = rows.nth(i);
      const category = (await row.locator("[data-category]").first().textContent())?.trim() ?? "";
      const price = Number((await row.locator("[data-price]").first().textContent())?.replace(/[^\d]/g, "") ?? 0);
      const seats = Number((await row.locator("[data-seats]").first().textContent())?.replace(/[^\d]/g, "") ?? 0);
      const seatQuality = Number((await row.locator("[data-quality]").first().getAttribute("data-quality")) ?? 80);
      if (category) out.push({ category, price, seats, seatQuality });
    }
    return out;
  }

  async reserve(category: string, quantity: number): Promise<ReservationResult> {
    const rowSel = await this.find("category_row");
    const row = this.page.locator(rowSel).filter({ hasText: category });
    if ((await row.count()) === 0) throw new OutOfStockError(`category ${category} not found`);
    await row.locator(this.config.selectors["reserve_button"]?.[0] ?? "button.reserve").first().click();
    return { reservationId: `pw-${Date.now()}`, status: "reserved" };
  }

  async openCheckout(_reservationId: string): Promise<CheckoutInfo> {
    await this.click("checkout_button");
    return { checkoutId: `pw-checkout-${Date.now()}`, fields: [] };
  }

  async fillField(selector: string, value: string): Promise<boolean> {
    try {
      await this.page.locator(selector).first().fill(value);
      return true;
    } catch {
      return false;
    }
  }

  async submitCheckout(): Promise<SubmitResult> {
    await this.click("submit_checkout");
    return { status: "ok" };
  }

  async detectSecurityChallenge(): Promise<ChallengeInfo | undefined> {
    try {
      const sel = await this.find("captcha_indicator");
      return sel ? { kind: "captcha" } : undefined;
    } catch {
      return undefined;
    }
  }

  async completeChallenge(): Promise<void> {
    // The user solves the CAPTCHA in the visible browser; nothing to automate (PRD §39).
  }

  async pay(method: string): Promise<PaymentResult> {
    try {
      await this.click("pay_button");
      return { status: "paid" };
    } catch (err) {
      if (err instanceof Error && err.message.includes("not found")) return { status: "failed" };
      throw err;
    }
  }

  /** Force a transient navigation failure path for testing retry logic. */
  async simulateSlowNetwork(): Promise<void> {
    throw new TransientError("temporary browser navigation failure");
  }

  async close(): Promise<void> {
    // Page/context ownership belongs to the BrowserController.
  }
}

// Re-exported so provider errors stay uniform across adapters.
export { AuthError, CaptchaError, SelectorError, TransientError };
