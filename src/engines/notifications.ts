/**
 * Notification engine (PRD §41).
 *
 * Priority notifications: SALE OPEN, TICKET FOUND, RESERVATION SUCCESS,
 * CHECKOUT READY, USER ACTION REQUIRED, PURCHASE SUCCESS, PURCHASE FAILED.
 *
 * Channels: console (default), optional desktop via node-notifier (loaded
 * lazily; graceful degradation if unavailable). Telegram/Discord/Email are
 * V2 (PRD §62) and left as pluggable channel stubs.
 */

import { EventBus, type TicketrushEvent } from "../core/event-bus.js";
import { Logger } from "../utils/logger.js";

export type NotificationChannel = "console" | "desktop";

export interface Notification {
  title: string;
  body: string;
  level: "info" | "success" | "warn" | "error";
}

const PRIORITY_MAP: Partial<Record<TicketrushEvent, (p: unknown) => Notification>> = {
  SALE_OPEN: () => ({ title: "SALE OPEN", body: "Penjualan telah dibuka — engine berjalan.", level: "success" }),
  TICKET_AVAILABLE: (p) => ({ title: "TICKET FOUND", body: `Kategori ${(p as { category: string }).category} tersedia.`, level: "success" }),
  RESERVATION_SUCCESS: () => ({ title: "RESERVATION SUCCESS", body: "Tiket berhasil direservasi.", level: "success" }),
  CHECKOUT_READY: () => ({ title: "CHECKOUT READY", body: "Checkout siap diisi otomatis.", level: "info" }),
  SECURITY_CHALLENGE: () => ({ title: "USER ACTION REQUIRED", body: "Verifikasi keamanan terdeteksi. Selesaikan challenge di browser.", level: "warn" }),
  PURCHASE_SUCCESS: () => ({ title: "PURCHASE SUCCESS", body: "Pembelian tiket berhasil.", level: "success" }),
  PURCHASE_FAILED: (p) => ({ title: "PURCHASE FAILED", body: `Gagal: ${(p as { failure: string }).failure}.`, level: "error" }),
  SESSION_EXPIRED: () => ({ title: "SESSION EXPIRED", body: "Sesi berakhir — perlu login ulang.", level: "error" }),
};

export class NotificationEngine {
  private channels: Set<NotificationChannel> = new Set(["console"]);
  private desktopNotifier: { notify: (opts: { title: string; message: string }) => void } | undefined;

  constructor(bus: EventBus, private readonly logger: Logger) {
    bus.on("SALE_OPEN", (e) => this.dispatch(PRIORITY_MAP.SALE_OPEN!(e.payload)));
    bus.on("TICKET_AVAILABLE", (e) => this.dispatch(PRIORITY_MAP.TICKET_AVAILABLE!(e.payload)));
    bus.on("RESERVATION_SUCCESS", () => this.dispatch(PRIORITY_MAP.RESERVATION_SUCCESS!(undefined)));
    bus.on("CHECKOUT_READY", () => this.dispatch(PRIORITY_MAP.CHECKOUT_READY!(undefined)));
    bus.on("SECURITY_CHALLENGE", () => this.dispatch(PRIORITY_MAP.SECURITY_CHALLENGE!(undefined)));
    bus.on("PURCHASE_SUCCESS", () => this.dispatch(PRIORITY_MAP.PURCHASE_SUCCESS!(undefined)));
    bus.on("PURCHASE_FAILED", (e) => this.dispatch(PRIORITY_MAP.PURCHASE_FAILED!(e.payload)));
    bus.on("SESSION_EXPIRED", () => this.dispatch(PRIORITY_MAP.SESSION_EXPIRED!(undefined)));
  }

  enableDesktop(): void {
    if (this.desktopNotifier) {
      this.channels.add("desktop");
      return;
    }
    try {
      // Lazy optional import; gracefully degrade when unavailable (PRD §38).
      const notifier = require("node-notifier");
      this.desktopNotifier = { notify: (opts) => notifier.notify(opts) };
      this.channels.add("desktop");
    } catch {
      this.logger.warn("desktop_notification_unavailable");
    }
  }

  dispatch(notification: Notification): void {
    if (this.channels.has("console")) {
      this.logger.info("notification", { ...notification, body: notification.body });
    }
    if (this.channels.has("desktop") && this.desktopNotifier) {
      try {
        this.desktopNotifier.notify({ title: notification.title, message: notification.body });
      } catch {
        /* never block the engine on notification failure (PRD §38) */
      }
    }
  }
}
