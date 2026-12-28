// Run after npm run build with node --expose-gc benchmark/content-memory.mjs.
import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import {
  BasicTracerProvider,
  BatchSpanProcessor,
  InMemorySpanExporter,
} from "@opentelemetry/sdk-trace-base";
import {
  createExecuteToolInvocation,
  ExtendedTelemetryHandler,
  OTEL_INSTRUMENTATION_GENAI_MESSAGE_CONTENT_MAX_LENGTH as LENGTH,
} from "../dist/index.js";

assert(global.gc, "Run with --expose-gc");
process.env.OTEL_SEMCONV_STABILITY_OPT_IN = "gen_ai_latest_experimental";
process.env.OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT = "SPAN_ONLY";
const exporter = new InMemorySpanExporter();
const provider = new BasicTracerProvider({
  spanProcessors: [new BatchSpanProcessor(exporter, { scheduledDelayMillis: 60000 })],
});
const handler = new ExtendedTelemetryHandler({ tracerProvider: provider });

async function heap() {
  await setImmediate();
  global.gc();
  return process.memoryUsage().heapUsed;
}

function enqueue(i, size) {
  const toolCallResult = String(i).padStart(8, "x") + "a".repeat(size - 8);
  // Materialize the string before capture so the unset baseline includes its storage.
  assert.equal(toolCallResult.charCodeAt(size - 1), 97);
  handler.executeTool(createExecuteToolInvocation("lookup", { toolCallResult }), () => {});
}

async function flush(count, length) {
  assert.equal(exporter.getFinishedSpans().length, 0);
  await provider.forceFlush();
  assert.equal(exporter.getFinishedSpans().length, count);
  for (const { attributes } of exporter.getFinishedSpans()) {
    assert.equal(attributes["gen_ai.tool.call.result"].length, length);
  }
  exporter.reset();
}

async function measure(count, size, limit) {
  if (limit) process.env[LENGTH] = String(limit);
  else delete process.env[LENGTH];
  const start = await heap();
  for (let i = 0; i < count; i++) enqueue(i, size);
  const queuedBytes = (await heap()) - start;
  await flush(count, limit ?? size);
  return { count, limit: limit ?? "unset", queuedBytes, flushedBytes: (await heap()) - start };
}

try {
  await measure(100, 8192, 4096);
  const rows = [];
  for (const count of [32, 64]) {
    for (const limit of [undefined, 4096]) rows.push(await measure(count, 1024 * 1024, limit));
  }
  console.table(rows);
} finally {
  await provider.shutdown();
}
