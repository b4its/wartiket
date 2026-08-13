/**
 * Checkout state machine (PRD §22).
 *
 * States:
 *   IDLE → WAITING → SALE_OPEN → SEARCHING → TICKET_SELECTED → RESERVING →
 *   RESERVED → CHECKOUT_LOADING → AUTOFILL → VALIDATION → SECURITY_CHECK →
 *   PAYMENT → SUCCESS
 *
 * Failure states: OUT_OF_STOCK, NETWORK_ERROR, SESSION_EXPIRED, CHECKOUT_FAILED,
 * RATE_LIMITED, PROVIDER_ERROR, SELECTOR_ERROR, PAYMENT_ERROR.
 *
 * SECURITY_CHECK is a *user handoff* (PRD §39): automation pauses in
 * WAITING_FOR_USER until the user completes the challenge, then resumes.
 */

import { StateMachine } from "../core/state-machine.js";
import { EventBus, type TicketrushEvent } from "../core/event-bus.js";
import { Logger } from "../utils/logger.js";

export type CheckoutState =
  | "IDLE"
  | "WAITING"
  | "SALE_OPEN"
  | "SEARCHING"
  | "TICKET_SELECTED"
  | "RESERVING"
  | "RESERVED"
  | "CHECKOUT_LOADING"
  | "AUTOFILL"
  | "VALIDATION"
  | "SECURITY_CHECK"
  | "WAITING_FOR_USER"
  | "PAYMENT"
  | "SUCCESS"
  | "FAILED";

export type CheckoutFailure =
  | "OUT_OF_STOCK"
  | "NETWORK_ERROR"
  | "SESSION_EXPIRED"
  | "CHECKOUT_FAILED"
  | "RATE_LIMITED"
  | "PROVIDER_ERROR"
  | "SELECTOR_ERROR"
  | "PAYMENT_ERROR";

export type CheckoutEvent =
  | "ENGINE_READY"
  | "SALE_OPEN"
  | "SEARCH"
  | "TICKET_SELECTED"
  | "RESERVE"
  | "RESERVED"
  | "OPEN_CHECKOUT"
  | "CHECKOUT_LOADED"
  | "AUTOFILL"
  | "AUTOFILLED"
  | "VALIDATE"
  | "VALIDATED"
  | "CHALLENGE"
  | "USER_ACTION_DONE"
  | "PAY"
  | "PAID"
  | "FAIL";

const CHECKOUT_TRANSITIONS: Record<CheckoutEvent, Partial<Record<CheckoutState, CheckoutState>>> = {
  ENGINE_READY: { IDLE: "WAITING" },
  SALE_OPEN: { WAITING: "SALE_OPEN" },
  SEARCH: { SALE_OPEN: "SEARCHING" },
  TICKET_SELECTED: { SEARCHING: "TICKET_SELECTED" },
  RESERVE: { TICKET_SELECTED: "RESERVING" },
  RESERVED: { RESERVING: "RESERVED" },
  OPEN_CHECKOUT: { RESERVED: "CHECKOUT_LOADING" },
  CHECKOUT_LOADED: { CHECKOUT_LOADING: "AUTOFILL" },
  AUTOFILL: { AUTOFILL: "AUTOFILL" },
  AUTOFILLED: { AUTOFILL: "VALIDATION" },
  VALIDATE: { VALIDATION: "VALIDATION" },
  VALIDATED: { VALIDATION: "SECURITY_CHECK" },
  CHALLENGE: { SECURITY_CHECK: "WAITING_FOR_USER" },
  USER_ACTION_DONE: { WAITING_FOR_USER: "SECURITY_CHECK" },
  PAY: { SECURITY_CHECK: "PAYMENT" },
  PAID: { PAYMENT: "SUCCESS" },
  FAIL: { IDLE: "FAILED", WAITING: "FAILED", SALE_OPEN: "FAILED", SEARCHING: "FAILED", TICKET_SELECTED: "FAILED", RESERVING: "FAILED", RESERVED: "FAILED", CHECKOUT_LOADING: "FAILED", AUTOFILL: "FAILED", VALIDATION: "FAILED", SECURITY_CHECK: "FAILED", WAITING_FOR_USER: "FAILED", PAYMENT: "FAILED" },
};

