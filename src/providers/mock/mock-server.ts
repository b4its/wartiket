/**
 * Mock Ticket Provider (PRD §57).
 *
 * A local HTTP server simulating a real ticket provider so the whole engine can
 * be tested safely before use against a real provider. It simulates:
 *
 *   - sale lifecycle over time (NOT_STARTED → PREPARING → OPEN → SOLD_OUT)
 *   - limited inventory with price + seat quality per category
 *   - random latency (provider-side, outside app control)
 *   - transient 5xx failures (retryable)
 *   - rate limiting (429) — must NOT be bypassed by the bot
 *   - CAPTCHA mock — must be handed off to the user
 *   - checkout form fields (for the autofill engine)
 */

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { SaleStatus } from "../../engines/sale-detector.js";

export interface MockCategory {
  category: string;
  price: number;
  seats: number;
  seatQuality: number;
}

export interface MockProviderOptions {
  categories: MockCategory[];
  saleStartEpochMs: number;
  /** [min, max] latency in ms applied to each request. */
  latencyRangeMs?: [number, number];
  /** Probability (0..1) of returning a transient 500. */
  transientFailureRate?: number;
  /** Deterministic transient failure: fail exactly every Nth request (overrides transientFailureRate). */
  transientFailureEveryNth?: number;
  /** Maximum requests per window before 429. 0 = unlimited. */
  rateLimitPerWindow?: number;
  rateLimitWindowMs?: number;
  /** Probability (0..1) of returning a CAPTCHA challenge on checkout submit. */
  captchaProbability?: number;
  /** Require login for protected endpoints. */
  requireAuth?: boolean;
  /** When set, availability always returns 0 seats (sold out). */
  forceSoldOut?: boolean;
}

interface Session {
  token: string;
  email: string;
  createdAt: number;
}

interface Reservation {
  id: string;
  category: string;
  quantity: number;
  checkoutId?: string;
  checkout?: Record<string, string>;
  submitted: boolean;
  challenged: boolean;
  paid: boolean;
}

export class MockTicketProviderServer {
  private baseUrlValue = "";
  private server: ReturnType<typeof createServer>;
  private sessions = new Map<string, Session>();
  private reservations = new Map<string, Reservation>();
  private inventory: Map<string, number>;
  private requestLog: number[] = [];
  private requestCount = 0;
  private started = false;

  constructor(private readonly options: MockProviderOptions) {
    this.inventory = new Map(options.categories.map((c) => [c.category, c.seats]));
    this.server = createServer((req, res) => this.handle(req, res));
  }

  get baseUrl(): string {
    if (!this.baseUrlValue) throw new Error("MockTicketProviderServer not started; await start() first");
    return this.baseUrlValue;
  }

