/**
 * Structured JSON logger (PRD §44, §49).
 *
 * - Emits structured JSON lines to stdout/stderr.
 * - Redacts sensitive fields (password, token, otp, cookie, cvv, card ...).
 * - Supports a "critical path" mode where debug/info logging is skipped so the
 *   sale-time critical path stays as short as possible (PRD §49).
 */

export type LogLevel = "debug" | "info" | "warn" | "error";

const SENSITIVE_KEYS = [
  "password",
  "passwd",
  "secret",
  "token",
  "session",
  "cookie",
  "otp",
  "cvv",
  "card",
  "pan",
  "authorization",
  "identity",
  "apikey",
  "api_key",
];

const REDACTED = "[REDACTED]";

function redact(key: string, value: unknown): unknown {
  const k = key.toLowerCase();
  if (SENSITIVE_KEYS.some((s) => k.includes(s))) return REDACTED;
  return value;
}

export class Logger {
  private minLevel: LogLevel = "info";
  private criticalPath = false;

  constructor(private prefix = "ticketrush") {}

  setLevel(level: LogLevel): void {
    this.minLevel = level;
  }

  /** During the sale critical path we drop debug/info noise (PRD §49). */
  setCriticalPath(on: boolean): void {
    this.criticalPath = on;
  }

  private shouldLog(level: LogLevel): boolean {
    if (this.criticalPath && (level === "debug" || level === "info")) return false;
    const order: Record<LogLevel, number> = { debug: 0, info: 1, warn: 2, error: 3 };
    return order[level] >= order[this.minLevel];
  }

  log(level: LogLevel, event: string, fields: Record<string, unknown> = {}): void {
    if (!this.shouldLog(level)) return;
    const entry: Record<string, unknown> = { timestamp: new Date().toISOString(), event };
    for (const [k, v] of Object.entries(fields)) entry[k] = redact(k, v);
    const line = JSON.stringify(entry);
    if (level === "error") process.stderr.write(`${line}\n`);
    else process.stdout.write(`${line}\n`);
  }

  debug(event: string, fields?: Record<string, unknown>): void {
    this.log("debug", event, fields);
  }
  info(event: string, fields?: Record<string, unknown>): void {
    this.log("info", event, fields);
  }
  warn(event: string, fields?: Record<string, unknown>): void {
    this.log("warn", event, fields);
  }
  error(event: string, fields?: Record<string, unknown>): void {
    this.log("error", event, fields);
  }
}
