import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { NodeServices, NodeSocket, NodeSocketServer } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import {
  DateTime,
  Deferred,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Layer,
  Logger,
  Queue,
  Ref,
  References,
  Schema,
  Scope,
  Stream,
} from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { Socket } from "effect/socket";
import { TestClock } from "effect/testing";
import { call, outdated, shutdown } from "../src/daemon/client";
import { recordOwner, takeLock } from "../src/daemon/lock";
import { lines, requestJson, respond, responseJson } from "../src/daemon/protocol";
import { type DaemonOptions, daemon } from "../src/daemon/server";
import { DaemonSockets } from "../src/daemon/sockets";
import { DaemonUnavailable, Defect, detailFor, errorClasses } from "../src/errors";
import { entry } from "../src/logging";
import { posix } from "../src/platform/posix";
import { type DaemonResult, RunName } from "../src/schemas/daemon";
import { Host } from "../src/services/host";
import { acpEnvironment } from "./helpers/agy";
import { runCli } from "./helpers/cli";
import {
  bunExecutable,
  claimFixtureEndpoint,
  daemonEndpoint,
  testTempRoot,
} from "./helpers/platform";

const sockets = DaemonSockets.layer({
  connect: (path) => NodeSocket.makeNet({ path }),
  listen: (path) => NodeSocketServer.make({ path }),
});
const host = (executable: ReadonlyArray<string> = [process.execPath]) =>
  Host.layer({
    name: "foreman-test",
    version: "test",
    build: "test",
    platform: "node",
    compiled: false,
    pid: process.pid,
    executable,
  });
const platform = Layer.mergeAll(NodeServices.layer, sockets, host());
const temp = Effect.fnUntraced(function* () {
  return yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({
    directory: testTempRoot(),
    prefix: "fm-",
  });
});
const options = (dataDir: string, extra: Partial<DaemonOptions> = {}): DaemonOptions => ({
  dataDir,
  version: "test",
  handler: () => Effect.succeed({ _tag: "Ok" }),
  busy: Effect.succeed(false),
  ...extra,
});
const ping = (dataDir: string) => call({ _tag: "Ping" }, { dataDir, connectOnly: true });
const waitForExit = Effect.fnUntraced(function* (pid: number) {
  const gone = Effect.sync(() => {
    try {
      process.kill(pid, 0);
      return false;
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ESRCH") return true;
      throw error;
    }
  });
  while (!(yield* gone)) yield* Effect.sleep(20);
}, Effect.timeout("5 seconds"));
const ready = Effect.fnUntraced(function* (dataDir: string) {
  while (true) {
    const result = yield* Effect.result(ping(dataDir));
    if (result._tag === "Success") return result.success;
    yield* Effect.yieldNow;
  }
});
const start = Effect.fnUntraced(function* (config: DaemonOptions) {
  const fiber = yield* Effect.forkScoped(daemon(config));
  yield* ready(config.dataDir);
  return fiber;
});
const peer = Effect.fnUntraced(function* (dataDir: string) {
  const socket = yield* NodeSocket.makeNet({ path: yield* daemonEndpoint(dataDir) });
  const reader = yield* socket.reader;
  const writer = yield* socket.writer;
  const responses =
    yield* Queue.unbounded<typeof import("../src/schemas/daemon").DaemonResponse.Type>();
  const reading = yield* Effect.forkScoped(
    lines(reader).pipe(
      Stream.mapEffect((line) => Schema.decodeUnknownEffect(responseJson)(line)),
      Stream.runForEach((response) => Queue.offer(responses, response)),
    ),
  );
  return { writer, responses, reading };
});

const observeClosures = Effect.fnUntraced(function* () {
  const closed = yield* Queue.unbounded<void>();
  const logger = Logger.make((input) => {
    const messages: ReadonlyArray<unknown> = Array.isArray(input.message)
      ? input.message
      : [input.message];
    if (messages.includes("daemon.connection.closed")) Queue.offerUnsafe(closed, undefined);
  });
  return { closed: Queue.take(closed), layer: Logger.layer([logger]) };
});

