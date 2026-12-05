// The agy ProviderConnection against the fake ACP agent (tests/fixtures/fake-acp-agent): the
// handshake and session setup, a turn's events and hand-off, permission answers, interrupts,
// sessions sharing one agy child, and how a lost or missing agy is reported. Last, the fake's
// own exit when foreman closes its stdin.
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { NodeServices } from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import { Cause, Effect, Fiber, FileSystem, Schema, type Scope, Stream } from "effect";
import { TestClock } from "effect/testing";
import { AgyUnavailable } from "../../src/errors";
import { connectAgy } from "../../src/providers/agy/connection";
import { UNATTENDED_INSTRUCTIONS } from "../../src/providers/agy/launch";
import type { Inbound, ProviderConnection, ProviderEvent } from "../../src/providers/contract";
import {
  type AcpScenario,
  AcpScenario as AcpScenarioSchema,
} from "../fixtures/fake-acp-agent/scenario";
import {
  allowAlwaysOnly,
  cancellableTurn,
  command,
  edit,
  held,
  initRule,
  longHandoff,
  message,
  newSession,
  prompt,
  refusedEdit,
  writeTurn,
} from "../fixtures/fake-acp-agent/scenarios";
import { acpEnvironment } from "../helpers/agy";
import { testTempRoot } from "../helpers/platform";

const usageTotals = { input: 1200, cachedInput: 200, output: 50, reasoningOutput: 10 };

// A stand-in for `foreman mcp-question`: "answer" replies with its argv and the question,
// "hang" never answers tools/call.
const BRIDGE = `const { createInterface } = require("node:readline");
const [mode, ...args] = process.argv.slice(2);
const reply = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  if (message.method === "initialize") reply(message.id, { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "bridge", version: "0" } });
  if (message.method === "tools/call" && mode === "answer") reply(message.id, { content: [{ type: "text", text: args.join(" ") + ": " + message.params.arguments.question }] });
});
`;

/** Connects to the fake agent playing `scenario`, in a temp home with a temp worktree. */
const fakeAgy = Effect.fnUntraced(function* (
  scenario: AcpScenario,
  options: { protocol?: number; agyBin?: string; bridge?: "answer" | "hang" } = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const root = yield* fs.makeTempDirectoryScoped({ directory: testTempRoot(), prefix: "fm-acp-" });
  const worktree = join(root, "work");
  yield* fs.makeDirectory(worktree);
  const scenarioFile = join(root, "scenario.json");
  yield* fs.writeFileString(
    scenarioFile,
    Schema.encodeSync(Schema.fromJsonString(AcpScenarioSchema))(scenario),
  );
  const bridge = join(root, "bridge.cjs");
  yield* fs.writeFileString(bridge, BRIDGE);
  const env = acpEnvironment(root, scenarioFile);
  const connected = yield* connectAgy({
    agyBin: options.agyBin ?? env.AGY_BIN,
    home: join(root, "home"),
    env: {
      PATH: dirname(process.execPath),
      ...env,
      ...(options.protocol === undefined ? {} : { FAKE_ACP_PROTOCOL: String(options.protocol) }),
    },
    version: "test-version",
    executable:
      options.bridge === undefined
        ? ["/opt/foreman/bin/foreman"]
        : [process.execPath, bridge, options.bridge],
    stderr: () => Effect.void,
  });
  const readLines = (file: string) =>
    fs.readFileString(file).pipe(
      Effect.map((text) =>
        text
          .trim()
          .split("\n")
          .map((line): unknown => JSON.parse(line)),
      ),
    );
  return {
    ...connected,
    root,
    worktree,
    received: readLines(env.FAKE_ACP_LOG),
    launches: readLines(env.FAKE_ACP_ARGS),
    mcpResults: readLines(env.FAKE_ACP_MCP_LOG),
  };
});

/** A second worktree under the fake's root. */
const otherWorktree = Effect.fnUntraced(function* (root: string) {
  const other = join(root, "other");
  yield* (yield* FileSystem.FileSystem).makeDirectory(other);
  return other;
});

/** A gate for the fake in a temp directory of its own; its release is a FIFO. */
const makeGate = Effect.fnUntraced(function* () {
  const fs = yield* FileSystem.FileSystem;
  const dir = yield* fs.makeTempDirectoryScoped({ directory: testTempRoot(), prefix: "fm-gate-" });
  const gate = { ready: join(dir, "ready"), release: join(dir, "release") };
  execFileSync("mkfifo", [gate.release]);
  return gate;
});

