import { describe, it, expect, beforeAll, afterAll } from "vitest";
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
  type ReadableSpan,
} from "@opentelemetry/sdk-trace-base";
import { ExtendedTelemetryHandler } from "../../src/extended-handler.js";
import { createTurnStreamSession } from "../../src/event-log/turn-stream.js";
import { NoopExporter, stepRecords } from "./turn-stream.memory-fixtures.js";
import { GEN_AI_SPAN_KIND, GenAiSpanKindValues } from "../../src/semconv/gen-ai-extended-attributes.js";

const ORIGINAL_ENV: Record<string, string | undefined> = {};
beforeAll(() => {
  ORIGINAL_ENV.OTEL_SEMCONV_STABILITY_OPT_IN = process.env.OTEL_SEMCONV_STABILITY_OPT_IN;
  ORIGINAL_ENV.OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT =
    process.env.OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT;
  process.env.OTEL_SEMCONV_STABILITY_OPT_IN = "gen_ai_latest_experimental";
  process.env.OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT = "SPAN_ONLY";
});
afterAll(() => {
  for (const [k, v] of Object.entries(ORIGINAL_ENV)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

const GRACE = 2;
const KEEP = 1 + GRACE;
const RECORDS_PER_STEP = 2;
const MAX_PENDING = KEEP * RECORDS_PER_STEP; // 6

function handlerWith(exporter: InMemorySpanExporter | NoopExporter) {
  const provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter as never)] });
  return new ExtendedTelemetryHandler({ tracerProvider: provider });
}

const byKind = (spans: ReadableSpan[], k: string) => spans.filter((s) => s.attributes[GEN_AI_SPAN_KIND] === k);

describe("TurnStreamSession — memory bounds", () => {
  it("A: finalizes+exports older steps incrementally; ENTRY stays open until end()", () => {
    const exporter = new InMemorySpanExporter();
    const session = createTurnStreamSession({ handler: handlerWith(exporter) });
    const N = 200;

    for (let i = 1; i <= N; i++) {
      session.push(stepRecords(i));
      const finished = exporter.getFinishedSpans();
      const expectedSteps = Math.max(0, i - KEEP); // last KEEP groups stay open
      expect(byKind(finished, GenAiSpanKindValues.STEP)).toHaveLength(expectedSteps);
      expect(byKind(finished, GenAiSpanKindValues.LLM)).toHaveLength(expectedSteps);
      expect(byKind(finished, GenAiSpanKindValues.ENTRY)).toHaveLength(0); // root still open
      expect(session.pendingRecordCount).toBeLessThanOrEqual(MAX_PENDING);
    }

    session.end();
    const all = exporter.getFinishedSpans();
    expect(byKind(all, GenAiSpanKindValues.ENTRY)).toHaveLength(1);
    expect(byKind(all, GenAiSpanKindValues.AGENT)).toHaveLength(1);
    expect(byKind(all, GenAiSpanKindValues.STEP)).toHaveLength(N);
    expect(byKind(all, GenAiSpanKindValues.LLM)).toHaveLength(N);
  });

  it("B1: parent-step buffer is bounded and independent of turn size", () => {
    const measure = (n: number): { maxPending: number; spanCount: number; lateDropped: number } => {
      const session = createTurnStreamSession({ handler: handlerWith(new NoopExporter()) });
      let maxPending = 0;
      for (let i = 1; i <= n; i++) {
        session.push(stepRecords(i));
        maxPending = Math.max(maxPending, session.pendingRecordCount);
      }
      const r = session.end();
      return { maxPending, spanCount: r.spanCount, lateDropped: r.lateDroppedRecordCount };
    };

    const small = measure(1000);
    const large = measure(5000);

    // Bounded by the grace window, regardless of turn size.
    expect(small.maxPending).toBeLessThanOrEqual(MAX_PENDING);
    expect(large.maxPending).toBeLessThanOrEqual(MAX_PENDING);
    // The unfinalized event window does not grow with turn size. Other compact
    // session state (finalized IDs and accumulated messages) is intentionally
    // linear in the turn size and is covered by the heap test below.
    expect(large.maxPending).toBe(small.maxPending);
    // No data lost, all spans produced.
    expect(small.spanCount).toBe(2 + 2 * 1000);
    expect(large.spanCount).toBe(2 + 2 * 5000);
    expect(small.lateDropped).toBe(0);
    expect(large.lateDropped).toBe(0);
  }, 30000);
});
