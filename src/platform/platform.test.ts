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
  it("is foreman.sock inside the home on POSIX", () => {
    assert.strictEqual(posix.daemonEndpoint("/home/me/.foreman"), "/home/me/.foreman/foreman.sock");
    assert.strictEqual(
      posix.daemonEndpoint("/home/me/.foreman/"),
      "/home/me/.foreman/foreman.sock",
    );
    assert.isTrue(posix.endpointIsFile);
  });

  it("is a named pipe on Windows, one per home regardless of case or separators", () => {
    const pipe = windows.daemonEndpoint("C:\\Users\\Me\\.foreman");
    assert.match(pipe, /^\\\\\.\\pipe\\foreman-[0-9a-f]{16}$/);
    assert.strictEqual(windows.daemonEndpoint("c:/users/me/.foreman"), pipe);
    assert.notStrictEqual(windows.daemonEndpoint("C:\\Users\\Other\\.foreman"), pipe);
    assert.isFalse(windows.endpointIsFile);
  });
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

  it("renders sh guidance on POSIX and PowerShell guidance on Windows", () => {
    assert.strictEqual(posix.renderInvocation(["foreman"]), "foreman");
    assert.strictEqual(
      posix.renderInvocation(["/opt/it's/foreman"], {
        name: "FOREMAN_HOME",
        value: "/tmp/my home",
      }),
      "FOREMAN_HOME='/tmp/my home' '/opt/it'\\''s/foreman'",
    );
    assert.strictEqual(
      windows.renderInvocation(["C:\\Program Files\\foreman.exe"], {
        name: "FOREMAN_HOME",
        value: "D:\\it's",
      }),
      "$env:FOREMAN_HOME='D:\\it''s'; & 'C:\\Program Files\\foreman.exe'",
    );
    assert.strictEqual(windows.renderInvocation(["foreman"]), "foreman");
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