/** Every Inbound until `count` turns completed, across sessions. */
const untilTurnsCompleted = (connection: ProviderConnection, count: number) => {
  let completed = 0;
  return connection.inbound.pipe(
    Stream.takeUntil((inbound) => completes(inbound) && ++completed === count),
    Stream.runCollect,
  );
};

const askBridge = (label: string) => [
  { mcpCall: { tool: "ask_orchestrator", arguments: { question: "{{session}}" }, label } },
];

const settings = (cwd: string, access: "write" | "read-only" = "write") => ({
  cwd,
  model: "gemini-4-neon",
  effort: "low",
  tier: null,
  access,
});

const turnOne = (cwd: string, access: "write" | "read-only" = "write") => ({
  turn: 1,
  kind: "start" as const,
  input: "Create result.txt.",
  settings: settings(cwd, access),
});

const completes = (inbound: Inbound) =>
  inbound.events.some((event) => event._tag === "TurnCompleted");

/** Every Inbound up to and including the one that completes the turn. */
const untilCompleted = (connection: ProviderConnection) =>
  connection.inbound.pipe(Stream.takeUntil(completes), Stream.runCollect);

const eventsOf = (inbounds: readonly Inbound[]): ProviderEvent[] =>
  inbounds.flatMap((inbound) => inbound.events).filter((event) => event._tag !== "Activity");

const methodOf = (message: unknown) =>
  typeof message === "object" && message !== null && "method" in message
    ? message.method
    : undefined;

const provide = <A, E>(effect: Effect.Effect<A, E, Scope.Scope | NodeServices.NodeServices>) =>
  effect.pipe(Effect.scoped, Effect.provide(NodeServices.layer));

it.effect("opens a session in the worktree with the model, effort and default mode", () =>
  provide(
    Effect.gen(function* () {
      const agy = yield* fakeAgy(writeTurn());
      const opened = yield* agy.connection.open("unit", settings(agy.worktree));

      expect(opened.warnings).toEqual([]);
      expect(agy.connection.isLoaded(opened.session)).toBe(true);
      expect(agy.agentVersion).toBe("1.5.25");
      expect(yield* agy.received).toEqual([
        expect.objectContaining({
          method: "initialize",
          params: {
            protocolVersion: 1,
            clientCapabilities: {
              fs: { readTextFile: false, writeTextFile: false },
              terminal: false,
            },
            clientInfo: { name: "foreman", version: "test-version" },
          },
        }),
        expect.objectContaining({
          method: "session/new",
          params: {
            cwd: agy.worktree,
            mcpServers: [
              {
                name: "foreman",
                command: "/opt/foreman/bin/foreman",
                args: ["mcp-question", "--run", "unit"],
                env: [{ name: "FOREMAN_HOME", value: join(agy.root, "home") }],
              },
            ],
            _meta: { antigravity: { systemPrompt: { append: UNATTENDED_INSTRUCTIONS } } },
          },
        }),
        expect.objectContaining({
          method: "session/set_config_option",
          params: { sessionId: opened.session, configId: "model", value: "gemini-4-neon-low" },
        }),
        expect.objectContaining({
          method: "session/set_mode",
          params: { sessionId: opened.session, modeId: "default" },
        }),
      ]);
      expect(yield* agy.launches).toEqual([
        expect.objectContaining({
          argv: [
            "acp",
            "--disable-telemetry",
            "--log-file",
            join(agy.root, "home", "logs", "agy-acp.log"),
          ],
          cwd: expect.stringMatching(/[\\/]home[\\/]providers[\\/]agy[\\/]cwd$/),
        }),
      ]);
    }),
  ),
);

it.effect.each([
  { model: "gemini-4-neon-high", effort: "high", value: "gemini-4-neon-high" },
  { model: "claude-opus-5-5", effort: "none", value: "claude-opus-5-5" },
])("sets model $model with effort $effort as $value", ({ model, effort, value }) =>
  provide(
    Effect.gen(function* () {
      const agy = yield* fakeAgy(writeTurn());
      const { session } = yield* agy.connection.open("unit", {
        ...settings(agy.worktree),
        model,
        effort,
      });
      const configured = (yield* agy.received).filter(
        (line) => methodOf(line) === "session/set_config_option",
      );
      expect(configured).toEqual([
        expect.objectContaining({ params: { sessionId: session, configId: "model", value } }),
      ]);
    }),
  ),
);

