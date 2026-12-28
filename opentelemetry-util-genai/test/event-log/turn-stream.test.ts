import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
  type ReadableSpan,
} from "@opentelemetry/sdk-trace-base";
import type { LLMInvocation } from "../../src/types.js";
import { ExtendedTelemetryHandler } from "../../src/extended-handler.js";
import { convertEventLogToTrace } from "../../src/event-log/converter.js";
import { createTurnStreamSession } from "../../src/event-log/turn-stream.js";
import { getReadableSpanParentId } from "../otel-version-compat.js";
import { EventName, EventLogConversionError, type EventLogRecord } from "../../src/event-log/types.js";
import {
  GEN_AI_AGENT_NAME,
  GEN_AI_REQUEST_MODEL,
  GEN_AI_SPAN_KIND,
  GEN_AI_USAGE_INPUT_TOKENS,
  GEN_AI_USAGE_OUTPUT_TOKENS,
  GEN_AI_USAGE_REASONING_OUTPUT_TOKENS,
  GEN_AI_USAGE_TOTAL_TOKENS,
  GEN_AI_INPUT_MESSAGES,
  GEN_AI_INPUT_MULTIMODAL_METADATA,
  GEN_AI_RESPONSE_ID,
  GEN_AI_SYSTEM_INSTRUCTIONS,
  GEN_AI_TOOL_DEFINITIONS,
  GenAiSpanKindValues,
} from "../../src/semconv/gen-ai-extended-attributes.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
function loadFixture(name: string): EventLogRecord[] {
  return JSON.parse(readFileSync(join(__dirname, "fixtures", `${name}.json`), "utf-8"));
}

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

function makeHarness() {
  const exporter = new InMemorySpanExporter();
  const provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
  const handler = new ExtendedTelemetryHandler({ tracerProvider: provider });
  return { exporter, provider, handler };
}
const byKind = (spans: ReadableSpan[], k: string) =>
  spans.filter((s) => s.attributes[GEN_AI_SPAN_KIND] === k);
const spanOf = (spans: ReadableSpan[], k: string) => byKind(spans, k)[0]!;

/** Run the batch converter and return finished spans + warnings. */
async function runBatch(records: EventLogRecord[]): Promise<{ spans: ReadableSpan[]; warnings: string[] }> {
  const { exporter, provider, handler } = makeHarness();
  const r = convertEventLogToTrace(records, { handler });
  await provider.forceFlush();
  return { spans: exporter.getFinishedSpans(), warnings: r.warnings };
}

/** Run the streaming session over a push plan and return finished spans. */
async function runStream(pushes: EventLogRecord[][]): Promise<{ spans: ReadableSpan[]; warnings: string[]; provider: BasicTracerProvider; exporter: InMemorySpanExporter }> {
  const { exporter, provider, handler } = makeHarness();
  const s = createTurnStreamSession({ handler });
  for (const p of pushes) s.push(p);
  s.end();
  await provider.forceFlush();
  return { spans: exporter.getFinishedSpans(), warnings: s.warnings, provider, exporter };
}

function kindCounts(spans: ReadableSpan[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const s of spans) {
    const k = String(s.attributes[GEN_AI_SPAN_KIND]);
    out[k] = (out[k] ?? 0) + 1;
  }
  return out;
}

// Multi-step turn with tokens (2 plain steps, no subagent).
function twoStepFixture(): EventLogRecord[] {
  const tid = "ccdd000000000000ccdd000000000000";
  const base = (over: Record<string, unknown>): EventLogRecord => ({
    trace_id: tid,
    "gen_ai.session.id": "s",
    "gen_ai.turn.id": "s:t1",
    "user.id": "u1",
    "gen_ai.agent.type": "claude-code",
    "gen_ai.provider.name": "anthropic",
    ...over,
  });
  return [
    base({ time_unix_nano: "1780000001000000000", "event.id": "s1req", "event.name": "llm.request", "gen_ai.step.id": "s:t1:s1", "gen_ai.request.model": "opus", "gen_ai.input.messages_delta": '[{"role":"user","parts":[{"type":"text","content":"hi"}]}]' }),
    base({ time_unix_nano: "1780000002000000000", "event.id": "s1resp", "event.name": "llm.response", "gen_ai.step.id": "s:t1:s1", "gen_ai.request.model": "opus", "gen_ai.response.model": "opus", "gen_ai.response.id": "r1", "gen_ai.response.finish_reasons": ["tool_calls"], "gen_ai.usage.input_tokens": 10, "gen_ai.usage.output_tokens": 5, "gen_ai.output.messages": '[{"role":"assistant","parts":[{"type":"text","content":"ok"}],"finish_reason":"tool_calls"}]' }),
    base({ time_unix_nano: "1780000003000000000", "event.id": "s2req", "event.name": "llm.request", "gen_ai.step.id": "s:t1:s2", "gen_ai.request.model": "opus", "gen_ai.input.messages_delta": '[{"role":"user","parts":[{"type":"text","content":"more"}]}]' }),
    base({ time_unix_nano: "1780000004000000000", "event.id": "s2resp", "event.name": "llm.response", "gen_ai.step.id": "s:t1:s2", "gen_ai.request.model": "opus", "gen_ai.response.model": "opus", "gen_ai.response.id": "r2", "gen_ai.response.finish_reasons": ["stop"], "gen_ai.usage.input_tokens": 20, "gen_ai.usage.output_tokens": 8, "gen_ai.output.messages": '[{"role":"assistant","parts":[{"type":"text","content":"done"}],"finish_reason":"stop"}]' }),
  ];
}

