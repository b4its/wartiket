/**
 * Session Manager (PRD §11).
 *
 * States: UNKNOWN, AUTHENTICATING, ACTIVE, EXPIRING, EXPIRED, REAUTH_REQUIRED.
 *
 * On SESSION_EXPIRED the purchase engine pauses, login is requested, session is
 * validated again, then the engine resumes.
 */

import { StateMachine } from "../core/state-machine.js";
import { EventBus, type TicketrushEvent } from "../core/event-bus.js";
import { Logger } from "../utils/logger.js";
import { retryWithBackoff, defaultRetryable } from "./retry.js";

export type SessionState = "UNKNOWN" | "AUTHENTICATING" | "ACTIVE" | "EXPIRING" | "EXPIRED" | "REAUTH_REQUIRED";
export type SessionEvent = "AUTH_START" | "AUTH_OK" | "AUTH_FAIL" | "EXPIRING" | "EXPIRED" | "REAUTH" | "VALIDATED" | "RESUME";

const SESSION_TRANSITIONS: Record<SessionEvent, Partial<Record<SessionState, SessionState>>> = {
  AUTH_START: { UNKNOWN: "AUTHENTICATING", REAUTH_REQUIRED: "AUTHENTICATING", EXPIRED: "AUTHENTICATING" },
  AUTH_OK: { AUTHENTICATING: "ACTIVE" },
  AUTH_FAIL: { AUTHENTICATING: "REAUTH_REQUIRED" },
  EXPIRING: { ACTIVE: "EXPIRING" },
  EXPIRED: { ACTIVE: "EXPIRED", EXPIRING: "EXPIRED" },
  REAUTH: { EXPIRED: "REAUTH_REQUIRED" },
  VALIDATED: { REAUTH_REQUIRED: "ACTIVE", EXPIRED: "ACTIVE", AUTHENTICATING: "ACTIVE" },
  RESUME: { EXPIRED: "ACTIVE", REAUTH_REQUIRED: "ACTIVE" },
};

export interface SessionProvider {
  authenticate(): Promise<void>;
  validateSession(): Promise<boolean>;
  isLoggedIn(): Promise<boolean>;
}

export class SessionManager {
  readonly machine: StateMachine<SessionState, SessionEvent>;
  private readonly bus: EventBus;
  private readonly logger: Logger;
  private readonly provider: SessionProvider;

  constructor(provider: SessionProvider, bus: EventBus, logger: Logger) {
    this.provider = provider;
    this.bus = bus;
    this.logger = logger;
    this.machine = new StateMachine<SessionState, SessionEvent>({
      initial: "UNKNOWN",
      states: ["UNKNOWN", "AUTHENTICATING", "ACTIVE", "EXPIRING", "EXPIRED", "REAUTH_REQUIRED"],
      transitions: SESSION_TRANSITIONS,
      onTransition: (from, to) => {
        this.bus.emit("SESSION_STATUS", { from, to });
        if (to === "EXPIRED") this.bus.emit("SESSION_EXPIRED", { from, to });
      },
    });
  }

  get state(): SessionState {
    return this.machine.current;
  }

  get isActive(): boolean {
    return this.state === "ACTIVE";
  }

  /** Warm-up login (PRD §10 timeline: login at T-20). Transient 5xx is retried. */
  async login(): Promise<void> {
    this.machine.transition("AUTH_START");
    try {
      await retryWithBackoff(
        "login",
        () => this.provider.authenticate(),
        { baseDelayMs: 200, jitterMs: 100, maxAttempts: 4, classifier: defaultRetryable, signal: undefined },
      );
      const ok = await this.provider.validateSession();
      this.machine.transition(ok ? "AUTH_OK" : "AUTH_FAIL");
      this.logger.info("session_login", { ok: this.isActive });
    } catch (err) {
      this.logger.warn("session_login_error", { message: (err as Error).message });
      this.machine.tryTransition("AUTH_FAIL");
    }
  }

  /** Periodic validation. Returns true if the session is healthy. */
  async validate(): Promise<boolean> {
    if (this.state === "AUTHENTICATING") return false;
    try {
      const ok = await this.provider.validateSession();
      if (!ok && this.state === "ACTIVE") {
        this.machine.transition("EXPIRED");
        this.logger.warn("session_expired");
      } else if (ok && (this.state === "EXPIRED" || this.state === "REAUTH_REQUIRED")) {
        this.machine.transition("VALIDATED");
      }
      return ok;
    } catch {
      this.logger.warn("session_validate_error");
      return this.isActive;
    }
  }

  /** Called when the provider signals an expiring session. */
  markExpiring(): void {
    this.machine.tryTransition("EXPIRING");
  }

  /** Re-login after expiry, then resume (PRD §11 flow). */
  async recover(): Promise<boolean> {
    // An AuthError from a provider request can surface while the state is still
    // ACTIVE — normalise it to the expiry flow first.
    if (this.isActive || this.state === "EXPIRING") this.machine.tryTransition("EXPIRED");
    this.machine.tryTransition("REAUTH");
    await this.login();
    if (this.isActive) {
      this.bus.emit("SESSION_STATUS", { from: "REAUTH_REQUIRED", to: "ACTIVE", recovered: true });
      this.logger.info("session_recovered");
      return true;
    }
    return false;
  }
}