it.effect("refuses an agy that speaks another ACP protocol", () =>
  provide(
    Effect.gen(function* () {
      const error = yield* fakeAgy(writeTurn(), { protocol: 2 }).pipe(Effect.flip);
      expect(error).toEqual(
        new AgyUnavailable({
          detail:
            "agy speaks ACP protocol 2; foreman supports 1. Install agy 1.5.25 or a compatible version, then run foreman doctor.",
        }),
      );
    }),
  ),
);

it.effect("reports a signed-out agy when session/new is refused for authentication", () =>
  provide(
    Effect.gen(function* () {
      const agy = yield* fakeAgy({
        rules: [
          {
            method: "session/new",
            respond: { error: { code: -32000, message: "auth_required: sign in first" } },
          },
        ],
      });
      const error = yield* agy.connection.open("unit", settings(agy.worktree)).pipe(Effect.flip);
      expect(error).toEqual(
        new AgyUnavailable({
          detail: "agy isn't signed in. Run agy once and sign in, then run foreman doctor.",
        }),
      );
    }),
  ),
);

it.effect("a turn reports commands, edits, commentary, usage and the hand-off in order", () =>
  provide(
    Effect.gen(function* () {
      const agy = yield* fakeAgy({
        rules: [
          prompt([
            message("Looking."),
            ...command("git status --short", " M a.txt\n"),
            ...edit("result.txt", "hello\n"),
            message("Created result.txt."),
          ]),
        ],
      });
      const { session } = yield* agy.connection.open("unit", settings(agy.worktree));
      expect(yield* agy.connection.startTurn(session, turnOne(agy.worktree))).toBe("t1");
      const inbounds = yield* untilCompleted(agy.connection);

      expect(inbounds.every((inbound) => inbound.session === session)).toBe(true);
      expect(eventsOf(inbounds)).toEqual([
        { _tag: "TurnStarted", turn: "t1" },
        { _tag: "AgentMessage", turn: "t1", text: "Looking.", phase: "commentary" },
        {
          _tag: "ItemStarted",
          turn: "t1",
          id: "call_cmd_18",
          kind: "command",
          type: "execute",
          command: "git status --short",
        },
        {
          _tag: "ItemCompleted",
          turn: "t1",
          item: {
            kind: "command",
            id: "call_cmd_18",
            command: "git status --short",
            status: "completed",
            exitCode: 0,
            outputTail: "Command output:\n M a.txt\n",
          },
        },
        {
          _tag: "ItemStarted",
          turn: "t1",
          id: "call_edit_result.txt",
          kind: "fileChange",
          type: "edit",
          command: null,
        },
        {
          _tag: "ItemCompleted",
          turn: "t1",
          item: {
            kind: "fileChange",
            id: "call_edit_result.txt",
            paths: [`${agy.worktree}/result.txt`],
          },
        },
        { _tag: "AgentMessage", turn: "t1", text: "Created result.txt.", phase: "final_answer" },
        { _tag: "TokenUsage", turn: "t1", totals: usageTotals },
        {
          _tag: "TurnCompleted",
          turn: "t1",
          status: "completed",
          failure: null,
          handoff: "Created result.txt.",
        },
      ]);
    }),
  ),
);

it.effect("a write turn approves agy's command and edit with the allow option", () =>
  provide(
    Effect.gen(function* () {
      const agy = yield* fakeAgy(writeTurn());
      const { session } = yield* agy.connection.open("unit", settings(agy.worktree));
      yield* agy.connection.startTurn(session, turnOne(agy.worktree));
      const events = eventsOf(yield* untilCompleted(agy.connection));

      expect(events.filter((event) => event._tag === "Permission")).toEqual([
        {
          _tag: "Permission",
          turn: "t1",
          kind: "execute",
          title: "git status --short",
          decision: "approved",
        },
        {
          _tag: "Permission",
          turn: "t1",
          kind: "edit",
          title: "File result.txt",
          decision: "approved",
        },
      ]);
      const answers = (yield* agy.received).filter((line) => methodOf(line) === undefined);
      expect(answers).toEqual([
        {
          jsonrpc: "2.0",
          id: "r0",
          result: { outcome: { outcome: "selected", optionId: "allow" } },
        },
        {
          jsonrpc: "2.0",
          id: "r1",
          result: { outcome: { outcome: "selected", optionId: "allow" } },
        },
      ]);
      expect(events.at(-1)).toMatchObject({ _tag: "TurnCompleted", status: "completed" });
    }),
  ),
);

