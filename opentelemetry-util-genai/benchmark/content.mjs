// Run after npm run build with node benchmark/content.mjs.
import { performance } from "node:perf_hooks";
import { BasicTracerProvider } from "@opentelemetry/sdk-trace-base";
import {
  createExecuteToolInvocation,
  createLLMInvocation,
  ExtendedTelemetryHandler,
  OTEL_INSTRUMENTATION_GENAI_MESSAGE_CONTENT_MAX_LENGTH as LENGTH,
} from "../dist/index.js";

process.env.OTEL_SEMCONV_STABILITY_OPT_IN = "gen_ai_latest_experimental";
process.env.OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT = "SPAN_ONLY";
const handler = new ExtendedTelemetryHandler({ tracerProvider: new BasicTracerProvider() });
const tool = (toolCallResult, attributes = {}) => () =>
  handler.executeTool(createExecuteToolInvocation("lookup", { toolCallResult, attributes }), () => {});
const chat = (content, count = 1) => {
  const inputMessages = Array.from({ length: count }, () => ({
    role: "user",
    parts: [{ type: "text", content }],
  }));
  return () => handler.llm(createLLMInvocation({ inputMessages }), () => {});
};

function median(run, iterations, limit) {
  if (limit) process.env[LENGTH] = limit;
  else delete process.env[LENGTH];
  for (let i = 0; i < Math.max(5, iterations * 4); i++) run();
  const samples = Array.from({ length: 11 }, () => {
    const start = performance.now();
    for (let i = 0; i < iterations; i++) run();
    return ((performance.now() - start) * 1000) / iterations;
  });
  return samples.sort((a, b) => a - b)[5].toFixed(1);
}

const rows = {};
const integers = "[" + "12345, ".repeat(999999) + "12345]";
for (const [name, run, iterations] of [
  ["short tool", tool("ok"), 1000],
  ["1 MiB tool", tool("x".repeat(1024 * 1024)), 100],
  ["1M integers", tool(integers), 1],
  ["1M overridden", tool(integers, { "gen_ai.tool.call.result": "ok" }), 50],
  ["bracketed text", tool("[2026-12-25] " + "x".repeat(8192) + " [ok]"), 100],
  ["1 MiB text", chat("x".repeat(1024 * 1024)), 5],
  ["escaped text", chat('问"\n😀'.repeat(20000)), 5],
  ["5000 turns", chat("hello", 5000), 5],
]) {
  rows[name] = {
    "unset (µs)": median(run, iterations),
    "4096 (µs)": median(run, iterations, "4096"),
  };
}
console.table(rows);
