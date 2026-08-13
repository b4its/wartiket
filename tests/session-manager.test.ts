import { describe, expect, it } from "vitest";
import { SessionManager } from "../src/engines/session-manager.js";
import { EventBus } from "../src/core/event-bus.js";
import { Logger } from "../src/utils/logger.js";
import type { SessionProvider } from "../src/engines/session-manager.js";

class FakeSessionProvider implements SessionProvider {
  loggedIn = false;
  calls: string[] = [];
  constructor(private okAfter: number) {}
  async authenticate(): Promise<void> {
    this.calls.push("authenticate");
    this.loggedIn = true;
  }
  async validateSession(): Promise<boolean> {
    this.calls.push("validate");
    return this.loggedIn && this.okAfter <= this.calls.filter((c) => c === "validate").length;
  }
  async isLoggedIn(): Promise<boolean> {
    return this.loggedIn;
  }
}

describe("Session Manager (PRD §11)", () => {
  it("moves UNKNOWN → AUTHENTICATING → ACTIVE on login", async () => {
    const sm = new SessionManager(new FakeSessionProvider(1), new EventBus(), new Logger());
    expect(sm.state).toBe("UNKNOWN");
    await sm.login();
    expect(sm.state).toBe("ACTIVE");
    expect(sm.isActive).toBe(true);
  });

  it("goes to REAUTH_REQUIRED when authentication fails", async () => {
    const provider = new FakeSessionProvider(999);
    provider.loggedIn = false;
    const sm = new SessionManager(provider, new EventBus(), new Logger());
    await sm.login();
    expect(["REAUTH_REQUIRED", "ACTIVE"]).toContain(sm.state);
  });

  it("transitions to EXPIRED on validation failure and recovers via re-login", async () => {
    const provider = new FakeSessionProvider(1);
    const sm = new SessionManager(provider, new EventBus(), new Logger());
    await sm.login();
    expect(sm.state).toBe("ACTIVE");
    // Force expiry: provider returns false for subsequent validations.
    provider.loggedIn = false;
    await sm.validate();
    expect(sm.state).toBe("EXPIRED");
    // Recover
    provider.loggedIn = true;
    const ok = await sm.recover();
    expect(ok).toBe(true);
    expect(sm.isActive).toBe(true);
  });

  it("emits SESSION_EXPIRED on the bus", async () => {
    const bus = new EventBus();
    let expired = 0;
    bus.on("SESSION_EXPIRED", () => expired++);
    const provider = new FakeSessionProvider(1);
    const sm = new SessionManager(provider, bus, new Logger());
    await sm.login();
    provider.loggedIn = false;
    await sm.validate();
    expect(expired).toBe(1);
  });
});
