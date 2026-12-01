import { randomBytes } from "node:crypto";
import { win32 } from "node:path";
import { Effect, FileSystem, Predicate, Result } from "effect";
import { type Platform, renameReplacing } from "./index";

type Environment = Readonly<Record<string, string | undefined>>;
const envKey = (name: string) => name.toUpperCase();

// Windows environment names are case-insensitive: PATH usually arrives as "Path". When an
// object holds the name in more than one case, Node's spawn passes the lexicographically first
// key to the child, so read that one too.
const envValue = (env: Environment, key: string) => {
  const upper = envKey(key);
  const names = Object.keys(env)
    .filter((name) => envKey(name) === upper && env[name] !== undefined)
    .sort();
  return names[0] === undefined ? undefined : env[names[0]];
};

const extensions = (env: Environment) =>
  (envValue(env, "PATHEXT")?.trim() || ".COM;.EXE;.BAT;.CMD")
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
const tokenFile = (dataDir: string) => win32.join(dataDir, "daemon.pipe");
const pipe = (token: string) => `\\\\.\\pipe\\foreman-${token}`;
const daemonEndpoint = Effect.fnUntraced(function* (dataDir: string) {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.readFileString(tokenFile(dataDir)).pipe(
    Effect.map((text) => {
      const token = text.trim();
      return /^[0-9a-f]{32}$/.test(token) ? pipe(token) : null;
    }),
    Effect.catch((error) => {
      const cause = error.reason.cause;
      return error.reason._tag === "NotFound" ||
        (Predicate.hasProperty(cause, "code") && cause.code === "ENOTDIR")
        ? Effect.succeed(null)
        : Effect.fail(error);
    }),
  );
});

const claimDaemonEndpoint = Effect.fnUntraced(function* (dataDir: string) {
  const existing = yield* daemonEndpoint(dataDir);
  if (existing !== null) return existing;

  const fs = yield* FileSystem.FileSystem;
  const file = tokenFile(dataDir);
  const token = randomBytes(16).toString("hex");
  const temporary = `${file}.${token}.tmp`;
  // Publish the complete token in one rename so readers never see a partially written file.
  yield* fs.writeFileString(temporary, token).pipe(
    Effect.andThen(renameReplacing(temporary, file)),
    Effect.onError(() =>
      fs
        .remove(temporary, { force: true })
        .pipe(Effect.catch((error) => Effect.logWarning("daemon.pipe.cleanup.failed", error))),
    ),
  );
  return pipe(token);
});

const splitCommand = (line: string): Result.Result<ReadonlyArray<string>, Error> => {
  if (line.includes("\0")) return Result.fail(new Error("Command contains a NUL character."));
  const words: string[] = [];
  let quoted = false;
  let word: string | undefined;
  for (const character of line) {
    if (character === '"') {
      quoted = !quoted;
      word ??= "";
    } else if (!quoted && /\s/.test(character)) {
      if (word !== undefined) words.push(word);
      word = undefined;
    } else {
      word = (word ?? "") + character;
    }
  }
  if (quoted) return Result.fail(new Error("Command has an unclosed double quote."));
  if (word !== undefined) words.push(word);
  if (words[0] === "") return Result.fail(new Error("Command must name an executable."));
  return Result.succeed(words);
};

export const windows: Platform = {
  name: "windows",
  daemonEndpoint,
  claimDaemonEndpoint,
  endpointIsFile: false,
  homeVariables: ["USERPROFILE", "HOME"],
  envValue,
  envKey,
  findExecutable,
  commandExists: (command, searchPath) =>
    /[\\/]/.test(command)
      ? Effect.flatMap(FileSystem.FileSystem, (fs) =>
          fs.exists(command).pipe(Effect.orElseSucceed(() => false)),
        )
      : findExecutable(command, { PATH: searchPath }).pipe(
          Effect.map((found) => found !== undefined),
        ),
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
  splitCommand,
  pathKey: (path) => win32.resolve(path).toLowerCase(),
  enforcesModes: false,
  transientRenameFailures: ["PermissionDenied", "Busy"],
  replacesRunningExecutable: false,
  defaultEditor: "notepad",
  defaultPager: "more",
};
