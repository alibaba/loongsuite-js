import { afterEach, describe, expect, it, vi } from "vitest";
import { BasicTracerProvider, BatchSpanProcessor } from "@opentelemetry/sdk-trace-base";
import { ExtendedTelemetryHandler } from "../../src/extended-handler.js";
import { createTurnStreamSession } from "../../src/event-log/turn-stream.js";
import { NoopExporter, stepRecords } from "./turn-stream.memory-fixtures.js";

const MIB = 1024 * 1024;
const PAYLOAD = "x".repeat(4096);
const LIMIT = "OTEL_INSTRUMENTATION_GENAI_MESSAGE_CONTENT_MAX_LENGTH";

function heapAfterGc(): number {
  if (typeof globalThis.gc !== "function") {
    throw new Error("Run the GC tests with a Vitest worker that exposes GC (--execArgv=--expose-gc)");
  }
  globalThis.gc();
  globalThis.gc();
  return process.memoryUsage().heapUsed;
}

async function measure(steps: number) {
  const started = performance.now();
  const baseline = heapAfterGc();
  const provider = new BasicTracerProvider({
    spanProcessors: [new BatchSpanProcessor(new NoopExporter(), {
      maxQueueSize: 2048,
      maxExportBatchSize: 512,
      scheduledDelayMillis: 5,
    })],
  });
  const session = createTurnStreamSession({
    handler: new ExtendedTelemetryHandler({ tracerProvider: provider }),
  });
  let sampledPeakHeap = baseline;
  let sampledPeakRss = 0;
  const sample = () => {
    const { heapUsed, rss } = process.memoryUsage();
    sampledPeakHeap = Math.max(sampledPeakHeap, heapUsed);
    sampledPeakRss = Math.max(sampledPeakRss, rss);
  };

  let openDelta: number;
  try {
    sample();
    for (let i = 1; i <= steps; i++) {
      session.push(stepRecords(i, PAYLOAD));
      sample();
      if (i % 200 === 0) await new Promise<void>((resolve) => setImmediate(resolve));
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
    openDelta = heapAfterGc() - baseline;
    const result = session.end();
    sample();
    expect(result.spanCount).toBe(2 + 2 * steps);
    expect(result.lateDroppedRecordCount).toBe(0);
    await provider.forceFlush();
  } finally {
    try {
      if (session.open) session.end();
    } finally {
      await provider.shutdown();
    }
  }
  const closedDelta = heapAfterGc() - baseline;
  const elapsedMs = performance.now() - started;
  return {
    openDelta, closedDelta, elapsedMs, baseline, sampledPeakHeap, sampledPeakRss,
    processPeakRssKiB: process.resourceUsage().maxRSS,
  };
}

describe("TurnStreamSession — explicit GC memory bounds", () => {
  afterEach(() => vi.unstubAllEnvs());

  it.each([
    { name: "B2: production batch config", limit: undefined },
    { name: "B2 capped: production batch config with a 1024-character limit", limit: "1024" },
  ])("$name", async ({ name, limit }) => {
    vi.stubEnv("OTEL_SEMCONV_STABILITY_OPT_IN", "gen_ai_latest_experimental");
    vi.stubEnv("OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT", "SPAN_ONLY");
    vi.stubEnv(LIMIT, limit);
    await measure(200); // Warm each configuration before taking the baselines.
    const small = await measure(1000);
    const large = await measure(8000);

    for (const [steps, metrics] of [[1000, small], [8000, large]] as const) {
      console.log("TURN STREAM GC", {
        name, steps,
        elapsedMs: metrics.elapsedMs.toFixed(1),
        baselineMiB: (metrics.baseline / MIB).toFixed(2),
        openDeltaMiB: (metrics.openDelta / MIB).toFixed(2),
        closedDeltaMiB: (metrics.closedDelta / MIB).toFixed(2),
        sampledPeakHeapMiB: (metrics.sampledPeakHeap / MIB).toFixed(2),
        sampledPeakRssMiB: (metrics.sampledPeakRss / MIB).toFixed(2),
        processPeakRssMiB: (metrics.processPeakRssKiB / 1024).toFixed(2),
      });
    }

    expect(large.openDelta).toBeLessThan(100 * MIB);
    expect(large.openDelta - small.openDelta).toBeLessThan(50 * MIB);
  }, 120_000);
});