it.effect("a read-only run refuses agy's edit and the turn fails with the refusal", () =>
  provide(
    Effect.gen(function* () {
      const agy = yield* fakeAgy(refusedEdit());
      const { session } = yield* agy.connection.open("unit", settings(agy.worktree, "read-only"));
      yield* agy.connection.startTurn(session, turnOne(agy.worktree, "read-only"));
      const events = eventsOf(yield* untilCompleted(agy.connection));

      expect(events).toContainEqual({
        _tag: "Permission",
        turn: "t1",
        kind: "edit",
        title: "File result.txt",
        decision: "rejected",
      });
      expect(events.at(-1)).toEqual({
        _tag: "TurnCompleted",
        turn: "t1",
        status: "failed",
        failure: {
          message: expect.stringContaining(
            "foreman refused File result.txt (edit) in a read-only run",
          ),
          codexErrorInfo: null,
        },
        handoff: "Reading first.",
      });
      const answers = (yield* agy.received).filter((line) => methodOf(line) === undefined);
      expect(answers).toEqual([
        {
          jsonrpc: "2.0",
          id: "r0",
          result: { outcome: { outcome: "selected", optionId: "deny" } },
        },
      ]);
    }),
  ),
);

it.effect("a reply written right after thousands of updates ends the turn after all of them", () =>
  provide(
    Effect.gen(function* () {
      const chunks = 3000;
      const agy = yield* fakeAgy(longHandoff(chunks));
      const { session } = yield* agy.connection.open("unit", settings(agy.worktree));
      yield* agy.connection.startTurn(session, turnOne(agy.worktree));
      const inbounds = yield* untilCompleted(agy.connection);
      const text = Array.from({ length: chunks }, (_, index) => `w${index} `).join("");

      const messageChunks = inbounds.filter((inbound) =>
        JSON.stringify(inbound.raw).includes("agent_message_chunk"),
      );
      expect(messageChunks).toHaveLength(chunks);
      expect(inbounds.at(-1)?.events).toEqual([
        { _tag: "AgentMessage", turn: "t1", text, phase: "final_answer" },
        { _tag: "TokenUsage", turn: "t1", totals: usageTotals },
        { _tag: "TurnCompleted", turn: "t1", status: "completed", failure: null, handoff: text },
      ]);
    }),
  ),
);

it.effect("prompts agy answers at once still end their turns, fifty in a row", () =>
  provide(
    Effect.gen(function* () {
      const agy = yield* fakeAgy({
        rules: [
          {
            method: "session/prompt",
            repeat: true,
            respond: { result: { stopReason: "end_turn" } },
          },
        ],
      });
      const { session } = yield* agy.connection.open("unit", settings(agy.worktree));
      const completed: ProviderEvent[] = [];
      for (let turn = 1; turn <= 50; turn++) {
        yield* agy.connection.startTurn(session, { ...turnOne(agy.worktree), turn });
        completed.push(...eventsOf(yield* untilCompleted(agy.connection)).slice(-1));
      }

      expect(completed).toEqual(
        Array.from({ length: 50 }, (_, index) => ({
          _tag: "TurnCompleted",
          turn: `t${index + 1}`,
          status: "completed",
          failure: null,
          handoff: null,
        })),
      );
    }),
  ),
);

it.effect("a write run refuses an edit when agy offers no one-time allow", () =>
  provide(
    Effect.gen(function* () {
      const agy = yield* fakeAgy(allowAlwaysOnly());
      const { session } = yield* agy.connection.open("unit", settings(agy.worktree));
      yield* agy.connection.startTurn(session, turnOne(agy.worktree));
      const events = eventsOf(yield* untilCompleted(agy.connection));

      expect(events).toContainEqual({
        _tag: "Permission",
        turn: "t1",
        kind: "edit",
        title: "File result.txt",
        decision: "rejected",
      });
      expect(events.at(-1)).toMatchObject({
        _tag: "TurnCompleted",
        status: "failed",
        failure: {
          message:
            "agy offered no allow_once option for File result.txt (edit), so foreman refused it; check the agy version with foreman doctor.",
        },
      });
      const answers = (yield* agy.received).filter((line) => methodOf(line) === undefined);
      expect(answers).toEqual([
        {
          jsonrpc: "2.0",
          id: "r0",
          result: { outcome: { outcome: "selected", optionId: "deny" } },
        },
      ]);
    }),
  ),
);

