import { execFileSync } from "node:child_process";
import {
  chmod,
  mkdir,
  readdir,
  readFile,
  realpath,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { NodeServices, NodeSocket, NodeSocketServer } from "@effect/platform-node";
import { describe, expect, it } from "@effect/vitest";
import { Deferred, Effect, Fiber, FileSystem, Layer, Schema } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { Socket } from "effect/socket";
import { TestClock } from "effect/testing";
import { AppConfig } from "../src/config";
import { doctor } from "../src/core/doctor";
import { commandResult } from "../src/core/process";
import { DaemonSockets } from "../src/daemon/sockets";
import { RunName, RunRecord } from "../src/schemas/daemon";
import { DoctorResult } from "../src/schemas/doctor";
import { Host } from "../src/services/host";
import { acpEnvironment } from "./helpers/agy";
import { runCli, tempDir } from "./helpers/cli";
import {
  bunExecutable,
  claimFixtureEndpoint,
  testTempRoot,
  tidelockAlias,
} from "./helpers/platform";

const platform = Layer.mergeAll(
  NodeServices.layer,
  DaemonSockets.layer({
    connect: (path) => NodeSocket.makeNet({ path }),
    listen: (path) => NodeSocketServer.make({ path }),
  }),
  Host.layer({
    name: "tidelock",
    version: "test",
    build: "test",
    platform: "node",
    compiled: false,
    executable: [process.execPath],
    pid: process.pid,
  }),
);

const settings = (home: string, agyBin: string) =>
  AppConfig.layer({
    HOME: home,
    TIDELOCK_HOME: home,
    AGY_BIN: agyBin,
  }).pipe(Layer.provideMerge(platform));

const temp = Effect.fnUntraced(function* () {
  return yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({
    directory: testTempRoot(),
    prefix: "fm-doc-",
  });
});

const entered = Effect.fnUntraced(function* (marker: string) {
  const fs = yield* FileSystem.FileSystem;
  while (!(yield* fs.exists(marker))) yield* Effect.yieldNow;
});

it.live("doctor lists clean and dirty managed orphan worktrees but excludes registered runs", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.realPath(yield* temp());
    const repo = join(root, "repo");
    yield* fs.makeDirectory(repo);
    const git = (args: string[]) =>
      commandResult(ChildProcess.make("git", args, { cwd: repo })).pipe(
        Effect.tap(({ code }) => Effect.sync(() => expect(code).toBe(0))),
      );
    yield* git(["init", "-q"]);
    yield* git([
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "--allow-empty",
      "-qm",
      "initial",
    ]);
    for (const name of ["clean", "dirty", "registered"])
      yield* git([
        "worktree",
        "add",
        "-qb",
        `tidelock/${name}`,
        join(repo, `.claude/worktrees/${name}`),
      ]);
    yield* fs.writeFileString(join(repo, ".claude/worktrees/dirty/result.txt"), "work");
    yield* fs.makeDirectory(join(root, "runs/registered"), { recursive: true });
    const record: unknown = JSON.parse(
      yield* fs.readFileString(fileURLToPath(new URL("./fixtures/runs/run.json", import.meta.url))),
    );
    const stored = Schema.decodeUnknownSync(RunRecord)(record);
    yield* fs.writeFileString(
      join(root, "runs/registered/run.json"),
      Schema.encodeSync(Schema.fromJsonString(RunRecord))({
        ...stored,
        name: Schema.decodeUnknownSync(RunName)("registered"),
        worktree: join(repo, ".claude/worktrees/registered"),
        group: repo,
      }),
    );
    const result = yield* doctor(repo).pipe(Effect.provide(settings(root, join(root, "missing"))));
    expect(result).toMatchObject({
      orphans: [
        { path: join(repo, ".claude/worktrees/clean"), branch: "tidelock/clean", holdsWork: false },
        { path: join(repo, ".claude/worktrees/dirty"), branch: "tidelock/dirty", holdsWork: true },
      ],
    });
  }).pipe(Effect.provide(platform)),
);

