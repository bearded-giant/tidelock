// Phase 2 of docs/rfcs/0002-providers.md: agy runs end to end through the real daemon and
// supervisor, with the fake ACP agent standing in for `agy acp`.
import { expect, it } from "@effect/vitest";
import { Effect, FileSystem } from "effect";
import {
  cancellableTurn,
  message,
  prompt,
  refusedEdit,
  writeTurn,
} from "./fixtures/fake-acp-agent/scenarios";
import { agyFixture, agyPlatform as platform } from "./helpers/agy";

const methodsOf = (messages: readonly unknown[]) =>
  messages.flatMap((message) =>
    typeof message === "object" && message !== null && "method" in message
      ? [String(message.method)]
      : [],
  );
const paramsOf = (messages: readonly unknown[], method: string) =>
  messages.flatMap((message) =>
    typeof message === "object" &&
    message !== null &&
    "method" in message &&
    message.method === method &&
    "params" in message
      ? [message.params]
      : [],
  );

it.live(
  "a write run approves agy's tools, records its work and returns the hand-off",
  () =>
    Effect.gen(function* () {
      const f = yield* agyFixture(writeTurn());
      yield* f.start(true);
      const digest = yield* f.until("idle");
      expect(digest).toMatchObject({
        provider: "agy",
        model: "gemini-4-neon",
        effort: "low",
        turn: 1,
        filesWritten: ["result.txt"],
        failure: null,
      });
      expect(yield* f.request({ _tag: "Result", name: f.name })).toMatchObject({
        handoff: { turn: 1, text: "Created result.txt." },
      });
      const events = yield* f.events;
      expect(events).toContainEqual({
        _tag: "Permission",
        kind: "execute",
        title: "git status --short",
        decision: "approved",
      });
      expect(events).toContainEqual({
        _tag: "Permission",
        kind: "edit",
        title: "File result.txt",
        decision: "approved",
      });
      expect(events).toContainEqual(
        expect.objectContaining({ _tag: "Command", command: "git status --short", exitCode: 0 }),
      );
      expect(events).toContainEqual(
        expect.objectContaining({
          _tag: "FileChange",
          paths: [expect.stringMatching(/[\\/]work[\\/]unit[\\/]result\.txt$/)],
        }),
      );
      expect(events).toContainEqual({
        _tag: "AgentMessage",
        text: "Created result.txt.",
        phase: "final_answer",
      });
      expect(events).toContainEqual({
        _tag: "TokenUsage",
        totals: { input: 1200, cachedInput: 200, output: 50, reasoningOutput: 10 },
      });
      expect(events).toContainEqual(
        expect.objectContaining({ _tag: "TurnCompleted", turn: 1, status: "completed" }),
      );
    }).pipe(Effect.provide(platform)),
  30_000,
);

it.live(
  "an agy session opens with the model and effort, in default mode, in the worktree",
  () =>
    Effect.gen(function* () {
      const f = yield* agyFixture(writeTurn());
      yield* f.start(true);
      yield* f.until("idle");
      const received = yield* f.received;
      expect(methodsOf(received).slice(0, 4)).toEqual([
        "initialize",
        "session/new",
        "session/set_config_option",
        "session/set_mode",
      ]);
      expect(paramsOf(received, "initialize")[0]).toMatchObject({ protocolVersion: 1 });
      expect(paramsOf(received, "session/new")[0]).toMatchObject({
        cwd: expect.stringMatching(/[\\/]repo[\\/]work[\\/]unit$/),
        mcpServers: [
          {
            name: "tidelock",
            command: expect.stringMatching(/bun(?:\.exe)?$/),
            args: [
              expect.stringMatching(/tests[\\/]fixtures[\\/]tidelock-cli[\\/]entry\.ts$/),
              "mcp-question",
              "--run",
              "unit",
            ],
            env: [{ name: "TIDELOCK_HOME", value: f.home }],
          },
        ],
      });
      expect(paramsOf(received, "session/set_config_option")[0]).toMatchObject({
        configId: "model",
        value: "gemini-4-neon-low",
      });
      expect(paramsOf(received, "session/set_mode")[0]).toMatchObject({ modeId: "default" });
      expect(yield* f.runJson).toMatchObject({ formatVersion: 3, provider: "agy" });
    }).pipe(Effect.provide(platform)),
  30_000,
);

it.live(
  "agy launches with telemetry off, outside the worktree and without API keys",
  () =>
    Effect.gen(function* () {
      const f = yield* agyFixture(writeTurn());
      yield* f.start(true);
      yield* f.until("idle");
      const [launch, ...more] = yield* f.launches;
      expect(more).toEqual([]);
      expect(launch).toMatchObject({
        argv: [
          "acp",
          "--disable-telemetry",
          "--log-file",
          expect.stringMatching(/[\\/]d[\\/]logs[\\/]agy-acp\.log$/),
        ],
        cwd: expect.stringMatching(/[\\/]d[\\/]providers[\\/]agy[\\/]cwd$/),
        env: expect.objectContaining({ AGY_DELEGATE: "1", STACKS_DELEGATE: "1" }),
      });
      expect(launch).not.toHaveProperty("env.GEMINI_API_KEY");
      expect(launch).not.toHaveProperty("env.TIDELOCK_HOME");
    }).pipe(Effect.provide(platform)),
  30_000,
);