// N plain LLM-only steps (2 records each: request + response), one turn.
function nStepTurn(n: number, tid = "dddd000000000000dddd000000000000"): EventLogRecord[] {
  const base = (over: Record<string, unknown>): EventLogRecord => ({
    trace_id: tid, "gen_ai.session.id": "s", "gen_ai.turn.id": "s:t1",
    "user.id": "u1", "gen_ai.agent.type": "claude-code", "gen_ai.provider.name": "anthropic", ...over,
  });
  const out: EventLogRecord[] = [];
  for (let i = 1; i <= n; i++) {
    out.push(base({ time_unix_nano: `17800000${String(i).padStart(2, "0")}00000000`, "event.id": `s${i}req`, "event.name": "llm.request", "gen_ai.step.id": `s:t1:s${i}`, "gen_ai.request.model": "opus", "gen_ai.input.messages_delta": `[{"role":"user","parts":[{"type":"text","content":"m${i}"}]}]` }));
    out.push(base({ time_unix_nano: `17800000${String(i).padStart(2, "0")}50000000`, "event.id": `s${i}resp`, "event.name": "llm.response", "gen_ai.step.id": `s:t1:s${i}`, "gen_ai.request.model": "opus", "gen_ai.response.model": "opus", "gen_ai.response.id": `r${i}`, "gen_ai.response.finish_reasons": [i === n ? "stop" : "tool_calls"], "gen_ai.usage.input_tokens": 10, "gen_ai.usage.output_tokens": 5 }));
  }
  return out;
}