describe("bounded doctor diagnostics", () => {
  it.live("queries the daemon through a single socket connection", () =>
    Effect.gen(function* () {
      const home = yield* temp();
      let connections = 0;
      const server = yield* NodeSocketServer.make({ path: yield* claimFixtureEndpoint(home) });
      yield* Effect.forkScoped(
        server.run((socket) =>
          Effect.scoped(
            Effect.gen(function* () {
              connections++;
              const reader = yield* socket.reader;
              yield* reader.pull;
              yield* (yield* socket.writer).write(
                `${JSON.stringify({ id: 1, result: { _tag: "Pong", version: "test", pid: 123 } })}\n`,
              );
              yield* Effect.never;
            }),
          ).pipe(Effect.catchTag("SocketError", () => Effect.void)),
        ),
      );
      const result = yield* doctor(home).pipe(
        Effect.provide(settings(home, join(home, "missing"))),
      );
      expect(result.daemon).toMatchObject({ state: "running", pid: 123 });
      expect(connections).toBe(1);
    }).pipe(Effect.provide(platform)),
  );
  it.live.each(["same", "different", "legacy", "absent"] as const)(
    "reports a %s daemon build through text and JSON without replacing it",
    (mode) =>
      Effect.gen(function* () {
        const home = yield* temp();
        const fs = yield* FileSystem.FileSystem;
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        let pid: number | undefined;
        if (mode !== "absent") {
          const bun = bunExecutable();
          const child = yield* spawner.spawn(
            ChildProcess.make(
              bun,
              [
                fileURLToPath(new URL("./fixtures/daemon/entry.ts", import.meta.url)),
                home,
                mode === "same" ? "test" : "old",
                mode === "legacy" ? "legacy" : "same",
              ],
              { stdout: "ignore", stderr: "inherit", forceKillAfter: "2 seconds" },
            ),
          );
          pid = Number(child.pid);
          yield* entered(join(home, "ready")).pipe(Effect.timeout("3 seconds"));
        }
        for (const json of [false, true]) {
          const result = yield* Effect.promise(() =>
            runCli(["doctor", ...(json ? ["--json"] : [])], {
              home,
              env: { TIDELOCK_HOME: home, LOG_LEVEL: "none" },
            }),
          );
          expect(result).toMatchObject({ status: 0, stderr: "" });
          const build = { legacy: null, same: "test", different: "old", absent: null }[mode];
          const buildMatches = mode === "legacy" ? null : mode === "same";
          if (json) {
            const decoded = Schema.decodeUnknownSync(Schema.fromJsonString(DoctorResult))(
              result.stdout,
            );
            expect(decoded.daemon).toEqual(
              mode === "absent"
                ? { state: "not running" }
                : {
                    state: "running",
                    version: mode === "legacy" ? "legacy" : "fixture",
                    pid,
                    build,
                    buildMatches,
                  },
            );
          } else if (mode === "absent")
            // Not running is normal before the first run command; say so, so it doesn't read as a fault.
            expect(result.stdout).toContain(
              "Daemon: not running (normal before first use: the first run command, such as `tidelock status`, starts it)",
            );
          else {
            expect(result.stdout).toContain(`(pid ${pid})`);
            expect(result.stdout).toContain(`Daemon build: ${build ?? "unknown"}`);
            expect(result.stdout).toContain(
              `Daemon build matches this CLI: ${buildMatches ?? "unknown"}`,
            );
          }
        }
        if (mode === "absent")
          for (const file of ["tidelock.sock", "daemon.lock", "daemon.guard.sqlite"])
            expect(yield* fs.exists(join(home, file))).toBe(false);
      }).pipe(Effect.provide(platform)),
  );
  it.each(["same", "different", "absent"] as const)(
    "reports whether tidelock on PATH is this executable: %s",
    async (target) => {
      const home = await tempDir();
      const executable = target === "same" ? tidelockAlias(home) : process.execPath;
      if (target === "different") {
        const other = join(home, "tidelock");
        await writeFile(other, `#!${process.execPath}\nprocess.exit(0);\n`, { mode: 0o755 });
      }
      for (const json of [false, true]) {
        const result = await runCli(["doctor", ...(json ? ["--json"] : [])], {
          home,
          executable: [executable],
          env: { PATH: home, LOG_LEVEL: "none" },
        });
        expect(result.status).toBe(0);
        expect(result.stderr).toBe("");
        if (json)
          expect(JSON.parse(result.stdout)).toMatchObject({ tidelockOnPath: target === "same" });
        else
          expect(result.stdout).toContain(`tidelock on PATH is this binary: ${target === "same"}`);
      }
    },
  );
  it.effect("reports an unavailable daemon when its socket accepts Ping but never replies", () =>
    Effect.gen(function* () {
      const home = yield* temp();
      const received = yield* Deferred.make<void>();
      const server = yield* NodeSocketServer.make({ path: yield* claimFixtureEndpoint(home) });
      yield* Effect.forkScoped(
        server.run((socket) =>
          Effect.scoped(
            Effect.gen(function* () {
              const reader = yield* socket.reader;
              yield* reader.pull;
              yield* Deferred.succeed(received, undefined);
              yield* Effect.never;
            }),
          ),
        ),
      );
      const pending = yield* Effect.forkScoped(
        doctor(home).pipe(Effect.provide(settings(home, join(home, "missing-agy")))),
      );
      yield* Deferred.await(received);
      yield* TestClock.adjust("6 seconds");
      const result = yield* TestClock.withLive(
        Fiber.join(pending).pipe(Effect.timeout("2 seconds")),
      );
      expect(result.daemon).toEqual({
        state: "unavailable",
        detail: "Daemon Ping timed out after 5 seconds.",
      });
    }).pipe(Effect.provide(platform)),
  );
});