it.effect("a stop reason other than end_turn fails the turn naming it", () =>
  provide(
    Effect.gen(function* () {
      const agy = yield* fakeAgy({ rules: [prompt([message("Partial")], "max_tokens")] });
      const { session } = yield* agy.connection.open("unit", settings(agy.worktree));
      yield* agy.connection.startTurn(session, turnOne(agy.worktree));
      const events = eventsOf(yield* untilCompleted(agy.connection));
      expect(events.at(-1)).toEqual({
        _tag: "TurnCompleted",
        turn: "t1",
        status: "failed",
        failure: { message: "agy stopped the turn: max_tokens", codexErrorInfo: null },
        handoff: "Partial",
      });
    }),
  ),
);

it.effect("a prompt agy refuses fails the turn with its message", () =>
  provide(
    Effect.gen(function* () {
      const agy = yield* fakeAgy({
        rules: [
          {
            method: "session/prompt",
            respond: { error: { code: -32603, message: "quota exceeded" } },
          },
        ],
      });
      const { session } = yield* agy.connection.open("unit", settings(agy.worktree));
      yield* agy.connection.startTurn(session, turnOne(agy.worktree));
      const events = eventsOf(yield* untilCompleted(agy.connection));
      expect(events.at(-1)).toEqual({
        _tag: "TurnCompleted",
        turn: "t1",
        status: "failed",
        failure: { message: "agy refused the turn: quota exceeded", codexErrorInfo: null },
        handoff: null,
      });
    }),
  ),
);

it.effect("interrupt cancels the session and the turn ends interrupted", () =>
  provide(
    Effect.gen(function* () {
      const agy = yield* fakeAgy(cancellableTurn());
      const { session } = yield* agy.connection.open("unit", settings(agy.worktree));
      yield* agy.connection.startTurn(session, turnOne(agy.worktree));
      yield* agy.connection.inbound.pipe(
        Stream.takeUntil((inbound) => inbound.events.some((event) => event._tag === "ItemStarted")),
        Stream.runDrain,
      );
      yield* agy.connection.interrupt(session, "t1");
      const events = eventsOf(yield* untilCompleted(agy.connection));

      expect(events.at(-1)).toEqual({
        _tag: "TurnCompleted",
        turn: "t1",
        status: "interrupted",
        failure: null,
        handoff: null,
      });
      expect((yield* agy.received).map(methodOf)).toContainEqual("session/cancel");
    }),
  ),
);

it.effect(
  "an interrupt agy never answers ends the turn interrupted after 30 seconds, and a followup still ends",
  () =>
    provide(
      Effect.gen(function* () {
        const agy = yield* fakeAgy({
          rules: [
            { method: "session/prompt", respond: "none" },
            prompt([message("Follow-up done.")]),
          ],
        });
        const { session } = yield* agy.connection.open("unit", settings(agy.worktree));
        yield* agy.connection.startTurn(session, turnOne(agy.worktree));
        const interrupt = yield* agy.connection.interrupt(session, "t1").pipe(Effect.forkChild);
        while (!(yield* agy.received).map(methodOf).includes("session/cancel"))
          yield* Effect.yieldNow;
        yield* TestClock.adjust("30 seconds");

        // Abandoning the prompt is definite, so the interrupt succeeds and the turn ends.
        yield* Fiber.join(interrupt);
        expect(eventsOf(yield* untilCompleted(agy.connection)).at(-1)).toEqual({
          _tag: "TurnCompleted",
          turn: "t1",
          status: "interrupted",
          failure: {
            message: "agy did not confirm the cancel within 30 seconds; its prompt was abandoned",
            codexErrorInfo: null,
          },
          handoff: null,
        });

        yield* agy.connection.startTurn(session, {
          ...turnOne(agy.worktree),
          turn: 2,
          kind: "followup",
        });
        const events = eventsOf(yield* untilCompleted(agy.connection));
        expect(events.at(-1)).toEqual({
          _tag: "TurnCompleted",
          turn: "t2",
          status: "completed",
          failure: null,
          handoff: "Follow-up done.",
        });
      }),
    ),
);

