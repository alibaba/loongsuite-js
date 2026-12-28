import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  BasicTracerProvider,
  BatchSpanProcessor,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import {
  convertEventLogToReadableSpans,
  createExecuteToolInvocation,
  createLLMInvocation,
  ExtendedTelemetryHandler,
  getContentAttributes,
  OTEL_INSTRUMENTATION_GENAI_MESSAGE_CONTENT_MAX_LENGTH as LENGTH,
  OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT as CAPTURE,
} from "../src/index.js";

const input = "gen_ai.input.messages";
const output = "gen_ai.output.messages";
const system = "gen_ai.system_instructions";
const args = "gen_ai.tool.call.arguments";
const result = "gen_ai.tool.call.result";
const text = (content: string) => ({ type: "text" as const, content });
const user = (value: string) => ({ role: "user", parts: [text(value)] });

const exporter = new InMemorySpanExporter();
const emit = vi.fn();
const handler = new ExtendedTelemetryHandler({
  tracerProvider: new BasicTracerProvider({
    spanProcessors: [new SimpleSpanProcessor(exporter)],
  }),
  loggerProvider: { getLogger: () => ({ emit }) },
});

beforeEach(() => {
  exporter.reset();
  emit.mockClear();
  vi.stubEnv("OTEL_SEMCONV_STABILITY_OPT_IN", "gen_ai_latest_experimental");
  vi.stubEnv(CAPTURE, "SPAN_ONLY");
  vi.stubEnv(LENGTH, "128");
});
afterEach(() => {
  vi.unstubAllEnvs();
});

function tool(value: unknown) {
  const invocation = createExecuteToolInvocation("lookup", {
    toolCallArguments: { id: 42 },
    toolCallResult: value,
  });
  expect(handler.executeTool(invocation, () => {}).toolCallResult).toBe(value);
  return exporter.getFinishedSpans()[0].attributes;
}

it.each([undefined, "", "  ", "unlimited", "0", "-1", "1.5", "1e3"])(
  "preserves existing attributes with length %s",
  (limit) => {
    vi.stubEnv(LENGTH, limit);
    const raw = '  {"x": "' + "x".repeat(60000) + '"} ';
    const attrs = tool(raw);
    expect(attrs[result]).toBe(raw);
    const messages = [user(raw)];
    handler.llm(createLLMInvocation({ inputMessages: messages }), () => {});
    expect(exporter.getFinishedSpans()[1].attributes[input]).toBe(JSON.stringify(messages));
    expect(attrs["loongsuite.tool.call.result.limit_action"]).toBeUndefined();
  },
);

it.each(["NO_CONTENT", "EVENT_ONLY"])("respects %s", (mode) => {
  vi.stubEnv(CAPTURE, mode);
  expect(tool("secret")[result]).toBeUndefined();
  const messages = [user("secret")];
  handler.llm(createLLMInvocation({ inputMessages: messages }), () => {});
  expect(exporter.getFinishedSpans()[1].attributes[input]).toBeUndefined();
  handler.llm(createLLMInvocation({ attributes: { [input]: messages } }), () => {});
  expect(exporter.getFinishedSpans()[2].attributes[input]).toBeUndefined();
});

it.each(["NO_CONTENT", "EVENT_ONLY", "SPAN_ONLY"])(
  "keeps event-log passthrough from expanding capture in %s",
  async (mode) => {
    vi.stubEnv(CAPTURE, mode);
    const base = { "gen_ai.turn.id": "turn", "gen_ai.step.id": "step" };
    const records = [
      { ...base, "event.name": "llm.request", [input]: [user("question")] },
      { ...base, "event.name": "llm.response" },
    ];
    const { spans } = await convertEventLogToReadableSpans(records, { passthroughKeys: [input] });
    expect(spans.length).toBeGreaterThan(1);
    const captured = spans.filter((span) => input in span.attributes);
    expect(captured.map((span) => span.attributes["gen_ai.span.kind"])).toEqual(
      mode === "SPAN_ONLY" ? ["LLM"] : [],
    );
  },
);

