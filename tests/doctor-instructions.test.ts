// `foreman doctor` reports the AGENTS.md chain Codex loads for a run (the Git root down to the
// directory, AGENTS.override.md winning in its directory) and flags a missing root file and a
// chain over project_doc_max_bytes, which Codex truncates without saying so.
import { execFileSync } from "node:child_process";
import { mkdir, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { NodeServices } from "@effect/platform-node";
import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { codexInstructions, projectDocLimit } from "../src/core/doctor-instructions";
import { tempDir } from "./helpers/cli";

async function repo() {
  const root = await realpath(await tempDir());
  execFileSync("git", ["init", "-q", root]);
  const codexHome = join(root, ".codex-home");
  await mkdir(codexHome);
  return { root, codexHome };
}

const inspect = (cwd: string, codexHome: string) =>
  codexInstructions(cwd, codexHome).pipe(Effect.provide(NodeServices.layer));

describe("Codex instructions probe", () => {
  it.effect("lists the chain from the root down, preferring AGENTS.override.md", () =>
    Effect.gen(function* () {
      const { root, codexHome } = yield* Effect.promise(repo);
      const nested = join(root, "packages", "web");
      yield* Effect.promise(async () => {
        await mkdir(nested, { recursive: true });
        await writeFile(join(root, "AGENTS.md"), "root\n");
        await writeFile(join(root, "packages", "AGENTS.md"), "packages\n");
        await writeFile(join(root, "packages", "AGENTS.override.md"), "override\n");
        await writeFile(join(nested, "AGENTS.md"), "");
      });
      expect(yield* inspect(nested, codexHome)).toEqual({
        state: "known",
        files: [
          { path: join(root, "AGENTS.md"), bytes: 5 },
          { path: join(root, "packages", "AGENTS.override.md"), bytes: 9 },
        ],
        projectBytes: 14,
        limitBytes: 32_768,
        findings: [],
      });
    }),
  );

  it.effect("flags a repo whose root has no AGENTS.md, even with a CLAUDE.md", () =>
    Effect.gen(function* () {
      const { root, codexHome } = yield* Effect.promise(repo);
      yield* Effect.promise(() => writeFile(join(root, "CLAUDE.md"), "claude only\n"));
      const result = yield* inspect(root, codexHome);
      expect(result.files).toEqual([]);
      expect(result.findings).toHaveLength(1);
      expect(result.findings[0]).toContain(`No AGENTS.md at ${root}`);
      expect(result.findings[0]).toContain("not CLAUDE.md or .claude/");
    }),
  );

  it.effect("flags a chain over the configured budget and names the setting", () =>
    Effect.gen(function* () {
      const { root, codexHome } = yield* Effect.promise(repo);
      yield* Effect.promise(async () => {
        await writeFile(join(root, "AGENTS.md"), "x".repeat(600));
        await writeFile(
          join(codexHome, "config.toml"),
          'model = "m"\nproject_doc_max_bytes = 512 # small\n[projects."/x"]\nproject_doc_max_bytes = 9\n',
        );
      });
      const result = yield* inspect(root, codexHome);
      expect(result).toMatchObject({ state: "known", projectBytes: 600, limitBytes: 512 });
      expect(result.findings).toEqual([
        expect.stringContaining(
          "Codex loads 600 bytes of AGENTS.md here and silently drops everything past 512",
        ),
      ]);
    }),
  );

  it.effect("does not flag a chain exactly at the budget", () =>
    Effect.gen(function* () {
      const { root, codexHome } = yield* Effect.promise(repo);
      yield* Effect.promise(() => writeFile(join(root, "AGENTS.md"), "x".repeat(32_768)));
      expect((yield* inspect(root, codexHome)).findings).toEqual([]);
    }),
  );

  it.effect("is not applicable outside a Git repo", () =>
    Effect.gen(function* () {
      const dir = yield* Effect.promise(tempDir);
      expect(yield* inspect(dir, dir)).toMatchObject({ state: "not applicable", findings: [] });
    }),
  );

  it("reads only a top-level project_doc_max_bytes", () => {
    expect(projectDocLimit("[tui]\nproject_doc_max_bytes = 10\n")).toBe(32_768);
    expect(projectDocLimit("project_doc_max_bytes=65536\n")).toBe(65_536);
    expect(projectDocLimit("")).toBe(32_768);
  });
});
