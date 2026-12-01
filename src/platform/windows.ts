import { createHash } from "node:crypto";
import { win32 } from "node:path";
import { Effect, FileSystem } from "effect";
import type { Platform } from "./index";

type Environment = Readonly<Record<string, string | undefined>>;

// Windows environment names are case-insensitive: PATH usually arrives as "Path". When an
// object holds the name in more than one case, Node's spawn passes the lexicographically first
// key to the child, so read that one too.
const envValue = (env: Environment, key: string) => {
  const upper = key.toUpperCase();
  const names = Object.keys(env)
    .filter((name) => name.toUpperCase() === upper && env[name] !== undefined)
    .sort();
  return names[0] === undefined ? undefined : env[names[0]];
};

const extensions = (env: Environment) =>
  (envValue(env, "PATHEXT") ?? ".COM;.EXE;.BAT;.CMD")
    .split(";")
    .filter((extension) => extension !== "")
    .map((extension) => extension.toLowerCase());

const findExecutable = (command: string, env: Environment) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const isFile = (file: string) =>
      fs.stat(file).pipe(
        Effect.map((info) => info.type === "File"),
        Effect.orElseSucceed(() => false),
      );
    const known = extensions(env);
    const named = known.includes(win32.extname(command).toLowerCase());
    const directories = /[\\/]/.test(command)
      ? [""]
      : (envValue(env, "PATH") ?? "").split(";").filter((directory) => directory !== "");
    for (const directory of directories) {
      const base = directory === "" ? win32.resolve(command) : win32.join(directory, command);
      // A name with a known extension is tried as given, then with each PATHEXT entry.
      for (const candidate of [...(named ? [base] : []), ...known.map((ext) => base + ext)])
        if (yield* isFile(candidate)) return candidate;
    }
    return undefined;
  });

// cmd.exe quoting for a batch file run through `cmd /d /s /c "<line>"`, following the rules
// cross-spawn uses: escape quotes and trailing backslashes for the C runtime, quote the
// argument, then caret-escape cmd metacharacters twice because cmd re-parses batch arguments.
const metacharacters = /([()\][%!^"`<>&|;, *?])/g;
const escapeCommand = (command: string) => command.replace(metacharacters, "^$1");
const escapeArgument = (argument: string) =>
  `"${argument.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, "$1$1")}"`
    .replace(metacharacters, "^$1")
    .replace(metacharacters, "^$1");

const powershellQuote = (text: string) =>
  /^[a-zA-Z0-9_./:\\-]+$/.test(text) ? text : `'${text.replaceAll("'", "''")}'`;

export const windows: Platform = {
  name: "windows",
  // Pipe names are global, so derive one per foreman home; case-folded like the filesystem.
  daemonEndpoint: (dataDir) =>
    `\\\\.\\pipe\\foreman-${createHash("sha256")
      .update(win32.resolve(dataDir).toLowerCase())
      .digest("hex")
      .slice(0, 16)}`,
  endpointIsFile: false,
  homeVariables: ["USERPROFILE", "HOME"],
  envValue,
  findExecutable,
  resolveCommand: (command, args, env) =>
    Effect.gen(function* () {
      const target = (yield* findExecutable(command, env)) ?? command;
      // Spawning a .cmd or .bat directly fails with EINVAL; run it through the shell.
      if (/\.(?:cmd|bat)$/i.test(target))
        return {
          command: [escapeCommand(target), ...args.map(escapeArgument)].join(" "),
          args: [],
          shell: true,
        };
      return { command: target, args, shell: false };
    }),
  shellCommand: (line) => ({ command: line, args: [], shell: true }),
  pathKey: (path) => win32.resolve(path).toLowerCase(),
  enforcesModes: false,
  transientRenameFailures: ["PermissionDenied", "Busy"],
  renderInvocation: (argv, variable) => {
    const quoted = argv.map(powershellQuote);
    const call = quoted[0]?.startsWith("'") ? `& ${quoted.join(" ")}` : quoted.join(" ");
    return variable === undefined
      ? call
      : `$env:${variable.name}=${powershellQuote(variable.value)}; ${call}`;
  },
};