it("keeps the latest input and visible answer without changing events or the response", () => {
  vi.stubEnv(CAPTURE, "SPAN_AND_EVENT");
  const long = "r".repeat(1000);
  const history = [user(long), user("first"), user("last")];
  const parts = [{ type: "reasoning", content: long }, text("answer"), text("!")];
  const response = { role: "assistant", parts, finishReason: "stop" };
  const inv = createLLMInvocation({
    inputMessages: history,
    outputMessages: [response],
    systemInstruction: [text(long)],
  });
  expect(handler.llm(inv, () => {}).outputMessages?.[0]).toBe(response);
  const attrs = exporter.getFinishedSpans()[0].attributes;
  expect(JSON.parse(String(attrs[input]))).toEqual(history.slice(1));
  expect(JSON.parse(String(attrs[output]))).toEqual([
    { role: "assistant", parts: [text("answer"), text("!")], finish_reason: "stop" },
  ]);
  expect(String(attrs[system])).toHaveLength(128);
  const event = emit.mock.calls[0][0].attributes;
  expect(event[input]).toEqual([user(long), user("first"), user("last")]);
  expect(event[output][0].parts[0].content).toBe(long);
  for (const key of [input, output, system]) {
    const prefix = key.replace("gen_ai.", "loongsuite.");
    expect(attrs[prefix + ".limit_action"]).toBe("truncated");
    expect(attrs[prefix + ".original_length"]).toBe(JSON.stringify(event[key]).length);
  }
});

it("prioritizes the answer over nested reasoning only when the choice exceeds the limit", () => {
  const message = { role: "assistant", content: "answer" };
  const choices = [{ index: 0, message: { ...message, reasoning_content: "r".repeat(500) } }];
  const full = JSON.stringify(choices);
  vi.stubEnv(LENGTH, "unlimited");
  expect(getContentAttributes(output, choices, full.length)).toEqual({ [output]: full });
  vi.stubEnv(LENGTH, "128");
  expect(getContentAttributes(output, choices, full.length)).toEqual({
    [output]: JSON.stringify([{ index: 0, message }]),
    "loongsuite.output.messages.limit_action": "truncated",
    "loongsuite.output.messages.original_length": full.length,
  });
  expect(JSON.stringify(choices)).toBe(full);
});

it("keeps a contiguous prefix in nested provider choices", () => {
  vi.stubEnv(LENGTH, undefined);
  const full = "a".repeat(49000) + "b".repeat(2000) + "c".repeat(500);
  const choices = (content: string) => [{ index: 0, message: { role: "assistant", content } }];
  expect(getContentAttributes(output, choices(full), 60000)).toEqual({
    [output]: JSON.stringify(choices(full)),
  });
  for (const [content, limit] of [
    [full, 50000],
    ["a".repeat(1000), 128],
  ] as const) {
    const source = choices(content);
    const attrs = getContentAttributes(output, source, limit);
    const room = limit - JSON.stringify(choices("")).length;
    expect(attrs[output]).toBe(JSON.stringify(choices(content.slice(0, room))));
    expect(attrs["loongsuite.output.messages.limit_action"]).toBe("truncated");
    expect(attrs["loongsuite.output.messages.original_length"]).toBe(JSON.stringify(source).length);
    expect(source).toEqual(choices(content));
  }
});

it("compacts only JSON whitespace and budgets each tool field independently", () => {
  vi.stubEnv(LENGTH, "12");
  const attrs = tool(' { "x" : "a b" } ');
  expect(attrs[args]).toBe('{"id":42}');
  expect(attrs[result]).toBe('{"x":"a b"}');
  expect(attrs["loongsuite.tool.call.result.limit_action"]).toBeUndefined();
});