describe("TurnStreamSession", () => {
  it.each([false, true])("keeps reasoning on its own LLM response in batch and stream (pass-through=%s)", async (usePassthrough) => {
    const key = GEN_AI_USAGE_REASONING_OUTPUT_TOKENS;
    const records = nStepTurn(3);
    // The first count arrives in a second record for the same response.
    const firstResponseNs = BigInt(String(records[1]!.time_unix_nano));
    const reasonFragment: EventLogRecord = {
      ...records[1]!,
      "event.id": "reason-fragment",
      time_unix_nano: String(firstResponseNs + 1_000_000n),
      [key]: 2,
    };
    delete reasonFragment["gen_ai.usage.input_tokens"];
    delete reasonFragment["gen_ai.usage.output_tokens"];
    records[3]![key] = 0;
    // A request/tool or an old producer's legacy field is not evidence for
    // the canonical attribute on the third response.
    records[4]![key] = 99;
    records[5]!["gen_ai.usage.reasoning_tokens"] = 3;
    const tool = {
      trace_id: records[0]!.trace_id,
      "gen_ai.session.id": "s",
      "gen_ai.turn.id": "s:t1",
      "gen_ai.step.id": "s:t1:s1",
      "gen_ai.tool.name": "bash",
      "gen_ai.tool.call.id": "tool-1",
      [key]: 99,
    };
    records.splice(2, 0,
      reasonFragment,
      { ...tool, "event.id": "tool-call", "event.name": EventName.TOOL_CALL,
        time_unix_nano: String(firstResponseNs + 2_000_000n), "gen_ai.tool.call.arguments": { cmd: "ls" } },
      { ...tool, "event.id": "tool-result", "event.name": EventName.TOOL_RESULT,
        time_unix_nano: String(firstResponseNs + 3_000_000n), "gen_ai.tool.call.result": "ok" },
    );
    const options = { passthroughKeys: usePassthrough ? [key] : undefined };
    for (const streaming of [false, true]) {
      const { exporter, provider, handler } = makeHarness();
      if (streaming) {
        const session = createTurnStreamSession({ handler, ...options });
        session.push(records.slice(0, 2));
        session.push(records.slice(2));
        session.end();
      } else {
        convertEventLogToTrace(records, { handler, ...options });
      }
      await provider.forceFlush();
      const spans = exporter.getFinishedSpans();
      const llms = byKind(spans, GenAiSpanKindValues.LLM);
      expect(llms).toHaveLength(3);
      const byResponse = (id: string) => llms.find(s => s.attributes[GEN_AI_RESPONSE_ID] === id)!;
      expect(byResponse("r1").attributes[key]).toBe(2);
      expect(byResponse("r2").attributes[key]).toBe(0);
      expect(Object.hasOwn(byResponse("r3").attributes, key)).toBe(false);
      for (const llm of llms) {
        expect(llm.attributes[GEN_AI_USAGE_INPUT_TOKENS]).toBe(10);
        expect(llm.attributes[GEN_AI_USAGE_OUTPUT_TOKENS]).toBe(5);
        expect(llm.attributes[GEN_AI_USAGE_TOTAL_TOKENS]).toBe(15);
      }
      const agent = spanOf(spans, GenAiSpanKindValues.AGENT);
      expect(agent.attributes[GEN_AI_USAGE_OUTPUT_TOKENS]).toBe(15);
      expect(agent.attributes[GEN_AI_USAGE_TOTAL_TOKENS]).toBe(45);
      expect(byKind(spans, GenAiSpanKindValues.TOOL)).toHaveLength(1);
      for (const span of spans.filter(s => !llms.includes(s))) {
        expect(Object.hasOwn(span.attributes, key)).toBe(false);
      }
      await provider.shutdown();
    }
  });

  it("finalizes older steps incrementally once the grace window (K=2) is exceeded", async () => {
    const { exporter, provider, handler } = makeHarness();
    const recs = nStepTurn(4); // s1..s4
    const byStep = (i: number) => [recs[(i - 1) * 2]!, recs[(i - 1) * 2 + 1]!];
    const s = createTurnStreamSession({ handler }); // default graceSteps=2 → keep last 3 groups

    s.push([...byStep(1), ...byStep(2), ...byStep(3)]);
    await provider.forceFlush();
    expect(exporter.getFinishedSpans()).toHaveLength(0); // 3 groups ≤ keep(3) → nothing finalized

    s.push([recs[6]!]); // s4 request → 4 groups → s1 (oldest) finalized
    await provider.forceFlush();
    const mid = exporter.getFinishedSpans();
    expect(byKind(mid, GenAiSpanKindValues.STEP)).toHaveLength(1); // only s1 emitted
    expect(byKind(mid, GenAiSpanKindValues.LLM)).toHaveLength(1);
    expect(byKind(mid, GenAiSpanKindValues.ENTRY)).toHaveLength(0); // ENTRY still open

    s.push([recs[7]!]); // s4 response
    const r = s.end();
    await provider.forceFlush();
    const all = exporter.getFinishedSpans();
    expect(byKind(all, GenAiSpanKindValues.ENTRY)).toHaveLength(1);
    expect(byKind(all, GenAiSpanKindValues.STEP)).toHaveLength(4);
    expect(byKind(all, GenAiSpanKindValues.LLM)).toHaveLength(4);
    expect(r.lateDroppedRecordCount).toBe(0);
    expect(new Set(all.map((x) => x.spanContext().traceId)).size).toBe(1);
  });

  // The observed Claude same-millisecond pattern: s1's trailing tool.result is
  // delivered ONE push AFTER s2 already started, across push boundaries. With
  // >(1+grace) steps, s1 gets finalized mid-stream, so a too-small grace drops
  // the late tool.result. Replays 4 steps where s1's tool.result trails s2.
  async function replayInterleaved(graceSteps: number) {
    const { exporter, provider, handler } = makeHarness();
    const tid = "eeee000000000000eeee000000000000";
    const r = (over: Record<string, unknown>): EventLogRecord => ({
      trace_id: tid, "gen_ai.session.id": "s", "gen_ai.turn.id": "s:t1", "user.id": "u",
      "gen_ai.agent.type": "claude-code", "gen_ai.provider.name": "anthropic", ...over,
    });
    const s = createTurnStreamSession({ handler, graceSteps });
    const llm = (step: string, t: string, fin: string) => [
      r({ time_unix_nano: `${t}000000`, "event.name": "llm.request", "gen_ai.step.id": step, "gen_ai.request.model": "opus" }),
      r({ time_unix_nano: `${t}500000`, "event.name": "llm.response", "gen_ai.step.id": step, "gen_ai.response.id": step, "gen_ai.request.model": "opus", "gen_ai.response.finish_reasons": [fin], "gen_ai.usage.input_tokens": 5, "gen_ai.usage.output_tokens": 2 }),
    ];
    // s1: llm + tool.call (tool.result comes later)
    for (const rec of llm("s:t1:s1", "1780000001", "tool_calls")) s.push([rec]);
    s.push([r({ time_unix_nano: "1780000002500000", "event.name": "tool.call", "gen_ai.step.id": "s:t1:s1", "gen_ai.tool.name": "Bash", "gen_ai.tool.call.id": "c1" })]);
    // s2 starts, THEN s1's tool.result arrives (distance-1 interleave)
    s.push([r({ time_unix_nano: "1780000003000000", "event.name": "llm.request", "gen_ai.step.id": "s:t1:s2", "gen_ai.request.model": "opus" })]);
    s.push([r({ time_unix_nano: "1780000003000000", "event.name": "tool.result", "gen_ai.step.id": "s:t1:s1", "gen_ai.tool.name": "Bash", "gen_ai.tool.call.id": "c1" })]);
    s.push([r({ time_unix_nano: "1780000004500000", "event.name": "llm.response", "gen_ai.step.id": "s:t1:s2", "gen_ai.response.id": "s:t1:s2", "gen_ai.request.model": "opus", "gen_ai.response.finish_reasons": ["tool_calls"], "gen_ai.usage.input_tokens": 5, "gen_ai.usage.output_tokens": 2 })]);
    // s3, s4 push s1 out of a small grace window
    for (const rec of llm("s:t1:s3", "1780000005", "tool_calls")) s.push([rec]);
    for (const rec of llm("s:t1:s4", "1780000006", "stop")) s.push([rec]);
    const res = s.end();
    await provider.forceFlush();
    return { res, spans: exporter.getFinishedSpans() };
  }

  it("grace window (K=2) tolerates distance-1 cross-batch interleaving; K=0 drops it", async () => {
    // Default grace (2): the late tool.result is still within the window → kept.
    const ok = await replayInterleaved(2);
    expect(ok.res.lateDroppedRecordCount).toBe(0);
    expect(byKind(ok.spans, GenAiSpanKindValues.TOOL)).toHaveLength(1); // paired, not dropped
    const tool = spanOf(ok.spans, GenAiSpanKindValues.TOOL);
    const dur = tool.endTime[0] * 1e9 + tool.endTime[1] - (tool.startTime[0] * 1e9 + tool.startTime[1]);
    expect(dur).toBeGreaterThan(0);

    // No grace (0): s1 finalized as soon as s2 appears → its late tool.result dropped.
    const bad = await replayInterleaved(0);
    expect(bad.res.lateDroppedRecordCount).toBeGreaterThan(0);
    expect(bad.res.warnings.some((w) => w.includes("LATE_STEP_DROP"))).toBe(true);
  });

  it("nests subagent correctly when input is fragmented across pushes", async () => {
    const recs = loadFixture("subagent-simple");
    const { spans } = await runStream([
      [recs[0]!, recs[1]!, recs[2]!], // p-req, p-resp, p-tool-call
      [recs[3]!, recs[4]!],           // subagent children
      [recs[5]!],                     // p-tool-result
    ]);

    expect(byKind(spans, GenAiSpanKindValues.ENTRY)).toHaveLength(1);
    expect(byKind(spans, GenAiSpanKindValues.AGENT)).toHaveLength(2);
    expect(byKind(spans, GenAiSpanKindValues.TOOL)).toHaveLength(1);
    expect(spans).toHaveLength(8);

    const tool = spanOf(spans, GenAiSpanKindValues.TOOL);
    const childAgent = byKind(spans, GenAiSpanKindValues.AGENT).find(
      (a) => a.attributes[GEN_AI_AGENT_NAME] === "child-agent",
    )!;
    expect(getReadableSpanParentId(childAgent)).toBe(tool.spanContext().spanId);
    const childLlm = byKind(spans, GenAiSpanKindValues.LLM).find(
      (l) => l.attributes[GEN_AI_REQUEST_MODEL] === "claude-haiku",
    )!;
    const childStep = byKind(spans, GenAiSpanKindValues.STEP).find(
      (st) => getReadableSpanParentId(st) === childAgent.spanContext().spanId,
    )!;
    expect(getReadableSpanParentId(childLlm)).toBe(childStep.spanContext().spanId);
    expect(new Set(spans.map((s) => s.spanContext().traceId)).size).toBe(1);
  });

  it("releases subagent records as soon as their parent step finalizes", async () => {
    const recs = loadFixture("subagent-simple");
    const { exporter, provider, handler } = makeHarness();
    const s = createTurnStreamSession({ handler, graceSteps: 0 });
    const nextReq: EventLogRecord = {
      ...recs[0]!,
      time_unix_nano: "1780000006000000000",
      "event.id": "p-req-2",
      "gen_ai.step.id": "sess-p:t1:s2",
    };
    const nextResp: EventLogRecord = {
      ...recs[1]!,
      time_unix_nano: "1780000007000000000",
      "event.id": "p-resp-2",
      "gen_ai.step.id": "sess-p:t1:s2",
      "gen_ai.response.id": "p-resp-2",
      "gen_ai.response.finish_reasons": ["stop"],
    };

    s.push(recs);
    expect(s.pendingRecordCount).toBe(recs.length);
    s.push([nextReq, nextResp]); // finalizes s1 and its nested subagent
    expect(s.pendingRecordCount).toBe(2); // only s2 remains buffered

    const result = s.end();
    await provider.forceFlush();
    expect(result.lateDroppedRecordCount).toBe(0);
    expect(s.pendingRecordCount).toBe(0);
    expect(byKind(exporter.getFinishedSpans(), GenAiSpanKindValues.AGENT)).toHaveLength(2);
  });

  it("drops and warns on subagent records arriving after the parent tool finalized", async () => {
    const recs = loadFixture("subagent-simple");
    const { exporter, provider, handler } = makeHarness();
    const s = createTurnStreamSession({ handler, graceSteps: 0 });
    const parentRecords = [recs[0]!, recs[1]!, recs[2]!, recs[5]!];
    const nextReq: EventLogRecord = {
      ...recs[0]!,
      time_unix_nano: "1780000006000000000",
      "event.id": "p-req-2",
      "gen_ai.step.id": "sess-p:t1:s2",
    };
    const nextResp: EventLogRecord = {
      ...recs[1]!,
      time_unix_nano: "1780000007000000000",
      "event.id": "p-resp-2",
      "gen_ai.step.id": "sess-p:t1:s2",
      "gen_ai.response.id": "p-resp-2",
      "gen_ai.response.finish_reasons": ["stop"],
    };

    s.push(parentRecords);
    s.push([nextReq, nextResp]); // finalizes the parent tool with no child records
    s.push([recs[3]!, recs[4]!]); // both child records are now too late
    expect(s.pendingRecordCount).toBe(2); // late children were not retained

    const result = s.end();
    await provider.forceFlush();
    expect(result.lateDroppedRecordCount).toBe(2);
    expect(result.warnings.some((w) => w.includes("LATE_SUBAGENT_DROP"))).toBe(true);
    expect(byKind(exporter.getFinishedSpans(), GenAiSpanKindValues.AGENT)).toHaveLength(1);
  });

  it("drops unmatched subagent records and releases them at end", () => {
    const recs = loadFixture("subagent-simple");
    const { handler } = makeHarness();
    const s = createTurnStreamSession({ handler });

    s.push([recs[3]!, recs[4]!]);
    expect(s.pendingRecordCount).toBe(2);
    const result = s.end();

    expect(result.spanCount).toBe(0);
    expect(result.lateDroppedRecordCount).toBe(2);
    expect(result.warnings.some((w) => w.includes("UNMATCHED_SUBAGENT_DROP"))).toBe(
      true,
    );
    expect(s.pendingRecordCount).toBe(0);
  });

  it("counts + warns on late records beyond the grace window (no duplicate subtree)", async () => {
    const { exporter, provider, handler } = makeHarness();
    const [s1req, s1resp, s2req, s2resp] = twoStepFixture();
    // graceSteps=0 → s1 finalized as soon as s2 appears, so a later s1 record is dropped.
    const s = createTurnStreamSession({ handler, graceSteps: 0 });
    s.push([s1req!, s1resp!]);
    s.push([s2req!, s2resp!]); // finalizes s1 (keep last 1 group)
    // Late arrival for s1 after it was finalized (beyond grace window).
    s.push([{ ...s1resp!, "event.id": "s1resp-late" }]);
    const r = s.end();
    await provider.forceFlush();
    const spans = exporter.getFinishedSpans();
    expect(byKind(spans, GenAiSpanKindValues.STEP)).toHaveLength(2); // not 3
    expect(r.lateDroppedRecordCount).toBeGreaterThan(0);
    expect(r.warnings.some((w) => w.includes("LATE_STEP_DROP"))).toBe(true);
  });

  describe("equivalence with batch convertEventLogToTrace", () => {
    const cases: Array<{ name: string; records: () => EventLogRecord[] }> = [
      { name: "single-turn-simple", records: () => loadFixture("single-turn-simple") },
      { name: "subagent-simple", records: () => loadFixture("subagent-simple") },
      { name: "two-step", records: twoStepFixture },
    ];

    for (const c of cases) {
      it(`single-push+end matches batch: ${c.name}`, async () => {
        const records = c.records();
        const { spans: batch, warnings: bWarn } = await runBatch(records);
        const { spans: stream, warnings: sWarn } = await runStream([records]);

        // Same span-kind population.
        expect(kindCounts(stream)).toEqual(kindCounts(batch));

        // AGENT token aggregates identical.
        const ba = spanOf(batch, GenAiSpanKindValues.AGENT);
        const sa = spanOf(stream, GenAiSpanKindValues.AGENT);
        for (const attr of [GEN_AI_USAGE_INPUT_TOKENS, GEN_AI_USAGE_OUTPUT_TOKENS, GEN_AI_USAGE_TOTAL_TOKENS]) {
          expect(sa.attributes[attr]).toBe(ba.attributes[attr]);
        }

        // Every non-ENTRY span resolves its parent within the same trace.
        const ids = new Set(stream.map((s) => s.spanContext().spanId));
        for (const s of stream) {
          if (s.attributes[GEN_AI_SPAN_KIND] === GenAiSpanKindValues.ENTRY) continue;
          expect(ids.has(getReadableSpanParentId(s)!)).toBe(true);
        }

        // LLM input.messages must match batch exactly — locks delta/full
        // accumulation semantics (matched by response.id).
        const llmInputById = (arr: ReadableSpan[]) =>
          new Map(
            byKind(arr, GenAiSpanKindValues.LLM).map((s) => [
              String(s.attributes[GEN_AI_RESPONSE_ID]),
              s.attributes[GEN_AI_INPUT_MESSAGES],
            ]),
          );
        const bIn = llmInputById(batch);
        const sIn = llmInputById(stream);
        expect([...sIn.keys()].sort()).toEqual([...bIn.keys()].sort());
        for (const [id, msgs] of sIn) expect(msgs).toEqual(bIn.get(id));

        // ENTRY/AGENT start time identical (turnStartMs includes user/child records).
        for (const kind of [GenAiSpanKindValues.ENTRY, GenAiSpanKindValues.AGENT]) {
          expect(spanOf(stream, kind).startTime).toEqual(spanOf(batch, kind).startTime);
        }

        // Warning sets identical.
        expect([...sWarn].sort()).toEqual([...bWarn].sort());
      });
    }

    it("fragmented multi-push matches single-push structure (two-step)", async () => {
      const records = twoStepFixture();
      const whole = await runStream([records]);
      const frag = await runStream([
        [records[0]!], [records[1]!], [records[2]!], [records[3]!],
      ]);
      expect(kindCounts(frag.spans)).toEqual(kindCounts(whole.spans));
      const wa = spanOf(whole.spans, GenAiSpanKindValues.AGENT);
      const fa = spanOf(frag.spans, GenAiSpanKindValues.AGENT);
      expect(fa.attributes[GEN_AI_USAGE_INPUT_TOKENS]).toBe(wa.attributes[GEN_AI_USAGE_INPUT_TOKENS]);
      expect(fa.attributes[GEN_AI_USAGE_OUTPUT_TOKENS]).toBe(wa.attributes[GEN_AI_USAGE_OUTPUT_TOKENS]);
    });

    it("applies turn fields that arrive after ENTRY starts but before step finalization", async () => {
      const records = twoStepFixture();
      records[3]!["gen_ai.system_instructions"] = JSON.stringify([
        { type: "text", content: "late system instruction" },
      ]);
      records[3]!["gen_ai.tool.definitions"] = JSON.stringify([
        { type: "function", name: "late_tool", description: "late definition" },
      ]);

      const { spans: batch } = await runBatch(records);
      const { spans: stream } = await runStream(records.map((record) => [record]));
      for (const kind of [GenAiSpanKindValues.AGENT, GenAiSpanKindValues.LLM]) {
        const batchSpans = byKind(batch, kind);
        const streamSpans = byKind(stream, kind);
        expect(streamSpans).toHaveLength(batchSpans.length);
        for (let i = 0; i < batchSpans.length; i++) {
          expect(streamSpans[i]!.attributes[GEN_AI_SYSTEM_INSTRUCTIONS]).toBe(
            batchSpans[i]!.attributes[GEN_AI_SYSTEM_INSTRUCTIONS],
          );
          expect(streamSpans[i]!.attributes[GEN_AI_TOOL_DEFINITIONS]).toBe(
            batchSpans[i]!.attributes[GEN_AI_TOOL_DEFINITIONS],
          );
        }
      }
    });
  });

  it("links ENTRY to upstream parent_span_id from an 'other' event (fragmented)", async () => {
    const TRACE_ID = "b".repeat(32);
    const PARENT_SPAN_ID = "cafebabecafebabe";
    const otherEvt: EventLogRecord = {
      time_unix_nano: "1780000000500000000", "event.id": "user-input", "event.name": EventName.OTHER,
      trace_id: TRACE_ID, parent_span_id: PARENT_SPAN_ID,
      "gen_ai.session.id": "s", "gen_ai.turn.id": "s:t1", "user.id": "u", "gen_ai.agent.type": "demo",
      "gen_ai.input.messages_delta": '[{"role":"user","parts":[{"type":"text","content":"hi"}]}]',
    };
    const req: EventLogRecord = {
      time_unix_nano: "1780000001000000000", "event.id": "req", "event.name": EventName.LLM_REQUEST,
      trace_id: TRACE_ID, parent_span_id: "aaaaaaaaaaaaaaaa", // intra-trace noise — must be ignored
      "gen_ai.session.id": "s", "gen_ai.turn.id": "s:t1", "gen_ai.step.id": "s:t1:s1",
      "gen_ai.agent.type": "demo", "gen_ai.provider.name": "qwen", "gen_ai.request.model": "qwen-max",
    };
    const resp: EventLogRecord = {
      time_unix_nano: "1780000002000000000", "event.id": "resp", "event.name": EventName.LLM_RESPONSE,
      trace_id: TRACE_ID, parent_span_id: "bbbbbbbbbbbbbbbb",
      "gen_ai.session.id": "s", "gen_ai.turn.id": "s:t1", "gen_ai.step.id": "s:t1:s1",
      "gen_ai.agent.type": "demo", "gen_ai.provider.name": "qwen", "gen_ai.request.model": "qwen-max",
      "gen_ai.response.finish_reasons": ["stop"], "gen_ai.usage.input_tokens": 10, "gen_ai.usage.output_tokens": 5,
    };
    // Fragmented: 'other' marker, then request, then response in separate pushes.
    const { spans } = await runStream([[otherEvt], [req], [resp]]);
    const entry = spanOf(spans, GenAiSpanKindValues.ENTRY);
    expect(getReadableSpanParentId(entry)).toBe(PARENT_SPAN_ID); // NOT synthetic, NOT intra-trace noise
    for (const s of spans) expect(s.spanContext().traceId).toBe(TRACE_ID);
  });

  it("resolves trace_id even when the first parent record lacks it", async () => {
    const TRACE_ID = "e".repeat(32);
    const req: EventLogRecord = {
      time_unix_nano: "1780000001000000000", "event.id": "req", "event.name": EventName.LLM_REQUEST,
      // no trace_id on the first record
      "gen_ai.turn.id": "s:t1", "gen_ai.step.id": "s:t1:s1", "gen_ai.agent.type": "demo",
      "gen_ai.provider.name": "qwen", "gen_ai.request.model": "qwen-max",
    };
    const resp: EventLogRecord = {
      time_unix_nano: "1780000002000000000", "event.id": "resp", "event.name": EventName.LLM_RESPONSE,
      trace_id: TRACE_ID, // valid trace_id appears later
      "gen_ai.turn.id": "s:t1", "gen_ai.step.id": "s:t1:s1", "gen_ai.agent.type": "demo",
      "gen_ai.provider.name": "qwen", "gen_ai.request.model": "qwen-max",
      "gen_ai.response.finish_reasons": ["stop"], "gen_ai.usage.input_tokens": 3, "gen_ai.usage.output_tokens": 2,
    };
    const { spans } = await runStream([[req, resp]]);
    for (const s of spans) expect(s.spanContext().traceId).toBe(TRACE_ID);
  });

  it("uses explicit trace context when records are split across pushes", async () => {
    const TRACE_ID = "f".repeat(32);
    const PARENT_SPAN_ID = "0123456789abcdef";
    const [sourceReq, sourceResp] = twoStepFixture();
    const req = { ...sourceReq!, trace_id: undefined };
    const resp = { ...sourceResp!, trace_id: TRACE_ID };
    const { exporter, provider, handler } = makeHarness();
    const s = createTurnStreamSession({
      handler,
      traceId: TRACE_ID,
      parentSpanId: PARENT_SPAN_ID,
    });

    s.push([req]);
    s.push([resp]);
    const result = s.end();
    await provider.forceFlush();
    const spans = exporter.getFinishedSpans();
    const entry = spanOf(spans, GenAiSpanKindValues.ENTRY);
    expect(getReadableSpanParentId(entry)).toBe(PARENT_SPAN_ID);
    for (const span of spans) expect(span.spanContext().traceId).toBe(TRACE_ID);
    expect(result.warnings).toEqual([]);
  });

  it("warns when trace context arrives after ENTRY has started", async () => {
    const LATE_TRACE_ID = "e".repeat(32);
    const [sourceReq, sourceResp] = twoStepFixture();
    const req = { ...sourceReq!, trace_id: undefined };
    const resp = { ...sourceResp!, trace_id: LATE_TRACE_ID };
    const { exporter, provider, handler } = makeHarness();
    const s = createTurnStreamSession({ handler });

    s.push([req]); // ENTRY starts with an SDK-allocated trace ID
    const allocatedTraceId = s.traceId;
    expect(allocatedTraceId).toBeDefined();
    expect(allocatedTraceId).not.toBe(LATE_TRACE_ID);
    s.push([resp]);
    const result = s.end();
    await provider.forceFlush();

    for (const span of exporter.getFinishedSpans()) {
      expect(span.spanContext().traceId).toBe(allocatedTraceId);
    }
    expect(result.warnings.some((w) => w.includes("LATE_TRACE_CONTEXT_IGNORED"))).toBe(
      true,
    );
  });

  it("validates explicit trace context options", () => {
    expect(() => createTurnStreamSession({ traceId: "not-a-trace-id" })).toThrow(
      TypeError,
    );
    expect(() =>
      createTurnStreamSession({ parentSpanId: "0123456789abcdef" }),
    ).toThrow(TypeError);
    expect(() =>
      createTurnStreamSession({
        traceId: "f".repeat(32),
        parentSpanId: "not-a-span-id",
      }),
    ).toThrow(TypeError);
  });

  it("strict mode throws when warnings occur", () => {
    const { handler } = makeHarness();
    const s = createTurnStreamSession({ handler, strict: true });
    // llm.request with no step.id and no model → user-hook candidate → warning at end.
    s.push([
      { time_unix_nano: "1780000001000000000", "event.name": EventName.LLM_REQUEST, trace_id: "a".repeat(32), "gen_ai.turn.id": "t1", "gen_ai.input.messages_delta": '[{"role":"user","parts":[{"type":"text","content":"hi"}]}]' } as EventLogRecord,
      { time_unix_nano: "1780000002000000000", "event.name": EventName.LLM_REQUEST, trace_id: "a".repeat(32), "gen_ai.turn.id": "t1", "gen_ai.step.id": "t1:s1", "gen_ai.request.model": "m", "gen_ai.provider.name": "p" } as EventLogRecord,
      { time_unix_nano: "1780000003000000000", "event.name": EventName.LLM_RESPONSE, trace_id: "a".repeat(32), "gen_ai.turn.id": "t1", "gen_ai.step.id": "t1:s1", "gen_ai.request.model": "m", "gen_ai.provider.name": "p", "gen_ai.response.finish_reasons": ["stop"] } as EventLogRecord,
    ]);
    expect(() => s.end()).toThrow(EventLogConversionError);
  });

  it("open/traceId/spanCount reflect lifecycle", async () => {
    const { handler } = makeHarness();
    const records = twoStepFixture();
    const s = createTurnStreamSession({ handler });
    expect(s.open).toBe(false);
    s.push(records);
    expect(s.open).toBe(true);
    expect(s.traceId).toBe("ccdd000000000000ccdd000000000000");
    const r = s.end();
    expect(s.open).toBe(false);
    expect(r.spanCount).toBe(s.spanCount);
    expect(r.spanCount).toBeGreaterThanOrEqual(6); // ENTRY+AGENT+2 STEP+2 LLM
  });
});

