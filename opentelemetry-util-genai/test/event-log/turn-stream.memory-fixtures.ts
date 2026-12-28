import type { ReadableSpan } from "@opentelemetry/sdk-trace-base";
import { type ExportResult, ExportResultCode } from "@opentelemetry/core";
import type { EventLogRecord } from "../../src/event-log/types.js";

/** A SpanExporter that immediately discards spans (keeps memory flat). */
export class NoopExporter {
  export(_spans: ReadableSpan[], cb: (r: ExportResult) => void): void { cb({ code: ExportResultCode.SUCCESS }); }
  shutdown(): Promise<void> { return Promise.resolve(); }
}

const TID = "aaaa0000aaaa0000aaaa0000aaaa0000";
/** One LLM-only step (request+response). `outPayload` inflates the response output (per-step, not accumulated). */
export function stepRecords(i: number, outPayload = ""): EventLogRecord[] {
  const t = 1780000000000000000n + BigInt(i) * 1_000_000_000n;
  const base = {
    trace_id: TID, "gen_ai.session.id": "s", "gen_ai.turn.id": "s:t1", "user.id": "u",
    "gen_ai.agent.type": "claude-code", "gen_ai.provider.name": "anthropic",
  };
  const out = `[{"role":"assistant","parts":[{"type":"text","content":"r${i}${outPayload}"}],"finish_reason":"stop"}]`;
  return [
    { ...base, time_unix_nano: String(t), "event.id": `s${i}req`, "event.name": "llm.request", "gen_ai.step.id": `s:t1:s${i}`, "gen_ai.request.model": "opus", "gen_ai.input.messages_delta": `[{"role":"user","parts":[{"type":"text","content":"m${i}"}]}]` },
    { ...base, time_unix_nano: String(t + 500_000_000n), "event.id": `s${i}resp`, "event.name": "llm.response", "gen_ai.step.id": `s:t1:s${i}`, "gen_ai.request.model": "opus", "gen_ai.response.model": "opus", "gen_ai.response.id": `r${i}`, "gen_ai.response.finish_reasons": ["tool_calls"], "gen_ai.usage.input_tokens": 10, "gen_ai.usage.output_tokens": 5, "gen_ai.output.messages": out },
  ];
}