it.each(["1.23e+20", 1.23e20, "false", '"long"', [1, 2], "[" + "12345, ".repeat(1000000) + "0]"])(
  "omits oversized structured tool result %#",
  (value) => {
    vi.stubEnv(LENGTH, "4");
    const attrs = tool(value);
    expect(attrs[result]).toBeUndefined();
    expect(attrs["loongsuite.tool.call.result.limit_action"]).toBe("omitted");
    expect(attrs["loongsuite.tool.call.result.original_length"]).toBe(
      (typeof value === "string" ? value : JSON.stringify(value)).length,
    );
  },
);

it("retains bracketed plain text and malformed JSON as text", () => {
  for (const value of ["[2026-12-25 12:34:56] completed [ok]", "[123,]", '{"x":1}tail']) {
    expect(getContentAttributes(result, value, 4)).toEqual({
      [result]: value.slice(0, 4),
      "loongsuite.tool.call.result.limit_action": "truncated",
      "loongsuite.tool.call.result.original_length": value.length,
    });
  }
});

it.each(["128", "unlimited"])("isolates serialization errors with %s", (limit) => {
  vi.stubEnv(LENGTH, limit);
  const value = {
    toJSON() {
      throw new Error("serialization");
    },
  };
  const inv = createExecuteToolInvocation("lookup", {
    toolCallResult: value,
    passthroughAttributes: getContentAttributes(result, "other", 3),
  });
  handler.executeTool(inv, () => {});
  const attrs = exporter.getFinishedSpans()[0].attributes;
  expect(attrs[result]).toBeUndefined();
  expect(attrs["loongsuite.tool.call.result.limit_action"]).toBe("omitted");
  expect(attrs["loongsuite.tool.call.result.original_length"]).toBeUndefined();
  expect(() =>
    handler.executeTool(createExecuteToolInvocation("lookup", { toolCallArguments: value }), () => {
      throw new Error("application");
    }),
  ).toThrow("application");
});

it("honors attribute precedence without restoring an omitted result", () => {
  vi.stubEnv(LENGTH, "5");
  const inv = createExecuteToolInvocation("lookup", {
    toolCallArguments: "long arguments",
    toolCallResult: { data: "large" },
    attributes: { [args]: "ok" },
    passthroughAttributes: { [result]: "other" },
  });
  handler.executeTool(inv, () => {});
  const attrs = exporter.getFinishedSpans()[0].attributes;
  expect(attrs[args]).toBe("ok");
  expect(attrs["loongsuite.tool.call.arguments.limit_action"]).toBeUndefined();
  expect(attrs[result]).toBeUndefined();
  expect(attrs["loongsuite.tool.call.result.limit_action"]).toBe("omitted");

  handler.llm(
    createLLMInvocation({ attributes: { [input]: JSON.stringify([user("override")]) } }),
    () => {},
  );
  expect(exporter.getFinishedSpans()[1].attributes["loongsuite.input.messages.limit_action"]).toBe(
    "omitted",
  );
});

it.each([undefined, "128", "unlimited"])("honors an explicit omission with %s", (limit) => {
  vi.stubEnv(LENGTH, limit);
  const toolCallResult = { data: "x".repeat(20) };
  const attributes = getContentAttributes(result, toolCallResult, 5);
  const inv = createExecuteToolInvocation("lookup", { toolCallResult, attributes });
  handler.executeTool(inv, () => {});
  const attrs = exporter.getFinishedSpans()[0].attributes;
  expect(attrs[result]).toBeUndefined();
  expect(attrs).toMatchObject(attributes);
});

it("preserves markers provided by an integration after applying its own limit", () => {
  const attributes = getContentAttributes(result, "abcdef", 3);
  handler.executeTool(createExecuteToolInvocation("lookup", { attributes }), () => {});
  expect(exporter.getFinishedSpans()[0].attributes).toMatchObject(attributes);
  expect(attributes[result]).toBe("abc");
});

