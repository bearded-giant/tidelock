/**
 * What Codex loads as project instructions for a run started here: the AGENTS.md chain from the
 * Git root down to the directory, and whether it fits Codex's project_doc_max_bytes budget.
 * Codex reads AGENTS.override.md in place of AGENTS.md in the same directory, never CLAUDE.md
 * or `.claude/`, and silently drops project instructions past the budget (checked against
 * codex-cli 0.171.0 with `codex debug prompt-input`; the global file is not counted).
 */
import { Effect, FileSystem, Path } from "effect";
import { ChildProcess } from "effect/process";
import type { CodexInstructions } from "../schemas/doctor";
import { commandResult } from "./process";

/** Codex's default project_doc_max_bytes. */
export const defaultProjectDocLimit = 32_768;

const unknown = (detail: string): typeof CodexInstructions.Type => ({
  state: "unknown",
  files: [],
  projectBytes: 0,
  limitBytes: defaultProjectDocLimit,
  findings: [detail],
});

/** A top-level `project_doc_max_bytes = N` in config.toml, read before the first table. */
export function projectDocLimit(configToml: string): number {
  for (const line of configToml.split("\n")) {
    if (line.trimStart().startsWith("[")) break;
    const match = /^\s*project_doc_max_bytes\s*=\s*(\d+)\s*(#.*)?$/.exec(line);
    if (match?.[1] !== undefined) return Number(match[1]);
  }
  return defaultProjectDocLimit;
}

/**
 * Reports the AGENTS.md files Codex would load for a run in `cwd` and problems with them.
 * Never fails: an unreadable repo or file becomes state "unknown" with the reason.
 */
export const codexInstructions = (cwd: string, codexHome: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const top = yield* commandResult(
      ChildProcess.make("git", ["rev-parse", "--show-toplevel"], { cwd }),
    );
    if (top.code !== 0)
      return {
        state: "not applicable",
        files: [],
        projectBytes: 0,
        limitBytes: defaultProjectDocLimit,
        findings: [],
      } satisfies typeof CodexInstructions.Type;
    const root = yield* fs.realPath(top.stdout.trim());
    const here = yield* fs.realPath(cwd);
    const dirs = [root];
    const relative = path.relative(root, here);
    if (relative !== "")
      for (const part of relative.split(path.sep))
        dirs.push(path.join(dirs[dirs.length - 1] ?? root, part));
    const files: Array<{ path: string; bytes: number }> = [];
    for (const dir of dirs) {
      for (const name of ["AGENTS.override.md", "AGENTS.md"]) {
        const file = path.join(dir, name);
        const info = yield* fs
          .stat(file)
          .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(null)));
        if (info === null || info.type !== "File" || info.size === 0n) continue;
        files.push({ path: file, bytes: Number(info.size) });
        break;
      }
    }
    const config = yield* fs
      .readFileString(path.join(codexHome, "config.toml"))
      .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed("")));
    const limitBytes = projectDocLimit(config);
    const projectBytes = files.reduce((sum, file) => sum + file.bytes, 0);
    const findings: string[] = [];
    if (!files.some((file) => path.dirname(file.path) === root))
      findings.push(
        `No AGENTS.md at ${root}: Codex runs here get no repo instructions, since Codex reads AGENTS.md and not CLAUDE.md or .claude/. Add one with the commands, invariants and review rules, pointing at CLAUDE.md where it holds the detail.`,
      );
    if (projectBytes > limitBytes)
      findings.push(
        `Codex loads ${projectBytes} bytes of AGENTS.md here and silently drops everything past ${limitBytes} (project_doc_max_bytes). Shorten the files, moving detail into docs they link, or raise project_doc_max_bytes in ${path.join(codexHome, "config.toml")}.`,
      );
    return {
      state: "known",
      files,
      projectBytes,
      limitBytes,
      findings,
    } satisfies typeof CodexInstructions.Type;
  }).pipe(
    Effect.catch(() =>
      Effect.succeed(
        unknown(
          `Could not read the AGENTS.md files Codex would load for ${cwd}; check Git and file permissions.`,
        ),
      ),
    ),
  );
