import { assert, describe, it } from "@effect/vitest";
import { Effect, Fiber, FileSystem, Layer, Path, PlatformError, Result } from "effect";
import { TestClock } from "effect/testing";
import { CurrentPlatform, platformFor, renameReplacing } from "./index";

const windows = platformFor("win32");
const posix = platformFor("darwin");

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

describe("platformFor", () => {
  it("treats every non-Windows platform as POSIX", () => {
    for (const name of ["darwin", "linux", "freebsd"])
      assert.strictEqual(platformFor(name).name, "posix");
    assert.strictEqual(platformFor("win32").name, "windows");
  });
});

describe("daemon endpoint", () => {
  it.effect("uses the same socket path for POSIX reads and claims", () =>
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
      assert.isTrue(platform.endpointIsFile);
    }).pipe(Effect.provide(filesystemWith([])), Effect.provideService(CurrentPlatform, posix)),
  );
});

describe("environment", () => {
  it("reads Windows variables case-insensitively and POSIX ones exactly", () => {
    const env = { Path: "C:\\bin", HOME: "/home/me" };
    assert.strictEqual(windows.envValue(env, "PATH"), "C:\\bin");
    assert.strictEqual(posix.envValue(env, "PATH"), undefined);
    assert.strictEqual(posix.envValue(env, "HOME"), "/home/me");
  });

  it("reads the key Node passes to a child when the name appears in two cases", () => {
    // Node sorts the keys and keeps the first match, so PATH wins over Path.
    assert.strictEqual(windows.envValue({ Path: "C:\\new", PATH: "C:\\old" }, "PATH"), "C:\\old");
    assert.strictEqual(windows.envValue({ Path: "C:\\new", PATH: undefined }, "path"), "C:\\new");
  });

  it("prefers USERPROFILE for the home directory on Windows", () => {
    assert.deepStrictEqual(windows.homeVariables, ["USERPROFILE", "HOME"]);
    assert.deepStrictEqual(posix.homeVariables, ["HOME"]);
  });
});