it.effect("an update with no prompt outstanding carries no events", () =>
  provide(
    Effect.gen(function* () {
      const agy = yield* fakeAgy({
        rules: [
          {
            method: "session/new",
            respond: { result: { sessionId: "{{session}}" } },
            steps: [message("stray")],
          },
        ],
      });
      const { session } = yield* agy.connection.open("unit", settings(agy.worktree));
      const stray = yield* agy.connection.inbound.pipe(Stream.runHead);

      expect(stray).toEqual(
        expect.objectContaining({
          value: {
            session,
            method: "session/update",
            raw: expect.objectContaining({ method: "session/update" }),
            events: [],
          },
        }),
      );
    }),
  ),
);

it.effect("agy's fs and terminal requests get method not found", () =>
  provide(
    Effect.gen(function* () {
      const agy = yield* fakeAgy({
        rules: [
          prompt([
            {
              request: "fs/read_text_file",
              label: "read",
              params: { sessionId: "{{session}}", path: "/etc/hosts" },
            },
            { awaitResponse: "read" },
          ]),
        ],
      });
      const { session } = yield* agy.connection.open("unit", settings(agy.worktree));
      yield* agy.connection.startTurn(session, turnOne(agy.worktree));
      const inbounds = yield* untilCompleted(agy.connection);

      expect(inbounds.filter((inbound) => inbound.method === "fs/read_text_file")).toEqual([
        {
          session,
          method: "fs/read_text_file",
          raw: expect.objectContaining({ id: "r0", method: "fs/read_text_file" }),
          events: [],
        },
      ]);
      expect((yield* agy.received).filter((line) => methodOf(line) === undefined)).toEqual([
        { jsonrpc: "2.0", id: "r0", error: { code: -32601, message: "unsupported method" } },
      ]);
    }),
  ),
);

it.effect("a child that exits ends the connection with agy's wording", () =>
  provide(
    Effect.gen(function* () {
      const agy = yield* fakeAgy({ rules: [prompt([{ exit: 3 }])] });
      const { session } = yield* agy.connection.open("unit", settings(agy.worktree));
      yield* agy.connection.startTurn(session, turnOne(agy.worktree));
      const cause = yield* agy.connection.termination;

      expect(Cause.squash(cause)).toEqual(new AgyUnavailable({ detail: "agy exited with code 3" }));
    }),
  ),
);

it.effect("an interrupt fails with agy's exit when agy dies after the cancel", () =>
  provide(
    Effect.gen(function* () {
      const agy = yield* fakeAgy({
        rules: [prompt([{ awaitRequest: "session/cancel" }, { exit: 17 }])],
      });
      const { session } = yield* agy.connection.open("unit", settings(agy.worktree));
      yield* agy.connection.startTurn(session, turnOne(agy.worktree));
      const error = yield* agy.connection.interrupt(session, "t1").pipe(Effect.flip);

      expect(error).toEqual(new AgyUnavailable({ detail: "agy exited with code 17" }));
    }),
  ),
);

it.effect("a missing agy binary fails with the install hint", () =>
  provide(
    Effect.gen(function* () {
      const error = yield* fakeAgy(writeTurn(), { agyBin: "/nonexistent/agy" }).pipe(Effect.flip);
      expect(error).toBeInstanceOf(AgyUnavailable);
      expect(error).toMatchObject({
        detail: expect.stringMatching(
          /^could not launch agy \(.*\/nonexistent\/agy.*\)\. Install agy or set AGY_BIN, then run foreman doctor\.$/,
        ),
      });
    }),
  ),
);

it.effect("two sessions on one agy child keep their own updates and bridges", () =>
  provide(
    Effect.gen(function* () {
      const agy = yield* fakeAgy(
        {
          rules: [
            prompt(
              [
                ...askBridge("q"),
                { awaitMcpResult: { label: "q" } },
                message("{{session}} in {{cwd}}"),
              ],
              "end_turn",
              true,
            ),
          ],
        },
        { bridge: "answer" },
      );
      const other = yield* otherWorktree(agy.root);
      const a = (yield* agy.connection.open("a", settings(agy.worktree))).session;
      const b = (yield* agy.connection.open("b", settings(other))).session;
      yield* agy.connection.startTurn(a, turnOne(agy.worktree));
      yield* agy.connection.startTurn(b, turnOne(other));
      const inbounds = yield* untilTurnsCompleted(agy.connection, 2);

      for (const [session, cwd] of [
        [a, agy.worktree],
        [b, other],
      ] as const) {
        expect(eventsOf(inbounds.filter((inbound) => inbound.session === session)).at(-1)).toEqual({
          _tag: "TurnCompleted",
          turn: "t1",
          status: "completed",
          failure: null,
          handoff: `${session} in ${cwd}`,
        });
      }
      const results = yield* agy.mcpResults;
      expect(results).toHaveLength(2);
      expect(results).toEqual(
        expect.arrayContaining(
          [
            [a, "a"],
            [b, "b"],
          ].map(([session, run]) => ({
            label: "q",
            session,
            response: {
              jsonrpc: "2.0",
              id: 2,
              result: {
                content: [{ type: "text", text: `mcp-question --run ${run}: ${session}` }],
              },
            },
          })),
        ),
      );
    }),
  ),
);

