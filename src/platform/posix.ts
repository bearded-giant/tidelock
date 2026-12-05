import { posix as posixPath } from "node:path";
import { Effect, FileSystem, Path, Result } from "effect";
import { CommandLine } from "effect/process";
import type { Platform } from "./index";

const daemonEndpoint = (dataDir: string) =>
  Effect.succeed(posixPath.join(dataDir, "tidelock.sock"));

export const posix: Platform = {
  name: "posix",
  daemonEndpoint,
  claimDaemonEndpoint: daemonEndpoint,
  homeVariables: ["HOME"],
  envValue: (env, key) => env[key],
  envKey: (name) => name,
  findExecutable: (command, env) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      // An empty PATH entry means the current directory, as in the shell.
      const candidates = command.includes("/")
        ? [path.resolve(command)]
        : (env.PATH ?? "").split(":").map((directory) => path.resolve(directory, command));
      for (const candidate of candidates) {
        const info = yield* fs.stat(candidate).pipe(Effect.result);
        if (
          info._tag === "Success" &&
          info.success.type === "File" &&
          (info.success.mode & 0o111) !== 0
        )
          return candidate;
      }
      return undefined;
    }),
  commandExists: (command, searchPath) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const exists = (file: string) => fs.exists(file).pipe(Effect.orElseSucceed(() => false));
      if (command.includes(path.sep)) return yield* exists(command);
      for (const directory of searchPath.split(":"))
        if (directory !== "" && (yield* exists(path.join(directory, command)))) return true;
      return false;
    }),
  resolveCommand: (command, args) => Effect.succeed({ command, args }),
  shellCommand: (line) => ({ command: "/bin/sh", args: ["-c", line] }),
  splitCommand: (line) =>
    CommandLine.template(Object.assign([line], { raw: [line] })).pipe(
      // A template without interpolations contains only plain-string words.
      Result.map((words) => words.filter((word) => typeof word === "string")),
    ),
  pathKey: (path) => path,
  defaultEditor: "vi",
  defaultPager: "less -R",
};