it.each([
  ["12345 lines", 4, "1234"],
  ["false start", 4, "fals"],
  ["hello world", 4, "hell"],
  ["abc😀def", 4, "abc"],
  ["😀😀😀", 1, undefined],
] as const)(
  "preserves the original length when tightening a tool prefix: %s",
  (raw, limit, expected) => {
    const attributes = {
      ...getContentAttributes(args, raw, 5),
      ...getContentAttributes(result, raw, 5),
    };
    vi.stubEnv(LENGTH, String(limit));
    handler.executeTool(createExecuteToolInvocation("lookup", { attributes }), () => {});
    const attrs = exporter.getFinishedSpans()[0].attributes;
    for (const key of [args, result]) {
      const prefix = key.replace("gen_ai.", "loongsuite.");
      expect(attrs[key]).toBe(expected);
      expect(attrs[prefix + ".original_length"]).toBe(raw.length);
      expect(attrs[prefix + ".limit_action"]).toBe(expected ? "truncated" : "omitted");
    }
  },
);

it.each([undefined, "", "invalid", "4", "unlimited"])(
  "skips serialization of overridden fields only with a configured limit (%s)",
  (limit) => {
    vi.stubEnv(LENGTH, limit);
    const toJSON = vi.fn(() => "original");
    const inv = createExecuteToolInvocation("lookup", {
      toolCallArguments: { toJSON },
      toolCallResult: { toJSON },
      attributes: { [args]: "ok", ...getContentAttributes(result, { data: "large" }, 4) },
      passthroughAttributes: { [result]: "fallback" },
    });
    handler.executeTool(inv, () => {});
    expect(toJSON).toHaveBeenCalledTimes(limit === "4" || limit === "unlimited" ? 0 : 2);
    const attrs = exporter.getFinishedSpans()[0].attributes;
    expect(attrs[args]).toBe("ok");
    expect(attrs[result]).toBeUndefined();
    expect(attrs["loongsuite.tool.call.result.limit_action"]).toBe("omitted");
  },
);

it.each([undefined, "", "invalid", "unlimited", "4"])(
  "keeps fallback markers with the fallback value under %s",
  (limit) => {
    vi.stubEnv(LENGTH, limit);
    const inv = createExecuteToolInvocation("lookup", {
      toolCallArguments: "real",
      passthroughAttributes: {
        ...getContentAttributes(args, { data: "other" }, 4),
        ...getContentAttributes(result, "12345 lines", 5),
      },
    });
    handler.executeTool(inv, () => {});
    const attrs = exporter.getFinishedSpans()[0].attributes;
    expect(attrs["loongsuite.tool.call.arguments.limit_action"]).toBeUndefined();
    expect(attrs["loongsuite.tool.call.arguments.original_length"]).toBeUndefined();
    expect(attrs).toMatchObject({
      [args]: "real",
      [result]: limit === "4" ? "1234" : "12345",
      "loongsuite.tool.call.result.original_length": 11,
      "loongsuite.tool.call.result.limit_action": "truncated",
    });
  },
);

it.each(["SPAN_ONLY", "NO_CONTENT"])("reads tool fields in legacy order under %s", (mode) => {
  vi.stubEnv(LENGTH, undefined);
  vi.stubEnv(CAPTURE, mode);
  const calls: string[] = [];
  handler.executeTool({
    toolName: "lookup",
    toolCallArguments: {
      toJSON() {
        calls.push("serialize");
        return {};
      },
    },
    get toolCallResult() {
      calls.push("read");
      return "result";
    },
  }, () => {});
  expect(calls).toEqual(mode === "SPAN_ONLY" ? ["read", "serialize"] : ["read"]);
});