it("reports a writable home owned by another user", async () => {
  const root = await tempDir();
  const home = join(root, "state");
  await symlink("/tmp", home);
  expect((await stat(home)).uid).not.toBe(process.getuid?.());
  const result = await runCli(["doctor", "--json"], {
    home: root,
    env: { TIDELOCK_HOME: home, LOG_LEVEL: "none" },
  });
  expect(result.status).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({
    homePermissions: {
      state: "unsafe",
      detail: expect.stringContaining("owned by another user"),
    },
  });
});

it.live("reports an unreadable daemon socket as unavailable", () =>
  Effect.gen(function* () {
    const home = yield* temp();
    const fs = yield* FileSystem.FileSystem;
    yield* NodeSocketServer.make({ path: yield* claimFixtureEndpoint(home) });
    yield* fs.chmod(join(home, "tidelock.sock"), 0);
    yield* Effect.addFinalizer(() =>
      fs.chmod(join(home, "tidelock.sock"), 0o600).pipe(Effect.orDie),
    );
    const result = yield* doctor(home).pipe(Effect.provide(settings(home, join(home, "missing"))));
    expect(result.daemon).toEqual({
      state: "unavailable",
      detail: `Cannot connect to daemon socket ${home}/tidelock.sock. Check the socket and directory permissions, then retry.`,
    });
  }).pipe(Effect.provide(platform)),
);

it.each(["private", "public", "unwritable", "file", "missing", "blocked-parent"])(
  "inspects a %s home without changing it",
  async (mode) => {
    const root = await tempDir();
    const home = join(root, "state");
    if (mode === "file") await writeFile(home, "occupied");
    else if (mode !== "missing" && mode !== "blocked-parent") {
      await mkdir(home, { mode: mode === "public" ? 0o755 : 0o700 });
      if (mode === "unwritable") await chmod(home, 0o500);
    }
    if (mode === "blocked-parent") await chmod(root, 0o500);
    try {
      for (const json of [false, true]) {
        const result = await runCli(["doctor", ...(json ? ["--json"] : [])], {
          home: root,
          env: { TIDELOCK_HOME: home, LOG_LEVEL: "none" },
        });
        expect(result).toMatchObject({ status: 0, stderr: "" });
        const state = {
          private: "ok",
          public: "unsafe",
          unwritable: "unusable",
          file: "unusable",
          missing: "missing",
          "blocked-parent": "unusable",
        }[mode];
        if (json) {
          const decoded = Schema.decodeUnknownSync(Schema.fromJsonString(DoctorResult))(
            result.stdout,
          );
          expect(decoded).toMatchObject({
            homePermissions: { state, path: home },
            daemon: {
              state: mode === "file" ? "unavailable" : "not running",
            },
          });
          if (mode === "public") {
            expect(result.stdout).toContain("chmod 700");
            expect(result.stdout).not.toContain("success(");
          }
          if (state === "missing")
            expect(decoded.homePermissions.detail).toBe(
              `Normal before first use: the daemon creates it on the first run command, such as \`tidelock status\`. Its parent ${root} is writable.`,
            );
        } else if (state === "missing")
          expect(result.stdout).toContain(
            `Home permissions: not created yet (Normal before first use: the daemon creates it on the first run command, such as \`tidelock status\`. Its parent ${root} is writable.)`,
          );
        else expect(result.stdout).toContain(`Home permissions: ${state}`);
      }
      if (mode === "private" || mode === "public" || mode === "unwritable")
        expect((await stat(home)).mode & 0o777).toBe(
          { private: 0o700, public: 0o755, unwritable: 0o500 }[mode],
        );
      if (mode === "missing" || mode === "blocked-parent")
        await expect(stat(home)).rejects.toMatchObject({ code: "ENOENT" });
      else if (mode === "file") expect(await readFile(home, "utf8")).toBe("occupied");
      else expect(await readdir(home)).toEqual([]);
    } finally {
      await chmod(root, 0o700);
      if (mode === "unwritable") await chmod(home, 0o700);
    }
  },
);

