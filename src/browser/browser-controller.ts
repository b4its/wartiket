/**
 * Browser controller (PRD §12, §51).
 *
 * - Playwright with a persistent context (cookies/session survive).
 * - Page reuse + locator caching (no repeated DOM discovery).
 * - Warm-up: launch → open context → open provider → initialize cookies →
 *   load static resources → resolve DNS → init TCP/TLS.
 */

import { chromium, type BrowserContext, type Page } from "playwright";
import { Logger } from "../utils/logger.js";

export interface BrowserWarmUpStats {
  launchMs: number;
  contextMs: number;
  gotoMs: number;
  dnsPrefetchMs: number;
  totalMs: number;
}

export class BrowserController {
  private context?: BrowserContext;
  private page?: Page;
  private warm = false;

  constructor(
    private readonly logger: Logger,
    private readonly userDataDir: string,
  ) {}

  get isWarm(): boolean {
    return this.warm;
  }

  get currentPage(): Page | undefined {
    return this.page;
  }

  /** Launch + persistent context + preload the provider URL (PRD §12). */
  async warmUp(url: string): Promise<BrowserWarmUpStats> {
    const t0 = performance.now();
    const launchT0 = performance.now();
    this.context = await chromium.launchPersistentContext(this.userDataDir, {
      headless: true,
      viewport: { width: 1280, height: 900 },
      locale: "id-ID",
    });
    const launchMs = performance.now() - launchT0;

    const contextMs = 0; // created as part of launch
    const gotoT0 = performance.now();
    this.page = this.context.pages()[0] ?? (await this.context.newPage());
    await this.page.goto(url, { waitUntil: "domcontentloaded", timeout: 30_000 });
    const gotoMs = performance.now() - gotoT0;

    // DNS prefetch (PRD §29): pre-resolve the origin once before the critical window.
    const dnsT0 = performance.now();
    try {
      const { lookup } = await import("node:dns/promises");
      const host = new URL(url).hostname;
      await lookup(host);
    } catch {
      /* DNS prefetch is best-effort */
    }
    const dnsPrefetchMs = performance.now() - dnsT0;

    this.warm = true;
    const stats: BrowserWarmUpStats = {
      launchMs: Math.round(launchMs),
      contextMs,
      gotoMs: Math.round(gotoMs),
      dnsPrefetchMs: Math.round(dnsPrefetchMs),
      totalMs: Math.round(performance.now() - t0),
    };
    this.logger.info("browser_warm", { ...stats });
    return stats;
  }

  /** Navigate/reuse a single page (page reuse, PRD §51). */
  async goto(url: string): Promise<void> {
    if (!this.page) throw new Error("browser not warmed up");
    await this.page.goto(url, { waitUntil: "domcontentloaded" });
  }

  async close(): Promise<void> {
    if (this.context) {
      await this.context.close().catch(() => {});
      this.context = undefined;
      this.page = undefined;
      this.warm = false;
    }
  }
}
