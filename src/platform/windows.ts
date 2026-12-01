import { randomBytes } from "node:crypto";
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
    // cmd.exe and CreateProcess accept quoted entries such as "C:\Program Files\x".
    const directories = /[\\/]/.test(command)
      ? [""]
      : (envValue(env, "PATH") ?? "")
          .split(";")
          .map((directory) => directory.replace(/^"(.*)"$/, "$1"))
          .filter((directory) => directory !== "");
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

// The pipe is named after a random token in the home: pipe names are global to the machine, and
// a name another user could compute would let them listen first and receive every request. The
// profile's ACL keeps the token private, and every spelling of the home (case, short names,
// junctions) reads the same file.
const tokenPattern = /^[0-9a-f]{32}$/;
const daemonEndpoint = (dataDir: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const file = win32.join(dataDir, "daemon.pipe");
    const read = fs.readFileString(file).pipe(Effect.map((text) => text.trim()));
    const pipe = (token: string) => `\\\\.\\pipe\\foreman-${token}`;
    const existing = yield* read.pipe(
      Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(null)),
    );
    if (existing !== null && tokenPattern.test(existing)) return pipe(existing);
    yield* fs.makeDirectory(dataDir, { recursive: true });
    const token = randomBytes(16).toString("hex");
    // Write the token in full under a temporary name, then put it in place in one step, so no
    // reader ever sees a created but still empty file.
    const temporary = win32.join(dataDir, `daemon.pipe.${token}.tmp`);
    yield* fs.writeFileString(temporary, token);
    const place =
      existing === null
        ? // A hard link fails if the file exists: the process that lost the race reads the winner's.
          fs
            .link(temporary, file)
            .pipe(Effect.catchReason("PlatformError", "AlreadyExists", () => Effect.void))
        : // Unreadable as a token; replace it. No daemon can be listening on a name it never had.
          fs.rename(temporary, file);
    yield* place.pipe(
      // The link leaves the temporary name behind; after a rename it is already gone.
      Effect.ensuring(fs.remove(temporary, { force: true }).pipe(Effect.ignore)),
    );
    const placed = yield* read;
    return pipe(placed);
  });

export const windows: Platform = {
  name: "windows",
  daemonEndpoint,
  endpointIsFile: false,
  homeVariables: ["USERPROFILE", "HOME"],
  envValue,
  findExecutable,
  commandExists: (command, searchPath) =>
    findExecutable(command, { PATH: searchPath }).pipe(Effect.map((found) => found !== undefined)),
  // npm installs a global bin as <prefix>\foreman.cmd (and .ps1) beside <prefix>\node_modules.
  shimTarget: (file) =>
    /\.(?:cmd|ps1)$/i.test(file)
      ? win32.join(
          win32.dirname(file),
          "node_modules",
          "@steamfield",
          "foreman",
          "npm",
          "foreman.cjs",
        )
      : undefined,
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
  replacesRunningExecutable: false,
  defaultEditor: "notepad",
  defaultPager: "more",
};
