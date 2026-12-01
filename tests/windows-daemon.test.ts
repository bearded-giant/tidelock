import { join } from "node:path";
import { NodeServices, NodeSocket, NodeSocketServer } from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import { Deferred, Effect, FileSystem, Layer, Schema } from "effect";
import { vi } from "vitest";
import {
  activeRequest,
  call,
  outdated,
  passiveDetail,
  passiveOverview,
  probe,
  shutdown,
} from "../src/daemon/client";
import { takeLock } from "../src/daemon/lock";
import { daemon } from "../src/daemon/server";
import { DaemonSockets } from "../src/daemon/sockets";
import { CurrentPlatform, platformFor } from "../src/platform";
import { RunName } from "../src/schemas/daemon";
import { Host } from "../src/services/host";
import { testTempRoot } from "./helpers/platform";

const windows = platformFor("win32");
const posix = platformFor("darwin");
const token = "0123456789abcdef0123456789abcdef";
const pipe = `\\\\.\\pipe\\foreman-${token}`;

const host = (executable: ReadonlyArray<string> = []) =>
  Host.layer({
    name: "test",
    version: "test",
    build: "test",
    platform: "test",
    compiled: false,
    pid: process.pid,
    executable,
  });

// Project Windows token filenames onto the real fixture filesystem on every host.
const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const home = yield* fs.makeTempDirectoryScoped({ directory: testTempRoot(), prefix: "fm-pipe-" });
  const native = (file: string) =>
    process.platform === "win32" ? file : file.replaceAll("\\", "/");
  const fileSystem: FileSystem.FileSystem = {
    ...fs,
    readFileString: (file, encoding) => fs.readFileString(native(file), encoding),
    writeFileString: (file, data, options) => fs.writeFileString(native(file), data, options),
    rename: (from, to) => fs.rename(native(from), native(to)),
    remove: (file, options) => fs.remove(native(file), options),
  };
  const bound = yield* Deferred.make<void>();
  const listener = process.platform === "win32" ? pipe : join(home, "test.sock");
  const address = (candidate: string) => {
    expect(candidate).toBe(pipe);
    return listener;
  };
  const sockets = DaemonSockets.layer({
    connect: (path) => NodeSocket.makeNet({ path: address(path) }),
    listen: (path) =>
      NodeSocketServer.make({ path: address(path) }).pipe(
        Effect.tap(() => Deferred.succeed(bound, undefined)),
      ),
  });
  return { fs, fileSystem, sockets, home, bound };
});

const run = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.provideService(CurrentPlatform, windows), Effect.provide(NodeServices.layer));

it.effect(
  "reads missing, non-directory and invalid Windows endpoints without creating anything",
  () =>
    run(
      Effect.gen(function* () {
        const f = yield* fixture;
        const platform = yield* CurrentPlatform;
        const home = join(f.home, "blocked");
        const file = join(f.home, "daemon.pipe");
        const read = (dir: string) =>
          platform
            .daemonEndpoint(dir)
            .pipe(Effect.provideService(FileSystem.FileSystem, f.fileSystem));
        expect(yield* read(f.home)).toBeNull();
        expect(yield* read(home)).toBeNull();
        expect(yield* f.fs.readDirectory(f.home)).toEqual([]);
        yield* f.fs.writeFileString(home, "not a directory");
        expect(yield* read(home)).toBeNull();
        yield* f.fs.writeFileString(file, "not a token");
        expect(yield* read(f.home)).toBeNull();
        expect(yield* f.fs.readFileString(file)).toBe("not a token");
        yield* f.fs.writeFileString(file, token);
        expect(yield* read(f.home)).toBe(pipe);
      }),
    ),
);

it.effect("does not claim the pipe before the daemon owns the lock", () =>
  run(
    Effect.gen(function* () {
      const f = yield* fixture;
      const file = join(f.home, "daemon.pipe");
      const options = {
        dataDir: f.home,
        version: "test",
        busy: Effect.succeed(false),
        handler: () => Effect.succeed({ _tag: "Ok" as const }),
      };
      yield* f.fs.writeFileString(file, "not a token");
      yield* Effect.scoped(
        Effect.gen(function* () {
          expect(yield* takeLock(f.home)).toBe(true);
          yield* daemon(options).pipe(
            Effect.provide(Layer.mergeAll(host(), f.sockets)),
            Effect.provideService(FileSystem.FileSystem, f.fileSystem),
          );
          expect(yield* f.fs.readFileString(file)).toBe("not a token");
          expect(yield* f.fs.exists(join(f.home, "daemon.lock"))).toBe(false);
        }),
      );
      const platform = yield* CurrentPlatform;
      const claim = platform
        .claimDaemonEndpoint(f.home)
        .pipe(Effect.provideService(FileSystem.FileSystem, f.fileSystem));
      const claimed = yield* claim;
      expect(claimed).toMatch(/^\\\\\.\\pipe\\foreman-[0-9a-f]{32}$/);
      expect(yield* claim).toBe(claimed);
      expect((yield* f.fs.readDirectory(f.home)).sort()).toEqual([
        "daemon.guard.sqlite",
        "daemon.pipe",
      ]);
    }),
  ),
);

