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

import { formatInputMessagePrefix, measureMessage } from "../content.js";
import { GEN_AI_INPUT_MULTIMODAL_METADATA } from "../semconv/gen-ai-extended-attributes.js";
import { extractUriMetadata, inputMessageToDict, type StreamInputSnapshot } from "../span-utils.js";
import type { InputMessage } from "../types.js";
import { genAiJsonDumps } from "../utils.js";

interface Prefix {
  length: number;
  uriCount: number;
}

/** Append-only history with an indexed length for each request's prefix. */
export class StreamInputHistory {
  private readonly inputs: InputMessage[] = [];
  private readonly prefixes: Prefix[] = [];
  private readonly uris: Record<string, unknown>[] = [];
  private reusable = true;

  append(messages: InputMessage[], fromJson: boolean): void {
    // Pre-parsed records may still be mutated by their caller.
    if (!fromJson) this.invalidate();
    this.inputs.push(...messages);
  }

  snapshot(): StreamInputSnapshot {
    const count = this.inputs.length;
    const messages = () => this.inputs.slice(0, count);
    return {
      messages,
      expose: () => {
        this.invalidate();
        return messages();
      },
      spanAttributes: (limit) => this.spanAttributes(count, limit),
    };
  }

  clear(): void {
    this.inputs.length = 0;
    this.invalidate();
  }

  private invalidate(): void {
    this.reusable = false;
    this.prefixes.length = 0;
    this.uris.length = 0;
  }

  private spanAttributes(count: number, limit: number): Record<string, unknown> | undefined {
    if (!this.reusable) return undefined;
    if (count === 0) return {};

    // JSON-decoded deltas are private until handed to a custom handler or log
    // sink. Measure each message once, without storing its encoded text.
    for (let i = this.prefixes.length; i < count; i++) {
      const message = this.inputs[i]!;
      const length = (this.prefixes.at(-1)?.length ?? 2) +
        (i ? 1 : 0) + measureMessage(inputMessageToDict(message));
      this.uris.push(...extractUriMetadata([message]));
      this.prefixes.push({ length, uriCount: this.uris.length });
    }

    const { length, uriCount } = this.prefixes[count - 1]!;
    const attrs: Record<string, unknown> = formatInputMessagePrefix(
      count, (index) => inputMessageToDict(this.inputs[index]!), length, limit,
    );
    if (uriCount) {
      attrs[GEN_AI_INPUT_MULTIMODAL_METADATA] = genAiJsonDumps(this.uris.slice(0, uriCount));
    }
    return attrs;
  }
}
