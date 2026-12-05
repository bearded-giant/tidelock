// The project's Schema conventions as running checks: a branded id, a transformation that
// round-trips, a property over generated values, readable failures, a closed JSON Schema
// document and the Standard Schema adapter. Copy these patterns for new boundary schemas.
import { Arbitrary, Effect, Exit, Schema } from "effect";
import { describe, expect, it } from "vitest";
import {
  DaemonRequest,
  DaemonRequestBody,
  DaemonResponse,
  DaemonResult,
  RunName,
} from "../src/schemas/daemon";
import { Overview } from "../src/schemas/monitor";
import { AskOrchestratorArguments, askOrchestratorDefinition } from "../src/schemas/questions";
import { detail, run } from "./helpers/monitor";

const OrderId = Schema.String.check(Schema.isMinLength(1)).pipe(Schema.brand("OrderId"));

const Order = Schema.Struct({
  id: OrderId,
  quantity: Schema.Int.check(Schema.isGreaterThan(0)),
  placedAt: Schema.DateTimeUtcFromString,
  note: Schema.optionalKey(Schema.String),
}).annotate({ title: "Order", description: "An order as it crosses the API boundary" });
type Order = typeof Order.Type;

const decode = Schema.decodeUnknownSync(Order);
const decodes = (schema: Schema.ConstraintDecoder<unknown>, value: unknown) =>
  Exit.isSuccess(Schema.decodeUnknownExit(schema)(value));
const encode = Schema.encodeSync(Order);

describe("Schema conventions", () => {
  it.each([{}, { passive: true }])("round-trips optional passive envelopes %j", (extra) => {
    const wire = { id: 1, body: { _tag: "Ping" }, ...extra };
    expect(Schema.encodeSync(DaemonRequest)(Schema.decodeUnknownSync(DaemonRequest)(wire))).toEqual(
      wire,
    );
  });
  it("round-trips Overview and ISO child timestamps through the daemon protocol", () => {
    const wire = {
      _tag: "Overview",
      version: 3,
      daemon: { version: "test", build: "test", startedAt: "2026-01-02T03:04:05.000Z" },
      runs: [],
    };
    expect(Schema.encodeSync(DaemonResult)(Schema.decodeUnknownSync(DaemonResult)(wire))).toEqual(
      wire,
    );
    expect(
      Schema.toJsonSchemaDocument(Overview, { onExcessProperty: "error" }).schema,
    ).toMatchObject({ additionalProperties: false });
  });

  it("decodes a Detail from a daemon that still sends removed run and digest fields", () => {
    const failed = detail(run("failed", { state: "failed", failure: { message: "exit 1" } }));
    const wire = Schema.encodeSync(DaemonResult)({
      ...failed,
      digest: { ...failed.digest, failure: { message: "exit 1" } },
    });
    if (wire._tag !== "Detail") throw new Error("expected a Detail");
    const stale = {
      ...wire,
      run: {
        ...wire.run,
        subagents: [],
        retrying: null,
        hooksBlocked: 0,
        failure: { message: "exit 1", hint: null },
      },
      digest: {
        ...wire.digest,
        commands: { ...wire.digest.commands, blockedByHooks: 0 },
        failure: { message: "exit 1", hint: "transient" },
      },
    };
    expect(Schema.encodeSync(DaemonResult)(Schema.decodeUnknownSync(DaemonResult)(stale))).toEqual(
      wire,
    );
  });

  it.each([0, 60001, 1.5])("rejects invalid Overview timeout %s", (timeoutMs) => {
    expect(
      Exit.isFailure(Schema.decodeUnknownExit(DaemonRequestBody)({ _tag: "Overview", timeoutMs })),
    ).toBe(true);
  });

  it.each([1, 60000])("accepts bounded Overview timeout %s and integer versions", (timeoutMs) => {
    const request = { _tag: "Overview", timeoutMs, after: 2 };
    expect(
      Schema.encodeSync(DaemonRequestBody)(Schema.decodeUnknownSync(DaemonRequestBody)(request)),
    ).toEqual(request);
    expect(
      Exit.isFailure(Schema.decodeUnknownExit(DaemonRequestBody)({ ...request, after: 0.5 })),
    ).toBe(true);
  });
  it("round-trips wire input: encode(decode(x)) equals x", () => {
    const wire = { id: "order-1", quantity: 2, placedAt: "2026-01-02T03:04:05.000Z" };
    const order: Order = decode(wire);
    expect(encode(order)).toEqual(wire);
  });

  it("round-trips every generated value", async () => {
    const result = await Effect.runPromise(
      Arbitrary.checkEffect(Arbitrary.schema(Order), (order) => {
        const wire = encode(order);
        return JSON.stringify(encode(decode(wire))) === JSON.stringify(wire);
      }),
    );
    expect(Arbitrary.formatCheckFailure(result)).toBeUndefined();
  });

  it("names the failing field in a readable error", () => {
    const exit = Schema.decodeUnknownExit(Order)({
      id: "order-1",
      quantity: 0,
      placedAt: "2026-01-02T03:04:05.000Z",
    });
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) expect(String(exit.cause)).toContain("quantity");
  });

  it("emits a closed JSON Schema document for tools", () => {
    const document = Schema.toJsonSchemaDocument(Order, { onExcessProperty: "error" });
    expect(document.schema).toMatchObject({ type: "object", additionalProperties: false });
  });

  it("adapts to Standard Schema for validation-only libraries", async () => {
    const standard = Schema.toStandardSchemaV1(Order);
    const result = await standard["~standard"].validate({ id: "", quantity: 1 });
    expect("issues" in result && result.issues !== undefined).toBe(true);
  });
});

describe("daemon protocol", () => {
  it("round-trips a request and both response forms", () => {
    const request = {
      id: 1,
      body: { _tag: "Steer", name: "unit-a", message: "Use the existing helper." },
    };
    const decoded = Schema.decodeUnknownSync(DaemonRequest)(request);
    expect(Schema.encodeSync(DaemonRequest)(decoded)).toEqual(request);
    for (const response of [
      { id: 1, result: { _tag: "Ok" } },
      { id: 1, error: { tag: "RunConflict", detail: "unit-a has no turn in progress" } },
    ])
      expect(
        Schema.encodeSync(DaemonResponse)(Schema.decodeUnknownSync(DaemonResponse)(response)),
      ).toEqual(response);
  });

  it.each(["unit-a", "a", "fix.cli_2"])("accepts run name %s", (name) => {
    expect(decodes(RunName, name)).toBe(true);
  });
  it.each(["", "Unit", "-a", "a/b", "a".repeat(65)])("rejects run name %j", (name) => {
    expect(decodes(RunName, name)).toBe(false);
  });
});

describe("ask_orchestrator tool", () => {
  it("advertises the closed schema generated from its argument validator", () => {
    const document = Schema.toJsonSchemaDocument(AskOrchestratorArguments, {
      onExcessProperty: "error",
    });
    expect(askOrchestratorDefinition.inputSchema).toEqual(document.schema);
    expect(askOrchestratorDefinition.inputSchema).toMatchObject({
      additionalProperties: false,
      required: ["question"],
    });
  });
});