it.live("reports a malformed daemon reply as unavailable in text and JSON", () =>
  Effect.gen(function* () {
    const home = yield* temp();
    const server = yield* NodeSocketServer.make({ path: yield* claimFixtureEndpoint(home) });
    yield* Effect.forkScoped(
      server.run((socket) =>
        Effect.scoped(
          Effect.gen(function* () {
            const reader = yield* socket.reader;
            yield* reader.pull;
            const writer = yield* socket.writer;
            yield* writer.write("not json\n");
            yield* Effect.never;
          }),
        ),
      ),
    );
    for (const json of [false, true]) {
      const result = yield* Effect.promise(() =>
        runCli(["doctor", ...(json ? ["--json"] : [])], {
          home,
          env: { TIDELOCK_HOME: home, LOG_LEVEL: "none" },
        }),
      );
      expect(result.status).toBe(0);
      if (json)
        expect(JSON.parse(result.stdout)).toMatchObject({
          daemon: { state: "unavailable", detail: expect.stringContaining("decode daemon reply") },
        });
      else expect(result.stdout).toContain("Daemon: unavailable (Could not decode daemon reply");
    }
  }).pipe(Effect.provide(platform)),
);

it.live("reports an invalid daemon handshake and that the command was not sent", () =>
  Effect.gen(function* () {
    const home = yield* temp();
    const server = yield* NodeSocketServer.make({ path: yield* claimFixtureEndpoint(home) });
    yield* Effect.forkScoped(
      server.run((socket) =>
        Effect.scoped(
          Effect.gen(function* () {
            const reader = yield* socket.reader;
            yield* reader.pull;
            yield* (yield* socket.writer).write("not json\n");
            yield* Effect.never;
          }),
        ),
      ),
    );
    const result = yield* Effect.promise(() =>
      runCli(["status", "unit", "--json"], {
        home,
        env: { TIDELOCK_HOME: home, LOG_LEVEL: "none" },
      }),
    );
    expect(result.status).toBe(4);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("Ping");
    expect(result.stderr).toContain("not sent");
    expect(result.stderr).toContain("tidelock doctor");
  }).pipe(Effect.provide(platform)),
);

it.live("reports an unexpected valid daemon handshake without sending the command", () =>
  Effect.gen(function* () {
    const home = yield* temp();
    const server = yield* NodeSocketServer.make({ path: yield* claimFixtureEndpoint(home) });
    yield* Effect.forkScoped(
      server.run((socket) =>
        Effect.scoped(
          Effect.gen(function* () {
            yield* (yield* socket.reader).pull;
            yield* (yield* socket.writer).write(
              `${JSON.stringify({ id: 1, result: { _tag: "Ok" } })}\n`,
            );
            yield* Effect.never;
          }),
        ),
      ),
    );
    const result = yield* Effect.promise(() =>
      runCli(["status", "unit", "--json"], {
        home,
        env: { TIDELOCK_HOME: home, LOG_LEVEL: "none" },
      }),
    );
    expect(result.status).toBe(4);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("Ping");
    expect(result.stderr).toContain("Ok");
    expect(result.stderr).toContain("not sent");
    expect(result.stderr).toContain("tidelock doctor");
  }).pipe(Effect.provide(platform)),
);

it.live("reports an unrecognized daemon error without exposing its detail", () =>
  Effect.gen(function* () {
    const home = yield* temp();
    const server = yield* NodeSocketServer.make({ path: yield* claimFixtureEndpoint(home) });
    yield* Effect.forkScoped(
      server.run((socket) =>
        Effect.scoped(
          Effect.gen(function* () {
            yield* (yield* socket.reader).pull;
            yield* (yield* socket.writer).write(
              `${JSON.stringify({ id: 1, error: { tag: "FutureError", detail: "private response" } })}\n`,
            );
            yield* Effect.never;
          }),
        ),
      ),
    );
    const result = yield* Effect.promise(() =>
      runCli(["status", "unit", "--json"], {
        home,
        env: { TIDELOCK_HOME: home, LOG_LEVEL: "none" },
      }),
    );
    expect(result.status).toBe(4);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("Ping");
    expect(result.stderr).toContain("not sent");
    expect(result.stderr).toContain("tidelock doctor");
    expect(result.stderr).not.toContain("private response");
  }).pipe(Effect.provide(platform)),
);