describe("TurnStreamSession — accumulated LLM input", () => {
  const LIMIT = "OTEL_INSTRUMENTATION_GENAI_MESSAGE_CONTENT_MAX_LENGTH";
  const inputKeys = [
    GEN_AI_INPUT_MESSAGES,
    "loongsuite.input.messages.limit_action",
    "loongsuite.input.messages.original_length",
    GEN_AI_INPUT_MULTIMODAL_METADATA,
  ];
  const text = (content: string) => ({ role: "user", parts: [{ type: "text", content }] });

  function inputAttributes(spans: ReadableSpan[]) {
    return byKind(spans, GenAiSpanKindValues.LLM).map(({ attributes }) =>
      inputKeys.map((key) => attributes[key]),
    );
  }

  it.each([undefined, "unlimited", "256", "70", "1"])(
    "matches ordinary formatting with a content limit of %s",
    async (limit) => {
      vi.stubEnv(LIMIT, limit);
      try {
        const records = nStepTurn(5);
        const uri = { role: "user", parts: [{
          type: "uri", uri: "https://example.test/input", mimeType: "image/png", modality: "image",
        }] };
        const longText = text('🧪\t"\n\\\ud800'.repeat(80));
        const recent = text("recent 🧪");

        records[0]!["gen_ai.input.messages_delta"] = JSON.stringify([uri]);
        records[2]!["gen_ai.input.messages_delta"] = JSON.stringify([longText]);
        // The full snapshot wins for this request. Its delta still contributes
        // to later requests, including those that carry no delta.
        records[4]!["gen_ai.input.messages"] = JSON.stringify([text("full snapshot")]);
        records[4]!["gen_ai.input.messages_delta"] = JSON.stringify([recent]);
        delete records[6]!["gen_ai.input.messages_delta"];
        records[8]!["gen_ai.input.messages_delta"] = JSON.stringify([text("latest")]);

        const batch = inputAttributes((await runBatch(records)).spans);
        const stream = inputAttributes((await runStream(records.map((record) => [record]))).spans);
        expect(stream).toEqual(batch);
        expect(stream[0]![3]).toContain("image/png");
        expect(stream[2]![3]).toBeUndefined();
        expect(stream[3]![3]).toContain("image/png");

        if (limit === "70") {
          const [prefix, action, originalLength] = stream[1]!;
          expect(action).toBe("truncated");
          expect(originalLength).toBe(JSON.stringify([{
            role: uri.role, parts: [{
              type: "uri", uri: "https://example.test/input", modality: "image", mime_type: "image/png",
            }],
          }, longText]).length);
          const kept = JSON.parse(String(prefix))[0].parts[0].content as string;
          expect(kept.length).toBeGreaterThan(0);
          expect(longText.parts[0]!.content.startsWith(kept)).toBe(true);
          expect(kept.endsWith("\ud83e")).toBe(false);
          expect(JSON.parse(String(stream[3]![0]))).toEqual([recent]);
        } else if (limit === "1") {
          expect(stream[1]!.slice(0, 2)).toEqual([undefined, "omitted"]);
        }
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  it("continues reading mutable parts from pre-parsed event records and custom handlers", async () => {
    vi.stubEnv(LIMIT, "1024");
    try {
      const records = nStepTurn(3);
      const first = text("first");
      const second = text("second");
      records[0]!["gen_ai.input.messages_delta"] = JSON.stringify([first]);
      records[2]!["gen_ai.input.messages_delta"] = [second];

      const { provider, handler, exporter } = makeHarness();
      const originalStart = handler.startLlm.bind(handler);
      handler.startLlm = (invocation: LLMInvocation, parent, startTime) => {
        const part = invocation.inputMessages?.[0]?.parts[0];
        if (invocation.responseId === "r1" && part?.type === "text") {
          part.content = "edited by handler";
        }
        return originalStart(invocation, parent, startTime);
      };

      const session = createTurnStreamSession({ handler, graceSteps: 0 });
      session.push(records.slice(0, 2));
      session.push(records.slice(2, 4));
      session.push(records.slice(4, 6));
      second.parts[0]!.content = "edited by caller";
      session.end();
      await provider.forceFlush();
      const attrs = inputAttributes(exporter.getFinishedSpans());
      expect(JSON.parse(String(attrs[2]![0]))).toEqual([
        text("edited by handler"), text("edited by caller"), text("m3"),
      ]);
      await provider.shutdown();
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
