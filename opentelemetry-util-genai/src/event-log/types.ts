// Copyright The OpenTelemetry Authors
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

import type { ExtendedTelemetryHandler } from "../extended-handler.js";

/**
 * Event log record as defined by loongsuite-pilot/docs/ai_event_schema.md.
 *
 * Intentionally typed as a loose key/value map so that schema evolution (new
 * fields, removed fields) does not break TypeScript compilation of the
 * converter. Field access is centralized in field-mapping.ts.
 */
export type EventLogRecord = Record<string, unknown>;

/** Enum of supported event.name values (subset of pilot schema we handle). */
export const EventName = {
  LLM_REQUEST: "llm.request",
  LLM_RESPONSE: "llm.response",
  TOOL_CALL: "tool.call",
  TOOL_RESULT: "tool.result",
  SKILL_USE: "skill.use",
  TOOL_APPROVE: "tool.approve",
  AGENT_INPUT: "agent.input",
  OTHER: "other",
} as const;

export type EventNameValue = (typeof EventName)[keyof typeof EventName];

/** Skill metadata attached to an execute_tool span. */
export interface SkillInfo {
  name?: string;
  id?: string;
  version?: string;
  description?: string;
}

/** Configuration for best-effort Skill detection on TOOL records. */
export interface SkillDetectionOptions {
  /**
   * First-class Skill tool names. Matching is case-insensitive.
   *
   * Supplying this option replaces the defaults. An empty array disables
   * first-class tool-name detection without disabling explicit attributes.
   */
  toolNames?: string[];
  /**
   * Detect Skill-related operations from paths in tool-call arguments.
   * Defaults to true. Tool results/stdout are deliberately not path-scanned.
   */
  pathHeuristic?: boolean;
  /**
   * Optional synchronous custom detector. Its non-empty fields take
   * precedence over built-in tool-name and path detection, while explicit
   * gen_ai.skill.* record fields remain authoritative.
   *
   * Exceptions are propagated to the caller as configuration/programming
   * errors.
   */
  detect?: (
    call?: EventLogRecord,
    result?: EventLogRecord,
  ) => SkillInfo | undefined;
}

export type SkillDetectionConfig = boolean | SkillDetectionOptions;

/** Options accepted by convertEventLogToTrace. */
export interface ConvertOptions {
  /**
   * Handler used to create spans. If omitted the default singleton from
   * getExtendedTelemetryHandler() is used.
   */
  handler?: ExtendedTelemetryHandler;
  /**
   * When true any conversion problem (orphan events, malformed JSON, invalid
   * timestamps) throws EventLogConversionError instead of being collected as
   * a warning. Default false.
   */
  strict?: boolean;
  /**
   * Allowlist of event-log field names to pass through verbatim onto the
   * generated spans (field name == span attribute name, no rename).
   *
   * Granularity:
   *   - Turn-level: fields resolved once per turn are broadcast to every span
   *     of that turn (ENTRY/AGENT/STEP/LLM/TOOL).
   *   - Per-record: LLM and TOOL spans additionally read the field off their
   *     own source records, overriding the turn-level value on collision.
   *
   * Fill-only semantics: a pass-through field is only written when the span
   * does not already carry that attribute, so converter-managed attributes
   * (token usage, model, common attributes, ...) are never overwritten.
   *
   * gen_ai.usage.reasoning.output_tokens is instead managed exclusively from
   * the paired LLM response; the allowlist cannot broadcast it to other spans.
   *
   * Omit or leave empty to disable custom pass-through.
   */
  passthroughKeys?: string[];
  /**
   * Best-effort Skill detection for execute_tool spans.
   *
   * undefined/true enables the default first-class tool-name detector and
   * aggressive path heuristic. false disables inference but still preserves
   * explicit gen_ai.skill.* fields from the event log.
   */
  skillDetection?: SkillDetectionConfig;
}

/** Result of a conversion. */
export interface ConvertResult {
  /** trace_id per turn (in input order). */
  traceIds: string[];
  /** Total number of spans created (ENTRY+AGENT+STEP+LLM+TOOL). */
  spanCount: number;
  /** Non-fatal issues encountered when strict=false. */
  warnings: string[];
}

/** Thrown in strict mode when conversion cannot proceed. */
export class EventLogConversionError extends Error {
  constructor(
    message: string,
    public readonly eventId?: string,
    public readonly eventName?: string,
  ) {
    super(message);
    this.name = "EventLogConversionError";
  }
}

/**
 * Internal grouping result: records grouped by turn.
 *
 * traceId is the value read from records (validated 32-hex). May be undefined
 * if no record in the turn carried a valid trace_id — in that case the SDK
 * will allocate one.
 */
export interface TurnGroup {
  turnId: string | undefined;
  sessionId: string | undefined;
  traceId: string | undefined;
  parentSpanId: string | undefined;
  records: EventLogRecord[];
}

/** Internal grouping result: records within one step of a turn. */
export interface StepGroup {
  stepId: string | undefined;
  records: EventLogRecord[];
}

/** A matched llm.request + llm.response pair (either side may be missing). */
export interface LlmPair {
  request?: EventLogRecord;
  response?: EventLogRecord;
}

/** A matched tool.call + tool.result pair (either side may be missing). */
export interface ToolPair {
  call?: EventLogRecord;
  result?: EventLogRecord;
}
