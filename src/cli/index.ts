/**
 * TicketRush Pro CLI (MVP).
 *
 * Commands:
 *   validate <config>          Validate an event config file
 *   simulate [config]          Run the full war against the mock ticket provider
 *   run <config> [--url U]     Run against a real HTTP provider
 *   demo                       Quick end-to-end demo (mock, sale already open)
 */

import { parse } from "node:url";
import { loadEngineConfig, defaultEngineConfig, type EngineConfig } from "../core/config.js";
import { parseEventConfig, parseBuyerProfile } from "../core/config.js";
import { Logger } from "../utils/logger.js";
import { formatDuration } from "../utils/time.js";
import { MockTicketProviderServer, type MockProviderOptions, type MockCategory } from "../providers/mock/mock-server.js";
import { HttpTicketProvider } from "../providers/http-provider.js";
import { Orchestrator } from "../engines/orchestrator.js";

const logger = new Logger("ticketrush");

function printReport(report: ReturnType<Orchestrator["run"]> extends Promise<infer T> ? T : never): void {
  logger.info("report", {
    outcome: report.outcome,
    selectedCategory: report.selectedCategory,
    totalMs: Math.round(report.totalMs),
    phases: Object.fromEntries(Object.entries(report.phases).map(([k, v]) => [k, Math.round(v)])),
    failure: report.failure,
  });
  console.log("\n=== TICKETRUSH PRO — REPORT ===");
  console.log(`Outcome      : ${report.outcome}`);
  console.log(`Category     : ${report.selectedCategory ?? "-"}`);
  console.log(`Total time   : ${formatDuration(report.totalMs)}`);
  for (const [k, v] of Object.entries(report.phases)) console.log(`  ${k.padEnd(14)}: ${formatDuration(v)}`);
  if (report.failure) console.log(`Failure      : ${report.failure}`);
  console.log("=================================\n");
}

async function buildMockConfig(
  config: EngineConfig,
  opts: Partial<MockProviderOptions> = {},
): Promise<{ server: MockTicketProviderServer; provider: HttpTicketProvider }> {
  const categories: MockCategory[] = [
    { category: "VIP A", price: 2_500_000, seats: 50, seatQuality: 95 },
    { category: "VIP B", price: 2_000_000, seats: 80, seatQuality: 90 },
    { category: "CAT 1", price: 1_500_000, seats: 200, seatQuality: 75 },
    { category: "CAT 2", price: 1_000_000, seats: 400, seatQuality: 60 },
  ];
  const mockOpts: MockProviderOptions = {
    categories,
    saleStartEpochMs: config.event.saleStart.epochMs,
    latencyRangeMs: [15, 80],
    transientFailureRate: 0.05,
    rateLimitPerWindow: 20,
    rateLimitWindowMs: 1000,
    captchaProbability: 0.3,
    requireAuth: true,
    ...opts,
  };
  const server = new MockTicketProviderServer(mockOpts);
  await server.start();
  const provider = new HttpTicketProvider("mock", {
    baseUrl: server.baseUrl,
    login: { email: "buyer@example.com", password: "test-password" },
  });
  return { server, provider };
}

async function cmdValidate(path: string): Promise<void> {
  const cfg = loadEngineConfig(path);
  console.log("Config OK:");
  console.log(JSON.stringify(cfg, null, 2));
}

async function cmdSimulate(path: string | undefined): Promise<void> {
  const loaded: EngineConfig = path
    ? loadEngineConfig(path)
    : defaultEngineConfig(await demoConfigParts());

  // The simulator should not wait hours for a config's real sale time: when the
  // configured start is far away, push it to ~3s from now (both for the mock
  // server AND for the orchestrator's countdown).
  const configuredStart = loaded.event.saleStart.epochMs;
  const saleStart = configuredStart - Date.now() > 60_000 ? Date.now() + 3000 : configuredStart;
  const config: EngineConfig = {
    ...loaded,
    event: { ...loaded.event, saleStart: { ...loaded.event.saleStart, epochMs: saleStart } },
  };

  const { server, provider } = await buildMockConfig(config, { saleStartEpochMs: saleStart });

  const orchestrator = new Orchestrator(provider, config, { autoCompleteChallenge: true, waitTimeoutMs: 60_000 });
  console.log(`Mock provider at ${server.baseUrl}`);
  const report = await orchestrator.run();
  printReport(report);
  await orchestrator.stopAll();
  await server.close();
}

