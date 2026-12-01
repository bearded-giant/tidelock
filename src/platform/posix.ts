import { posix as posixPath } from "node:path";
import { Effect, FileSystem, Path } from "effect";
import type { Platform } from "./index";

const shellQuote = (text: string) =>
  /^[a-zA-Z0-9_./:-]+$/.test(text) ? text : `'${text.replaceAll("'", "'\\''")}'`;

// macOS and Linux. Each method keeps the behaviour foreman had before Windows support.
export const posix: Platform = {
  name: "posix",
  daemonEndpoint: (dataDir) => posixPath.join(dataDir, "foreman.sock"),
  endpointIsFile: true,
  homeVariables: ["HOME"],
  envValue: (env, key) => env[key],
  findExecutable: (command, env) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const candidates = command.includes("/")
        ? [path.resolve(command)]
        : (env.PATH ?? "")
            .split(":")
            .filter((directory) => directory !== "")
            .map((directory) => path.resolve(directory, command));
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
  resolveCommand: (command, args) => Effect.succeed({ command, args, shell: false }),
  shellCommand: (line) => ({ command: "/bin/sh", args: ["-c", line], shell: false }),
  pathKey: (path) => path,
  enforcesModes: true,
  transientRenameFailures: [],
  renderInvocation: (argv, variable) =>
    `${variable === undefined ? "" : `${variable.name}=${shellQuote(variable.value)} `}${argv.map(shellQuote).join(" ")}`,
};