it.live.each<"timeout" | "unreadable">(["timeout", "unreadable"])(
  "names the home and remedy after %s shutdown cleanup",
  (mode) =>
    Effect.gen(function* () {
      const home = yield* temp();
      const server = yield* NodeSocketServer.make({ path: yield* claimFixtureEndpoint(home) });
      const fs = yield* FileSystem.FileSystem;
      yield* Effect.forkScoped(
        server.run((socket) =>
          Effect.scoped(
            Effect.gen(function* () {
              yield* (yield* socket.reader).pull;
              if (mode === "unreadable")
                yield* fs.symlink(join(home, "daemon.lock"), join(home, "daemon.lock"));
              yield* (yield* socket.writer).write(
                `${JSON.stringify({ id: 1, result: { _tag: "Ok" } })}\n`,
              );
              yield* Effect.never;
            }),
          ),
        ),
      );
      const result = yield* Effect.promise(() =>
        runCli(["daemon", "stop", "--json"], {
          home,
          env: { TIDELOCK_HOME: home, LOG_LEVEL: "none" },
        }),
      );
      expect(result.status).toBe(4);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain(JSON.stringify(home).slice(1, -1));
      expect(result.stderr).toContain("tidelock doctor");
      expect(result.stderr).toContain(mode === "timeout" ? "10 seconds" : "daemon.lock");
    }).pipe(Effect.provide(platform)),
);

it.live("reports an unexpected valid shutdown reply and its uncertain state", () =>
  Effect.gen(function* () {
    const home = yield* temp();
    const server = yield* NodeSocketServer.make({ path: yield* claimFixtureEndpoint(home) });
    yield* Effect.forkScoped(
      server.run((socket) =>
        Effect.scoped(
          Effect.gen(function* () {
            yield* (yield* socket.reader).pull;
            yield* (yield* socket.writer).write(
              `${JSON.stringify({ id: 1, result: { _tag: "Pong", version: "test", pid: 1 } })}\n`,
            );
            yield* Effect.never;
          }),
        ),
      ),
    );
    const result = yield* Effect.promise(() =>
      runCli(["daemon", "stop", "--json"], {
        home,
        env: { TIDELOCK_HOME: home, LOG_LEVEL: "none" },
      }),
    );
    expect(result.status).toBe(4);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("Shutdown");
    expect(result.stderr).toContain("Pong");
    expect(result.stderr).toContain("may have been accepted");
    expect(result.stderr).toContain("tidelock doctor");
  }).pipe(Effect.provide(platform)),
);

it.live("identifies a daemon socket permission failure in commands and doctor", () =>
  Effect.gen(function* () {
    const home = yield* temp();
    const socket = join(home, "tidelock.sock");
    yield* NodeSocketServer.make({ path: socket });
    const fs = yield* FileSystem.FileSystem;
    yield* fs.chmod(socket, 0);
    yield* Effect.addFinalizer(() => fs.chmod(socket, 0o700).pipe(Effect.orDie));
    const failed = yield* Effect.promise(() =>
      runCli(["status", "unit", "--json"], {
        home,
        env: { TIDELOCK_HOME: home, LOG_LEVEL: "none" },
      }),
    );
    expect(failed.status).toBe(6);
    expect(failed.stdout).toBe("");
    expect(failed.stderr).toContain(socket);
    expect(failed.stderr).toContain("permissions");
    const checked = yield* Effect.promise(() =>
      runCli(["doctor", "--json"], { home, env: { TIDELOCK_HOME: home, LOG_LEVEL: "none" } }),
    );
    expect(checked.status).toBe(0);
    expect(checked.stderr).toBe("");
    expect(checked.stdout).toContain(socket);
    expect(checked.stdout).toContain("permissions");
  }).pipe(Effect.provide(platform)),
);