it.live(
  "a read-only run refuses agy's edit and fails with the refusal",
  () =>
    Effect.gen(function* () {
      const f = yield* agyFixture(refusedEdit());
      yield* f.start(false);
      const digest = yield* f.until("failed");
      expect(digest.failure?.message).toContain(
        "tidelock refused File result.txt (edit) in a read-only run",
      );
      expect(digest.warnings).toContainEqual(
        expect.stringContaining("read-only on agy blocks agy's edit tools but not shell commands"),
      );
      expect(yield* f.events).toContainEqual({
        _tag: "Permission",
        kind: "edit",
        title: "File result.txt",
        decision: "rejected",
      });
      const answers = (yield* f.received).filter(
        (message) => typeof message === "object" && message !== null && !("method" in message),
      );
      expect(answers).toContainEqual(
        expect.objectContaining({ result: { outcome: { outcome: "selected", optionId: "deny" } } }),
      );
    }).pipe(Effect.provide(platform)),
  30_000,
);

it.live(
  "interrupt cancels the agy session and the run ends interrupted",
  () =>
    Effect.gen(function* () {
      const f = yield* agyFixture(cancellableTurn());
      yield* f.start(true);
      yield* f.until("running");
      yield* f.request({ _tag: "Interrupt", name: f.name });
      yield* f.until("interrupted");
      expect(methodsOf(yield* f.received)).toContain("session/cancel");
    }).pipe(Effect.provide(platform)),
  30_000,
);

it.live(
  "a followup prompts the same agy session",
  () =>
    Effect.gen(function* () {
      const f = yield* agyFixture(writeTurn());
      yield* f.start(true);
      yield* f.until("idle");
      yield* f.request({ _tag: "Followup", name: f.name, message: "Say you are done." });
      yield* f.until("idle", 2);
      expect(yield* f.request({ _tag: "Result", name: f.name })).toMatchObject({
        handoff: { turn: 2, text: "Follow-up done." },
      });
      const methods = methodsOf(yield* f.received);
      expect(methods.filter((method) => method === "session/new")).toHaveLength(1);
      expect(methods.filter((method) => method === "session/prompt")).toHaveLength(2);
    }).pipe(Effect.provide(platform)),
  30_000,
);

it.live(
  "an idle agy run archives",
  () =>
    Effect.gen(function* () {
      const f = yield* agyFixture(writeTurn());
      yield* f.start(true);
      yield* f.until("idle");
      expect(yield* f.request({ _tag: "Archive", name: f.name, keepWorktree: true })).toMatchObject(
        { _tag: "Archived", name: "unit" },
      );
    }).pipe(Effect.provide(platform)),
  30_000,
);

it.live(
  "an agy start is refused when agy speaks another ACP protocol",
  () =>
    Effect.gen(function* () {
      const f = yield* agyFixture(writeTurn(), { protocol: 2 });
      const error = yield* f.start(true).pipe(Effect.flip);
      expect(error).toMatchObject({
        _tag: "AgyUnavailable",
        detail: expect.stringContaining("agy speaks ACP protocol 2; tidelock supports 1"),
      });
    }).pipe(Effect.provide(platform)),
  30_000,
);

it.live(
  "an interrupt agy never confirms ends the turn interrupted and the run takes a follow-up",
  () =>
    Effect.gen(function* () {
      const f = yield* agyFixture(cancellableTurn());
      const hold = yield* f.gate("hold");
      // agy sees the cancel but doesn't end the prompt until the test opens the gate.
      yield* f.useScenario({
        rules: [
          prompt([{ awaitRequest: "session/cancel" }, { gate: hold }], "cancelled"),
          prompt([message("Back at it.")], "end_turn", true),
        ],
      });
      yield* f.start(true);
      yield* f.until("running");
      yield* f.request({ _tag: "Interrupt", name: f.name });
      const digest = yield* f.until("interrupted");
      expect(digest.failure?.message).toContain("did not confirm the cancel within 30 seconds");
      // Abandonment is definite: the run never parks in unknown, so no recovery deadline runs.
      expect(yield* f.events).not.toContainEqual(expect.objectContaining({ to: "unknown" }));
      // The late reply to the abandoned prompt must not disturb the next turn.
      yield* f.openGate(hold);
      yield* f.request({ _tag: "Followup", name: f.name, message: "Carry on." });
      yield* f.until("idle", 2);
      expect(yield* f.request({ _tag: "Result", name: f.name })).toMatchObject({
        handoff: { turn: 2, text: "Back at it." },
      });
    }).pipe(Effect.provide(platform)),
  90_000,
);