it.each([[160, 90], [90, 160]])("applies the tighter message budget before serialization (%i, %i)", (local, env) => {
  vi.stubEnv(LENGTH, String(env));
  const history = [user("old".repeat(100)), user("middle"), user("latest")];
  const answer = [{ role: "assistant", parts: [text("answer".repeat(100))] }];
  const instructions = [text("rules".repeat(100))];
  const attributes = {
    ...getContentAttributes(input, history, local),
    ...getContentAttributes(output, answer, local),
    ...getContentAttributes(system, instructions, local),
  };
  handler.llm(createLLMInvocation({ attributes }), () => {});
  const attrs = exporter.getFinishedSpans()[0].attributes;
  expect(attrs[input]).toBe(JSON.stringify(history.slice(-1)));
  expect(JSON.parse(String(attrs[output]))[0].parts[0].content).toMatch(/^answer/);
  expect(JSON.parse(String(attrs[system]))[0].content).toMatch(/^rules/);
  for (const [key, source] of [[input, history], [output, answer], [system, instructions]] as const) {
    const prefix = key.replace("gen_ai.", "loongsuite.");
    expect(String(attrs[key]).length).toBeLessThanOrEqual(90);
    expect(attrs[prefix + ".original_length"]).toBe(JSON.stringify(source).length);
    expect(attrs[prefix + ".limit_action"]).toBe("truncated");
  }
});

it.skipIf(!globalThis.gc)("releases oversized tool text while spans wait for export", async () => {
  vi.stubEnv(LENGTH, "4096");
  const provider = new BasicTracerProvider({
    spanProcessors: [new BatchSpanProcessor(exporter, { scheduledDelayMillis: 60000 })],
  });
  const batch = new ExtendedTelemetryHandler({ tracerProvider: provider });
  const heap = () => {
    globalThis.gc!();
    return process.memoryUsage().heapUsed;
  };
  const enqueue = (i: number) => batch.executeTool(createExecuteToolInvocation("lookup", {
    toolCallResult: "😀" + i + "x".repeat(512 * 1024),
  }), () => {});
  try {
    const start = heap();
    for (let i = 0; i < 24; i++) enqueue(i);
    await new Promise((resolve) => setImmediate(resolve));
    const retained = heap() - start;
    expect(exporter.getFinishedSpans()).toHaveLength(0);
    await provider.forceFlush();
    expect(exporter.getFinishedSpans()).toHaveLength(24);
    expect(exporter.getFinishedSpans()[0].attributes[result]).toBe("😀0" + "x".repeat(4093));
    expect(retained).toBeLessThan(8 * 1024 * 1024);
  } finally {
    await provider.shutdown();
  }
});

it("fits complete emoji after an escape", () => {
  const exact = JSON.stringify([user('"😀')]);
  const attrs = getContentAttributes(input, [user('"😀\t' + "x".repeat(80))], exact.length + 1);
  expect(attrs[input]).toBe(exact);
  expect(getContentAttributes(result, "ok😀!!", 3)[result]).toBe("ok");
});

it("preserves numeric spellings and duplicate keys", () => {
  const json = '{"n":1.000e+20,"n":"a  b"}';
  expect(getContentAttributes(args, " " + json + " ", json.length)).toEqual({ [args]: json });
});

it("preserves leading choices and never splits a structured part", () => {
  const first = { role: "assistant", parts: [text("answer")] };
  const toolCall = {
    role: "assistant",
    parts: [{ type: "tool_call", arguments: { query: "x".repeat(300) } }],
  };
  expect(getContentAttributes(output, [first, toolCall])[output]).toBe(JSON.stringify([first]));
  expect(getContentAttributes(output, [toolCall])).toEqual({
    "loongsuite.output.messages.limit_action": "omitted",
    "loongsuite.output.messages.original_length": JSON.stringify([toolCall]).length,
  });
});

it("counts skipped history including escapes and additional part fields", () => {
  const history = [user('old"\n😀'), user("older"), user("x".repeat(200)), user("new")];
  Object.assign(history[1].parts[0], { extra: "field" });
  for (const limit of [1, 128]) {
    const attrs = getContentAttributes(input, history, limit);
    expect(attrs[input]).toBe(limit === 1 ? undefined : JSON.stringify(history.slice(-1)));
    expect(attrs["loongsuite.input.messages.original_length"]).toBe(JSON.stringify(history).length);
  }
});
