// Behaviour only a Windows host can show: spawning a .cmd shim through the platform layer.

import { NodeServices } from "@effect/platform-node";
import { assert, describe, expect, it } from "@effect/vitest";
import { Effect, FileSystem, Path } from "effect";
import { ChildProcessSpawner } from "effect/process";
import { AppConfig } from "../src/config";
import { foremanExecutable } from "../src/core/command-output";
import { CurrentPlatform, makeCommand, platformFor } from "../src/platform";
import { Host } from "../src/services/host";

it.effect("resolves the Windows PATH hit before comparing executable paths", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.makeTempDirectoryScoped();
    const executable = path.join(home, "running");
    const hit = "C:\\Users\\RUNNER~1\\bin\\foreman.exe";
    const fileSystem: FileSystem.FileSystem = {
      ...fs,
      stat: (file) => fs.stat(file === hit ? process.execPath : file),
      realPath: (file) => {
        if (file === executable) return Effect.succeed("c:/real/foreman.exe");
        if (file === hit) return Effect.succeed("C:\\Real\\Foreman.exe");
        return fs.realPath(file);
      },
    };
    expect(
      yield* foremanExecutable().pipe(
        Effect.provide(AppConfig.layer({ HOME: home, PATH: "C:\\Users\\RUNNER~1\\bin" })),
        Effect.provide(
          Host.layer({
            name: "test",
            version: "dev",
            build: "test",
            platform: "test",
            compiled: false,
            executable: [executable],
            pid: process.pid,
          }),
        ),
        Effect.provideService(FileSystem.FileSystem, fileSystem),
      ),
    ).toEqual({ onPath: true, command: "foreman" });
  }).pipe(
    Effect.provide(NodeServices.layer),
    Effect.provideService(CurrentPlatform, platformFor("win32")),
  ),
);

describe.runIf(process.platform === "win32")("on a Windows host", () => {
  it.effect("spawns a .cmd shim from Path with its arguments intact", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped();
      yield* fs.writeFileString(
        path.join(directory, "echo-args.cmd"),
        "@echo off\r\necho [%*]\r\n",
      );
      // Override PATH under the name the environment already uses (Git Bash exports PATH).
      const key = Object.keys(process.env).find((name) => name.toUpperCase() === "PATH") ?? "Path";
      const env = { ...process.env, [key]: `${directory};${process.env[key] ?? ""}` };
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const output = yield* spawner.string(
        yield* makeCommand("echo-args", ["plain", "with space", "a&b"], {
          env,
          extendEnv: false,
        }),
      );
      assert.strictEqual(output.trim(), '["plain" "with space" "a&b"]');
    }).pipe(
      Effect.scoped,
      Effect.provide(NodeServices.layer),
      Effect.provideService(CurrentPlatform, platformFor("win32")),
    ),
  );
});
