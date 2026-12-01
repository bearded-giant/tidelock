import { assert, describe, it } from "@effect/vitest";
import { Effect, FileSystem, Layer, Path, PlatformError } from "effect";
import { CurrentPlatform, platformFor, renameReplacing } from "./index";

const windows = platformFor("win32");
const posix = platformFor("darwin");

// A filesystem whose only files are `files`; every other stat is NotFound.
const filesystemWith = (files: ReadonlyArray<string>) =>
  Layer.mergeAll(
    FileSystem.layerNoop({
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
  // Files in memory: enough of a filesystem for the Windows pipe token.
  // beforeLink stands in for another process acting between this one's read and its link.
  const memoryFilesystem = (files: Map<string, string>, beforeLink = () => {}) =>
    FileSystem.layerNoop({
      makeDirectory: () => Effect.void,
      readFileString: (file) =>
        Effect.suspend(() => {
          const text = files.get(file);
          return text === undefined
            ? Effect.fail(
                PlatformError.systemError({
                  _tag: "NotFound",
                  module: "FileSystem",
                  method: "readFileString",
                  pathOrDescriptor: file,
                }),
              )
            : Effect.succeed(text);
        }),
      writeFileString: (file, text, options) =>
        Effect.suspend(() => {
          if (options?.flag === "wx" && files.has(file))
            return Effect.fail(
              PlatformError.systemError({
                _tag: "AlreadyExists",
                module: "FileSystem",
                method: "writeFileString",
                pathOrDescriptor: file,
              }),
            );
          files.set(file, text);
          return Effect.void;
        }),
      link: (from, to) =>
        Effect.suspend(() => {
          beforeLink();
          if (files.has(to))
            return Effect.fail(
              PlatformError.systemError({
                _tag: "AlreadyExists",
                module: "FileSystem",
                method: "link",
                pathOrDescriptor: to,
              }),
            );
          files.set(to, files.get(from) ?? "");
          return Effect.void;
        }),
      rename: (from, to) =>
        Effect.sync(() => {
          files.set(to, files.get(from) ?? "");
          files.delete(from);
        }),
      remove: (file) => Effect.sync(() => void files.delete(file)),
    });

  it.effect("is foreman.sock inside the home on POSIX", () =>
    Effect.gen(function* () {
      assert.strictEqual(
        yield* posix.daemonEndpoint("/home/me/.foreman"),
        "/home/me/.foreman/foreman.sock",
      );
      assert.strictEqual(
        yield* posix.daemonEndpoint("/home/me/.foreman/"),
        "/home/me/.foreman/foreman.sock",
      );
      assert.isTrue(posix.endpointIsFile);
    }).pipe(Effect.provide(memoryFilesystem(new Map()))),
  );

  it.effect("is a named pipe on Windows named after a private random token in the home", () =>
    Effect.gen(function* () {
      const files = new Map<string, string>();
      const pipe = yield* windows
        .daemonEndpoint("C:\\Users\\Me\\.foreman")
        .pipe(Effect.provide(memoryFilesystem(files)));
      assert.match(pipe, /^\\\\\.\\pipe\\foreman-[0-9a-f]{32}$/);
      const token = files.get("C:\\Users\\Me\\.foreman\\daemon.pipe");
      assert.strictEqual(pipe, `\\\\.\\pipe\\foreman-${token}`);
      // Every later call, whatever spelling reaches the file, reads the same token.
      assert.strictEqual(
        yield* windows
          .daemonEndpoint("C:\\Users\\Me\\.foreman")
          .pipe(Effect.provide(memoryFilesystem(files))),
        pipe,
      );
      // Another home gets its own token, so its own pipe.
      const other = yield* windows
        .daemonEndpoint("C:\\Users\\Other\\.foreman")
        .pipe(Effect.provide(memoryFilesystem(files)));
      assert.notStrictEqual(other, pipe);
      // Only the two token files remain; the temporary names are gone.
      assert.strictEqual(files.size, 2);
      assert.isFalse(windows.endpointIsFile);
    }),
  );

  it.effect("replaces an unreadable token", () =>
    Effect.gen(function* () {
      const file = "C:\\h\\daemon.pipe";
      const garbled = new Map([[file, "not a token"]]);
      const replaced = yield* windows
        .daemonEndpoint("C:\\h")
        .pipe(Effect.provide(memoryFilesystem(garbled)));
      assert.strictEqual(replaced, `\\\\.\\pipe\\foreman-${garbled.get(file)}`);
      assert.match(garbled.get(file) ?? "", /^[0-9a-f]{32}$/);
      assert.strictEqual(garbled.size, 1);
    }),
  );

  it.effect("uses the token of a process that created the file first", () =>
    Effect.gen(function* () {
      const file = "C:\\h\\daemon.pipe";
      const winner = "0123456789abcdef0123456789abcdef";
      const files = new Map<string, string>();
      const racing = memoryFilesystem(files, () => files.set(file, winner));
      const pipe = yield* windows.daemonEndpoint("C:\\h").pipe(Effect.provide(racing));
      assert.strictEqual(pipe, `\\\\.\\pipe\\foreman-${winner}`);
      assert.deepStrictEqual([...files], [[file, winner]]);
    }),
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

  it.live("retries a Windows rename while another process holds the target", () => {
    const fs = flakyRename(2, "Busy");
    return renameReplacing("a.tmp", "a").pipe(
      Effect.provide(fs.layer),
      Effect.provideService(CurrentPlatform, windows),
      Effect.map(() => assert.strictEqual(fs.attempts(), 3)),
    );
  });

  it.live("fails at once on POSIX and for failures that will not clear", () =>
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
