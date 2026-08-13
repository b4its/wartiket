/**
 * Internal event bus (PRD §18).
 *
 * Synchronous dispatch by default so internal state transitions stay well under
 * the <20ms budget on the critical path. Async listeners run fire-and-forget so
 * they never block the purchase flow (graceful degradation: a slow listener
 * cannot stall the engine).
 */

export type TicketrushEvent =
  | "SALE_OPEN"
  | "AVAILABILITY_CHANGED"
  | "SESSION_EXPIRED"
  | "TICKET_AVAILABLE"
  | "CHECKOUT_READY"
  | "SECURITY_CHALLENGE"
  | "PAYMENT_REQUIRED"
  | "PURCHASE_SUCCESS"
  | "PURCHASE_FAILED"
  | "SALE_STATUS"
  | "SESSION_STATUS"
  | "ENGINE_STATE"
  | "SALE_DETECTED"
  | "TICKET_SELECTED"
  | "RESERVATION_SUCCESS"
  | "KILLED";

export interface BusEvent<T = unknown> {
  type: TicketrushEvent;
  payload: T;
  timestamp: number;
}

type Listener<T = unknown> = (event: BusEvent<T>) => void;

export class EventBus {
  private listeners = new Map<TicketrushEvent, Set<Listener>>();
  private history: BusEvent[] = [];
  private historyLimit = 200;

  on<T>(type: TicketrushEvent, listener: Listener<T>): () => void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener as Listener);
    return () => this.off(type, listener);
  }

  once<T>(type: TicketrushEvent, listener: Listener<T>): () => void {
    const off = this.on<T>(type, (e) => {
      off();
      listener(e);
    });
    return off;
  }

  off<T>(type: TicketrushEvent, listener: Listener<T>): void {
    this.listeners.get(type)?.delete(listener as Listener);
  }

  /** Synchronous emit. Async listeners are scheduled, never awaited (fast path). */
  emit<P = unknown>(type: TicketrushEvent, payload: P): void {
    const event: BusEvent<P> = { type, payload, timestamp: Date.now() };
    this.history.push(event as BusEvent);
    if (this.history.length > this.historyLimit) this.history.shift();
    const set = this.listeners.get(type);
    if (!set) return;
    for (const listener of [...set]) {
      try {
        const result = listener(event) as unknown;
        if (result instanceof Promise) result.catch((err) => this.handleAsyncError(err));
      } catch (err) {
        this.handleAsyncError(err);
      }
    }
  }

  getHistory(): BusEvent[] {
    return [...this.history];
  }

  private handleAsyncError(err: unknown): void {
    // A failing listener must never crash the engine.
    const msg = err instanceof Error ? err.message : String(err);
    try {
      process.stderr.write(`${JSON.stringify({ timestamp: new Date().toISOString(), event: "listener_error", message: msg })}\n`);
    } catch {
      /* noop */
    }
  }
}

export const eventBus = new EventBus();