describe("daemon lifecycle and protocol", () => {
  it.effect("publishes a complete owner record without rewriting a reader's open lock file", () =>
    Effect.gen(function* () {
      const dataDir = yield* temp();
      const fs = yield* FileSystem.FileSystem;
      const lock = join(dataDir, "daemon.lock");
      const previous = JSON.stringify({ pid: process.pid + 1 });
      assert.isTrue(yield* takeLock(dataDir));
      yield* fs.writeFileString(lock, previous, { mode: 0o600 });
      const reader = yield* fs.open(lock);
      yield* recordOwner(dataDir);
      const buffer = new Uint8Array(100);
      const read = yield* reader.read(buffer);
      assert.strictEqual(new TextDecoder().decode(buffer.subarray(0, read)), previous);
      assert.strictEqual(yield* fs.readFileString(lock), JSON.stringify({ pid: process.pid }));
      assert.strictEqual((yield* fs.stat(lock)).mode & 0o777, 0o600);
      assert.deepStrictEqual((yield* fs.readDirectory(dataDir)).sort(), [
        "daemon.guard.sqlite",
        "daemon.lock",
      ]);
    }).pipe(Effect.provide(platform)),
  );

  it.live("removes the temporary owner record when publication fails", () =>
    Effect.gen(function* () {
      const dataDir = yield* temp();
      const fs = yield* FileSystem.FileSystem;
      yield* fs.makeDirectory(join(dataDir, "daemon.lock"));
      const result = yield* recordOwner(dataDir).pipe(Effect.result);
      assert.strictEqual(result._tag, "Failure");
      assert.deepStrictEqual(yield* fs.readDirectory(dataDir), ["daemon.lock"]);
      assert.isTrue((yield* fs.stat(join(dataDir, "daemon.lock"))).type === "Directory");
    }).pipe(Effect.provide(platform)),
  );

  it.live(
    "a killed Bun owner releases its lock even when its PID record names a live Node process",
    () =>
      Effect.gen(function* () {
        const dataDir = yield* temp();
        const fs = yield* FileSystem.FileSystem;
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const bun = bunExecutable();
        const child = yield* spawner.spawn(
          ChildProcess.make(
            bun,
            [fileURLToPath(new URL("./fixtures/daemon/entry.ts", import.meta.url)), dataDir],
            { stdout: "ignore", stderr: "inherit", forceKillAfter: "2 seconds" },
          ),
        );
        yield* ready(dataDir).pipe(Effect.timeout("3 seconds"));
        yield* fs.remove(join(dataDir, "foreman.sock"));
        yield* fs.writeFileString(
          join(dataDir, "daemon.lock"),
          JSON.stringify({ pid: process.pid }),
        );
        // Neither a missing socket nor an old diagnostic record can displace a live owner.
        yield* fs.utimes(join(dataDir, "daemon.lock"), 0, 0);
        yield* daemon(options(dataDir));
        yield* child.kill({ killSignal: "SIGKILL" });
        const exit = yield* child.exitCode.pipe(Effect.result);
        assert.strictEqual(exit._tag, "Failure");
        assert.isFalse(yield* child.isRunning);
        const replacement = yield* start(options(dataDir));
        assert.strictEqual((yield* ping(dataDir))._tag, "Pong");
        yield* Fiber.interrupt(replacement);
      }).pipe(Effect.provide(platform)),
  );
  it.live("preserves a live advisory owner without a listening socket", () =>
    Effect.gen(function* () {
      const dataDir = yield* temp();
      const fs = yield* FileSystem.FileSystem;
      assert.isTrue(yield* takeLock(dataDir));
      yield* daemon(options(dataDir));
      assert.isFalse(yield* fs.exists(join(dataDir, "foreman.sock")));
    }).pipe(Effect.provide(platform)),
  );
  it.live("reclaims a fresh lock immediately after its recorded owner exits", () =>
    Effect.gen(function* () {
      const dataDir = yield* temp();
      const fs = yield* FileSystem.FileSystem;
      const child = yield* (yield* ChildProcessSpawner.ChildProcessSpawner).spawn(
        ChildProcess.make(process.execPath, ["-e", "process.exit(0)"]),
      );
      yield* child.exitCode;
      yield* fs.writeFileString(
        join(dataDir, "daemon.lock"),
        JSON.stringify({ pid: Number(child.pid) }),
      );
      const pending = yield* daemon(options(dataDir)).pipe(Effect.forkChild);
      const result = yield* Effect.raceFirst(
        Fiber.join(pending).pipe(Effect.as(null)),
        ready(dataDir),
      ).pipe(Effect.timeout("2 seconds"));
      assert.isNotNull(result);
      yield* Fiber.interrupt(pending);
    }).pipe(Effect.provide(platform)),
  );
  it.live.each(["new", "existing"] as const)("keeps a %s data directory private", (kind) =>
    Effect.gen(function* () {
      const root = yield* temp();
      const fs = yield* FileSystem.FileSystem;
      const dataDir = join(root, "data");
      if (kind === "existing") yield* fs.makeDirectory(dataDir, { mode: 0o755 });
      yield* start(options(dataDir));
      assert.strictEqual((yield* fs.stat(dataDir)).mode & 0o777, 0o700);
    }).pipe(Effect.provide(platform)),
  );

  it.live("logs a platform failure once with request, run, method and path annotations", () =>
    Effect.gen(function* () {
      const root = yield* temp();
      const fs = yield* FileSystem.FileSystem;
      const records: { message: unknown; annotations: Readonly<Record<string, unknown>> }[] = [];
      const logger = Logger.make((input) =>
        records.push({
          message: input.message,
          annotations: input.fiber.getRef(References.CurrentLogAnnotations),
        }),
      );
      const missing = join(root, "missing");
      const line = Schema.encodeSync(requestJson)({
        id: 19,
        body: {
          _tag: "Result",
          name: Schema.decodeUnknownSync(RunName)("example"),
        },
      });
      const response = yield* respond(line, () =>
        fs.readFileString(missing).pipe(Effect.as({ _tag: "Ok" } as const)),
      ).pipe(Effect.provide(Logger.layer([logger])));
      assert.isTrue("error" in response);
      assert.strictEqual(records.length, 1);
      assert.deepInclude(records[0]?.annotations, {
        requestId: 19,
        request: "Result",
        name: "example",
        reason: "NotFound",
        method: "readFile",
        path: missing,
      });
    }).pipe(Effect.provide(platform)),
  );

  it.live("keeps connection failure reasons in structured log fields", () =>
    Effect.gen(function* () {
      const dataDir = yield* temp();
      const records = yield* Queue.unbounded<ReturnType<typeof entry>>();
      let failRead = false;
      const observed = DaemonSockets.layer({
        connect: (path) => NodeSocket.makeNet({ path }),
        listen: (path) =>
          NodeSocketServer.make({ path }).pipe(
            Effect.map((server) => ({
              ...server,
              run: (handler) =>
                server.run((socket) =>
                  handler(
                    Socket.make({
                      writer: socket.writer,
                      reader: socket.reader.pipe(
                        Effect.map((reader) => ({
                          ...reader,
                          pull: reader.pull.pipe(
                            Effect.flatMap((chunks) =>
                              failRead
                                ? Effect.fail(
                                    new Socket.SocketError({
                                      reason: new Socket.SocketReadError({
                                        cause: new Error("transport failed"),
                                      }),
                                    }),
                                  )
                                : Effect.succeed(chunks),
                            ),
                          ),
                        })),
                      ),
                    }),
                  ),
                ),
            })),
          ),
      });
      const logger = Logger.make((input) => {
        const record = entry({
          date: input.date,
          level: input.logLevel,
          message: input.message,
          annotations: input.fiber.getRef(References.CurrentLogAnnotations),
        });
        if (
          (record.msg === "daemon.connection.closed" && record.detail.length > 0) ||
          record.reason !== undefined
        )
          Queue.offerUnsafe(records, record);
      });
      yield* start(options(dataDir)).pipe(
        Effect.provide(observed),
        Effect.provide(Logger.layer([logger])),
        Effect.provideService(References.MinimumLogLevel, "Debug"),
      );
      failRead = true;
      yield* Effect.result(ping(dataDir));
      const record = yield* Queue.take(records).pipe(Effect.timeout("2 seconds"));
      assert.strictEqual(record.reason, "SocketReadError");
      assert.notInclude(JSON.stringify(record), "[redacted]");
    }).pipe(Effect.provide(platform)),
  );

  it.live.each(["agyBin", "codexBin", "codexHome"] as const)(
    "replaces an idle daemon with different %s settings and warns while busy",
    (setting) =>
      Effect.gen(function* () {
        const dataDir = yield* temp();
        const fs = yield* FileSystem.FileSystem;
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const bun = bunExecutable();
        const fixture = fileURLToPath(new URL("./fixtures/daemon/entry.ts", import.meta.url));
        const old = { agyBin: "old-agy", codexBin: "old-bin", codexHome: "old-home" };
        const child = yield* spawner.spawn(
          ChildProcess.make(
            bun,
            [fixture, dataDir, "test", "settings-busy", old.agyBin, old.codexBin, old.codexHome],
            { stderr: "inherit", forceKillAfter: "2 seconds" },
          ),
        );
        yield* ready(dataDir).pipe(Effect.timeout("3 seconds"));
        const settings = { ...old, [setting]: "new-value" };
        const replacement = host([
          bun,
          fixture,
          dataDir,
          "test",
          "same",
          settings.agyBin,
          settings.codexBin,
          settings.codexHome,
        ]);
        yield* Effect.addFinalizer(() =>
          Effect.gen(function* () {
            const running = yield* ping(dataDir).pipe(Effect.result);
            yield* fs.writeFileString(join(dataDir, "idle"), "");
            yield* shutdown(dataDir);
            // A detached daemon can still hold its working directory until the process exits.
            if (running._tag === "Success" && running.success._tag === "Pong")
              yield* waitForExit(running.success.pid);
          }).pipe(Effect.orDie, Effect.provide(replacement)),
        );
        let notices = 0;
        const request = call(
          { _tag: "Ping" },
          {
            dataDir,
            ...settings,
            onOutdated: Effect.sync(() => {
              notices += 1;
            }),
          },
        ).pipe(Effect.provide(replacement));
        const busy = yield* request;
        assert.strictEqual(busy._tag, "Pong");
        if (busy._tag !== "Pong") return;
        assert.strictEqual(busy.pid, Number(child.pid));
        assert.strictEqual(notices, 1);
        yield* fs.writeFileString(join(dataDir, "idle"), "");
        const idle = yield* request;
        assert.strictEqual(idle._tag, "Pong");
        if (idle._tag !== "Pong") return;
        assert.notStrictEqual(idle.pid, busy.pid);
        assert.strictEqual(idle.agyBin, settings.agyBin);
        assert.strictEqual(idle.codexBin, settings.codexBin);
        assert.strictEqual(idle.codexHome, settings.codexHome);
        assert.strictEqual(notices, 1);
        yield* waitForExit(busy.pid);
      }).pipe(Effect.timeout("10 seconds"), Effect.provide(platform)),
  );

  it.live("opens a provider connection after the daemon launch directory has been removed", () =>
    Effect.gen(function* () {
      const root = yield* temp();
      const fs = yield* FileSystem.FileSystem;
      const dataDir = join(root, "data");
      const origin = join(root, "worktree");
      yield* fs.makeDirectory(dataDir);
      yield* fs.makeDirectory(origin);
      const scenario = join(dataDir, "scenario.json");
      yield* fs.writeFileString(scenario, '{"rules":[]}');
      const bun = bunExecutable();
      const executable = host([
        bun,
        fileURLToPath(new URL("./fixtures/daemon/entry.ts", import.meta.url)),
        dataDir,
        "test",
        "provider",
        acpEnvironment(root, scenario).AGY_BIN,
      ]);
      yield* Effect.addFinalizer(() => shutdown(dataDir).pipe(Effect.asVoid, Effect.orDie));
      const previous = process.cwd();
      try {
        process.chdir(origin);
        assert.strictEqual(
          (yield* call({ _tag: "Ping" }, { dataDir }).pipe(Effect.provide(executable)))._tag,
          "Pong",
        );
      } finally {
        process.chdir(previous);
      }
      yield* fs.remove(origin, { recursive: true });
      assert.deepStrictEqual(
        yield* call({ _tag: "Status", cwd: root }, { dataDir, connectOnly: true }),
        { _tag: "Ok" },
      );
      assert.strictEqual(
        yield* fs.readFileString(join(dataDir, "provider-cwd")),
        yield* fs.realPath(dataDir),
      );
    }).pipe(Effect.timeout("10 seconds"), Effect.provide(platform)),
  );

  it.live("forwards resolved agy settings to a daemon launched in the data directory", () =>
    Effect.gen(function* () {
      const dataDir = yield* temp();
      const bun = bunExecutable();
      const executable = host([
        bun,
        fileURLToPath(new URL("./fixtures/daemon/entry.ts", import.meta.url)),
        dataDir,
        "test",
        "environment",
      ]);
      const agy = { agyBin: join(dataDir, "agy") };
      const logFile = join(dataDir, "caller-logs/shared.jsonl");
      yield* Effect.addFinalizer(() => shutdown(dataDir).pipe(Effect.asVoid, Effect.orDie));
      const result = yield* call({ _tag: "Ping" }, { dataDir, ...agy, logFile }).pipe(
        Effect.provide(executable),
      );
      assert.deepInclude(result, agy);
      assert.strictEqual(
        yield* (yield* FileSystem.FileSystem).readFileString(join(dataDir, "log-file")),
        logFile,
      );
    }).pipe(Effect.timeout("5 seconds"), Effect.provide(platform)),
  );

  it.live("forwards resolved Codex settings to a daemon launched in the data directory", () =>
    Effect.gen(function* () {
      const dataDir = yield* temp();
      const bun = bunExecutable();
      const executable = host([
        bun,
        fileURLToPath(new URL("./fixtures/daemon/entry.ts", import.meta.url)),
        dataDir,
        "test",
        "environment",
      ]);
      const codex = { codexBin: join(dataDir, "codex"), codexHome: join(dataDir, "codex-home") };
      const logFile = join(dataDir, "caller-logs/shared.jsonl");
      yield* Effect.addFinalizer(() => shutdown(dataDir).pipe(Effect.asVoid, Effect.orDie));
      const result = yield* call({ _tag: "Ping" }, { dataDir, ...codex, logFile }).pipe(
        Effect.provide(executable),
      );
      assert.deepInclude(result, codex);
      assert.strictEqual(
        yield* (yield* FileSystem.FileSystem).readFileString(join(dataDir, "log-file")),
        logFile,
      );
    }).pipe(Effect.timeout("5 seconds"), Effect.provide(platform)),
  );

  it.live("reports an undecodable daemon reply and recovery", () =>
    Effect.gen(function* () {
      const dataDir = yield* temp();
      const server = yield* NodeSocketServer.make({ path: yield* claimFixtureEndpoint(dataDir) });
      yield* Effect.forkScoped(
        server.run((socket) =>
          Effect.scoped(
            Effect.gen(function* () {
              const reader = yield* socket.reader;
              const writer = yield* socket.writer;
              yield* lines(reader).pipe(
                Stream.take(1),
                Stream.runForEach(() => writer.write('{"id":1,"result":{"_tag":"FutureReply"}}\n')),
              );
            }),
          ),
        ),
      );
      const error = yield* Effect.flip(ping(dataDir));
      assert.instanceOf(error, DaemonUnavailable);
      assert.include(detailFor(error), "decode daemon reply to Ping");
      assert.include(detailFor(error), "command was not sent");
      assert.include(detailFor(error), "foreman doctor");
    }).pipe(Effect.provide(platform)),
  );

  for (const mode of ["same", "outdated", "legacy", "busy", "racing"] as const) {
    it.live(`handles a ${mode} daemon build before executing the call`, () =>
      Effect.gen(function* () {
        const dataDir = yield* temp();
        const fs = yield* FileSystem.FileSystem;
        const bun = bunExecutable();
        const fixture = fileURLToPath(new URL("./fixtures/daemon/entry.ts", import.meta.url));
        const executable = [bun, fixture, dataDir, "test"];
        const child = yield* (yield* ChildProcessSpawner.ChildProcessSpawner).spawn(
          ChildProcess.make(bun, [fixture, dataDir, mode === "same" ? "test" : "old", mode], {
            stdout: "ignore",
            stderr: "inherit",
            forceKillAfter: "2 seconds",
          }),
        );
        // Observe readiness without the upgrading client, including the legacy wire format.
        while (!(yield* fs.exists(join(dataDir, "ready")))) yield* Effect.yieldNow;
        let notices = 0;
        const paused = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        let holdShutdown = mode === "racing";
        const requests: string[] = [];
        let connections = 0;
        const client = Layer.mergeAll(
          host(executable),
          DaemonSockets.layer({
            connect: (path) =>
              NodeSocket.makeNet({ path }).pipe(
                Effect.map((socket) => {
                  return Socket.make({
                    reader: socket.reader.pipe(
                      Effect.tap(() =>
                        Effect.sync(() => {
                          connections += 1;
                        }),
                      ),
                    ),
                    writer: socket.writer.pipe(
                      Effect.map((writer) => ({
                        ...writer,
                        write: (chunk) =>
                          Effect.gen(function* () {
                            if (typeof chunk === "string") {
                              const tag = Schema.decodeUnknownSync(requestJson)(chunk.trimEnd())
                                .body._tag;
                              requests.push(tag);
                              if (tag === "Shutdown" && holdShutdown) {
                                holdShutdown = false;
                                yield* Deferred.succeed(paused, undefined);
                                yield* Deferred.await(release);
                              }
                            }
                          }).pipe(Effect.andThen(writer.write(chunk))),
                      })),
                    ),
                  });
                }),
              ),
            listen: (path) => NodeSocketServer.make({ path }),
          }),
        );
        const callOptions = {
          dataDir,
          onOutdated: Effect.sync(() => {
            notices += 1;
          }),
        };
        yield* Effect.addFinalizer(() =>
          fs
            .writeFileString(join(dataDir, "idle"), "")
            .pipe(
              Effect.andThen(shutdown(dataDir)),
              Effect.asVoid,
              Effect.orDie,
              Effect.provide(client),
            ),
        );
        const first = yield* Effect.forkChild(
          call({ _tag: "Status", cwd: "/tmp" }, callOptions).pipe(Effect.provide(client)),
        );
        if (mode === "racing") {
          yield* Deferred.await(paused);
          assert.deepStrictEqual(
            yield* call({ _tag: "Status", cwd: "/tmp" }, callOptions).pipe(
              Effect.provide(host(executable)),
            ),
            { _tag: "Ok" },
          );
          yield* Deferred.succeed(release, undefined);
        }
        assert.deepStrictEqual(yield* Fiber.join(first), { _tag: "Ok" });
        let expectedRequests = ["Ping", "Shutdown", "Status"];
        if (mode === "same") expectedRequests = ["Ping", "Status"];
        if (mode === "racing") expectedRequests = ["Ping", "Shutdown", "Ping", "Status"];
        assert.deepStrictEqual(requests, expectedRequests);
        assert.strictEqual(
          connections,
          mode === "outdated" || mode === "legacy" || mode === "racing" ? 2 : 1,
        );
        assert.strictEqual(notices, mode === "busy" ? 1 : 0);
        const result = yield* call({ _tag: "Ping" }, callOptions).pipe(Effect.provide(client));
        assert.deepStrictEqual(
          requests.slice(expectedRequests.length),
          mode === "busy" ? ["Ping", "Shutdown"] : ["Ping"],
        );
        assert.strictEqual(result._tag, "Pong");
        if (result._tag !== "Pong") return;
        if (mode === "same" || mode === "busy") {
          assert.strictEqual(result.pid, Number(child.pid));
        } else {
          assert.notStrictEqual(result.pid, Number(child.pid));
          assert.strictEqual(result.build, "test");
          yield* waitForExit(Number(child.pid));
          assert.strictEqual(yield* child.exitCode, 0);
        }
        if (mode === "busy") {
          // One warning per invocation. Ping above is a second invocation.
          assert.strictEqual(notices, 2);
          yield* fs.writeFileString(join(dataDir, "idle"), "");
          const replaced = yield* call({ _tag: "Ping" }, { dataDir }).pipe(Effect.provide(client));
          assert.strictEqual(replaced._tag, "Pong");
          if (replaced._tag === "Pong") assert.notStrictEqual(replaced.pid, result.pid);
          yield* waitForExit(result.pid);
        } else assert.strictEqual(notices, 0);
      }).pipe(Effect.timeout("10 seconds"), Effect.provide(platform)),
    );
  }

  it.live("daemon stop through the CLI makes the daemon pid disappear within five seconds", () =>
    Effect.gen(function* () {
      const dataDir = yield* temp();
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const bun = bunExecutable();
      const child = yield* spawner.spawn(
        ChildProcess.make(
          bun,
          [fileURLToPath(new URL("./fixtures/daemon/entry.ts", import.meta.url)), dataDir],
          { stdout: "ignore", stderr: "inherit", forceKillAfter: "2 seconds" },
        ),
      );
      yield* ready(dataDir).pipe(Effect.timeout("3 seconds"));
      const result = yield* Effect.promise(() =>
        runCli(["daemon", "stop"], {
          home: dataDir,
          env: { FOREMAN_HOME: dataDir },
        }),
      );
      assert.deepStrictEqual(result, { status: 0, stdout: "Daemon stopped.\n", stderr: "" });
      yield* waitForExit(Number(child.pid));
    }).pipe(Effect.provide(platform)),
  );

  it.live("serves Ping itself and decodes a handler result", () =>
    Effect.gen(function* () {
      const dataDir = yield* temp();
      yield* start(
        options(dataDir, { handler: () => Effect.succeed({ _tag: "Digests", digests: [] }) }),
      );
      assert.deepStrictEqual(yield* ping(dataDir), {
        _tag: "Pong",
        version: "test",
        pid: process.pid,
        build: "test",
      });
      assert.deepStrictEqual(yield* call({ _tag: "Status", cwd: "/tmp" }, { dataDir }), {
        _tag: "Digests",
        digests: [],
      });
    }).pipe(Effect.provide(platform)),
  );

  it.live("acknowledges Shutdown before closing and removes its socket and lock", () =>
    Effect.gen(function* () {
      const dataDir = yield* temp();
      const running = yield* start(options(dataDir));
      assert.deepStrictEqual(yield* call({ _tag: "Shutdown" }, { dataDir, connectOnly: true }), {
        _tag: "Ok",
      });
      yield* Fiber.join(running).pipe(Effect.timeout("2 seconds"));
      const fs = yield* FileSystem.FileSystem;
      assert.isFalse(yield* fs.exists(join(dataDir, "foreman.sock")));
      assert.isFalse(yield* fs.exists(join(dataDir, "daemon.lock")));
    }).pipe(Effect.provide(platform)),
  );

  it.live("honors an accepted Shutdown without checking busy again", () =>
    Effect.gen(function* () {
      const dataDir = yield* temp();
      const running = yield* start(options(dataDir, { busy: Effect.succeed(true) }));
      assert.isTrue(yield* shutdown(dataDir));
      yield* Fiber.join(running).pipe(Effect.timeout("2 seconds"));
    }).pipe(Effect.provide(platform)),
  );

  it.live("shutdown exits even with another client connection still open", () =>
    Effect.gen(function* () {
      const dataDir = yield* temp();
      const running = yield* start(options(dataDir));
      const connection = yield* peer(dataDir);
      yield* connection.writer.write('{"id":2,"body":{"_tag":"Ping"}}\n');
      yield* Queue.take(connection.responses);
      assert.isTrue(yield* shutdown(dataDir));
      yield* Fiber.join(running).pipe(Effect.timeout("1 second"));
      const fs = yield* FileSystem.FileSystem;
      assert.isFalse(yield* fs.exists(join(dataDir, "foreman.sock")));
      assert.isFalse(yield* fs.exists(join(dataDir, "daemon.lock")));
    }).pipe(Effect.provide(platform)),
  );

  it.live("review: accepted shutdown survives the requesting client disconnecting", () =>
    Effect.gen(function* () {
      const dataDir = yield* temp();
      const writing = yield* Deferred.make<void>();
      const held = yield* Deferred.make<void>();
      const observed = DaemonSockets.layer({
        connect: (path) => NodeSocket.makeNet({ path }),
        listen: (path) =>
          NodeSocketServer.make({ path }).pipe(
            Effect.map((server) => ({
              ...server,
              run: (handler) =>
                server.run((socket) =>
                  handler(
                    Socket.make({
                      reader: socket.reader,
                      writer: socket.writer.pipe(
                        Effect.map((writer) => ({
                          ...writer,
                          write: (chunk) =>
                            typeof chunk === "string" && chunk.includes('"id":2')
                              ? Deferred.succeed(writing, undefined).pipe(
                                  Effect.andThen(Deferred.await(held)),
                                  Effect.andThen(writer.write(chunk)),
                                )
                              : writer.write(chunk),
                        })),
                      ),
                    }),
                  ),
                ),
            })),
          ),
      });
      const running = yield* Effect.forkScoped(
        daemon(options(dataDir)).pipe(Effect.provide(observed)),
      );
      yield* ready(dataDir);
      const scope = yield* Scope.make();
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
      const connection = yield* peer(dataDir).pipe(Scope.provide(scope));
      yield* connection.writer.write('{"id":2,"body":{"_tag":"Shutdown"}}\n');
      yield* Deferred.await(writing);
      yield* Scope.close(scope, Exit.void);
      yield* Fiber.join(running).pipe(Effect.timeout("1 second"));
      const fs = yield* FileSystem.FileSystem;
      assert.isFalse(yield* fs.exists(join(dataDir, "daemon.lock")));
    }).pipe(Effect.provide(platform)),
  );

  it.live("review: shutdown cleans up a backpressured non-reading client", () =>
    Effect.gen(function* () {
      const dataDir = yield* temp();
      const responding = yield* Deferred.make<void>();
      const running = yield* start(
        options(dataDir, {
          handler: (body) =>
            body._tag === "Status"
              ? Deferred.succeed(responding, undefined).pipe(
                  Effect.as<DaemonResult>({
                    _tag: "Events",
                    gap: false,
                    next: 1,
                    events: [
                      {
                        seq: 1,
                        at: DateTime.makeUnsafe(0),
                        event: {
                          _tag: "AgentMessage",
                          phase: null,
                          text: "x".repeat(16 * 1024 * 1024),
                        },
                      },
                    ],
                  }),
                )
              : Effect.succeed({ _tag: "Ok" }),
        }),
      );
      const socket = yield* NodeSocket.makeNet({ path: yield* daemonEndpoint(dataDir) });
      yield* socket.reader;
      const writer = yield* socket.writer;
      yield* writer.write('{"id":2,"body":{"_tag":"Status","cwd":"/tmp"}}\n');
      yield* Deferred.await(responding);
      yield* call({ _tag: "Shutdown" }, { dataDir, connectOnly: true });
      yield* Fiber.join(running).pipe(Effect.timeout("1 second"));
      const fs = yield* FileSystem.FileSystem;
      assert.isFalse(yield* fs.exists(join(dataDir, "foreman.sock")));
      assert.isFalse(yield* fs.exists(join(dataDir, "daemon.lock")));
    }).pipe(Effect.provide(platform)),
  );

  it.live("shutdown with no daemon succeeds without spawning a launcher", () =>
    Effect.gen(function* () {
      const dataDir = yield* temp();
      const fs = yield* FileSystem.FileSystem;
      const launcher = join(dataDir, "launcher.mjs");
      const marker = join(dataDir, "spawned");
      yield* fs.writeFileString(
        launcher,
        `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(marker)}, "spawned");`,
      );
      assert.isFalse(
        yield* shutdown(dataDir).pipe(Effect.provide(host([process.execPath, launcher]))),
      );
      assert.isFalse(yield* fs.exists(marker));
      assert.isFalse(yield* fs.exists(join(dataDir, "foreman.sock")));
      assert.isFalse(yield* fs.exists(join(dataDir, "daemon.lock")));
    }).pipe(Effect.provide(platform)),
  );

  it.live("simultaneous starts leave one server and a successful losing daemon", () =>
    Effect.gen(function* () {
      const dataDir = yield* temp();
      const first = yield* Effect.forkScoped(daemon(options(dataDir, { version: "first" })));
      const second = yield* Effect.forkScoped(daemon(options(dataDir, { version: "second" })));
      const result = yield* ready(dataDir);
      assert.strictEqual(result._tag, "Pong");
      if (result._tag !== "Pong") return;
      const loser = result.version === "first" ? second : first;
      yield* Fiber.join(loser);
      assert.deepStrictEqual(yield* ping(dataDir), result);
    }).pipe(Effect.provide(platform)),
  );

  it.live("cancels blocked handlers as soon as their connection closes", () =>
    Effect.gen(function* () {
      const dataDir = yield* temp();
      const entered = yield* Deferred.make<void>();
      const cancelled = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      yield* start(
        options(dataDir, {
          handler: () =>
            Deferred.succeed(entered, undefined).pipe(
              Effect.andThen(Deferred.await(release)),
              Effect.as<DaemonResult>({ _tag: "Ok" }),
              Effect.onInterrupt(() => Deferred.succeed(cancelled, undefined)),
            ),
        }),
      );
      yield* Effect.scoped(
        Effect.gen(function* () {
          const connection = yield* peer(dataDir);
          yield* connection.writer.write('{"id":1,"body":{"_tag":"Status","cwd":"/tmp"}}\n');
          yield* Deferred.await(entered);
        }),
      );
      yield* Deferred.await(cancelled).pipe(Effect.timeout(500));
    }).pipe(Effect.provide(platform)),
  );

  it.live("logs a handler defect once without private handler content", () =>
    Effect.gen(function* () {
      const dataDir = yield* temp();
      const records: string[] = [];
      const logger = Logger.make((input) =>
        records.push(
          JSON.stringify({
            message: input.message,
            annotations: input.fiber.getRef(References.CurrentLogAnnotations),
            cause: input.cause,
          }),
        ),
      );
      yield* Effect.gen(function* () {
        yield* start(
          options(dataDir, { handler: () => Effect.die(new Error("private handler text")) }),
        );
        assert.instanceOf(
          yield* Effect.flip(call({ _tag: "Status", cwd: "/tmp" }, { dataDir })),
          Defect,
        );
      }).pipe(Effect.provide(Logger.layer([logger])));
      assert.strictEqual(
        records.filter((record) => record.includes("daemon.handler.defect")).length,
        1,
      );
      assert.notInclude(records.join("\n"), "private handler text");
      assert.include(records.join("\n"), "defect");
    }).pipe(Effect.provide(platform)),
  );

  it.effect.each(["idle", "requested"] as const)(
    "closes the listener before interrupting dispatch during %s shutdown",
    (kind) =>
      Effect.gen(function* () {
        const observation = yield* observeClosures();
        yield* Effect.gen(function* () {
          const dataDir = yield* temp();
          const stopping = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          const observedSockets = DaemonSockets.layer({
            connect: (path) => NodeSocket.makeNet({ path }),
            listen: (path) =>
              NodeSocketServer.make({ path }).pipe(
                Effect.map((server) => ({
                  ...server,
                  run: (handler) =>
                    server
                      .run(handler)
                      .pipe(
                        Effect.onInterrupt(() =>
                          Deferred.succeed(stopping, undefined).pipe(
                            Effect.andThen(Deferred.await(release)),
                          ),
                        ),
                      ),
                })),
              ),
          });
          const running = yield* Effect.forkScoped(
            daemon(options(dataDir, { idleLimitMs: 1000 })).pipe(Effect.provide(observedSockets)),
          );
          yield* ready(dataDir);
          yield* observation.closed;
          if (kind === "idle") yield* TestClock.adjust(2000);
          else
            assert.deepStrictEqual(
              yield* call({ _tag: "Shutdown" }, { dataDir, connectOnly: true }),
              { _tag: "Ok" },
            );
          yield* TestClock.adjust(100);
          yield* Deferred.await(stopping);
          const connection = yield* Effect.scoped(
            Effect.gen(function* () {
              return yield* (yield* NodeSocket.makeNet({ path: yield* daemonEndpoint(dataDir) }))
                .reader;
            }),
          ).pipe(Effect.result);
          yield* Deferred.succeed(release, undefined);
          yield* TestClock.adjust(100);
          yield* Fiber.join(running);
          assert.strictEqual(connection._tag, "Failure");
        }).pipe(
          Effect.provide(observation.layer),
          Effect.provideService(References.MinimumLogLevel, "Debug"),
        );
      }).pipe(Effect.provide(platform)),
  );

  it.live("takes over an old lock and removes a leftover socket file", () =>
    Effect.gen(function* () {
      const dataDir = yield* temp();
      const fs = yield* FileSystem.FileSystem;
      yield* fs.writeFileString(join(dataDir, "daemon.lock"), "");
      yield* fs.utimes(join(dataDir, "daemon.lock"), 0, 0);
      yield* fs.writeFileString(join(dataDir, "foreman.sock"), "leftover");
      yield* start(options(dataDir));
      assert.strictEqual((yield* ping(dataDir))._tag, "Pong");
    }).pipe(Effect.provide(platform)),
  );

  it.live("refuses socket paths longer than 104 bytes including multibyte characters", () =>
    Effect.gen(function* () {
      const dataDir = `/tmp/${"é".repeat(48)}`;
      const error = yield* Effect.flip(daemon(options(dataDir)));
      assert.instanceOf(error, DaemonUnavailable);
      assert.include(error.detail, "104 bytes");
    }).pipe(Effect.provide(platform)),
  );

  it.live("dispatches requests concurrently on one connection and preserves ids", () =>
    Effect.gen(function* () {
      const dataDir = yield* temp();
      const entered = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      yield* start(
        options(dataDir, {
          handler: (body) =>
            body._tag === "Wait"
              ? Deferred.succeed(entered, undefined).pipe(
                  Effect.andThen(Deferred.await(release)),
                  Effect.as({ _tag: "Ok" }),
                )
              : Effect.succeed({ _tag: "Digests", digests: [] }),
        }),
      );
      const { writer, responses } = yield* peer(dataDir);
      yield* writer.write(
        `${JSON.stringify({ id: 41, body: { _tag: "Wait", names: [], all: true, cwd: "/tmp", timeoutMs: 1000 } })}\n`,
      );
      yield* Deferred.await(entered);
      yield* writer.write(`${JSON.stringify({ id: 42, body: { _tag: "Status", cwd: "/tmp" } })}\n`);
      assert.deepStrictEqual(yield* Queue.take(responses), {
        id: 42,
        result: { _tag: "Digests", digests: [] },
      });
      yield* Deferred.succeed(release, undefined);
      assert.deepStrictEqual(yield* Queue.take(responses), { id: 41, result: { _tag: "Ok" } });
    }).pipe(Effect.provide(platform)),
  );

  for (const Class of errorClasses) {
    it.live(`round trips ${new Class()._tag} with its detail`, () =>
      Effect.gen(function* () {
        const dataDir = yield* temp();
        const original = new Class({ detail: "run example" });
        yield* start(options(dataDir, { handler: () => Effect.fail(original) }));
        const error = yield* Effect.flip(call({ _tag: "Status", cwd: "/tmp" }, { dataDir }));
        assert.isTrue(error instanceof Class);
        assert.strictEqual(detailFor(error), detailFor(original));
      }).pipe(Effect.provide(platform)),
    );
  }

  it.live("sends defects without their detail and keeps serving requests", () =>
    Effect.gen(function* () {
      const dataDir = yield* temp();
      yield* start(options(dataDir, { handler: () => Effect.die("private defect text") }));
      const error = yield* Effect.flip(call({ _tag: "Status", cwd: "/tmp" }, { dataDir }));
      assert.instanceOf(error, Defect);
      assert.isUndefined(detailFor(error));
      assert.strictEqual((yield* ping(dataDir))._tag, "Pong");
    }).pipe(Effect.provide(platform)),
  );

  it.live("reports an unknown response error tag without exposing its detail", () =>
    Effect.gen(function* () {
      const dataDir = yield* temp();
      const server = yield* NodeSocketServer.make({ path: yield* claimFixtureEndpoint(dataDir) });
      yield* Effect.forkScoped(
        server.run((socket) =>
          Effect.scoped(
            Effect.gen(function* () {
              const reader = yield* socket.reader;
              const writer = yield* socket.writer;
              yield* lines(reader).pipe(
                Stream.take(1),
                Stream.runForEach(() =>
                  writer.write('{"id":1,"error":{"tag":"FutureError","detail":"private"}}\n'),
                ),
              );
            }),
          ),
        ),
      );
      const error = yield* Effect.flip(ping(dataDir));
      assert.instanceOf(error, DaemonUnavailable);
      assert.include(detailFor(error), "unrecognized error to Ping");
      assert.include(detailFor(error), "command was not sent");
      assert.notInclude(detailFor(error), "private");
    }).pipe(Effect.provide(platform)),
  );

  it.live("names its build for undecodable requests and continues on the same connection", () =>
    Effect.gen(function* () {
      const dataDir = yield* temp();
      yield* start(options(dataDir));
      const { writer, responses } = yield* peer(dataDir);
      yield* writer.write(
        'bad json\n{"id":17,"body":{"_tag":"unknown"}}\n{"id":18,"body":{"_tag":"Ping"}}\n',
      );
      const results = yield* Effect.forEach([0, 1, 2], () => Queue.take(responses));
      assert.deepStrictEqual(
        results.find((response) => response.id === 0),
        {
          id: 0,
          error: {
            tag: "DaemonUnavailable",
            detail:
              "Request not understood; daemon build test. The command was not accepted. Run foreman doctor, finish any active runs, then run foreman daemon stop and retry with the same foreman build for all clients.",
          },
        },
      );
      assert.deepStrictEqual(
        results.find((response) => response.id === 17),
        {
          id: 17,
          error: {
            tag: "DaemonUnavailable",
            detail:
              "Request not understood; daemon build test. The command was not accepted. Run foreman doctor, finish any active runs, then run foreman daemon stop and retry with the same foreman build for all clients.",
          },
        },
      );
      assert.deepStrictEqual(
        results.find((response) => response.id === 18),
        { id: 18, result: { _tag: "Pong", version: "test", pid: process.pid, build: "test" } },
      );
    }).pipe(Effect.provide(platform)),
  );

  it.effect("a passive probe near the idle deadline does not reset it on accept or close", () =>
    Effect.gen(function* () {
      const observation = yield* observeClosures();
      yield* Effect.gen(function* () {
        const dataDir = yield* temp();
        const running = yield* start(options(dataDir, { idleLimitMs: 1000 }));
        yield* observation.closed;
        yield* TestClock.adjust(900);
        yield* Effect.scoped(
          Effect.gen(function* () {
            const connection = yield* peer(dataDir);
            yield* connection.writer.write('{"id":1,"passive":true,"body":{"_tag":"Ping"}}\n');
            yield* Queue.take(connection.responses);
          }),
        );
        yield* observation.closed;
        yield* TestClock.adjust(200);
        yield* Fiber.join(running);
      }).pipe(
        Effect.provide(observation.layer),
        Effect.provideService(References.MinimumLogLevel, "Debug"),
      );
    }).pipe(Effect.provide(platform)),
  );

  it.effect("passive reconnects spanning idle ticks do not extend the idle deadline", () =>
    Effect.gen(function* () {
      const accepted = yield* Queue.unbounded<void>();
      const observation = yield* observeClosures();
      const observedSockets = DaemonSockets.layer({
        connect: (path) => NodeSocket.makeNet({ path }),
        listen: (path) =>
          NodeSocketServer.make({ path }).pipe(
            Effect.map((server) => ({
              ...server,
              run: (handler) =>
                server.run((socket) =>
                  handler(
                    Socket.make({
                      reader: socket.reader.pipe(
                        Effect.tap(() => Queue.offer(accepted, undefined)),
                      ),
                      writer: socket.writer,
                    }),
                  ),
                ),
            })),
          ),
      });
      yield* Effect.gen(function* () {
        const dataDir = yield* temp();
        const running = yield* start(options(dataDir, { idleLimitMs: 1000 }));
        yield* Queue.take(accepted);
        yield* observation.closed;
        for (let i = 0; i < 8; i++) {
          yield* Effect.scoped(
            Effect.gen(function* () {
              const connection = yield* peer(dataDir);
              yield* Queue.take(accepted);
              yield* TestClock.adjust(100);
              yield* connection.writer.write('{"id":1,"passive":true,"body":{"_tag":"Ping"}}\n');
              yield* Queue.take(connection.responses);
            }),
          );
          yield* observation.closed;
        }
        yield* TestClock.adjust(300);
        yield* TestClock.withLive(Fiber.join(running).pipe(Effect.timeout("2 seconds")));
      }).pipe(
        Effect.provide(observedSockets),
        Effect.provide(observation.layer),
        Effect.provideService(References.MinimumLogLevel, "Debug"),
      );
    }).pipe(Effect.provide(platform)),
  );

  it.effect.each([false, true])(
    "a passive Wait remains active across the idle deadline (prior passive Ping: %s)",
    (priorPing) =>
      Effect.gen(function* () {
        const dataDir = yield* temp();
        const entered = yield* Deferred.make<void>();
        const running = yield* start(
          options(dataDir, {
            idleLimitMs: 1000,
            handler: () => Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never)),
          }),
        );
        const connection = yield* peer(dataDir);
        if (priorPing) {
          yield* connection.writer.write('{"id":0,"passive":true,"body":{"_tag":"Ping"}}\n');
          yield* Queue.take(connection.responses);
        }
        yield* connection.writer.write(
          '{"id":1,"passive":true,"body":{"_tag":"Wait","names":[],"all":true,"cwd":"/tmp","timeoutMs":5000}}\n',
        );
        yield* Deferred.await(entered);
        yield* TestClock.adjust(2000);
        assert.isUndefined(running.pollUnsafe());
        assert.isTrue(yield* (yield* FileSystem.FileSystem).exists(yield* daemonEndpoint(dataDir)));
        assert.strictEqual((yield* ping(dataDir))._tag, "Pong");
      }).pipe(Effect.provide(platform)),
  );

  it.effect("exits with a passive long-poll open and cancels its handler", () =>
    Effect.gen(function* () {
      const dataDir = yield* temp();
      const entered = yield* Deferred.make<void>();
      const cancelled = yield* Deferred.make<void>();
      const running = yield* start(
        options(dataDir, {
          idleLimitMs: 1000,
          handler: () =>
            Deferred.succeed(entered, undefined).pipe(
              Effect.andThen(Effect.never),
              Effect.ensuring(Deferred.succeed(cancelled, undefined)),
            ),
        }),
      );
      const connection = yield* peer(dataDir);
      yield* connection.writer.write('{"id":1,"passive":true,"body":{"_tag":"Overview"}}\n');
      yield* Deferred.await(entered);
      yield* TestClock.adjust(2000);
      yield* Fiber.join(running);
      yield* Deferred.await(cancelled);
      const closed = yield* Fiber.join(connection.reading).pipe(Effect.result);
      assert.strictEqual(closed._tag, "Failure");
      if (closed._tag === "Failure") {
        if (closed.failure._tag !== "SocketError") return assert.fail("expected socket closure");
        assert.strictEqual(closed.failure.reason._tag, "SocketCloseError");
      }
      const fs = yield* FileSystem.FileSystem;
      assert.isFalse(yield* fs.exists(join(dataDir, "foreman.sock")));
    }).pipe(Effect.provide(platform)),
  );

  it.effect("exits after the idle limit and cleans up its socket and lock", () =>
    Effect.gen(function* () {
      const observation = yield* observeClosures();
      yield* Effect.gen(function* () {
        const dataDir = yield* temp();
        const running = yield* start(options(dataDir, { idleLimitMs: 1000 }));
        yield* observation.closed;
        yield* TestClock.adjust(2000);
        yield* Fiber.join(running);
        const fs = yield* FileSystem.FileSystem;
        assert.isFalse(yield* fs.exists(join(dataDir, "foreman.sock")));
        assert.isFalse(yield* fs.exists(join(dataDir, "daemon.lock")));
      }).pipe(
        Effect.provide(observation.layer),
        Effect.provideService(References.MinimumLogLevel, "Debug"),
      );
    }).pipe(Effect.provide(platform)),
  );

  it.effect("retries a handshake when idle shutdown closes a just-accepted connection", () =>
    Effect.gen(function* () {
      const dataDir = yield* temp();
      const accepted = yield* Deferred.make<void>();
      const observation = yield* observeClosures();
      let hold = false;
      const delayed = DaemonSockets.layer({
        connect: (path) => NodeSocket.makeNet({ path }),
        listen: (path) =>
          NodeSocketServer.make({ path }).pipe(
            Effect.map((server) => ({
              ...server,
              run: (handler) =>
                server.run((socket) =>
                  hold
                    ? Effect.scoped(
                        socket.reader.pipe(
                          Effect.orDie,
                          Effect.andThen(Deferred.succeed(accepted, undefined)),
                          Effect.andThen(Effect.never),
                        ),
                      )
                    : handler(socket),
                ),
            })),
          ),
      });
      const bun = bunExecutable();
      const executable = host([
        bun,
        fileURLToPath(new URL("./fixtures/daemon/entry.ts", import.meta.url)),
        dataDir,
      ]);
      yield* Effect.addFinalizer(() =>
        TestClock.withLive(shutdown(dataDir).pipe(Effect.asVoid, Effect.orDie)),
      );
      const running = yield* start(options(dataDir, { idleLimitMs: 1000 })).pipe(
        Effect.provide(delayed),
        Effect.provide(observation.layer),
        Effect.provideService(References.MinimumLogLevel, "Debug"),
      );
      yield* observation.closed;
      hold = true;
      const requests: string[] = [];
      const client = DaemonSockets.layer({
        connect: (path) =>
          NodeSocket.makeNet({ path }).pipe(
            Effect.map((socket) =>
              Socket.make({
                reader: socket.reader,
                writer: socket.writer.pipe(
                  Effect.map((writer) => ({
                    ...writer,
                    write: (chunk) =>
                      Effect.sync(() => {
                        if (typeof chunk === "string")
                          requests.push(
                            Schema.decodeUnknownSync(requestJson)(chunk.trimEnd()).body._tag,
                          );
                      }).pipe(Effect.andThen(writer.write(chunk))),
                  })),
                ),
              }),
            ),
          ),
        listen: (path) => NodeSocketServer.make({ path }),
      });
      const pending = yield* TestClock.withLive(
        Effect.forkScoped(
          call({ _tag: "Status", cwd: "/tmp" }, { dataDir }).pipe(
            Effect.provide(executable),
            Effect.provide(client),
          ),
        ),
      );
      yield* Deferred.await(accepted);
      yield* TestClock.adjust(2100);
      yield* Fiber.join(running);
      assert.deepStrictEqual(
        yield* TestClock.withLive(Fiber.join(pending).pipe(Effect.timeout("5 seconds"))),
        { _tag: "Ok" },
      );
      assert.deepStrictEqual(requests, ["Ping", "Ping", "Status"]);
    }).pipe(Effect.provide(platform)),
  );

  it.effect("stays while busy and starts a fresh idle period when work ends", () =>
    Effect.gen(function* () {
      const observation = yield* observeClosures();
      yield* Effect.gen(function* () {
        const dataDir = yield* temp();
        const busy = yield* Ref.make(true);
        const running = yield* start(options(dataDir, { busy: Ref.get(busy), idleLimitMs: 1000 }));
        yield* observation.closed;
        yield* TestClock.adjust(5000);
        assert.strictEqual((yield* ping(dataDir))._tag, "Pong");
        yield* observation.closed;
        yield* Ref.set(busy, false);
        yield* TestClock.adjust(2000);
        yield* Fiber.join(running);
      }).pipe(
        Effect.provide(observation.layer),
        Effect.provideService(References.MinimumLogLevel, "Debug"),
      );
    }).pipe(Effect.provide(platform)),
  );

  it.effect("stays while a connection is open and idles after it closes", () =>
    Effect.gen(function* () {
      const observation = yield* observeClosures();
      yield* Effect.gen(function* () {
        const dataDir = yield* temp();
        const running = yield* start(options(dataDir, { idleLimitMs: 1000 }));
        yield* observation.closed;
        yield* Effect.scoped(
          Effect.gen(function* () {
            const connection = yield* peer(dataDir);
            yield* connection.writer.write('{"id":9,"body":{"_tag":"Ping"}}\n');
            yield* Queue.take(connection.responses);
            yield* TestClock.adjust(5000);
            assert.strictEqual((yield* ping(dataDir))._tag, "Pong");
            yield* observation.closed;
          }),
        );
        yield* observation.closed;
        yield* TestClock.adjust(2000);
        yield* Fiber.join(running);
      }).pipe(
        Effect.provide(observation.layer),
        Effect.provideService(References.MinimumLogLevel, "Debug"),
      );
    }).pipe(Effect.provide(platform)),
  );

  it.live("connect-only fails instead of spawning", () =>
    Effect.gen(function* () {
      const dataDir = yield* temp();
      const error = yield* Effect.flip(ping(dataDir));
      assert.instanceOf(error, DaemonUnavailable);
      assert.include(error.detail, "Could not connect");
    }).pipe(Effect.provide(platform)),
  );

  it.live("starts a detached daemon on demand and reaches it after the call scope closes", () =>
    Effect.gen(function* () {
      const dataDir = yield* temp();
      const bun = bunExecutable();
      const executable = [
        bun,
        fileURLToPath(new URL("./fixtures/daemon/entry.ts", import.meta.url)),
        dataDir,
      ];
      const result = yield* call({ _tag: "Ping" }, { dataDir }).pipe(
        Effect.provide(host(executable)),
      );
      assert.strictEqual(result._tag, "Pong");
      if (result._tag !== "Pong") return;
      // Wait for the daemon to exit, so its shutdown cleanup finishes before the data directory
      // is removed; otherwise the removal races its socket and lock deletion.
      yield* Effect.addFinalizer(() =>
        shutdown(dataDir).pipe(Effect.andThen(waitForExit(result.pid)), Effect.orDie),
      );
      assert.deepStrictEqual(yield* ping(dataDir), result);
      assert.strictEqual((yield* call({ _tag: "Status", cwd: "/tmp" }, { dataDir }))._tag, "Ok");
    }).pipe(Effect.provide(platform)),
  );

  it.live("reports a startup deadline when the executable exits without listening", () =>
    Effect.gen(function* () {
      const dataDir = yield* temp();
      const error = yield* Effect.flip(
        call({ _tag: "Ping" }, { dataDir, startupTimeoutMs: 150 }).pipe(
          Effect.provide(host([process.execPath, "-e", "process.exit(0)"])),
        ),
      );
      assert.instanceOf(error, DaemonUnavailable);
      assert.include(error.detail, "within 150 ms");
    }).pipe(Effect.provide(platform)),
  );

  it.effect("bounds a pending connection acquisition within the startup deadline", () =>
    Effect.gen(function* () {
      const dataDir = yield* temp();
      yield* NodeSocketServer.make({ path: yield* claimFixtureEndpoint(dataDir) });
      const entered = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const delayed = DaemonSockets.layer({
        connect: (path) =>
          NodeSocket.makeNet({ path }).pipe(
            Effect.map((socket) =>
              Socket.make({
                writer: socket.writer,
                reader: socket.reader.pipe(
                  Effect.tap(() =>
                    Deferred.succeed(entered, undefined).pipe(
                      Effect.andThen(Deferred.await(release)),
                    ),
                  ),
                ),
              }),
            ),
          ),
        listen: (path) => NodeSocketServer.make({ path }),
      });
      const pending = yield* Effect.forkChild(
        Effect.flip(
          call(
            { _tag: "Ping" },
            {
              dataDir,
              connectOnly: true,
              startupTimeoutMs: 100,
            },
          ),
        ).pipe(Effect.provide(delayed), Effect.timeout(500)),
      );
      yield* Deferred.await(entered);
      yield* TestClock.adjust(500);
      const error = yield* Fiber.join(pending);
      assert.instanceOf(error, DaemonUnavailable);
      assert.include(error.detail, "100 ms");
    }).pipe(Effect.provide(platform)),
  );
});

it("compares daemon and provider settings exactly", () => {
  const pong = { _tag: "Pong" as const, pid: 17, version: "test", build: "test" };
  for (const key of ["agyBin", "codexBin", "codexHome"] as const) {
    const outdatedFor = (setting: string) =>
      outdated({ ...pong, [key]: "/tools/Codex" }, "test", { dataDir: "", [key]: setting }, posix);
    assert.isFalse(outdatedFor("/tools/Codex"));
    assert.isTrue(outdatedFor("/tools/codex"));
    assert.isTrue(outdatedFor("/tools/other"));
  }
});