it.live("explains an uncertain request after the daemon connection closes", () =>
  Effect.gen(function* () {
    const home = yield* temp();
    const server = yield* NodeSocketServer.make({ path: yield* claimFixtureEndpoint(home) });
    yield* Effect.forkScoped(
      server.run((socket) =>
        Effect.scoped(
          Effect.gen(function* () {
            const reader = yield* socket.reader;
            const writer = yield* socket.writer;
            yield* reader.pull;
            yield* writer.write(
              `${JSON.stringify({ id: 1, result: { _tag: "Pong", version: "test", pid: 1, build: "test" } })}\n`,
            );
            yield* reader.pull;
            yield* writer.write(new Socket.CloseEvent());
          }),
        ),
      ),
    );
    const result = yield* Effect.promise(() =>
      runCli(["status", "unit", "--json"], {
        home,
        env: { TIDELOCK_HOME: home, LOG_LEVEL: "none" },
      }),
    );
    expect(result.status).toBe(4);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("unit");
    expect(result.stderr).toContain("may have been accepted");
    expect(result.stderr).toContain("tidelock doctor");
  }).pipe(Effect.provide(platform)),
);

it.each(["accepted", "refused", "inaccessible", "not applicable", "unknown"] as const)(
  "reports agy hook trust for %s hooks through doctor text and JSON",
  async (mode) => {
    const trust = mode === "inaccessible" ? "refused" : mode;
    const root = await realpath(await tempDir());
    const scenario = join(root, "scenario.json");
    await writeFile(scenario, '{"rules":[]}');
    const repo = join(root, "repo");
    const linked = mode === "accepted" || mode === "refused" || mode === "inaccessible";
    const cwd = linked ? join(repo, "work/unit") : repo;
    const hooks = join(cwd, ".agents/hooks.json");
    await mkdir(repo);
    if (mode !== "not applicable") execFileSync("git", ["init", "-q", repo]);
    if (linked) {
      if (mode !== "inaccessible") {
        await mkdir(join(repo, ".agents"));
        await writeFile(
          join(repo, ".agents/hooks.json"),
          JSON.stringify({
            guard: {
              PreToolUse:
                mode === "accepted"
                  ? [{ matcher: "run_command", hooks: [{ command: "true" }] }]
                  : 1,
            },
          }),
        );
        execFileSync("git", ["-C", repo, "add", ".agents/hooks.json"]);
      }
      execFileSync("git", [
        "-C",
        repo,
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.invalid",
        "commit",
        "--allow-empty",
        "-qm",
        "hooks",
      ]);
      execFileSync("git", ["-C", repo, "worktree", "add", "-qb", "unit", cwd]);
    }
    if (mode === "inaccessible") {
      await mkdir(join(cwd, ".agents"));
      await chmod(join(cwd, ".agents"), 0);
    }
    if (mode === "unknown") await writeFile(join(repo, ".git/config"), "[invalid");
    const finding = {
      accepted: null,
      "not applicable": null,
      refused: `agy can't load ${hooks}: it doesn't match agy's hooks schema`,
      inaccessible: `Cannot inspect agy hooks at ${hooks} (`,
      unknown: "git worktree list --porcelain -z exited",
    }[mode];
    const remedy = {
      accepted: null,
      "not applicable": null,
      refused: "Fix the file, then run tidelock doctor.",
      inaccessible: "Fix the permissions, then run tidelock doctor.",
      unknown: "check Git and repository permissions",
    }[mode];
    const previous = process.cwd();
    try {
      process.chdir(cwd);
      for (const json of [false, true]) {
        const result = await runCli(["doctor", ...(json ? ["--json"] : [])], {
          home: root,
          env: {
            ...acpEnvironment(root, scenario),
            TIDELOCK_HOME: join(root, "home"),
            PATH: "/usr/bin:/bin",
            LOG_LEVEL: "none",
          },
        });
        expect(result).toMatchObject({ status: 0, stderr: "" });
        if (json) {
          const decoded = Schema.decodeUnknownSync(Schema.fromJsonString(DoctorResult))(
            result.stdout,
          );
          expect(decoded.agy).toMatchObject({ installed: true, hookTrust: trust });
          expect(decoded.agy.findings).toEqual(
            finding === null ? [] : [expect.stringContaining(finding)],
          );
          if (remedy !== null) expect(decoded.agy.findings[0]).toContain(remedy);
        } else {
          expect(result.stdout).toContain(`\n  Repo hooks: ${trust}\n`);
          if (finding !== null) expect(result.stdout).toContain(`\n  ${finding}`);
          if (remedy !== null) expect(result.stdout).toContain(remedy);
        }
      }
    } finally {
      process.chdir(previous);
      if (mode === "inaccessible") await chmod(join(cwd, ".agents"), 0o700);
    }
  },
);