it.effect(
  "a rule's labels and cancel wait stay with its invocation when two sessions play it",
  () =>
    provide(
      Effect.gen(function* () {
        const agy = yield* fakeAgy(
          {
            rules: [
              prompt(
                [
                  ...askBridge("q"),
                  message("asked"),
                  { awaitRequest: "session/cancel" },
                  { killMcp: "q" },
                  { awaitMcpResult: { label: "q" } },
                ],
                "cancelled",
                true,
              ),
            ],
          },
          { bridge: "hang" },
        );
        const other = yield* otherWorktree(agy.root);
        const a = (yield* agy.connection.open("a", settings(agy.worktree))).session;
        const b = (yield* agy.connection.open("b", settings(other))).session;
        yield* agy.connection.startTurn(a, turnOne(agy.worktree));
        yield* agy.connection.startTurn(b, turnOne(other));
        let asked = 0;
        yield* agy.connection.inbound.pipe(
          Stream.takeUntil(
            (inbound) => JSON.stringify(inbound.raw).includes("asked") && ++asked === 2,
          ),
          Stream.runDrain,
        );
        const killed = (session: string) => ({
          label: "q",
          session,
          exited: { code: null, signal: "SIGKILL" },
        });

        yield* agy.connection.interrupt(a, "t1");
        expect(yield* agy.mcpResults).toEqual([killed(a)]);
        yield* agy.connection.interrupt(b, "t1");
        expect(yield* agy.mcpResults).toEqual([killed(a), killed(b)]);
      }),
    ),
);

it.effect("a session/new rule's sessionId names the session that a when can target", () =>
  provide(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const other = yield* fs.makeTempDirectoryScoped({
        directory: testTempRoot(),
        prefix: "fm-b-",
      });
      const agy = yield* fakeAgy({
        rules: [
          newSession("primary", { cwd: other }),
          { ...prompt([message("primary turn")]), when: { sessionId: "primary" } },
          prompt([message("{{session}} turn")]),
        ],
      });
      const a = (yield* agy.connection.open("a", settings(agy.worktree))).session;
      const b = (yield* agy.connection.open("b", settings(other))).session;
      expect(b).toBe("primary");
      expect(a).toMatch(/^[0-9a-f-]{36}$/);

      yield* agy.connection.startTurn(a, turnOne(agy.worktree));
      expect(eventsOf(yield* untilCompleted(agy.connection)).at(-1)).toMatchObject({
        handoff: `${a} turn`,
      });
      yield* agy.connection.startTurn(b, turnOne(other));
      expect(eventsOf(yield* untilCompleted(agy.connection)).at(-1)).toMatchObject({
        handoff: "primary turn",
      });
    }),
  ),
);

it.effect("an initialize rule's result is merged over the default reply", () =>
  provide(
    Effect.gen(function* () {
      const agy = yield* fakeAgy({
        rules: [
          initRule({ respond: { result: { agentInfo: { name: "agy", version: "9.9.9" } } } }),
        ],
      });
      expect(agy.agentVersion).toBe("9.9.9");
      yield* agy.connection.open("unit", settings(agy.worktree));
    }),
  ),
);

it.effect("an initialize rule's error refuses the handshake", () =>
  provide(
    Effect.gen(function* () {
      const error = yield* fakeAgy({
        rules: [initRule({ respond: { error: { code: -32603, message: "boom" } } })],
      }).pipe(Effect.flip);
      expect(error).toEqual(
        new AgyUnavailable({
          detail: "agy refused initialize (boom); run foreman doctor and check the agy version.",
        }),
      );
    }),
  ),
);

