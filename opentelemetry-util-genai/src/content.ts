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

import { diag } from "@opentelemetry/api";
import { OTEL_INSTRUMENTATION_GENAI_MESSAGE_CONTENT_MAX_LENGTH as LENGTH } from "./extended-environment-variables.js";
import { bufferToBase64, genAiJsonDumps } from "./utils.js";
import {
  GEN_AI_INPUT_MESSAGES,
  GEN_AI_OUTPUT_MESSAGES,
  GEN_AI_SYSTEM_INSTRUCTIONS,
  GEN_AI_TOOL_CALL_ARGUMENTS,
  GEN_AI_TOOL_CALL_RESULT,
} from "./semconv/gen-ai-extended-attributes.js";

const fields = [
  GEN_AI_INPUT_MESSAGES,
  GEN_AI_OUTPUT_MESSAGES,
  GEN_AI_SYSTEM_INSTRUCTIONS,
  GEN_AI_TOOL_CALL_ARGUMENTS,
  GEN_AI_TOOL_CALL_RESULT,
] as const;
type Field = (typeof fields)[number];
type Attributes = Record<string, string | number>;

export function markers(key: Field) {
  const prefix = key.replace("gen_ai.", "loongsuite.");
  return { key, action: prefix + ".limit_action", original: prefix + ".original_length" };
}

export const contentFields = fields.map(markers);

let lastInvalid: string | undefined;

/** Undefined preserves legacy behavior. Infinity explicitly removes the cap. */
export function getContentLengthLimit(): number | undefined {
  const raw = process.env[LENGTH]?.trim();
  if (!raw) return undefined;
  if (raw.toLowerCase() === "unlimited") return Infinity;
  const limit = Number(raw);
  if (/^\d+$/.test(raw) && Number.isSafeInteger(limit) && limit > 0) return limit;
  if (raw !== lastInvalid) diag.warn(`Expected a positive integer or 'unlimited' for ${LENGTH}.`);
  lastInvalid = raw;
  return undefined;
}

