// Behaviour only a Windows host can show: spawning a .cmd shim through the platform layer.
import { NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { Effect, FileSystem, Path } from "effect";
import { ChildProcessSpawner } from "effect/process";
import { CurrentPlatform, makeCommand, platformFor } from "../src/platform";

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