it.effect("an initialize rule that never replies times out, its steps still played", () =>
  provide(
    Effect.gen(function* () {
      const gate = yield* makeGate();
      const marker = `${gate.ready}-steps`;
      const pending = yield* fakeAgy({
        rules: [initRule({ respond: "none", steps: [{ writeFile: marker, text: "played" }] })],
      }).pipe(Effect.flip, Effect.forkChild);
      while (!(yield* FileSystem.FileSystem.pipe(Effect.flatMap((fs) => fs.exists(marker)))))
        yield* Effect.yieldNow;
      yield* TestClock.adjust("60 seconds");
      expect(yield* Fiber.join(pending)).toEqual(
        new AgyUnavailable({
          detail:
            "agy did not answer initialize within 60000 ms; run foreman doctor before retrying.",
        }),
      );
    }),
  ),
);

it.effect("an initialize rule held at a gate holds the handshake until it opens", () =>
  provide(
    Effect.gen(function* () {
      const gate = yield* makeGate();
      const pending = yield* fakeAgy({
        rules: [initRule({ respondAfterSteps: true, steps: [{ gate }] })],
      }).pipe(Effect.forkChild);
      while (!(yield* FileSystem.FileSystem.pipe(Effect.flatMap((fs) => fs.exists(gate.ready)))))
        yield* Effect.yieldNow;
      expect(pending.pollUnsafe()).toBeUndefined();
      yield* Effect.promise(() => writeFile(gate.release, "go"));
      const agy = yield* Fiber.join(pending);
      expect(agy.agentVersion).toBe("1.5.25");
    }),
  ),
);

/** The fake run as foreman runs it, with stdin a pipe the test can close. */
function spawnFake(root: string, scenario: AcpScenario) {
  const scenarioFile = join(root, "scenario.json");
  writeFileSync(
    scenarioFile,
    Schema.encodeSync(Schema.fromJsonString(AcpScenarioSchema))(scenario),
  );
  const env = acpEnvironment(root, scenarioFile);
  const child = spawn(env.AGY_BIN, ["acp"], { env, stdio: ["pipe", "ignore", "inherit"] });
  const exited = Promise.race([
    new Promise<number | null>((resolve) => child.on("exit", (code) => resolve(code))),
    delay(10_000).then(() => "still running"),
  ]);
  const lines = [
    { id: 0, method: "initialize", params: { protocolVersion: 1 } },
    { id: 1, method: "session/new", params: { cwd: root, mcpServers: [] } },
    { id: 2, method: "session/prompt", params: { sessionId: "s", prompt: [] } },
  ];
  child.stdin.write(
    lines.map((line) => `${JSON.stringify({ jsonrpc: "2.0", ...line })}\n`).join(""),
  );
  const received = () =>
    existsSync(env.FAKE_ACP_LOG)
      ? readFileSync(env.FAKE_ACP_LOG, "utf8").trim().split("\n").length
      : 0;
  return { child, exited, received };
}

async function until(done: () => boolean) {
  for (let waited = 0; !done(); waited += 10) {
    if (waited > 10_000) throw new Error("timed out");
    await delay(10);
  }
}

it("the fake agent exits when foreman closes its stdin, unless a gate is open", async () => {
  const root = mkdtempSync(join(testTempRoot(), "fm-acp-stdin-"));
  const children: ReturnType<typeof spawnFake>["child"][] = [];
  try {
    const sleeping = spawnFake(mkdtempSync(join(root, "a")), {
      rules: [newSession("s"), prompt([{ sleepMs: 600_000 }])],
    });
    children.push(sleeping.child);
    await until(() => sleeping.received() === 3);
    sleeping.child.stdin.end();
    expect(await sleeping.exited).toBe(0);

    const gate = { ready: join(root, "ready"), release: join(root, "release") };
    execFileSync("mkfifo", [gate.release]);
    const gated = spawnFake(mkdtempSync(join(root, "b")), {
      rules: [newSession("s"), held([{ gate }])],
    });
    children.push(gated.child);
    await until(() => existsSync(gate.ready));
    gated.child.stdin.end();
    await delay(300);
    expect(gated.child.exitCode).toBeNull();
    await writeFile(gate.release, "go");
    expect(await gated.exited).toBe(0);
  } finally {
    for (const child of children) child.kill("SIGKILL");
    rmSync(root, { recursive: true, force: true });
  }
});
