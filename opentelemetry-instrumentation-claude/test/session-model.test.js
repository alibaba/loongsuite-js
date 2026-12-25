// Copyright 2026 Alibaba Group Holding Limited
// SPDX-License-Identifier: Apache-2.0
"use strict";

const { execFileSync } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

jest.setTimeout(15000);

// Exercise the real CLI and persisted state in a synthetic home. Neither the
// user's Claude config nor an exporter endpoint is available to subprocesses.
const bin = path.join(__dirname, "..", "bin", "otel-claude-hook");
describe("session model from Claude hooks", () => {
  const SID = "session-model-fixture";
  let home, statePath, hooks;

  function run(command, event) {
    return execFileSync(process.execPath, [bin, command], {
      encoding: "utf8",
      input: event === undefined ? undefined : JSON.stringify(event),
      env: {
        PATH: process.env.PATH,
        ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
        HOME: home,
        USERPROFILE: home,
        CLAUDE_TELEMETRY_DEBUG: "1",
        OTEL_CLAUDE_LANG: "en",
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
  }

  function dispatch(name, event) {
    const command = hooks[name]?.[0]?.hooks[0]?.command;
    if (command) {
      const [program, subcommand] = command.split(" ");
      expect(program).toBe("otel-claude-hook");
      run(subcommand, { session_id: SID, hook_event_name: name, ...event });
    }
  }

  function readState() {
    return JSON.parse(fs.readFileSync(statePath, "utf8"));
  }

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "otel-session-model-"));
    statePath = path.join(home, ".cache", "opentelemetry.instrumentation.claude", "sessions", `${SID}.json`);
    hooks = JSON.parse(run("show-config")).hooks;
  });
  afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

  test("SessionStart supplies the model absent from UserPromptSubmit", () => {
    dispatch("SessionStart", { source: "startup", model: "claude-sonnet-4-6" });
    const initial = fs.existsSync(statePath) ? readState() : null;
    const beforePrompt = Date.now() / 1000;
    dispatch("UserPromptSubmit", { prompt: "hello" });
    const state = readState();
    expect(state.model).toBe("claude-sonnet-4-6");
    expect(initial.start_time).toBeNull();
    expect(initial.events).toEqual([]);
    expect(initial.metrics.turns).toBe(0);
    expect(state.start_time).toBeGreaterThanOrEqual(beforePrompt);
    expect(state.metrics.turns).toBe(1);
    expect(state.prompt).toBe("hello");
    expect(state.events.map(e => e.type)).toEqual(["user_prompt_submit"]);
  });

  test("missing or unknown SessionStart does not create state", () => {
    for (const model of [undefined, "", "unknown", null]) {
      dispatch("SessionStart", { source: "startup", model });
      expect(fs.existsSync(statePath)).toBe(false);
    }
    run("session-start", null);
    run("session-start", {});
    // No session identifier must not synthesize a random session record.
    run("session-start", { hook_event_name: "SessionStart", model: "claude-sonnet-4-6" });
    const dir = path.dirname(statePath);
    expect(fs.existsSync(dir) ? fs.readdirSync(dir) : []).toEqual([]);
  });

  test("resume and repeated hooks keep existing trace data and explicit models", () => {
    dispatch("SessionStart", { source: "startup", model: "claude-sonnet-4-6" });
    dispatch("UserPromptSubmit", { prompt: "hello" });
    const before = readState();
    dispatch("SessionStart", { source: "resume", model: "claude-opus-4-6" });
    const resumed = readState();
    expect(resumed).toEqual({ ...before, model: "claude-opus-4-6" });
    dispatch("SessionStart", { source: "resume", model: "claude-opus-4-6" });
    dispatch("SessionStart", { source: "compact" });
    expect(readState()).toEqual(resumed);
    dispatch("UserPromptSubmit", { prompt: "next", model: "unknown" });
    expect(readState().model).toBe("claude-opus-4-6");
    dispatch("UserPromptSubmit", { prompt: "explicit", model: "explicit-model" });
    expect(readState().model).toBe("explicit-model");
    dispatch("UserPromptSubmit", { prompt: "again" });
    expect(readState().model).toBe("explicit-model");
    expect(readState().metrics.turns).toBe(4);
  });

  test("offline Stop reports the observed session model, not another LLM's model", () => {
    dispatch("SessionStart", { source: "startup", model: "claude-sonnet-4-6" });
    dispatch("UserPromptSubmit", { prompt: "hello" });
    const state = readState();
    // Simulate an independent LLM-call record (e.g. a background/subagent
    // request). No real model API or transcript file is read.
    state.events.push({ type: "llm_call", model: "fixture-other-model", timestamp: state.start_time + 0.001 });
    fs.writeFileSync(statePath, JSON.stringify(state));
    const output = run("stop", { session_id: SID, hook_event_name: "Stop" });
    expect(output).toContain("'gen_ai.request.model': 'claude-sonnet-4-6'");
    expect(output).toContain("'gen_ai.response.model': 'unknown'");
    expect(output).toContain("'gen_ai.request.model': 'fixture-other-model'");
    expect(output).toContain("'gen_ai.response.model': 'fixture-other-model'");
    expect(readState().model).toBe("claude-sonnet-4-6");
  });

  test("a newer main Stop model refreshes the session, but absent or subagent models do not", () => {
    dispatch("SessionStart", { source: "startup", model: "claude-sonnet-4-6" });
    dispatch("UserPromptSubmit", { prompt: "hello" });
    const output = run("stop", { session_id: SID, hook_event_name: "Stop", model: "fixture-switched-model" });
    expect(readState().model).toBe("fixture-switched-model");
    expect(output).toContain("'gen_ai.request.model': 'fixture-switched-model'");
    expect(output).toContain("'gen_ai.response.model': 'unknown'");
    const stopped = readState();
    dispatch("SessionStart", { source: "resume", model: "fixture-switched-model" });
    expect(readState()).toEqual(stopped);
    run("stop", { session_id: SID, hook_event_name: "Stop", model: "fixture-other-model", agent_id: "subagent" });
    run("stop", { session_id: SID, hook_event_name: "Stop", model: "unknown" });
    expect(readState().model).toBe("fixture-switched-model");
  });

  test("an in-memory OTel exporter preserves the session and LLM span models", async () => {
    dispatch("SessionStart", { source: "startup", model: "claude-sonnet-4-6" });
    dispatch("UserPromptSubmit", { prompt: "hello" });
    const state = readState();
    state.events.push({ type: "llm_call", model: "fixture-other-model", timestamp: state.start_time + 0.001 });
    state.stop_time = state.start_time + 1;

    const { NodeTracerProvider, SimpleSpanProcessor, InMemorySpanExporter } = require("@opentelemetry/sdk-trace-node");
    const { trace, context, propagation } = require("@opentelemetry/api");
    const provider = new NodeTracerProvider();
    const exporter = new InMemorySpanExporter();
    provider.addSpanProcessor(new SimpleSpanProcessor(exporter));
    provider.register();
    // Use the real runtime span builder and SDK; substitute only the sink,
    // and scope all state reads to the same synthetic home.
    const homeSpy = jest.spyOn(os, "homedir").mockReturnValue(home);
    const telemetry = require("../src/telemetry");
    const configureSpy = jest.spyOn(telemetry, "configureTelemetry").mockReturnValue(provider);
    const shutdownSpy = jest.spyOn(telemetry, "shutdownTelemetry").mockImplementation(() => provider.forceFlush());
    try {
      await require("../src/cli")._exportSessionTrace(state);
      const spans = exporter.getFinishedSpans();
      const task = spans.find(s => s.attributes["gen_ai.span.kind"] === "TASK");
      const step = spans.find(s => s.attributes["gen_ai.span.kind"] === "STEP");
      const llm = spans.find(s => s.attributes["gen_ai.span.kind"] === "LLM");
      expect(task.attributes["gen_ai.request.model"]).toBe("claude-sonnet-4-6");
      expect(task.attributes["gen_ai.response.model"]).toBe("unknown");
      expect(llm.attributes["gen_ai.request.model"]).toBe("fixture-other-model");
      expect(llm.attributes["gen_ai.response.model"]).toBe("fixture-other-model");
      expect(step.parentSpanId).toBe(task.spanContext().spanId);
      expect(llm.parentSpanId).toBe(step.spanContext().spanId);
      expect(llm.spanContext().traceId).toBe(task.spanContext().traceId);
    } finally {
      configureSpy.mockRestore();
      shutdownSpy.mockRestore();
      homeSpy.mockRestore();
      await provider.shutdown();
      trace.disable();
      context.disable();
      propagation.disable();
    }
  });

  test("same-model SessionStart after compaction preserves explicit prompt attribution", () => {
    dispatch("UserPromptSubmit", { prompt: "hello", model: "fixture-explicit-model" });
    const before = readState();
    dispatch("SessionStart", { source: "compact", model: "fixture-explicit-model" });
    const compacted = readState();
    dispatch("UserPromptSubmit", { prompt: "next" });
    const output = run("stop", { session_id: SID, hook_event_name: "Stop" });
    expect(output).toContain("'gen_ai.span.kind': 'TASK'");
    expect(output).toContain("'gen_ai.request.model': 'fixture-explicit-model'");
    expect(output).toContain("'gen_ai.response.model': 'fixture-explicit-model'");
    expect(compacted).toEqual(before);
    expect(readState().model_source).toBeUndefined();
    expect(readState().metrics.turns).toBe(2);
  });

  test("a different SessionStart model on resume refreshes only request attribution", () => {
    dispatch("UserPromptSubmit", { prompt: "hello", model: "fixture-explicit-model" });
    dispatch("SessionStart", { source: "resume", model: "fixture-resumed-model" });
    dispatch("UserPromptSubmit", { prompt: "next" });
    const output = run("stop", { session_id: SID, hook_event_name: "Stop" });
    expect(output).toContain("'gen_ai.request.model': 'fixture-resumed-model'");
    expect(output).toContain("'gen_ai.response.model': 'unknown'");
    expect(readState().model_source).toBe("session_start");
  });

  test("an explicit model on UserPromptSubmit keeps existing span behavior", () => {
    dispatch("SessionStart", { source: "startup", model: "claude-sonnet-4-6" });
    dispatch("UserPromptSubmit", { prompt: "hello", model: "fixture-explicit-model" });
    const output = run("stop", { session_id: SID, hook_event_name: "Stop" });
    expect(output).toContain("'gen_ai.request.model': 'fixture-explicit-model'");
    expect(output).toContain("'gen_ai.response.model': 'fixture-explicit-model'");
    const same = run("stop", { session_id: SID, hook_event_name: "Stop", model: "fixture-explicit-model" });
    expect(same).toContain("'gen_ai.request.model': 'fixture-explicit-model'");
    expect(same).toContain("'gen_ai.response.model': 'fixture-explicit-model'");
  });
});
