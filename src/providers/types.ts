/**
 * Provider adapter interface (PRD §54, §57).
 *
 * The core application is not tied to a single provider. A provider adapter
 * implements this interface; the mock ticket provider (for the safe testing
 * environment, PRD §57) and real providers (HTTP/Playwright) all conform.
 */

import type { SaleStatus } from "../engines/sale-detector.js";
import type { CategoryAvailability } from "../engines/ticket-engine.js";

export interface ReservationResult {
  reservationId: string;
  status: "reserved" | "sold_out" | "conflict";
}

export interface CheckoutField {
  logical: string;
  selectors: string[];
}

export interface CheckoutInfo {
  checkoutId: string;
  fields: CheckoutField[];
}

export interface SubmitResult {
  status: "ok" | "challenge" | "invalid";
  challenge?: string;
}

export interface PaymentResult {
  status: "paid" | "failed";
}

export interface ChallengeInfo {
  kind: "captcha" | "otp" | "passkey" | "3ds" | "queue";
  message?: string;
}

/** Error taxonomy used by the error recovery matrix (PRD §47). */
export class TransientError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TransientError";
  }
}

export class RateLimitError extends Error {
  readonly retryAfterMs: number;
  constructor(message: string, retryAfterMs = 5000) {
    super(message);
    this.name = "RateLimitError";
    this.retryAfterMs = retryAfterMs;
  }
}

export class CaptchaError extends Error {
  constructor(message = "Security challenge detected") {
    super(message);
    this.name = "CaptchaError";
  }
}

export class AuthError extends Error {
  constructor(message = "Authentication failed / session expired") {
    super(message);
    this.name = "AuthError";
  }
}

export class OutOfStockError extends Error {
  constructor(message = "Ticket category is sold out") {
    super(message);
    this.name = "OutOfStockError";
  }
}

export class SelectorError extends Error {
  constructor(message = "Selector not found") {
    super(message);
    this.name = "SelectorError";
  }
}

export interface TicketProvider {
  readonly id: string;

  /** Warm-up / login (PRD §10, §11). */
  authenticate(): Promise<void>;
  validateSession(): Promise<boolean>;
  isLoggedIn(): Promise<boolean>;

  /** Sale detection (§16). */
  checkSaleStatus(): Promise<SaleStatus>;

  /** Availability (§19/§20). */
  getAvailability(): Promise<CategoryAvailability[]>;

  /** Reservation (§21). */
  reserve(category: string, quantity: number): Promise<ReservationResult>;

  /** Checkout (§22). */
  openCheckout(reservationId: string): Promise<CheckoutInfo>;
  fillField(selector: string, value: string): Promise<boolean>;
  submitCheckout(): Promise<SubmitResult>;

  /** Security challenge (§39, §40). */
  detectSecurityChallenge(): Promise<ChallengeInfo | undefined>;
  completeChallenge(): Promise<void>;

  /** Payment (§40). */
  pay(method: string): Promise<PaymentResult>;

  /** Optional: provider push/event detection (PRD §17). */
  onPushUpdate?(handler: (status: SaleStatus) => void): () => void;

  /** Teardown. */
  close?(): Promise<void>;
}
