import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { NodeSocket } from "@effect/platform-node";
import { Effect, Exit, FileSystem, Option, Schema, Scope, Stream } from "effect";
import { ChildProcess } from "effect/process";
import { AppConfig } from "../../src/config";
import { commandResult } from "../../src/core/process";
import { call } from "../../src/daemon/client";
import { lines, responseJson } from "../../src/daemon/protocol";
import { daemon } from "../../src/daemon/server";
import * as D from "../../src/schemas/daemon";
import { Host } from "../../src/services/host";
import { makeSupervisor } from "../../src/supervisor";
import { AcpScenario } from "../fixtures/fake-acp-agent/scenario";
import type { Gate } from "../fixtures/fake-acp-agent/scenarios";
import { ndjson } from "./cli";
import { bunExecutable, daemonEndpoint, testTempRoot } from "./platform";

export { eventsPlatform as agyPlatform } from "./events";

const name = Schema.decodeUnknownSync(D.RunName)("unit");
const cliEntry = fileURLToPath(new URL("../fixtures/foreman-cli/entry.ts", import.meta.url));
const fakeAgent = fileURLToPath(new URL("../fixtures/fake-acp-agent/main.mjs", import.meta.url));

export function acpEnvironment(root: string, scenarioFile: string) {
  const agy = join(root, "agy");
  // Runs the fake with this test's Node, whatever PATH the test gives agy.
  writeFileSync(agy, `#!/bin/sh\nexec '${process.execPath}' '${fakeAgent}' "$@"\n`, {
    mode: 0o755,
  });
  return {
    AGY_BIN: agy,
    FAKE_ACP_SCENARIO: scenarioFile,
    FAKE_ACP_LOG: join(root, "acp.jsonl"),
    FAKE_ACP_ARGS: join(root, "args.jsonl"),
    FAKE_ACP_MCP_LOG: join(root, "mcp.jsonl"),
    // Must not reach agy: it signs in with its own login.
    GEMINI_API_KEY: "placeholder",
    CODEX_BIN: "/nonexistent/foreman-tests/codex",
  };
}

// The `foreman mcp-question` bridge agy launches is then a process of the daemon's build.
export const bridgeHost = (host: Host["Service"], build = "test") =>
  Host.layer({ ...host, build, executable: [bunExecutable(), cliEntry] });

/** Settings a test start passes besides the fixture's model and worktree. */
export interface AgyStartOptions {
  readonly questionTimeoutMs?: number;
  readonly budgetMs?: number;
}

export interface AgyFixtureOptions {
  /** The ACP protocol version the fake agent answers initialize with (default 1). */
  readonly protocol?: number;
}

/**
 * A real supervisor and daemon whose agy is the fake ACP agent playing `scenario`, with a
 * git repo and worktree for run `unit`. Nothing starts until the test sends `start`.
 */