export class CheckoutEngine {
  readonly machine: StateMachine<CheckoutState, CheckoutEvent>;
  private failure?: CheckoutFailure;
  private readonly bus: EventBus;
  private readonly logger: Logger;

  constructor(bus: EventBus, logger: Logger) {
    this.bus = bus;
    this.logger = logger;
    this.machine = new StateMachine<CheckoutState, CheckoutEvent>({
      initial: "IDLE",
      states: [
        "IDLE", "WAITING", "SALE_OPEN", "SEARCHING", "TICKET_SELECTED", "RESERVING",
        "RESERVED", "CHECKOUT_LOADING", "AUTOFILL", "VALIDATION", "SECURITY_CHECK",
        "WAITING_FOR_USER", "PAYMENT", "SUCCESS", "FAILED",
      ],
      transitions: CHECKOUT_TRANSITIONS,
      onTransition: (from, to) => {
        this.bus.emit("ENGINE_STATE", { engine: "checkout", from, to });
        if (to === "SUCCESS") this.bus.emit("PURCHASE_SUCCESS", { at: Date.now() });
      },
    });
  }

  get state(): CheckoutState {
    return this.machine.current;
  }

  get lastFailure(): CheckoutFailure | undefined {
    return this.failure;
  }

  get isWaitingForUser(): boolean {
    return this.state === "WAITING_FOR_USER";
  }

  get succeeded(): boolean {
    return this.state === "SUCCESS";
  }

  arm(): void {
    this.machine.tryTransition("ENGINE_READY");
  }

  /** Called when sale opens: WAITING → SALE_OPEN → SEARCHING. */
  startSearch(): void {
    this.machine.tryTransition("SALE_OPEN");
    this.machine.tryTransition("SEARCH");
  }

  onTicketSelected(): void {
    this.machine.tryTransition("TICKET_SELECTED");
  }

  /** Record a successful reservation + emit RESERVATION_SUCCESS (PRD §21/§41). */
  markReserved(): void {
    this.machine.tryTransition("RESERVE"); // TICKET_SELECTED → RESERVING
    this.machine.tryTransition("RESERVED"); // RESERVING → RESERVED
    this.bus.emit("RESERVATION_SUCCESS", { at: Date.now() });
  }

  async reserve(run: () => Promise<{ ok: boolean; failure?: CheckoutFailure }>): Promise<boolean> {
    this.machine.tryTransition("RESERVE");
    const res = await run();
    if (res.ok) {
      this.machine.tryTransition("RESERVED");
      this.bus.emit("RESERVATION_SUCCESS", { at: Date.now() });
      return true;
    }
    this.fail(res.failure ?? "PROVIDER_ERROR");
    return false;
  }

  openCheckout(): void {
    this.machine.tryTransition("OPEN_CHECKOUT");
  }

  checkoutLoaded(): void {
    this.machine.tryTransition("CHECKOUT_LOADED");
    this.bus.emit("CHECKOUT_READY", { at: Date.now() });
  }

  async autofill(run: () => Promise<boolean>): Promise<boolean> {
    this.machine.tryTransition("AUTOFILL");
    const ok = await run();
    if (ok) this.machine.tryTransition("AUTOFILLED");
    else this.fail("CHECKOUT_FAILED");
    return ok;
  }

  /** Security challenge handoff (PRD §39): WAITING_FOR_USER. */
  challenge(): void {
    this.machine.tryTransition("CHALLENGE");
    this.bus.emit("SECURITY_CHALLENGE", { at: Date.now(), waitingForUser: true });
    this.logger.warn("security_challenge_handoff", { state: "WAITING_FOR_USER" });
  }

  /** User completed the challenge → resume engine. */
  userActionDone(): void {
    if (this.isWaitingForUser) {
      this.machine.tryTransition("USER_ACTION_DONE");
      this.logger.info("engine_resumed_after_challenge");
    }
  }

  proceedToPayment(): void {
    this.machine.tryTransition("VALIDATED");
    this.machine.tryTransition("PAY");
  }

  markPaid(): void {
    this.machine.tryTransition("PAID");
  }

  fail(failure: CheckoutFailure): void {
    this.failure = failure;
    this.machine.tryTransition("FAIL");
    this.bus.emit("PURCHASE_FAILED", { failure, at: Date.now() });
    this.logger.error("checkout_failed", { failure });
  }
}
