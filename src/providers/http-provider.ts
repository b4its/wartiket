/**
 * HTTP provider adapter (PRD §54).
 *
 * Talks to any provider exposing the REST contract used by the mock ticket
 * server. Uses keep-alive connections (HTTP/1.1 connection reuse, PRD §28) via
 * undici's fetch, and maps HTTP statuses onto the error taxonomy used by the
 * error recovery matrix (PRD §47).
 */

import type { SaleStatus } from "../engines/sale-detector.js";
import type { CategoryAvailability } from "../engines/ticket-engine.js";
import {
  AuthError,
  CaptchaError,
  OutOfStockError,
  RateLimitError,
  TransientError,
  type ChallengeInfo,
  type CheckoutField,
  type CheckoutInfo,
  type PaymentResult,
  type ReservationResult,
  type SubmitResult,
  type TicketProvider,
} from "./types.js";

interface HttpOptions {
  baseUrl: string;
  login?: { email: string; password: string };
}

export class HttpTicketProvider implements TicketProvider {
  readonly id: string;
  private token?: string;
  private readonly baseUrl: string;
  private readonly loginCreds?: { email: string; password: string };
  private checkoutId?: string;

  constructor(id: string, options: HttpOptions) {
    this.id = id;
    this.baseUrl = options.baseUrl.replace(/\/$/, "");
    this.loginCreds = options.login;
  }

  private async request<T>(path: string, init?: RequestInit): Promise<T> {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (this.token) headers.Authorization = `Bearer ${this.token}`;
    let res: Response;
    try {
      res = await fetch(`${this.baseUrl}${path}`, { ...init, headers: { ...headers, ...(init?.headers as Record<string, string>) } });
    } catch (err) {
      throw new TransientError(`network error on ${path}: ${(err as Error).message}`);
    }
    const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    switch (res.status) {
      case 200:
        return body as T;
      case 401:
        throw new AuthError(String(body.error ?? "unauthorized"));
      case 409:
        throw new OutOfStockError(String(body.error ?? "out_of_stock"));
      case 412:
        throw new CaptchaError(String(body.challenge ?? "challenge"));
      case 429:
        throw new RateLimitError("rate_limited", Number(body.retryAfterMs ?? 5000));
      default:
        if (res.status >= 500) throw new TransientError(`server error ${res.status}: ${JSON.stringify(body)}`);
        throw new TransientError(`unexpected status ${res.status}: ${JSON.stringify(body)}`);
    }
  }

  async authenticate(): Promise<void> {
    if (!this.loginCreds) return;
    const res = await this.request<{ token: string }>("/api/auth/login", {
      method: "POST",
      body: JSON.stringify(this.loginCreds),
    });
    this.token = res.token;
  }

  async validateSession(): Promise<boolean> {
    if (!this.token) return false;
    try {
      const res = await this.request<{ valid: boolean }>("/api/session");
      return res.valid === true;
    } catch (err) {
      if (err instanceof AuthError) return false;
      throw err;
    }
  }

  async isLoggedIn(): Promise<boolean> {
    return this.validateSession();
  }

  async checkSaleStatus(): Promise<SaleStatus> {
    const res = await this.request<{ status: SaleStatus }>("/api/sale/status");
    return res.status;
  }

  async getAvailability(): Promise<CategoryAvailability[]> {
    const res = await this.request<{ categories: CategoryAvailability[] }>("/api/availability");
    return res.categories ?? [];
  }

  async reserve(category: string, quantity: number): Promise<ReservationResult> {
    const res = await this.request<ReservationResult>("/api/reserve", {
      method: "POST",
      body: JSON.stringify({ category, quantity }),
    });
    return res;
  }

  async openCheckout(reservationId: string): Promise<CheckoutInfo> {
    const res = await this.request<CheckoutInfo>("/api/checkout", {
      method: "POST",
      body: JSON.stringify({ reservationId }),
    });
    this.checkoutId = res.checkoutId;
    this.lastFields = res.fields ?? [];
    return res;
  }

  async fillField(selector: string, value: string): Promise<boolean> {
    if (!this.checkoutId) throw new Error("checkout not opened");
    await this.request("/api/checkout/fill", {
      method: "POST",
      body: JSON.stringify({ checkoutId: this.checkoutId, selector, value }),
    });
    return true;
  }

  async submitCheckout(): Promise<SubmitResult> {
    if (!this.checkoutId) throw new Error("checkout not opened");
    const res = await this.request<SubmitResult>("/api/checkout/submit", {
      method: "POST",
      body: JSON.stringify({ checkoutId: this.checkoutId }),
    });
    return res;
  }

  async detectSecurityChallenge(): Promise<ChallengeInfo | undefined> {
    // The REST contract surfaces challenges as 412 on submit; after that we
    // know a challenge is pending.
    return this.pendingChallenge ? { kind: "captcha" } : undefined;
  }

  async completeChallenge(): Promise<void> {
    if (!this.checkoutId) throw new Error("checkout not opened");
    await this.request("/api/checkout/challenge", {
      method: "POST",
      body: JSON.stringify({ checkoutId: this.checkoutId }),
    });
    this.pendingChallenge = false;
  }

  async pay(method: string): Promise<PaymentResult> {
    if (!this.checkoutId) throw new Error("checkout not opened");
    const res = await this.request<PaymentResult>("/api/payment", {
      method: "POST",
      body: JSON.stringify({ checkoutId: this.checkoutId, method }),
    });
    return res;
  }

  private lastFields: CheckoutField[] = [];
  private pendingChallenge = false;

  get lastCheckoutFields(): CheckoutField[] {
    return this.lastFields;
  }

  setPendingChallenge(v: boolean): void {
    this.pendingChallenge = v;
  }
}