  /** Bind to an ephemeral port and resolve the base URL. */
  async start(): Promise<string> {
    if (this.started) return this.baseUrlValue;
    await new Promise<void>((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = this.server.address() as AddressInfo;
    this.baseUrlValue = `http://127.0.0.1:${addr.port}`;
    this.started = true;
    return this.baseUrlValue;
  }

  async close(): Promise<void> {
    if (this.started) {
      await new Promise<void>((resolve, reject) =>
        this.server.close((err) => (err ? reject(err) : resolve())),
      );
      this.started = false;
    }
  }

  getRequestCount(): number {
    return this.requestCount;
  }

  /** Mutate inventory mid-test (e.g. sell out a category). */
  setSeats(category: string, seats: number): void {
    this.inventory.set(category, seats);
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    this.requestCount++;
    this.requestLog.push(Date.now());
    const url = new URL(req.url ?? "/", this.baseUrl);
    const method = req.method ?? "GET";
    const body = await this.readBody(req);

    // Simulate provider-side latency.
    const [minL, maxL] = this.options.latencyRangeMs ?? [10, 60];
    const latency = minL + Math.random() * (maxL - minL);
    await new Promise((r) => setTimeout(r, latency));

    // Simulate transient 5xx (retryable by the bot, PRD §30).
    const nth = this.options.transientFailureEveryNth;
    const transientFails = nth
      ? this.requestCount % nth === 0
      : Math.random() < (this.options.transientFailureRate ?? 0);
    if (transientFails) {
      this.json(res, 503, { error: "temporary_unavailable" });
      return;
    }

    // Simulate rate limiting (429) — the bot must pause, not hammer.
    if ((this.options.rateLimitPerWindow ?? 0) > 0) {
      const windowMs = this.options.rateLimitWindowMs ?? 1000;
      const now = Date.now();
      this.requestLog = this.requestLog.filter((t) => now - t < windowMs);
      if (this.requestLog.length > (this.options.rateLimitPerWindow ?? 0)) {
        this.json(res, 429, { error: "rate_limited", retryAfterMs: windowMs });
        return;
      }
    }

    const token = this.extractToken(req);
    const protectedPaths = ["/api/session", "/api/availability", "/api/reserve", "/api/checkout", "/api/payment"];
    if (this.options.requireAuth && protectedPaths.some((p) => url.pathname.startsWith(p)) && !this.sessions.has(token)) {
      this.json(res, 401, { error: "unauthorized" });
      return;
    }

    try {
      switch (`${method} ${url.pathname}`) {
        case "POST /api/auth/login":
          return this.login(res, body);
        case "GET /api/session":
          return this.session(res, token);
        case "GET /api/sale/status":
          return this.saleStatus(res);
        case "GET /api/availability":
          return this.availability(res);
        case "POST /api/reserve":
          return this.reserve(res, body);
        case "POST /api/checkout":
          return this.openCheckout(res, body);
        case "POST /api/checkout/fill":
          return this.fillField(res, body);
        case "POST /api/checkout/submit":
          return this.submitCheckout(res, body);
        case "POST /api/checkout/challenge":
          return this.completeChallenge(res, body);
        case "POST /api/payment":
          return this.payment(res, body);
        case "GET /api/health":
          return this.json(res, 200, { ok: true });
        default:
          return this.json(res, 404, { error: "not_found" });
      }
    } catch (err) {
      this.json(res, 500, { error: "internal", message: (err as Error).message });
    }
  }

  private login(res: ServerResponse, body: Record<string, unknown>): void {
    const email = String(body.email ?? "");
    if (!email.includes("@")) {
      this.json(res, 401, { error: "invalid_credentials" });
      return;
    }
    const token = randomUUID();
    this.sessions.set(token, { token, email, createdAt: Date.now() });
    this.json(res, 200, { token });
  }

  private session(res: ServerResponse, token: string): void {
    const valid = this.sessions.has(token);
    this.json(res, valid ? 200 : 401, { valid });
  }

  private saleStatus(res: ServerResponse): void {
    const now = Date.now();
    const start = this.options.saleStartEpochMs;
    const allSoldOut = [...this.inventory.values()].every((s) => s <= 0);
    let status: SaleStatus;
    if (allSoldOut) status = "SOLD_OUT";
    else if (now < start - 30_000) status = "NOT_STARTED";
    else if (now < start) status = "PREPARING";
    else status = "OPEN";
    this.json(res, 200, { status });
  }

  private availability(res: ServerResponse): void {
    const list = this.options.categories.map((c) => ({
      category: c.category,
      price: c.price,
      seats: this.options.forceSoldOut ? 0 : this.inventory.get(c.category) ?? 0,
      seatQuality: c.seatQuality,
    }));
    this.json(res, 200, { categories: list });
  }

  private reserve(res: ServerResponse, body: Record<string, unknown>): void {
    const category = String(body.category ?? "");
    const quantity = Number(body.quantity ?? 1);
    const seats = this.inventory.get(category) ?? 0;
    if (seats < quantity) {
      this.json(res, 409, { error: "out_of_stock", category });
      return;
    }
    this.inventory.set(category, seats - quantity);
    const reservation: Reservation = {
      id: randomUUID(),
      category,
      quantity,
      submitted: false,
      challenged: false,
      paid: false,
    };
    this.reservations.set(reservation.id, reservation);
    this.json(res, 200, { reservationId: reservation.id, status: "reserved" });
  }

  private openCheckout(res: ServerResponse, body: Record<string, unknown>): void {
    const reservation = this.reservations.get(String(body.reservationId ?? ""));
    if (!reservation) {
      this.json(res, 404, { error: "reservation_not_found" });
      return;
    }
    const checkoutId = randomUUID();
    reservation.checkoutId = checkoutId;
    reservation.checkout = {};
    this.json(res, 200, {
      checkoutId,
      fields: [
        { logical: "name", selectors: ['input[name="full_name"]', 'input[data-field="name"]'] },
        { logical: "email", selectors: ['input[type="email"]'] },
        { logical: "phone", selectors: ['input[name="phone"]'] },
        { logical: "identityType", selectors: ['select[name="id_type"]'] },
        { logical: "identityValue", selectors: ['input[name="id_number"]'] },
        { logical: "address", selectors: ['input[name="address"]', 'textarea[name="address"]'] },
        { logical: "city", selectors: ['input[name="city"]'] },
        { logical: "postalCode", selectors: ['input[name="postal_code"]'] },
      ],
    });
  }

  private fillField(res: ServerResponse, body: Record<string, unknown>): void {
    const checkoutId = String(body.checkoutId ?? "");
    const reservation = [...this.reservations.values()].find((r) => r.checkoutId === checkoutId);
    if (!reservation) {
      this.json(res, 404, { error: "checkout_not_found" });
      return;
    }
    const selector = String(body.selector ?? "");
    const value = String(body.value ?? "");
    if (!reservation.checkout) reservation.checkout = {};
    reservation.checkout[selector] = value;
    this.json(res, 200, { ok: true });
  }

  private submitCheckout(res: ServerResponse, body: Record<string, unknown>): void {
    const checkoutId = String(body.checkoutId ?? "");
    const reservation = [...this.reservations.values()].find((r) => r.checkoutId === checkoutId);
    if (!reservation) {
      this.json(res, 404, { error: "checkout_not_found" });
      return;
    }
    if (Math.random() < (this.options.captchaProbability ?? 0) && !reservation.challenged) {
      this.json(res, 412, { status: "challenge", challenge: "captcha" });
      return;
    }
    reservation.submitted = true;
    this.json(res, 200, { status: "ok" });
  }

  private completeChallenge(res: ServerResponse, body: Record<string, unknown>): void {
    const checkoutId = String(body.checkoutId ?? "");
    const reservation = [...this.reservations.values()].find((r) => r.checkoutId === checkoutId);
    if (!reservation) {
      this.json(res, 404, { error: "checkout_not_found" });
      return;
    }
    reservation.challenged = true;
    this.json(res, 200, { ok: true });
  }

  private payment(res: ServerResponse, body: Record<string, unknown>): void {
    const checkoutId = String(body.checkoutId ?? "");
    const reservation = [...this.reservations.values()].find((r) => r.checkoutId === checkoutId);
    if (!reservation) {
      this.json(res, 404, { error: "checkout_not_found" });
      return;
    }
    reservation.paid = true;
    this.json(res, 200, { status: "paid" });
  }

  private extractToken(req: IncomingMessage): string {
    const auth = req.headers.authorization ?? "";
    return auth.replace(/^Bearer\s+/i, "");
  }

  private readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
    return new Promise((resolve) => {
      let data = "";
      req.on("data", (chunk) => (data += chunk));
      req.on("end", () => {
        if (!data) return resolve({});
        try {
          resolve(JSON.parse(data) as Record<string, unknown>);
        } catch {
          resolve({});
        }
      });
    });
  }

  private json(res: ServerResponse, status: number, payload: unknown): void {
    res.writeHead(status, { "Content-Type": "application/json", Connection: "keep-alive" });
    res.end(JSON.stringify(payload));
  }
}