it.live(
  "wait reports a lost agy run as agy going away, not an app server",
  () =>
    Effect.gen(function* () {
      const f = yield* agyFixture({ rules: [prompt([{ exit: 17 }])] });
      yield* f.start(true);
      yield* f.until("lost");
      const waited = yield* f.request({
        _tag: "Wait",
        names: [f.name],
        all: false,
        cwd: f.repo,
        timeoutMs: 5_000,
      });
      expect(JSON.stringify(waited)).toContain("agy or daemon went away");
      expect(JSON.stringify(waited)).not.toContain("app server");
    }).pipe(Effect.provide(platform)),
  30_000,
);

it.live("a refused managed start that holds work retains its worktree and says so", () =>
  Effect.gen(function* () {
    const f = yield* agyFixture({
      rules: [
        {
          method: "session/new",
          respond: { error: { code: -32603, message: "refused for the rollback test" } },
        },
      ],
    });
    const error = yield* f
      .request({
        _tag: "Start",
        name: f.name,
        worktree: f.repo,
        newWorktree: true,
        setup: "echo work > result.txt",
        contract: "Do the work.",
        write: false,
        provider: "agy",
        model: "gemini-4-neon",
        skipDepsCheck: false,
      })
      .pipe(Effect.flip);

    const worktree = ".claude/worktrees/unit (tidelock/unit)";
    expect(error).toMatchObject({
      _tag: "RunConflict",
      detail: expect.stringContaining(
        "agy refused the turn for run unit: Start refused; retained ",
      ),
    });
    const status = yield* f.request({ _tag: "Status", name: f.name, cwd: f.repo });
    expect(JSON.stringify(status)).toContain("Start refused; retained ");
    expect(JSON.stringify(status)).toContain(worktree);
  }).pipe(Effect.provide(platform)),
);

it.live(
  "a socket start naming another provider is refused and the daemon keeps serving agy",
  () =>
    Effect.gen(function* () {
      const f = yield* agyFixture(writeTurn());
      const response = yield* f.rawRequest({
        _tag: "Start",
        name: f.name,
        worktree: f.worktree,
        contract: "Create result.txt.",
        write: true,
        provider: "codex",
        model: "gpt-6.1-sol",
        skipDepsCheck: false,
      });
      expect(response).toMatchObject({
        id: 1,
        error: {
          tag: "DaemonUnavailable",
          detail: expect.stringContaining("Request not understood"),
        },
      });
      expect(yield* f.received).toEqual([]);
      yield* f.start(true);
      expect(yield* f.until("idle")).toMatchObject({ provider: "agy", turn: 1 });
    }).pipe(Effect.provide(platform)),
  30_000,
);

it.live(
  "a stored run without a provider takes a follow-up on agy after a daemon restart",
  () =>
    Effect.gen(function* () {
      const f = yield* agyFixture(writeTurn());
      yield* f.start(true);
      yield* f.until("idle");
      const fs = yield* FileSystem.FileSystem;
      const file = `${f.home}/runs/unit/run.json`;
      const { provider: _provider, ...stored } = JSON.parse(yield* fs.readFileString(file));
      yield* fs.writeFileString(file, JSON.stringify({ ...stored, formatVersion: 1 }));
      yield* f.restart({ rules: [prompt([message("Resumed without a provider.")])] });
      expect(
        yield* f.request({ _tag: "Followup", name: f.name, message: "Carry on." }),
      ).toMatchObject({ _tag: "Accepted" });
      expect(yield* f.until("idle", 2)).toMatchObject({ provider: "agy" });
      expect(yield* f.request({ _tag: "Result", name: f.name })).toMatchObject({
        handoff: { turn: 2, text: "Resumed without a provider." },
      });
    }).pipe(Effect.provide(platform)),
  30_000,
);

it.live(
  "a stored run naming another provider is skipped and the daemon keeps serving",
  () =>
    Effect.gen(function* () {
      const f = yield* agyFixture(writeTurn());
      yield* f.start(true);
      yield* f.until("idle");
      const fs = yield* FileSystem.FileSystem;
      const file = `${f.home}/runs/unit/run.json`;
      const stored = JSON.parse(yield* fs.readFileString(file));
      yield* fs.writeFileString(file, JSON.stringify({ ...stored, provider: "codex" }));
      yield* f.restart();
      const followup = yield* f
        .request({ _tag: "Followup", name: f.name, message: "Carry on." })
        .pipe(Effect.flip);
      expect(followup._tag).not.toBe("Defect");
      const status = yield* f.request({ _tag: "Status", cwd: f.repo });
      expect(status).toMatchObject({
        _tag: "Digests",
        digests: [],
        skipped: [
          expect.objectContaining({ reason: "SchemaError: invalid or unsupported run data" }),
        ],
      });
      expect((yield* f.request({ _tag: "Ping" }))._tag).toBe("Pong");
    }).pipe(Effect.provide(platform)),
  30_000,
);
