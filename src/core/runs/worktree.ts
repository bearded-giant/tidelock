import { Effect, FileSystem, Glob, Option, Path, type PlatformError } from "effect";
import { ChildProcess, type ChildProcessSpawner, CommandLine } from "effect/process";
import { type PermissionDenied, WorktreeInvalid } from "../../errors";
import type { Digest } from "../../schemas/daemon";
import { commandResult, diagnosticTail } from "../process";

export type WorktreeFields = Pick<Digest, "filesWritten" | "newInGitStatus" | "outsideMayChange">;

export const gitStatusCommand = (worktree: string) =>
  ChildProcess.make(
    "git",
    ["--no-optional-locks", "status", "--porcelain", "--untracked-files=all"],
    {
      cwd: worktree,
    },
  );

const commandOutput = Effect.fn("runs.commandOutput")(function* (
  command: ChildProcess.StandardCommand,
) {
  const { stdout, stderr, code } = yield* commandResult(command);
  if (code !== 0)
    return yield* new WorktreeInvalid({
      detail: `${CommandLine.display([command.command, ...command.args])} exited ${code} in ${command.options.cwd}:\n${diagnosticTail(stdout)}\n${diagnosticTail(stderr)}\nPlease inspect the ${command.command === "git" ? "Git" : "command"} output and resolve the reported issue before retrying.`,
    });
  return stdout;
});

const sortedLines = (text: string) =>
  text
    .split("\n")
    .filter((line) => line !== "")
    .sort();

export const readGitStatus = Effect.fn("runs.readGitStatus")(function* (worktree: string) {
  return sortedLines(yield* commandOutput(gitStatusCommand(worktree)));
});

const prunedNames = [
  ".git",
  "node_modules",
  "dist",
  "coverage",
  "logs",
  ".dev",
  "*.tsbuildinfo",
  ".venv",
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  "target",
  ".next",
  ".turbo",
  "build",
];

const pruned = prunedNames.map((name) => Glob.make(name, { dot: true }));

/**
 * Regular files under `worktree` modified after `mark`, as "/"-separated relative paths. Skips
 * the pruned names at any depth and doesn't follow symbolic links, like
 * `find . -name <pruned> -prune -o -type f -newer <mark> -print`, on every platform. Times
 * compare in milliseconds, where find uses the filesystem's full precision.
 */
const filesNewerThan = Effect.fnUntraced(function* (worktree: string, mark: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const markTime = (yield* fs.stat(mark)).mtime;
  if (Option.isNone(markTime))
    return yield* new WorktreeInvalid({
      detail: `The filesystem reports no modification time for ${mark}, so changed files can't be listed. Move TIDELOCK_HOME to a local filesystem and retry.`,
    });
  const since = markTime.value.getTime();
  const found: string[] = [];
  const pending = [""];
  // The delegate may delete files while the walk runs; an entry that is gone was not written.
  const vanished = () => Effect.succeed(null);
  for (let relative = pending.pop(); relative !== undefined; relative = pending.pop()) {
    const directory = relative === "" ? worktree : path.join(worktree, relative);
    const names = yield* fs
      .readDirectory(directory)
      .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed([])));
    for (const name of names) {
      if (pruned.some((pattern) => Glob.match(pattern, name))) continue;
      const child = relative === "" ? name : `${relative}/${name}`;
      const info = yield* fs
        .lstat(path.join(worktree, child))
        .pipe(Effect.catchReason("PlatformError", "NotFound", vanished));
      if (info === null) continue;
      if (info.type === "Directory") pending.push(child);
      else if (
        info.type === "File" &&
        Option.exists(info.mtime, (mtime) => mtime.getTime() > since)
      )
        found.push(child);
    }
  }
  return found;
});

export function allowedPaths(contract: string): readonly string[] {
  const section: string[] = [];
  let inside = false;
  for (const line of contract.split(/\r?\n/)) {
    if (line.startsWith("- May change:")) inside = true;
    else if (line === "" || line.startsWith("- ")) inside = false;
    if (inside) section.push(line);
  }
  return [...section.join("\n").matchAll(/`([^`]*)`/g)].map((match) => match[1] ?? "");
}

/** Tests whether a path matches one May change entry. */
export function covers(path: string, entry: string): boolean {
  if (entry.endsWith("/")) return path.startsWith(entry) || path.includes(`/${entry}`);
  if (entry.includes("*"))
    return Glob.match(Glob.make(`**/${entry.replace(/^(?:\.\/)+/, "")}`, { dot: true }), path);
  return path === entry || path.endsWith(`/${entry}`);
}

export const computeWorktreeFields = Effect.fn("runs.computeWorktreeFields")(function* (
  worktree: string,
  runDir: string,
): Effect.fn.Return<
  WorktreeFields,
  PlatformError.PlatformError | PermissionDenied | WorktreeInvalid,
  FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
> {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const status = yield* readGitStatus(worktree);
  const baseline = new Set(
    sortedLines(yield* fs.readFileString(path.join(runDir, "baseline.txt"))),
  );
  const allowed = allowedPaths(yield* fs.readFileString(path.join(runDir, "contract.md")));
  const touched = yield* filesNewerThan(worktree, path.join(runDir, "start-mark"));
  return {
    filesWritten: touched.sort(),
    newInGitStatus: status.filter((line) => !baseline.has(line)),
    outsideMayChange:
      allowed.length === 0
        ? null
        : status
            .map((line) => line.slice(3).replace(/.* -> /, ""))
            .filter((file) => !allowed.some((entry) => covers(file, entry))),
  };
});