export const agyFixture = Effect.fnUntraced(function* (
  scenario: AcpScenario,
  options: AgyFixtureOptions = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const root = yield* fs.makeTempDirectoryScoped({ directory: testTempRoot(), prefix: "fm-agy-" });
  const repo = join(root, "repo");
  const worktree = join(repo, "work/unit");
  const dataDir = join(root, "d");
  yield* fs.makeDirectory(repo);
  const git = Effect.fnUntraced(function* (...args: string[]) {
    const result = yield* commandResult(ChildProcess.make("git", args, { cwd: repo }));
    if (result.code !== 0) return yield* Effect.die(`git failed: ${result.stderr}`);
  });
  const commit = ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit"];
  yield* git("init", "-q");
  yield* git(...commit, "--allow-empty", "-qm", "initial");
  yield* git("worktree", "add", "-qb", "unit", worktree);
  const scenarioFile = join(root, "scenario.json");
  const writeScenario = (next: AcpScenario) =>
    fs.writeFileString(scenarioFile, Schema.encodeSync(Schema.fromJsonString(AcpScenario))(next));
  yield* writeScenario(scenario);
  const acp = acpEnvironment(root, scenarioFile);
  const env: Record<string, string> = {
    HOME: root,
    FOREMAN_HOME: dataDir,
    PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
    ...acp,
    LOG_LEVEL: "none",
    ...(options.protocol === undefined ? {} : { FAKE_ACP_PROTOCOL: String(options.protocol) }),
  };
  const daemonHost = bridgeHost(yield* Host);
  const request = (body: D.DaemonRequestBody) =>
    call(body, { dataDir, connectOnly: true }).pipe(Effect.provide(daemonHost));
  /** Sends `body` as one socket request line without the client's encoding, returning the response. */
  const rawRequest = (body: unknown) =>
    Effect.scoped(
      Effect.gen(function* () {
        const socket = yield* NodeSocket.makeNet({ path: yield* daemonEndpoint(dataDir) });
        const reader = yield* socket.reader;
        const writer = yield* socket.writer;
        yield* writer.write(`${JSON.stringify({ id: 1, body })}\n`);
        const line = yield* lines(reader).pipe(Stream.runHead);
        return yield* Schema.decodeUnknownEffect(responseJson)(Option.getOrElse(line, () => ""));
      }),
    );
  /** Starts a supervisor and daemon over `dataDir` in a scope of their own, ready for requests. */
  const launch = Effect.fnUntraced(function* () {
    const scope = yield* Scope.make();
    const supervisor = yield* makeSupervisor().pipe(
      Effect.provide(AppConfig.layer(env)),
      Effect.provide(daemonHost),
      Scope.provide(scope),
    );
    yield* Effect.raceFirst(
      supervisor.failed,
      daemon({ dataDir, version: "dev", ...supervisor }).pipe(Effect.provide(daemonHost)),
    ).pipe(Effect.forkIn(scope));
    while ((yield* request({ _tag: "Ping" }).pipe(Effect.result))._tag !== "Success")
      yield* Effect.yieldNow;
    return scope;
  });
  let daemonScope = yield* launch();
  yield* Effect.addFinalizer(() => Scope.close(daemonScope, Exit.void));
  /**
   * Stops the daemon, which ends its agy child, and starts a new one over the same foreman
   * home. With `next`, agy launched from now on plays that scenario instead.
   */
  const restart = Effect.fnUntraced(function* (next?: AcpScenario) {
    yield* Scope.close(daemonScope, Exit.void);
    if (next !== undefined) yield* writeScenario(next);
    daemonScope = yield* launch();
  });
  const start = (write: boolean, options: AgyStartOptions = {}) =>
    request({
      _tag: "Start",
      name,
      worktree,
      contract: "Create result.txt.",
      write,
      provider: "agy",
      model: "gemini-4-neon",
      effort: "low",
      skipDepsCheck: false,
      ...options,
    });
  /** Waits until run `unit` reaches `state` (and `turn`, when given), returning its digest. */
  /** Polls until the run reaches `state` (and `turn`), failing with the last digest seen. */
  const until = Effect.fnUntraced(function* (state: D.RunState, turn?: number) {
    let last: unknown;
    return yield* Effect.gen(function* () {
      while (true) {
        const result = yield* request({ _tag: "Status", name, cwd: repo });
        const digest = result._tag === "Digests" ? result.digests[0] : undefined;
        last = digest;
        if (digest?.state === state && (turn === undefined || digest.turn === turn)) return digest;
        yield* Effect.yieldNow;
      }
    }).pipe(
      Effect.timeoutOrElse({
        duration: "20 seconds",
        orElse: () =>
          Effect.die(
            new Error(
              `Run ${name} never reached ${state}${turn === undefined ? "" : ` in turn ${turn}`}; last digest: ${JSON.stringify(last)}`,
            ),
          ),
      }),
    );
  });
  const events = request({ _tag: "Events", name, limit: 1000 }).pipe(
    Effect.map((page) => (page._tag === "Events" ? page.events.map(({ event }) => event) : [])),
  );
  /** A gate for the fake under the fixture's directory; open it with `openGate`. */
  const gate = Effect.fnUntraced(function* (label: string) {
    const made: Gate = {
      ready: join(root, `${label}-ready`),
      release: join(root, `${label}-release`),
    };
    const fifo = yield* commandResult(ChildProcess.make("mkfifo", [made.release]));
    if (fifo.code !== 0) return yield* Effect.die(`mkfifo failed: ${fifo.stderr}`);
    return made;
  });
  /** Opens a gate: the write completes once the fake blocked on it has read it. */
  const openGate = (opened: Gate) => fs.writeFileString(opened.release, "go");
  const readLines = (file: string) =>
    fs.readFileString(file).pipe(
      Effect.orElseSucceed(() => ""),
      Effect.map(ndjson),
    );
  return {
    name,
    root,
    repo,
    worktree,
    home: dataDir,
    request,
    rawRequest,
    start,
    until,
    events,
    restart,
    /**
     * Replaces the scenario agy plays from its next launch: before `start`, for scenarios that
     * need the fixture's paths (gates, markers).
     */
    useScenario: writeScenario,
    gate,
    openGate,
    /** Every message foreman sent the fake agent, in order. */
    received: readLines(acp.FAKE_ACP_LOG),
    /** One entry per agy launch: argv, cwd and environment. */
    launches: readLines(acp.FAKE_ACP_ARGS),
    /** One entry per ended MCP call the fake made: `{label, session, response}` or `{label, session, exited}`. */
    mcpResults: readLines(acp.FAKE_ACP_MCP_LOG),
    runJson: fs
      .readFileString(join(dataDir, "runs/unit/run.json"))
      .pipe(Effect.map((text): unknown => JSON.parse(text))),
  };
});
