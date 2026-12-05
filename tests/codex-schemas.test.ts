// foreman's Codex schemas against real app-server traffic: tests/fixtures/codex-0.166.0.jsonl
// holds one recorded message of each shape foreman reads, from Codex 0.166.0, with local paths
// replaced. A Codex upgrade that changes a shape fails here first.
import { readFileSync } from "node:fs";
import { Exit, Schema } from "effect";
import { describe, expect, it } from "vitest";
import * as Codex from "../src/schemas/codex";

const lines = readFileSync(new URL("./fixtures/codex-0.166.0.jsonl", import.meta.url), "utf8")
  .split("\n")
  .filter(Boolean)
  .map((line) => JSON.parse(line) as { method?: string; params?: unknown; result?: unknown });

const paramsSchema: Record<string, Schema.ConstraintDecoder<unknown>> = {
  [Codex.Method.turnStarted]: Codex.TurnNotification,
  [Codex.Method.turnCompleted]: Codex.TurnNotification,
  [Codex.Method.itemStarted]: Codex.ItemNotification,
  [Codex.Method.itemCompleted]: Codex.ItemNotification,
  [Codex.Method.tokenUsageUpdated]: Codex.TokenUsageNotification,
  [Codex.Method.hookStarted]: Codex.HookNotification,
  [Codex.Method.hookCompleted]: Codex.HookNotification,
  [Codex.Method.mcpStartupStatus]: Codex.McpStartupNotification,
  [Codex.Method.toolCall]: Codex.ToolCallParams,
};

const decodes = (schema: Schema.ConstraintDecoder<unknown>, value: unknown) =>
  Exit.isSuccess(Schema.decodeUnknownExit(schema)(value));

describe("Codex schemas", () => {
  it.each([
    "agentMessage",
    "commandExecution",
    "fileChange",
    "dynamicToolCall",
    "subAgentActivity",
  ])("rejects malformed known %s items instead of dropping their payload", (type) => {
    const item = { type, id: "item", text: 42 };
    expect(decodes(Codex.ThreadItem, item)).toBe(false);
    expect(decodes(Codex.ItemNotification, { threadId: "t", turnId: "u", item })).toBe(false);
  });

  it.each(["started", "interacted", "completed", "future_kind"])(
    "preserves subagent activity payloads with kind %s",
    (kind) => {
      const item = {
        type: "subAgentActivity",
        id: "activity",
        kind,
        agentThreadId: "child",
        agentPath: "/root/tests",
        model: kind === "started" ? "gpt-6.1-sol" : null,
        reasoningEffort: kind === "started" ? "high" : null,
        startedAtMs: 1794807690893,
        completedAtMs: kind === "started" ? null : 1794807690893,
      };
      expect(Schema.decodeUnknownSync(Codex.ThreadItem)(item)).toEqual(item);
    },
  );

  it.each([
    ["null", { startedAtMs: null, completedAtMs: null, model: null, reasoningEffort: null }],
    ["omitted", {}],
  ])("keeps subagent activity whose optional fields are %s (Codex 0.169)", (_, optional) => {
    const item = {
      type: "subAgentActivity",
      id: "activity",
      kind: "started",
      agentThreadId: "child",
      agentPath: "/root/tests",
      ...optional,
    };
    expect(Schema.is(Codex.SubAgentActivityItem)(item)).toBe(true);
    expect(
      Schema.decodeUnknownSync(Codex.ItemNotification)({ threadId: "t", turnId: "u", item }).item,
    ).toEqual(item);
  });

  it("preserves agent text with an unfamiliar phase and accepts unknown item types", () => {
    const item = { type: "agentMessage", id: "item", text: "Hand-off", phase: "future_phase" };
    expect(Schema.decodeUnknownSync(Codex.ThreadItem)(item)).toEqual(item);
    expect(Schema.decodeUnknownSync(Codex.ThreadItem)({ type: "futureItem", id: "item" })).toEqual({
      type: "futureItem",
      id: "item",
    });
  });

  it("advertises the closed schema generated from the ask_orchestrator validator", () => {
    const document = Schema.toJsonSchemaDocument(Codex.AskOrchestratorArguments, {
      onExcessProperty: "error",
    });
    expect(Codex.askOrchestratorTool.inputSchema).toEqual(document.schema);
    expect(Codex.askOrchestratorTool.inputSchema).toMatchObject({
      additionalProperties: false,
      required: ["question"],
    });
  });
  it.each(lines.filter((line) => line.method !== undefined))("decode $method", (line) => {
    const schema = paramsSchema[line.method as string];
    expect(schema, `no schema for ${line.method}`).toBeDefined();
    expect(decodes(schema as Schema.ConstraintDecoder<unknown>, line.params)).toBe(true);
  });

  it("decode the thread, turn and steer responses", () => {
    const results = lines.filter((line) => line.method === undefined).map((line) => line.result);
    const schemas = [
      Codex.ThreadOpened,
      Codex.TurnStartResponse,
      Codex.TurnSteerResponse,
      Codex.HooksListResponse,
    ];
    for (const schema of schemas)
      expect(results.some((result) => decodes(schema, result))).toBe(true);
  });

  it("read an interrupted turn's status and empty items", () => {
    const line = lines.find(
      (candidate) =>
        candidate.method === Codex.Method.turnCompleted &&
        (candidate.params as { turn: { status: string } }).turn.status === "interrupted",
    );
    const turn = Schema.decodeUnknownSync(Codex.TurnNotification)(line?.params).turn;
    expect(turn).toMatchObject({ status: "interrupted", items: [] });
  });

  it("read the ask_orchestrator arguments from a real tool call", () => {
    const call = lines.find((line) => line.method === Codex.Method.toolCall);
    const params = Schema.decodeUnknownSync(Codex.ToolCallParams)(call?.params);
    expect(params.tool).toBe(Codex.askOrchestratorTool.name);
    expect(Schema.decodeUnknownSync(Codex.AskOrchestratorArguments)(params.arguments)).toEqual({
      question: "Which word should I print?",
    });
  });

  it("keep an unknown codexErrorInfo instead of failing the turn", () => {
    const error = { message: "x", codexErrorInfo: { somethingNew: { detail: 1 } } };
    expect(decodes(Codex.TurnError, error)).toBe(true);
    expect(decodes(Codex.TurnError, { ...error, codexErrorInfo: "notInThisVersion" })).toBe(true);
  });

  it("fall back to the minimal turn shape when the full one no longer decodes", () => {
    const params = { threadId: "t", turn: { id: "u", status: "somethingNew", items: "?" } };
    expect(decodes(Codex.TurnNotification, params)).toBe(false);
    expect(decodes(Codex.TurnNotificationMinimal, params)).toBe(true);
  });
});
