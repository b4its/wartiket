/**
 * Kill switch (PRD §45).
 *
 * STOP ALL AUTOMATION: cancels active actions, cancels retry queue, stops
 * polling, stops browser automation, clears pending checkout actions.
 */

import { EventBus } from "../core/event-bus.js";

export class KillSwitch {
  private killed = false;
  private readonly bus: EventBus;

  constructor(bus: EventBus) {
    this.bus = bus;
  }

  stop(reason = "user requested"): void {
    if (this.killed) return;
    this.killed = true;
    this.bus.emit("KILLED", { reason, at: Date.now() });
  }

  isKilled(): boolean {
    return this.killed;
  }

  arm(): void {
    this.killed = false;
  }
}
