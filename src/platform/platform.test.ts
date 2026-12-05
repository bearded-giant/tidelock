import { assert, describe, it } from "@effect/vitest";
import { Effect, FileSystem, Layer, Path, PlatformError } from "effect";
import { CurrentPlatform, renameReplacing } from "./index";
import { posix } from "./posix";

// A filesystem whose only files are `files`; every other stat is NotFound.
const filesystemWith = (files: ReadonlyArray<string>) =>
  Layer.mergeAll(
    FileSystem.layerNoop({
      exists: (file) => Effect.succeed(files.includes(file)),
      stat: (file) =>
        files.includes(file)
          ? Effect.succeed({ type: "File", mode: 0o755 } as FileSystem.File.Info)
          : Effect.fail(
              PlatformError.systemError({
                _tag: "NotFound",
                module: "FileSystem",
                method: "stat",
                pathOrDescriptor: file,
              }),
            ),
    }),
    Path.layer,
  );

describe("daemon endpoint", () => {
  it.effect("uses the same socket path for reads and claims", () =>
    Effect.gen(function* () {
      const platform = yield* CurrentPlatform;
      assert.strictEqual(
        yield* platform.daemonEndpoint("/home/me/.foreman"),
        "/home/me/.foreman/foreman.sock",
      );
      assert.strictEqual(
        yield* platform.claimDaemonEndpoint("/home/me/.foreman/"),
        "/home/me/.foreman/foreman.sock",
      );
    }).pipe(Effect.provide(filesystemWith([]))),
  );
});

describe("environment", () => {
  it("reads variables exactly", () => {
    const env = { Path: "/opt/bin", HOME: "/home/me" };
    assert.strictEqual(posix.envValue(env, "PATH"), undefined);
    assert.strictEqual(posix.envValue(env, "HOME"), "/home/me");
  });

  it("reads the home directory from HOME", () => {
    assert.deepStrictEqual(posix.homeVariables, ["HOME"]);
  });
});

describe("findExecutable", () => {
  it.effect("treats an empty PATH entry as the current directory, like the shell", () =>
    Effect.gen(function* () {
      const local = `${process.cwd()}/foreman`;
      assert.strictEqual(yield* posix.findExecutable("foreman", { PATH: ":/opt/bin" }), local);
    }).pipe(Effect.provide(filesystemWith([`${process.cwd()}/foreman`]))),
  );

  it.effect(
    "tells whether a command exists, runnable or not, without searching empty entries",
    () =>
      Effect.gen(function* () {
        assert.isTrue(yield* posix.commandExists("agy", ":/opt/bin"));
        assert.isFalse(yield* posix.commandExists("agy", ":/usr/bin"));
      }).pipe(Effect.provide(filesystemWith(["/opt/bin/agy"]))),
  );
});

describe("resolveCommand", () => {
  it.effect("leaves commands for the spawner to resolve", () =>
    Effect.gen(function* () {
      const resolved = yield* posix.resolveCommand("codex", ["app-server"], { PATH: "/bin" });
      assert.deepStrictEqual(resolved, { command: "codex", args: ["app-server"] });
    }).pipe(Effect.provide(filesystemWith([]))),
  );
});

describe("shell and guidance", () => {
  it("runs setup lines with /bin/sh", () => {
    assert.deepStrictEqual(posix.shellCommand("bun install"), {
      command: "/bin/sh",
      args: ["-c", "bun install"],
    });
  });

  it("compares paths exactly", () => {
    assert.notStrictEqual(posix.pathKey("/a/Repo"), posix.pathKey("/a/repo"));
  });
});

describe("renameReplacing", () => {
  it.effect("fails at once when the rename fails", () =>
    Effect.gen(function* () {
      let attempts = 0;
      const layer = FileSystem.layerNoop({
        rename: (from) =>
          Effect.suspend(() => {
            attempts++;
            return Effect.fail(
              PlatformError.systemError({
                _tag: "Busy",
                module: "FileSystem",
                method: "rename",
                pathOrDescriptor: from,
              }),
            );
          }),
      });
      const error = yield* renameReplacing("a.tmp", "a").pipe(Effect.provide(layer), Effect.flip);
      assert.strictEqual(error.reason._tag, "Busy");
      assert.strictEqual(attempts, 1);
    }),
  );
});
