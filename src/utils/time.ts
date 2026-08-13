/** Small time utilities used across the engines. */

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
}

/** Milliseconds between `now` and a target instant; negative if already passed. */
export function msUntil(target: number, now: number = Date.now()): number {
  return target - now;
}

/** Parse an ISO date string in a given IANA timezone into epoch milliseconds. */
export function zonedTimeToEpochMs(
  dateStr: string,
  timeStr: string,
  timezone: string,
): number {
  // Build an ISO-ish string with explicit offset resolved through Intl.
  const naive = new Date(`${dateStr}T${timeStr}`);
  if (Number.isNaN(naive.getTime())) throw new Error(`Invalid date/time: ${dateStr}T${timeStr}`);
  // Find the UTC offset for the given wall time in the target zone.
  const offset = tzOffsetMs(timezone, naive);
  return naive.getTime() - offset;
}

/** UTC offset (ms) of `timezone` at a given instant. */
export function tzOffsetMs(timezone: string, at: Date = new Date()): number {
  const dtf = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    hour12: false,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
  const parts = Object.fromEntries(
    dtf.formatToParts(at).filter((p) => p.type !== "literal").map((p) => [p.type, p.value]),
  ) as Record<string, string>;
  const asUTC = Date.UTC(
    Number(parts.year),
    Number(parts.month) - 1,
    Number(parts.day),
    Number(parts.hour) % 24,
    Number(parts.minute),
    Number(parts.second),
  );
  return asUTC - at.getTime();
}

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms.toFixed(0)}ms`;
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(1)}s`;
  const m = Math.floor(s / 60);
  return `${m}m ${Math.round(s % 60)}s`;
}

/** High-resolution timer for latency profiling. */
export function hrtimeMs(): number {
  return performance.now();
}

/** Round-trip delay helper (PRD §26/§27 latency profiler). */
export function measure<T>(fn: () => T): { result: T; ms: number } {
  const start = hrtimeMs();
  const result = fn();
  return { result, ms: hrtimeMs() - start };
}