describe("findExecutable", () => {
  it.effect("treats an empty POSIX PATH entry as the current directory, like the shell", () =>
    Effect.gen(function* () {
      const local = `${process.cwd()}/foreman`;
      assert.strictEqual(yield* posix.findExecutable("foreman", { PATH: ":/opt/bin" }), local);
    }).pipe(Effect.provide(filesystemWith([`${process.cwd()}/foreman`]))),
  );

  it.effect("accepts quoted Windows PATH entries", () =>
    Effect.gen(function* () {
      assert.strictEqual(
        yield* windows.findExecutable("agy", { Path: 'C:\\bin;"C:\\Program Files\\agy"' }),
        "C:\\Program Files\\agy\\agy.exe",
      );
    }).pipe(Effect.provide(filesystemWith(["C:\\Program Files\\agy\\agy.exe"]))),
  );

  it.effect(
    "tells whether a command exists, runnable or not, without searching empty entries",
    () =>
      Effect.gen(function* () {
        assert.isTrue(yield* posix.commandExists("agy", ":/opt/bin"));
        assert.isFalse(yield* posix.commandExists("agy", ":/usr/bin"));
        assert.isTrue(yield* windows.commandExists("agy", "C:\\x;C:\\agy"));
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            FileSystem.layerNoop({
              exists: (file) => Effect.succeed(["/opt/bin/agy"].includes(file)),
              stat: (file) =>
                file === "C:\\agy\\agy.cmd"
                  ? Effect.succeed({ type: "File", mode: 0 } as FileSystem.File.Info)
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
          ),
        ),
      ),
  );
});

it.effect("detects explicit Windows paths and uses default extensions for blank PATHEXT", () =>
  Effect.gen(function* () {
    const platform = yield* CurrentPlatform;
    const executable = "C:\\tools\\agy.exe";
    const explicit = "C:/tools/agy-without-extension";
    assert.isTrue(yield* platform.commandExists(explicit, "C:\\absent"));
    assert.isFalse(yield* platform.commandExists("C:/tools/absent", "C:\\tools"));
    for (const PathExt of ["", " \t "]) {
      assert.strictEqual(
        yield* platform.findExecutable("agy", { Path: "C:\\tools", PathExt }),
        executable,
      );
    }
  }).pipe(
    Effect.provide(filesystemWith(["C:\\tools\\agy.exe", "C:/tools/agy-without-extension"])),
    Effect.provideService(CurrentPlatform, windows),
  ),
);

describe("resolveCommand", () => {
  it.effect("leaves POSIX commands for the spawner to resolve", () =>
    Effect.gen(function* () {
      const resolved = yield* posix.resolveCommand("codex", ["app-server"], { PATH: "/bin" });
      assert.deepStrictEqual(resolved, { command: "codex", args: ["app-server"], shell: false });
    }).pipe(Effect.provide(filesystemWith([]))),
  );

  it.effect("runs a Windows .cmd shim found on Path through the shell with escaped arguments", () =>
    Effect.gen(function* () {
      const resolved = yield* windows.resolveCommand("codex", ["app-server", "a b", 'say "hi"'], {
        Path: "C:\\tools;C:\\npm",
      });
      assert.deepStrictEqual(resolved, {
        command:
          'C:\\npm\\codex.cmd ^^^"app-server^^^" ^^^"a^^^ b^^^" ^^^"say^^^ \\^^^"hi\\^^^"^^^"',
        args: [],
        shell: true,
      });
    }).pipe(Effect.provide(filesystemWith(["C:\\npm\\codex.cmd"]))),
  );

  it.effect("prefers an .exe earlier in PATHEXT and spawns it directly", () =>
    Effect.gen(function* () {
      const resolved = yield* windows.resolveCommand("codex", ["--version"], {
        PATH: "C:\\npm",
        PATHEXT: ".EXE;.CMD",
      });
      assert.deepStrictEqual(resolved, {
        command: "C:\\npm\\codex.exe",
        args: ["--version"],
        shell: false,
      });
    }).pipe(Effect.provide(filesystemWith(["C:\\npm\\codex.exe", "C:\\npm\\codex.cmd"]))),
  );

  it.effect("wraps an explicit .cmd path, which Windows refuses to spawn directly", () =>
    Effect.gen(function* () {
      const resolved = yield* windows.resolveCommand(
        "C:\\Program Files\\agy\\agy.cmd",
        ["acp"],
        {},
      );
      assert.deepStrictEqual(resolved, {
        command: 'C:\\Program^ Files\\agy\\agy.cmd ^^^"acp^^^"',
        args: [],
        shell: true,
      });
    }).pipe(Effect.provide(filesystemWith(["C:\\Program Files\\agy\\agy.cmd"]))),
  );

  it.effect("falls back to the bare name when nothing on Path matches", () =>
    Effect.gen(function* () {
      const resolved = yield* windows.resolveCommand("agy", ["--version"], { Path: "C:\\bin" });
      assert.deepStrictEqual(resolved, { command: "agy", args: ["--version"], shell: false });
    }).pipe(Effect.provide(filesystemWith([]))),
  );
});

describe("shell and guidance", () => {
  it.effect("groups double quotes and preserves backslashes in Windows commands", () =>
    Effect.gen(function* () {
      const platform = yield* CurrentPlatform;
      assert.deepStrictEqual(
        platform.splitCommand(String.raw`C:\tools\nvim.exe -f`),
        Result.succeed([String.raw`C:\tools\nvim.exe`, "-f"]),
      );
      assert.deepStrictEqual(
        platform.splitCommand(String.raw`"C:\Program Files\Vim\gvim.exe" -f ""`),
        Result.succeed([String.raw`C:\Program Files\Vim\gvim.exe`, "-f", ""]),
      );
      assert.strictEqual(platform.splitCommand('"unterminated')._tag, "Failure");
      assert.strictEqual(platform.splitCommand("tool\0")._tag, "Failure");
      assert.strictEqual(platform.splitCommand('"" -f')._tag, "Failure");
    }).pipe(Effect.provideService(CurrentPlatform, windows)),
  );

  it("runs setup lines with /bin/sh on POSIX and the shell on Windows", () => {
    assert.deepStrictEqual(posix.shellCommand("bun install"), {
      command: "/bin/sh",
      args: ["-c", "bun install"],
      shell: false,
    });
    assert.deepStrictEqual(windows.shellCommand("bun install"), {
      command: "bun install",
      args: [],
      shell: true,
    });
  });

  it("maps a Windows npm shim to the launcher it runs, and nothing on POSIX", () => {
    assert.strictEqual(
      windows.shimTarget("C:\\Users\\Me\\AppData\\Roaming\\npm\\foreman.cmd"),
      "C:\\Users\\Me\\AppData\\Roaming\\npm\\node_modules\\@steamfield\\foreman\\npm\\foreman.cjs",
    );
    assert.strictEqual(windows.shimTarget("C:\\tools\\foreman.exe"), undefined);
    assert.strictEqual(posix.shimTarget("/usr/local/bin/foreman"), undefined);
  });

  it("compares Windows paths across separators and case, POSIX paths exactly", () => {
    assert.strictEqual(windows.pathKey("D:/a/Repo"), windows.pathKey("d:\\a\\repo"));
    assert.notStrictEqual(posix.pathKey("/a/Repo"), posix.pathKey("/a/repo"));
  });
});

describe("renameReplacing", () => {
  // A filesystem whose first `failures` renames fail with `reason`.
  const flakyRename = (failures: number, reason: "Busy" | "NotFound") => {
    let attempts = 0;
    const layer = FileSystem.layerNoop({
      rename: (from) =>
        Effect.suspend(() => {
          attempts++;
          return attempts <= failures
            ? Effect.fail(
                PlatformError.systemError({
                  _tag: reason,
                  module: "FileSystem",
                  method: "rename",
                  pathOrDescriptor: from,
                }),
              )
            : Effect.void;
        }),
    });
    return { layer, attempts: () => attempts };
  };

  it.effect("retries a Windows rename while another process holds the target", () =>
    Effect.gen(function* () {
      const fs = flakyRename(2, "Busy");
      const fiber = yield* Effect.forkChild(
        renameReplacing("a.tmp", "a").pipe(
          Effect.provide(fs.layer),
          Effect.provideService(CurrentPlatform, windows),
        ),
      );
      yield* TestClock.adjust("1 second");
      yield* Fiber.join(fiber);
      assert.strictEqual(fs.attempts(), 3);
    }),
  );

  it.effect("fails at once on POSIX and for failures that will not clear", () =>
    Effect.gen(function* () {
      const busy = flakyRename(1, "Busy");
      const onPosix = yield* renameReplacing("a.tmp", "a").pipe(
        Effect.provide(busy.layer),
        Effect.provideService(CurrentPlatform, posix),
        Effect.flip,
      );
      assert.strictEqual(onPosix.reason._tag, "Busy");
      assert.strictEqual(busy.attempts(), 1);
      const missing = flakyRename(1, "NotFound");
      yield* renameReplacing("a.tmp", "a").pipe(
        Effect.provide(missing.layer),
        Effect.provideService(CurrentPlatform, windows),
        Effect.flip,
      );
      assert.strictEqual(missing.attempts(), 1);
    }),
  );
});
