// Behaviour only a Windows host can show: spawning a .cmd shim through the platform layer.

import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { NodeServices } from "@effect/platform-node";
import { assert, describe, expect, it } from "@effect/vitest";
import { Effect, FileSystem, Path } from "effect";
import { ChildProcessSpawner } from "effect/process";
import { CurrentPlatform, makeCommand, platformFor } from "../src/platform";
import { runCli, tempDir } from "./helpers/cli";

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