// Validate pre-serialized JSON without constructing a parse tree. Preserve
// duplicate keys, number spellings and escapes. Only buffer up to the limit.
const space = /[ \t\n\r]+/y;
const scalar = /true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
const chars = /[^"\\\x00-\x1f]*/y;
const stringEscape = /\\(?:["\\/bfnrt]|u[\da-fA-F]{4})/y;
const numbers = /(?:-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?[ \n\r\t]*,[ \n\r\t]*){1,128}/y;

// undefined = plain text, null = valid JSON that cannot fit.
function compactJson(text: string, limit: number): string | null | undefined {
  let pos = 0, start = 0;
  let compact: string | null = "";
  const stack: string[] = [];
  function match(re: RegExp) {
    re.lastIndex = pos;
    if (!re.test(text)) return false;
    pos = re.lastIndex;
    return true;
  }
  function skipSpace() {
    const end = pos;
    if (!match(space) && pos < text.length) return;
    if (compact !== null) {
      compact = compact.length + end - start > limit ? null : compact + text.slice(start, end);
    }
    start = pos;
  }
  function readString() {
    if (text[pos++] !== '"') return false;
    do {
      match(chars);
    } while (match(stringEscape));
    return text[pos++] === '"';
  }

  skipSpace();
  for (;;) {
    if (stack.at(-1) === "}") {
      if (!readString()) return undefined;
      skipSpace();
      if (text[pos++] !== ":") return undefined;
      skipSpace();
    } else if (stack.length && (compact === null || compact.length + pos - start > limit)) {
      compact = null;
      // Validate long numeric arrays in batches, leaving the final item.
      while (match(numbers)) { /* skip full batches */ }
    }
    const open = text[pos];
    if (open === "[" || open === "{") {
      pos++;
      skipSpace();
      const close = open === "[" ? "]" : "}";
      if (text[pos] !== close) {
        stack.push(close);
        continue;
      }
      pos++;
    } else if (!(open === '"' ? readString() : match(scalar))) {
      return undefined;
    }
    skipSpace();
    while (stack.length && text[pos] === stack.at(-1)) {
      stack.pop();
      pos++;
      skipSpace();
    }
    if (!stack.length) return pos === text.length ? compact : undefined;
    if (text[pos++] !== ",") return undefined;
    skipSpace();
  }
}

// JSON.stringify escapes lone surrogates and control characters. Iterate
// whole code points so a prefix never ends inside a surrogate pair.
function measure(text: string, room = Infinity, json = true) {
  if (!json || !/["\\\x00-\x1f\ud800-\udfff]/.test(text.slice(0, room))) {
    let end = Math.min(text.length, room);
    if (end > 0 && text.codePointAt(end - 1)! > 0xffff) end--;
    return { length: text.length, end };
  }
  let end = 0, length = 0;
  while (end < text.length) {
    const code = text.codePointAt(end)!;
    const width = code > 0xffff ? 2 : 1;
    if (code === 34 || code === 92) length += 2; // quote or backslash
    else if (code < 32) length += [8, 9, 10, 12, 13].includes(code) ? 2 : 6;
    else if (code >= 0xd800 && code <= 0xdfff) length += 6;
    else length += width;
    if (length > room) break;
    end += width;
  }
  return { length, end };
}

// V8 slices can pin the full tool result until a batch is exported.
function detached(text: string): string {
  return Buffer.from(text, "utf16le").toString("utf16le");
}

export function limitText(key: Field, text: string, limit: number): Attributes {
  const { end } = measure(text, limit, false);
  return limited(key, text.length, detached(text.slice(0, end)));
}

function limited(key: Field, length?: number, value?: string): Attributes {
  const { action, original } = markers(key);
  const attrs: Attributes = { [action]: value ? "truncated" : "omitted" };
  if (length !== undefined) attrs[original] = length;
  if (value) attrs[key] = value;
  return attrs;
}

type Item = Record<string, unknown>;

// Retain visible text without splitting tool calls, blobs or reasoning.
function fitText(item: Item, room: number): string | undefined {
  const parts = Array.isArray(item.parts) ? item.parts : undefined;
  const nested = !parts && item.message ? (item.message as Item) : undefined;
  const kept: Item[] = [];
  if (parts) room -= genAiJsonDumps({ ...item, parts: [] }).length;
  if (nested) room -= genAiJsonDumps({ ...item, message: {} }).length - 2;
  for (const part of parts ?? [nested ?? item]) {
    if (typeof part?.content !== "string" || !part.content) continue;
    if (part.type !== "text" && (parts || !["assistant", "user", "system"].includes(part.role)))
      continue;
    const visible = { ...part, content: "" };
    delete visible.reasoning_content;
    room -= genAiJsonDumps(visible).length;
    if (room <= 0) break;
    const { length, end } = measure(part.content, room);
    visible.content = part.content.slice(0, end);
    if (end) kept.push(visible);
    if (end < part.content.length) break;
    room -= length + 1; // comma
  }
  if (!kept.length) return undefined;
  if (parts) return genAiJsonDumps({ ...item, parts: kept });
  return genAiJsonDumps(nested ? { ...item, message: kept[0] } : kept[0]);
}

// Avoid materializing the escaped copy of a string that cannot fit.
function encode(value: unknown, limit: number): [string, number] {
  let extra = 0;
  const json = JSON.stringify(value, (_, part) => {
    if (typeof part !== "string" || part.length <= limit) return bufferToBase64(part);
    extra += measure(part).length;
    return "";
  });
  return [json, json.length + extra];
}

const textEnvelope = JSON.stringify({ role: "", parts: [{ type: "text", content: "" }] }).length;

function messages(
  key: Field,
  count: number,
  itemAt: (index: number) => Item,
  limit: number,
  originalLength?: number,
): Attributes {
  const recent = key === GEN_AI_INPUT_MESSAGES;
  const kept: string[] = [];
  let length = 2;
  for (let i = 0; i < count; i++) {
    const item = itemAt(recent ? count - i - 1 : i);
    // Count discarded single-text inputs without serializing each message.
    if (recent && i && length > limit && Array.isArray(item.parts) && item.parts.length === 1) {
      const part = item.parts[0];
      if (
        part?.type === "text" && typeof part.content === "string" &&
        typeof item.role === "string" &&
        Object.keys(item).length === 2 && Object.keys(part).length === 2
      ) {
        length += 1 + textEnvelope + measure(item.role).length + measure(part.content).length;
        continue;
      }
    }
    const [json, size] = encode(item, limit);
    length += size + (i ? 1 : 0);
    if (length <= limit) kept.push(json);
    else if (!i) {
      const text = fitText(item, limit - 2);
      if (text) kept.push(text);
    }
    if (originalLength !== undefined && length > limit) break;
  }
  if (recent) kept.reverse();
  const value = "[" + kept.join(",") + "]";
  if (length <= limit) return { [key]: value };
  return limited(key, originalLength ?? length, kept.length ? value : undefined);
}

/** Exact encoded size without retaining a serialized copy of the message. */
export function measureMessage(item: Item): number {
  return encode(item, 0)[1];
}

export function formatInputMessagePrefix(
  count: number,
  itemAt: (index: number) => Item,
  originalLength: number,
  limit: number,
): Attributes {
  return messages(GEN_AI_INPUT_MESSAGES, count, itemAt, limit, originalLength);
}

/** Apply both limits while messages are still structured. Callers control capture. */
export function getContentAttributes(key: Field, value: unknown, limit?: number): Attributes {
  const env = getContentLengthLimit();
  if (env) limit = limit && Number.isSafeInteger(limit) && limit > 0 ? Math.min(limit, env) : env;
  return formatContent(key, value, limit);
}

export function formatContent(key: Field, value: unknown, limit: number | undefined): Attributes {
  try {
    if (limit === undefined || !Number.isSafeInteger(limit) || limit < 1) {
      return { [key]: typeof value === "string" ? value : genAiJsonDumps(value) };
    }
    if (Array.isArray(value) && !key.startsWith("gen_ai.tool.")) {
      return messages(key, value.length, (index) => value[index], limit);
    }
    if (typeof value !== "string") {
      const [json, size] = encode(value, limit);
      return size <= limit ? { [key]: json } : limited(key, size);
    }
    if (value.length <= limit) return { [key]: value };
    const compact = compactJson(value, limit);
    if (compact) return { [key]: detached(compact) };
    return compact === null ? limited(key, value.length) : limitText(key, value, limit);
  } catch (error) {
    if (limit === undefined) throw error; // Preserve the unconfigured path.
    // A failed serialization must not replace the application's result or error.
    return limited(key);
  }
}
