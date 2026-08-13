# TicketRush Pro

Aggressive high-performance **ticket war bot** — an MVP implementation of the
PRD in `guideline/prd.md`.

TicketRush Pro wins ticket wars the *legitimate* way: it prepares earlier, keeps
the session warm, caches everything, reduces local latency, reacts immediately,
prioritizes critical operations, fails over quickly, and minimizes checkout
steps. It **never** bypasses CAPTCHA, virtual queues, WAF, rate limits,
fingerprinting, authentication, purchase limits, or any provider security
control (PRD §4, §65).

## Stack (PRD §51)

- **TypeScript + Node.js** core
- **Playwright** browser automation (persistent context, page reuse, cached locators)
- **HTTP provider adapter** for the mock war environment (and real REST providers)
- Structured JSON logging, internal event bus, state machines, token-bucket rate limiter

## Project layout

```
src/
  core/            event bus, config, state machine, priority request queue
  engines/         session manager, sale detector, ticket engine, checkout engine,
                   autofill, retry, rate limiter, selector cache, circuit breaker,
                   telemetry, notifications, kill switch, orchestrator
  providers/       TicketProvider interface, HTTP adapter, mock ticket provider server,
                   Playwright adapter
  browser/         Playwright browser controller (persistent context warm-up)
  cli/             CLI entry point
tests/             unit + integration tests (mock war environment)
example-config.yaml
```

## Install

```bash
npm install
```

For the Playwright provider against a real website:

```bash
npx playwright install chromium
```

## Usage

```bash
npm run build                # compile to dist/
npm test                     # run unit + integration tests
npm run typecheck

# CLI (via tsx / dev)
npx tsx src/cli/index.ts validate example-config.yaml   # validate an event config
npx tsx src/cli/index.ts simulate [config.yaml]         # full war vs the mock provider
npx tsx src/cli/index.ts demo                           # quick end-to-end demo (sale opens ~3s)
npx tsx src/cli/index.ts run <config.yaml> --url http://host  # vs a real HTTP provider
```

### Example report

```
=== TICKETRUSH PRO — REPORT ===
Outcome      : success
Category     : VIP A
Total time   : 4.5s
  warmup        : 249ms
  waitForSale   : 3.3s
  purchase      : 951ms   <- critical path (PRD §49)
```

## Event configuration (PRD §9)

```yaml
event:
  name: "Concert XYZ"
  provider: "mock"
  saleStart:
    date: "2026-10-01"
    time: "10:00:00"
    timezone: "Asia/Makassar"
  ticket:
    quantity: 2
    maxPrice: 3000000
  preferences:            # priority list; automatic fallback (PRD §19)
    - category: "VIP A"
      priority: 1
    - category: "VIP B"
      priority: 2
buyer:
  name: "User Name"
  email: "user@example.com"
  phone: "+6281234567890"
  identity: { type: "KTP", value: "3171xxxxxxxxxxxx" }
runProfile: "performance" # balanced | performance | debug
```

## How the war works

1. **Warm-up (PRD §10):** browser/HTTP session starts early → login (retried on
   transient 5xx) → session validation → page preload → selector validation →
   availability probe.
2. **Wait for sale (PRD §16/§17):** adaptive polling (60s → 30s → 10s → 5s →
   provider-limited), event-driven updates when available.
3. **Critical path at T-0 (PRD §49):** availability (rate-limited, retried) →
   cached preference selection + scoring (PRD §19/§20) → reserve with automatic
   category fallback (PRD §19/§36) → open checkout → fast autofill via cached
   field mapping (<200ms target, PRD §23/§24) → submit → payment.
4. **Failure recovery (PRD §47):** transient 5xx/timeout → adaptive retry within
   per-operation budgets (PRD §30–§32); 429 → pause per provider; CAPTCHA/OTP/3DS
   → **user handoff** (PRD §39); session expiry → re-login and resume; selector
   failure → fallback selectors (PRD §15); provider failing repeatedly → circuit
   breaker (PRD §37).
5. **Kill switch (PRD §45):** `stopAll()` cancels polling, retries, queued
   requests and pending checkout actions.

## Provider adapters (PRD §54, §55)

`TicketProvider` interface: `authenticate`, `validateSession`, `checkSaleStatus`,
`getAvailability`, `reserve`, `openCheckout`, `fillField`, `submitCheckout`,
`detectSecurityChallenge`, `completeChallenge`, `pay`.

- **MockTicketProviderServer** — local HTTP simulator (sale lifecycle, limited
  inventory, random latency, transient 5xx, rate limiting, CAPTCHA mock, auth) for
  safe testing (PRD §57).
- **HttpTicketProvider** — talks to any provider exposing the REST contract
  (keep-alive connection reuse, PRD §28).
- **PlaywrightTicketProvider** — drives a real website through a persistent
  browser with cached selectors.

## Security

- No CAPTCHA solving, queue bypass, rate-limit evasion, fingerprint spoofing,
  credential stuffing, or purchase-limit bypass (PRD §4).
- Logs are redacted — no passwords, cookies, session tokens, OTP, card data or
  sensitive PII (PRD §44).
- Sensitive identity values are treated as opaque (encrypted at rest in real
  deployments; the mock uses placeholders).

## Testing (PRD §56, §57)

`npm test` runs:

- Unit: event bus, state machine, rate limiter, retry, selector cache, circuit
  breaker, priority queue, ticket preference/scoring, config, session manager,
  autofill.
- Integration against the **mock war environment**: sale closed→open detection,
  successful purchase with autofill, category fallback, full sell-out, CAPTCHA
  handoff, kill switch, session-expiry recovery.

## Roadmap

- **MVP (done):** single provider, event scheduler, warm session, login
  validation, sale countdown, adaptive polling, ticket preferences, selector
  caching, automatic fallback, checkout state machine, fast autofill, retry
  engine, rate limiter, notifications, telemetry, kill switch.
- **V2 (PRD §62):** multi-provider, multiple event profiles, Telegram/Discord
  notifications, selector health tracking, latency history, provider plugin SDK,
  encrypted backup.
- **V3 (PRD §63):** mobile companion, cross-device notifications, event calendar,
  smart ticket scoring, provider analytics.
