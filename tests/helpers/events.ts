import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { NodeServices, NodeSocket, NodeSocketServer } from "@effect/platform-node";
import { Effect, FileSystem, Layer, Schema } from "effect";
import { ChildProcess } from "effect/process";
import { AppConfig } from "../../src/config";
import { commandResult } from "../../src/core/process";
import { call } from "../../src/daemon/client";
import { daemon } from "../../src/daemon/server";
import { DaemonSockets } from "../../src/daemon/sockets";
import * as D from "../../src/schemas/daemon";
import { Host } from "../../src/services/host";
import { makeSupervisor } from "../../src/supervisor";
import { AcpScenario } from "../fixtures/fake-acp-agent/scenario";
import { command, message, prompt } from "../fixtures/fake-acp-agent/scenarios";
import { Scenario } from "../fixtures/fake-app-server/scenario";
import { acpEnvironment, bridgeHost } from "./agy";
import { ndjson } from "./cli";
import { testTempRoot } from "./platform";

const name = Schema.decodeUnknownSync(D.RunName)("unit");
export const eventsPlatform = Layer.mergeAll(
  NodeServices.layer,
  DaemonSockets.layer({
    connect: (path) => NodeSocket.makeNet({ path }),
    listen: (path) => NodeSocketServer.make({ path }),
  }),
  Host.layer({
    name: "test-cli",
    version: "dev",
    build: "test",
    platform: "test",
    compiled: false,
    executable: [process.execPath],
    pid: process.pid,
  }),
);

export const readTurn = (repeat = false) =>
  prompt([...command("ls", "a.txt\n"), message("Listed a.txt.")], "end_turn", repeat);

const runFixture = Effect.fnUntraced(function* <E extends Record<string, string>>(
  scenario: string,
  providerEnv: (root: string, scenarioFile: string) => E,
  daemonHost: Layer.Layer<Host>,
  start: { readonly provider?: "agy"; readonly model?: string },
  legacy: boolean,
) {
  const fs = yield* FileSystem.FileSystem;
  const root = yield* fs.makeTempDirectoryScoped({
    directory: testTempRoot(),
    prefix: "fm-events-",
  });
  const repo = join(root, "repo");
  const worktree = join(repo, "work/unit");
  const dataDir = join(root, "d");
  yield* fs.makeDirectory(repo);
  for (const args of [
    ["init", "-q"],
    [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "--allow-empty",
      "-qm",
      "initial",
    ],
    ["worktree", "add", "-qb", "unit", worktree],
  ]) {
    const result = yield* commandResult(ChildProcess.make("git", args, { cwd: repo }));
    if (result.code !== 0) return yield* Effect.die(`git failed: ${result.stderr}`);
  }
  const scenarioFile = join(root, "scenario.json");
  yield* fs.writeFileString(scenarioFile, scenario);
  const env = {
    HOME: root,
    FOREMAN_HOME: dataDir,
    PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
    ...providerEnv(root, scenarioFile),
    LOG_LEVEL: "none",
  };
  const supervisor = yield* makeSupervisor().pipe(
    Effect.provide(AppConfig.layer(env)),
    Effect.provide(daemonHost),
  );
  const handler = (body: D.DaemonRequestBody) => {
    if (!legacy || body._tag !== "Events") return supervisor.handler(body);
    return supervisor
      .handler({
        _tag: "Events",
        name: body.name,
        ...(body.after === undefined ? {} : { after: body.after }),
        ...(body.limit === undefined ? {} : { limit: body.limit }),
      })
      .pipe(
        Effect.map((page) =>
          page._tag === "Events"
            ? { _tag: "Events" as const, events: page.events, gap: page.gap, next: page.next }
            : page,
        ),
      );
  };
  yield* Effect.raceFirst(
    supervisor.failed,
    daemon({ dataDir, version: "dev", ...supervisor, handler }).pipe(Effect.provide(daemonHost)),
  ).pipe(Effect.forkScoped);
  const request = (body: D.DaemonRequestBody) =>
    call(body, { dataDir, connectOnly: true }).pipe(Effect.provide(daemonHost));
  while ((yield* request({ _tag: "Ping" }).pipe(Effect.result))._tag !== "Success")
    yield* Effect.yieldNow;
  yield* request({
    _tag: "Start",
    name,
    worktree,
    contract: "Read the repo.",
    write: false,
    skipDepsCheck: false,
    ...start,
  });
  const untilState = Effect.fnUntraced(function* (state: D.RunState) {
    while (true) {
      const result = yield* request({ _tag: "Status", name, cwd: repo });
      if (result._tag === "Digests" && result.digests[0]?.state === state) return;
      yield* Effect.yieldNow;
    }
  });
  const lines = (file: string) =>
    fs.readFileString(file).pipe(
      Effect.orElseSucceed(() => ""),
      Effect.map(ndjson),
    );
  return { env, root, request, untilState, name, lines };
});

export const eventsFixture = Effect.fnUntraced(function* (
  script: AcpScenario,
  legacy = false,
  build = "test",
) {
  const { lines, ...f } = yield* runFixture(
    Schema.encodeSync(Schema.fromJsonString(AcpScenario))(script),
    acpEnvironment,
    bridgeHost(yield* Host, build),
    { provider: "agy", model: "gemini-4-neon" },
    legacy,
  );
  return { ...f, received: lines(f.env.FAKE_ACP_LOG), mcpResults: lines(f.env.FAKE_ACP_MCP_LOG) };
});

// Codex-only behavior (a steer refused mid-turn) keeps the fake app server until Codex goes.
export const codexEventsFixture = Effect.fnUntraced(function* (script: Scenario) {
  const { lines, ...f } = yield* runFixture(
    Schema.encodeSync(Schema.fromJsonString(Scenario))(script),
    (root, scenarioFile) => ({
      CODEX_BIN: fileURLToPath(new URL("../fixtures/fake-app-server/main.mjs", import.meta.url)),
      CODEX_HOME: join(root, "codex"),
      FAKE_APP_SERVER_SCENARIO: scenarioFile,
      FAKE_APP_SERVER_LOG: join(root, "received.jsonl"),
    }),
    Host.layer(yield* Host),
    {},
    false,
  );
  return {
    ...f,
    received: lines(f.env.FAKE_APP_SERVER_LOG),
    mcpResults: Effect.succeed<unknown[]>([]),
  };
});