async function cmdRun(path: string, url: string | undefined): Promise<void> {
  const config = loadEngineConfig(path);
  const baseUrl = url ?? config.providerBaseUrl;
  if (!baseUrl) {
    console.error("error: provider URL required (--url http://host)");
    process.exit(1);
  }
  const provider = new HttpTicketProvider(config.event.provider, {
    baseUrl,
    login: config.buyer.email ? { email: config.buyer.email, password: "" } : undefined,
  });
  const orchestrator = new Orchestrator(provider, config, { waitTimeoutMs: 0 });
  const report = await orchestrator.run();
  printReport(report);
}

async function cmdDemo(): Promise<void> {
  const now = Date.now();
  const config = defaultEngineConfig({
    event: {
      name: "Concert XYZ (Demo)",
      provider: "mock",
      saleStart: {
        date: new Date(now).toISOString().slice(0, 10),
        time: new Date(now + 3000).toISOString().slice(11, 19),
        timezone: "UTC",
        epochMs: now + 3000,
      },
      ticket: { quantity: 2, maxPrice: 3_000_000 },
      preferences: [
        { category: "VIP A", priority: 1 },
        { category: "VIP B", priority: 2 },
        { category: "CAT 1", priority: 3 },
      ],
    },
    buyer: {
      name: "User Name",
      email: "user@example.com",
      phone: "+6281234567890",
      identity: { type: "ID", value: "3171xxxxxxxxxxxx" },
    },
  });
  const { server, provider } = await buildMockConfig(config, { saleStartEpochMs: now + 3000 });
  const orchestrator = new Orchestrator(provider, config, { autoCompleteChallenge: true, waitTimeoutMs: 20_000 });
  console.log(`Demo: mock provider at ${server.baseUrl}, sale opens in ~3s`);
  const report = await orchestrator.run();
  printReport(report);
  const snap = orchestrator.telemetry.snapshot();
  console.log("Telemetry snapshot:");
  console.log(JSON.stringify(snap, null, 2));
  await server.close();
}

async function demoConfigParts(): Promise<{ event: EngineConfig["event"]; buyer: EngineConfig["buyer"] }> {
  const now = Date.now();
  return {
    event: {
      name: "Concert XYZ",
      provider: "mock",
      saleStart: {
        date: new Date(now).toISOString().slice(0, 10),
        time: new Date(now + 2000).toISOString().slice(11, 19),
        timezone: "UTC",
        epochMs: now + 2000,
      },
      ticket: { quantity: 2, maxPrice: 3_000_000 },
      preferences: [
        { category: "VIP A", priority: 1 },
        { category: "VIP B", priority: 2 },
        { category: "CAT 1", priority: 3 },
      ],
    },
    buyer: {
      name: "User Name",
      email: "user@example.com",
      phone: "+6281234567890",
      identity: { type: "ID", value: "encrypted" },
    },
  };
}

async function main(): Promise<void> {
  const [, , command, ...rest] = process.argv;
  switch (command) {
    case "validate":
      if (!rest[0]) return usage("validate <config>");
      await cmdValidate(rest[0]);
      break;
    case "simulate":
      await cmdSimulate(rest[0]);
      break;
    case "run": {
      const url = rest.find((a) => a.startsWith("--url="))?.slice(6) ?? rest[1]?.startsWith("--url=") ? rest[1]?.slice(6) : undefined;
      const cfgPath = rest[0];
      if (!cfgPath) return usage("run <config> [--url http://host]");
      await cmdRun(cfgPath, url);
      break;
    }
    case "demo":
      await cmdDemo();
      break;
    default:
      usage();
  }
}

function usage(msg?: string): void {
  if (msg) console.error(`error: ${msg}`);
  console.log(`Usage:
  ticketrush validate <config.yaml>
  ticketrush simulate [config.yaml]
  ticketrush run <config.yaml> [--url http://host]
  ticketrush demo`);
  process.exit(msg ? 1 : 0);
}

main().catch((err) => {
  logger.error("cli_error", { message: (err as Error).message });
  process.exit(1);
});