it.effect("treats an unpublished Windows pipe as absent for passive traffic and shutdown", () =>
  run(
    Effect.gen(function* () {
      const f = yield* fixture;
      const home = join(f.home, "no-home");
      const ping = { _tag: "Ping" as const };
      const body = Schema.decodeUnknownSync(RunName)("unit");
      yield* Effect.gen(function* () {
        expect(yield* probe(home)).toBeNull();
        expect(yield* shutdown(home)).toBe(false);
        const errors = yield* Effect.all([
          passiveOverview(home).pipe(Effect.flip),
          passiveDetail(home, body).pipe(Effect.flip),
          activeRequest(home, ping).pipe(Effect.flip),
          call(ping, { dataDir: home, connectOnly: true }).pipe(Effect.flip),
        ]);
        for (const error of errors)
          expect(error).toMatchObject({
            _tag: "DaemonUnavailable",
            detail: expect.stringContaining("ENOENT"),
          });
      }).pipe(
        Effect.provide(Layer.mergeAll(host(), f.sockets)),
        Effect.provideService(FileSystem.FileSystem, f.fileSystem),
      );
      expect(yield* f.fs.readDirectory(f.home)).toEqual([]);
    }),
  ),
);

it.live("re-reads the Windows endpoint after spawn and passes one spelling per override", () =>
  run(
    Effect.gen(function* () {
      const f = yield* fixture;
      const home = join(f.home, "client");
      const marker = join(f.home, "environment.json");
      yield* f.fs.writeFileString(join(f.home, "daemon.pipe"), token);
      const args = [
        process.execPath,
        "-e",
        `const fs = require("node:fs");
      fs.writeFileSync(${JSON.stringify(marker)}, JSON.stringify(Object.entries(process.env).filter(([key]) => key.toUpperCase() === "CODEX_HOME")));
      fs.writeFileSync(${JSON.stringify(join(home, "daemon.pipe"))}, ${JSON.stringify(token)});`,
      ];
      yield* Effect.acquireRelease(
        Effect.sync(() => vi.stubEnv("Codex_Home", "old-home")),
        () => Effect.sync(() => vi.unstubAllEnvs()),
      );
      yield* Effect.gen(function* () {
        yield* daemon({
          dataDir: f.home,
          version: "test",
          busy: Effect.succeed(false),
          handler: () => Effect.succeed({ _tag: "Ok" as const }),
        }).pipe(Effect.forkScoped);
        yield* Deferred.await(f.bound);
        const fresh = join(f.home, "new-home");
        expect(
          yield* call({ _tag: "Status", cwd: f.home }, { dataDir: home, codexHome: fresh }),
        ).toEqual({ _tag: "Ok" });
        expect(yield* f.fs.readFileString(marker)).toBe(JSON.stringify([["CODEX_HOME", fresh]]));
        expect(yield* f.fs.readFileString(join(home, "daemon.pipe"))).toBe(token);
        expect(yield* shutdown(f.home)).toBe(true);
        expect(yield* probe(f.home)).toBeNull();
        expect(yield* f.fs.readFileString(join(f.home, "daemon.pipe"))).toBe(token);
      }).pipe(
        Effect.provide(Layer.mergeAll(host(args), f.sockets)),
        Effect.provideService(FileSystem.FileSystem, f.fileSystem),
      );
    }),
  ),
);

it.effect.each([windows, posix])("compares daemon and provider settings on $name", (platform) =>
  Effect.gen(function* () {
    const os = yield* CurrentPlatform;
    const pong = { _tag: "Pong" as const, pid: 17, version: "test", build: "test" };
    const test = (key: "agyBin" | "codexBin" | "codexHome") => ({
      same: outdated(
        { ...pong, [key]: "C:/Tools/Codex" },
        "test",
        { dataDir: "", [key]: "c:\\tools\\codex" },
        os,
      ),
      other: outdated(
        { ...pong, [key]: "C:/Tools/Codex" },
        "test",
        { dataDir: "", [key]: "c:\\tools\\other" },
        os,
      ),
    });
    for (const key of ["agyBin", "codexBin", "codexHome"] as const)
      expect(test(key)).toEqual({ same: platform === posix, other: true });
  }).pipe(Effect.provideService(CurrentPlatform, platform)),
);
