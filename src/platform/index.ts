import {
  Context,
  Effect,
  FileSystem,
  Path,
  type PlatformError,
  type Result,
  Schedule,
} from "effect";
import { ChildProcess } from "effect/process";
import { posix } from "./posix";
import { windows } from "./windows";

/** A process to spawn: either an executable with arguments, or a whole command line for the shell. */
export type SpawnCommand = {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly shell: boolean;
};

type Environment = Readonly<Record<string, string | undefined>>;

/**
 * The operating-system conventions foreman depends on. Core code asks this interface instead
 * of branching on the platform name, so each OS difference lives in one implementation.
 */
export interface Platform {
  readonly name: "posix" | "windows";
  /**
   * The daemon's listening address: a socket path on POSIX, or the named pipe recorded in
   * the home on Windows. Reading never changes the home.
   */
  readonly daemonEndpoint: (
    dataDir: string,
  ) => Effect.Effect<string | null, PlatformError.PlatformError, FileSystem.FileSystem>;
  /** Claims the daemon address under the ownership lock, creating a pipe token if needed. */
  readonly claimDaemonEndpoint: (
    dataDir: string,
  ) => Effect.Effect<string, PlatformError.PlatformError, FileSystem.FileSystem>;
  /** Whether the daemon endpoint is a file to length-check, remove when stale and probe. */
  readonly endpointIsFile: boolean;
  /** Environment variables naming the user's home directory, in precedence order. */
  readonly homeVariables: ReadonlyArray<string>;
  /** Reads an environment variable the way the OS does (case-insensitively on Windows). */
  readonly envValue: (env: Environment, key: string) => string | undefined;
  /** A key for comparing environment names. */
  readonly envKey: (name: string) => string;
  /** The full path of the executable a command name runs, searching PATH, or undefined. */
  readonly findExecutable: (
    command: string,
    env: Environment,
  ) => Effect.Effect<string | undefined, never, FileSystem.FileSystem | Path.Path>;
  /**
   * Whether anything named `command` exists on `searchPath` (or at `command` when it is a path),
   * runnable or not; used to tell a missing install from one that fails to start.
   */
  readonly commandExists: (
    command: string,
    searchPath: string,
  ) => Effect.Effect<boolean, never, FileSystem.FileSystem | Path.Path>;
  /**
   * The npm launcher script a package-manager shim at `file` runs, where the OS gets shims
   * instead of symlinks (npm on Windows writes foreman.cmd next to node_modules), else undefined.
   */
  readonly shimTarget: (file: string) => string | undefined;
  /** How to spawn `command` with `args`; on Windows a .cmd or .bat shim runs through cmd.exe. */
  readonly resolveCommand: (
    command: string,
    args: ReadonlyArray<string>,
    env: Environment,
  ) => Effect.Effect<SpawnCommand, never, FileSystem.FileSystem | Path.Path>;
  /** How to run a user-supplied shell command line. */
  readonly shellCommand: (line: string) => SpawnCommand;
  /** Parses an editor or pager command and arguments without evaluating a shell. */
  readonly splitCommand: (line: string) => Result.Result<ReadonlyArray<string>, Error>;
  /** A key for comparing paths from different sources, such as git output and realpath. */
  readonly pathKey: (path: string) => string;
  /** Whether file modes (0o600, 0o700) restrict access on this OS. */
  readonly enforcesModes: boolean;
  /**
   * Rename failures that clear on their own. Windows refuses to replace a file another
   * process holds open (a reader, a virus scanner, the search indexer) for a few moments.
   */
  readonly transientRenameFailures: ReadonlyArray<PlatformError.SystemErrorTag>;
  /**
   * Whether a package manager can replace foreman's binary while foreman runs. Windows refuses
   * to overwrite or delete a running executable.
   */
  readonly replacesRunningExecutable: boolean;
  /** The editor and pager the monitor runs when VISUAL, EDITOR or PAGER is unset. */
  readonly defaultEditor: string;
  readonly defaultPager: string;
}

/** The implementation for a `process.platform` value. */
export const platformFor = (name: string): Platform => (name === "win32" ? windows : posix);

/**
 * The platform foreman runs on. It defaults to this process's OS, so nothing has to provide
 * it; tests override it with Effect.provideService to exercise the other implementation.
 */
export const CurrentPlatform = Context.Reference<Platform>("app/Platform", {
  defaultValue: () => platformFor(process.platform),
});

/** Applies environment overrides without leaving a second spelling of an overridden key. */
export function overrideEnvironment(
  platform: Platform,
  inherited: Environment,
  overrides: Readonly<Record<string, string>>,
): Environment {
  const keys = new Set(Object.keys(overrides).map(platform.envKey));
  return {
    ...Object.fromEntries(
      Object.entries(inherited).filter(([name]) => !keys.has(platform.envKey(name))),
    ),
    ...overrides,
  };
}

/** How to spawn an executable chosen by the user or an installer on the current platform. */
export const resolveSpawn = Effect.fnUntraced(function* (
  command: string,
  args: ReadonlyArray<string>,
  env: Readonly<Record<string, string | undefined>>,
) {
  return yield* (yield* CurrentPlatform).resolveCommand(command, args, env);
});

/**
 * ChildProcess.make for an executable chosen by the user or an installer (codex, agy, npm, an
 * editor), resolved the platform's way. PATH comes from `options.env`.
 */
export const makeCommand = Effect.fnUntraced(function* (
  command: string,
  args: ReadonlyArray<string>,
  options: ChildProcess.CommandOptions = {},
) {
  const lookup: Record<string, string> = {};
  for (const [key, value] of Object.entries(options.env ?? {}))
    if (typeof value === "string") lookup[key] = value;
  return shellProcess(yield* resolveSpawn(command, args, lookup), options);
});

/**
 * Captures the platform and filesystem services so a long-lived runner can build commands
 * later without requiring them.
 */
export const commandMaker = Effect.gen(function* () {
  const platform = yield* CurrentPlatform;
  const services = Context.pick(
    FileSystem.FileSystem,
    Path.Path,
  )(yield* Effect.context<FileSystem.FileSystem | Path.Path>());
  return (command: string, args: ReadonlyArray<string>, options?: ChildProcess.CommandOptions) =>
    makeCommand(command, args, options).pipe(
      Effect.provide(services),
      Effect.provideService(CurrentPlatform, platform),
    );
});

/** ChildProcess.make for a SpawnCommand that needs no further resolution. */
export const shellProcess = (spawn: SpawnCommand, options: ChildProcess.CommandOptions = {}) =>
  ChildProcess.make(
    spawn.command,
    [...spawn.args],
    spawn.shell ? { ...options, shell: true } : options,
  );

/** fs.rename, retried briefly while the platform reports a failure that clears on its own. */
export const renameReplacing = Effect.fnUntraced(function* (from: string, to: string) {
  const fs = yield* FileSystem.FileSystem;
  const transient = (yield* CurrentPlatform).transientRenameFailures;
  return yield* fs.rename(from, to).pipe(
    Effect.retry({
      schedule: Schedule.exponential("20 millis"),
      times: 6,
      while: (error) => transient.some((tag) => tag === error.reason._tag),
    }),
  );
});
