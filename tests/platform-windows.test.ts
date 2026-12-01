// Behaviour only a Windows host can show: spawning a .cmd shim through the platform layer.

import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { NodeServices } from "@effect/platform-node";
import { assert, describe, expect, it } from "@effect/vitest";
import { Effect, FileSystem, Path } from "effect";
import { ChildProcessSpawner } from "effect/process";
import { AppConfig } from "../src/config";
import { foremanExecutable } from "../src/core/command-output";
import { CurrentPlatform, makeCommand, platformFor } from "../src/platform";
import { Host } from "../src/services/host";
import { runCli, tempDir } from "./helpers/cli";

it.effect.each(["shim", "direct"] as const)(
  "resolves the Windows PATH $0 before comparing launcher paths",
  (kind) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped();
      const launcher = path.join(home, "running");
      const hit = `C:\\Users\\RUNNER~1\\bin\\foreman.${kind === "shim" ? "cmd" : "exe"}`;
      const realHit =
        kind === "shim" ? "C:\\Users\\Runner Admin\\bin\\foreman.cmd" : "C:\\Real\\Foreman.exe";
      const shimTarget =
        "C:\\Users\\Runner Admin\\bin\\node_modules\\@steamfield\\foreman\\npm\\foreman.cjs";
      const running = kind === "shim" ? "C:/tools/foreman.cjs" : "c:/real/foreman.exe";
      const fileSystem: FileSystem.FileSystem = {
        ...fs,
        stat: (file) => fs.stat(file === hit ? process.execPath : file),
        realPath: (file) => {
          if (file === launcher) return Effect.succeed(running);
          if (file === hit) return Effect.succeed(realHit);
          if (kind === "shim" && file === shimTarget)
            return Effect.succeed("C:\\Tools\\Foreman.cjs");
          return fs.realPath(file);
        },
      };
      expect(
        yield* foremanExecutable().pipe(
          Effect.provide(
            AppConfig.layer({
              HOME: home,
              PATH: "C:\\Users\\RUNNER~1\\bin",
              FOREMAN_LAUNCHER: launcher,
            }),
          ),
          Effect.provide(
            Host.layer({
              name: "test",
              version: "dev",
              build: "test",
              platform: "test",
              compiled: false,
              executable: [],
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
  it("counts npm's foreman.cmd shim as this foreman on PATH", async () => {
    const prefix = await tempDir();
    const launcher = join(prefix, "node_modules", "@steamfield", "foreman", "npm", "foreman.cjs");
    await mkdir(dirname(launcher), { recursive: true });
    await writeFile(launcher, "");
    await writeFile(join(prefix, "foreman.cmd"), "@echo off\r\n");
    const key = Object.keys(process.env).find((name) => name.toUpperCase() === "PATH") ?? "Path";
    const result = await runCli(["doctor", "--json"], {
      env: { [key]: prefix, FOREMAN_LAUNCHER: launcher, LOG_LEVEL: "none" },
    });
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ foremanOnPath: true });
  });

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
