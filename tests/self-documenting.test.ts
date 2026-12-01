import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Schema } from "effect";
import type { Command } from "effect/cli";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { cli } from "../src/cli";
import { mentionedCommands } from "../src/core/guide";
import { ErrorEnvelope } from "../src/errors";
import { skillText } from "../src/guide/skill";
import { guideTopics } from "../src/guide/topics";
import { GuideResult } from "../src/schemas/guide";
import { SkillResult } from "../src/schemas/skill";
import { ndjson, runCli, tempDir } from "./helpers/cli";

function commandPaths(command: Command.Command.Any, parent: readonly string[] = []): string[][] {
  const path = [...parent, command.name];
  return [
    path.slice(1),
    ...command.subcommands.flatMap((group) =>
      group.commands.flatMap((child) => commandPaths(child, path)),
    ),
  ];
}

const paths = commandPaths(cli("foreman"));
const helps = new Map<string, string>();
let helpHome: string;

beforeAll(async () => {
  helpHome = await mkdtemp(join(tmpdir(), "foreman-help-"));
  for (const path of paths) {
    const result = await runCli([...path, "--help"], { home: helpHome });
    expect(result.status, path.join(" ")).toBe(0);
    expect(result.stderr).toBe("");
    helps.set(path.join(" "), result.stdout);
  }
});
afterAll(async () => {
  await rm(helpHome, { recursive: true, force: true });
});

describe("installed guidance", () => {
  it("ends only root help with the agent starting point, including JSON help", async () => {
    expect(helps.get("")?.trimEnd()).toMatch(
      /Start here \(agents\): run foreman guide[^\n]+\nUse foreman guide <topic>[^\n]+$/,
    );
    for (const [path, help] of helps) {
      if (path !== "") expect(help).not.toContain("Start here (agents)");
    }
    const result = await runCli(["--help", "--json"]);
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ help: helps.get("")?.slice(0, -1) });
  });

  it.each(paths.map((path) => ({ path })))(
    "documents examples, exit codes and every positional argument: $path",
    ({ path }) => {
      const help = helps.get(path.join(" ")) ?? "";
      expect(help).toMatch(/Exits /);
      expect(help).toContain("130");
      expect(help).toContain("EXAMPLES");
      const examples = help.split("EXAMPLES")[1] ?? "";
      expect((examples.match(/^ {2}foreman /gm) ?? []).length).toBeGreaterThanOrEqual(2);
      const arguments_ = help
        .split("ARGUMENTS\n")[1]
        ?.split(/\n(?:FLAGS|INHERITED FLAGS|GLOBAL FLAGS|EXAMPLES)/)[0];
      if (arguments_) {
        for (const line of arguments_.trim().split("\n")) {
          expect(line.trim()).toMatch(/^\S+ \S+\s+\S.+/);
        }
      }
    },
  );

  it.each(Object.entries(guideTopics))(
    "prints %s in text and typed JSON without creating state",
    async (topic, text) => {
      const home = await tempDir();
      const data = join(home, "state");
      const env = { FOREMAN_HOME: data };
      const parts = topic === "core" ? [] : topic.split(" ");
      const plain = await runCli(["guide", ...parts], { home, env });
      expect(plain).toEqual({ status: 0, stdout: `${text.trimEnd()}\n`, stderr: "" });
      const machine = await runCli(["guide", ...parts, "--json"], { home, env });
      expect(machine.status).toBe(0);
      expect(machine.stderr).toBe("");
      const result = Schema.decodeUnknownSync(GuideResult)(JSON.parse(machine.stdout));
      expect(result).toEqual({
        topic,
        text: text.trimEnd(),
        topics: Object.keys(guideTopics),
        commands: mentionedCommands(text),
      });
      expect(await readdir(home)).toEqual([]);
    },
  );

  it("rejects an unknown topic with usage and the available topics", async () => {
    const result = await runCli(["guide", "missing", "--json"], { env: { LOG_LEVEL: "none" } });
    expect(result.status).toBe(2);
    expect(result.stdout).toBe("");
    const { error } = Schema.decodeUnknownSync(ErrorEnvelope)(ndjson(result.stderr).at(-1));
    expect(error.tag).toBe("Usage");
    for (const topic of Object.keys(guideTopics)) expect(error.detail).toContain(topic);
  });

  it("keeps the generated skill identical and the entry points short", async () => {
    expect(await readFile("skills/foreman/SKILL.md", "utf8")).toBe(skillText);
    const body = skillText.split("---\n").at(-1)?.trim() ?? "";
    expect(body.split("\n").length).toBeLessThanOrEqual(15);
    expect(guideTopics.core.split("\n").length).toBeLessThanOrEqual(40);
    expect(body).toContain("Before the first foreman command in a session, run `foreman guide`");
  });

  it.each(["contract", "contract agy", "contract tests", "contract tests agy"] as const)(
    "keeps the %s template free of one user's plugins and of files the delegate already loads",
    (topic) => {
      const text = guideTopics[topic];
      expect(text).not.toMatch(/\bce:|claude-essentials|plugins\/cache|marketplace/);
      expect(text).not.toMatch(/^- `AGENTS\.md`/m);
      expect(text).toContain("{ABSOLUTE CONTRACT PATH}");
    },
  );

  it.each([
    {
      topic: "contract",
      loads: "Codex loads AGENTS.md",
      review: 'codex exec --ephemeral --sandbox read-only -m "{REVIEW MODEL}"',
      config: "`~/.codex`",
      other: /\bagy\b|GEMINI\.md|~\/\.gemini|REVIEW EFFORT/,
    },
    {
      topic: "contract tests",
      loads: "Codex loads AGENTS.md",
      review: 'codex exec --ephemeral --sandbox read-only -m "{REVIEW MODEL}"',
      config: "`~/.codex`",
      other: /\bagy\b|GEMINI\.md|~\/\.gemini|REVIEW EFFORT/,
    },
    {
      topic: "contract agy",
      loads: "agy loads GEMINI.md, AGENTS.md, .agents/rules/ and .agents/skills/",
      review: 'agy -p "Follow the instructions in {REVIEW DIR}/prompt.md."',
      config: "`~/.gemini`",
      other: /codex exec|~\/\.codex|Codex/,
    },
    {
      topic: "contract tests agy",
      loads: "agy loads GEMINI.md, AGENTS.md, .agents/rules/ and .agents/skills/",
      review: 'agy -p "Follow the instructions in {REVIEW DIR}/prompt.md."',
      config: "`~/.gemini`",
      other: /codex exec|~\/\.codex|Codex/,
    },
  ] as const)(
    "gives the $topic template its provider's instructions and review command only",
    async ({ topic, loads, review, config, other }) => {
      const result = await runCli(["guide", ...topic.split(" ")]);
      expect(result.status).toBe(0);
      expect(result.stdout).toContain(loads);
      expect(result.stdout).toContain(review);
      expect(result.stdout).toContain(config);
      expect(result.stdout).not.toMatch(other);
      expect(result.stdout).not.toMatch(/\$\{|undefined/);
    },
  );

  it.each(["contract", "contract agy", "contract tests", "contract tests agy"] as const)(
    "has the %s template name entry points, invalid inputs and orchestrator-chosen mutations",
    (topic) => {
      const text = guideTopics[topic].replace(/\s+/g, " ");
      expect(text).toContain("Entry points");
      expect(text).toContain("Invalid inputs");
      expect(text).toContain("wrong implementations");
      expect(text).toContain("chosen by the orchestrator");
      expect(text).toContain("the contract wins");
    },
  );

  it.each(["contract", "contract agy", "contract tests", "contract tests agy"] as const)(
    "has the %s template run only the delegate's filtered tests, once, and leave the full suite to the orchestrator",
    (topic) => {
      const text = guideTopics[topic].replace(/\s+/g, " ");
      expect(text).toContain("in one command");
      expect(text).toContain("not to confirm");
      expect(text).toContain("run the full suite or the aggregate");
      expect(text).toContain("parallel delegates repeating it can saturate a shared machine");
      expect(text).not.toMatch(
        /three times|three isolated runs|full-suite|full test suite command/,
      );
    },
  );

  it("lets the implementer carry a change into sibling paths and continue on reversible choices", () => {
    const text = guideTopics.contract;
    expect(text).toContain("except to carry this change into a sibling code path the goal\nneeds");
    expect(text).toContain("Don't stop\nwhile the task is incomplete.");
    expect(text).toContain("Done when:");
    expect(text).toContain("The list is a floor, not a fence");
    expect(text).not.toContain("ask the orchestrator\nbefore expanding scope");
  });

  it("names the agy contract topics in guide help", () => {
    const help = helps.get("guide") ?? "";
    expect(help).toContain("contract tests agy");
    expect(help).toContain("foreman guide contract agy");
  });

  it("has the agy review run without shell commands and report an empty review", () => {
    for (const topic of ["contract agy", "contract tests agy"] as const) {
      const text = guideTopics[topic];
      expect(text).toContain('git diff HEAD --output="{REVIEW DIR}/changes.diff"');
      expect(text).toContain("Make no edits and run no shell commands");
      expect(text).toContain(
        '--model "{REVIEW MODEL}" --effort "{REVIEW EFFORT}" --output-format text > "{REVIEW DIR}/review.md"',
      );
      expect(text).toContain("When the effort is none");
      expect(text).toContain("the family,\nwithout any agy: prefix or effort suffix");
      expect(text).toContain("If\n`review.md` is empty, read that file and ask the orchestrator");
    }
  });

  it("has the agy reviewer read a copy of the contract inside the directory it may read", () => {
    for (const topic of ["contract agy", "contract tests agy"] as const) {
      const text = guideTopics[topic];
      expect(text).toContain('cp "{ABSOLUTE CONTRACT PATH}" "{REVIEW DIR}/contract.md"');
      expect(text).toContain("Read the contract at <review-directory>/contract.md first.");
      expect(text).not.toContain("Read the contract at {ABSOLUTE CONTRACT PATH} first.");
    }
    for (const topic of ["contract", "contract tests"] as const) {
      expect(guideTopics[topic]).toContain("Read the contract at {ABSOLUTE CONTRACT PATH} first.");
    }
  });

  it("names only commands and flags that the real command tree exposes", () => {
    const texts = [...Object.values(guideTopics), skillText];
    const flags = new Set(
      [...helps.values()].flatMap((help) =>
        [...help.matchAll(/^ {2}(--[\w-]+)/gm)].map(([flag]) => flag.trim()),
      ),
    );
    const commands = new Set(paths.map((path) => `foreman ${path.join(" ")}`.trim()));
    for (const text of texts) {
      for (const command of mentionedCommands(text)) expect(commands, command).toContain(command);
      const foremanText = text.replace(/```sh\n([\s\S]*?)```/g, (_fence, shell: string) =>
        shell
          .split("\n")
          .filter((line) => /\bforeman\b/.test(line))
          .join("\n"),
      );
      for (const [flag] of foremanText.matchAll(/--[a-z][a-z-]*/g))
        expect(flags, flag).toContain(flag);
    }
    expect(mentionedCommands("foreman removed --missing")).toContain("foreman removed");
    expect(commands).not.toContain("foreman removed");
    expect(flags).not.toContain("--missing");
  });

  it("explains answer delivery and the states that change it", () => {
    const help = helps.get("answer") ?? "";
    for (const phrase of [
      "pending",
      "deferred",
      "correction",
      "inactive",
      "hand-off",
      "queue",
      "another question",
      "outdated",
    ]) {
      expect(help).toContain(phrase);
    }
  });

  it("documents the daemon's successful no-op when another process owns its home", () => {
    expect(helps.get("daemon")).toContain(
      "already owned by another daemon exits 0 without starting another",
    );
  });

  it("documents start flag combinations", () => {
    const help = helps.get("start") ?? "";
    const from = help.split("\n").find((line) => line.trimStart().startsWith("--from "));
    const setup = help.split("\n").find((line) => line.trimStart().startsWith("--setup "));
    expect(from).toContain("requires --new-worktree");
    expect(setup).toContain("requires --new-worktree");
  });

  it("documents replacement of inactive runs separately from thread continuation", () => {
    const help = helps.get("start") ?? "";
    expect(help).toContain("archives its previous records after successful preflight");
    expect(help).toContain("followup to continue its saved thread");
  });

  it("pins the first-use start to the contract review model and checks status while waiting", () => {
    const example =
      guideTopics.core.split("\n").find((line) => line.includes("foreman start doctor-help")) ?? "";
    expect(example).toMatch(/--model gpt-[\w.-]+/);
    expect(guideTopics.core).toContain("foreman models");
    expect(guideTopics.core).not.toContain("models_cache.json");
    expect(guideTopics.core).toContain("foreman status doctor-help");
    expect(guideTopics.core).toContain("same literal model");
  });
});

describe("bundled skill installation", () => {
  it("installs, leaves identical content unchanged, refuses differences, and force replaces", async () => {
    const home = await tempDir();
    const target = join(home, ".claude", "skills", "foreman", "SKILL.md");
    const run = (...flags: string[]) =>
      runCli(["skill", "install", ...flags], {
        home,
        env: { FOREMAN_HOME: join(home, "state"), LOG_LEVEL: "none" },
      });
    const installed = await run("--json");
    expect(installed.status).toBe(0);
    expect(installed.stderr).toBe("");
    expect(Schema.decodeUnknownSync(SkillResult)(JSON.parse(installed.stdout))).toEqual({
      name: "foreman",
      path: target,
      action: "written",
    });
    expect(await readFile(target, "utf8")).toBe(skillText);
    const info = await lstat(target);
    expect(await run()).toEqual({ status: 0, stdout: `Unchanged: ${target}\n`, stderr: "" });
    expect((await lstat(target)).mtimeMs).toBe(info.mtimeMs);
    await writeFile(target, "edited copy\n");
    const refused = await run();
    expect(refused.status).toBe(2);
    expect(refused.stdout).toBe("");
    expect(refused.stderr).toContain("--force");
    expect(await readFile(target, "utf8")).toBe("edited copy\n");
    expect(await run("--force")).toEqual({
      status: 0,
      stdout: `Installed: ${target}\n`,
      stderr: "",
    });
    expect(await readFile(target, "utf8")).toBe(skillText);
    expect(await readdir(home)).toEqual([".claude"]);
  });

  it("prints without HOME or target lookup and respects JSON output", async () => {
    const home = await tempDir();
    const options = {
      home,
      env: { HOME: undefined, FOREMAN_HOME: join(home, "state"), LOG_LEVEL: "none" },
    };
    expect(await runCli(["skill", "install", "--print"], options)).toEqual({
      status: 0,
      stdout: skillText,
      stderr: "",
    });
    const result = await runCli(["skill", "install", "--print", "--json"], options);
    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
    expect(Schema.decodeUnknownSync(SkillResult)(JSON.parse(result.stdout))).toEqual({
      name: "foreman",
      action: "printed",
      path: null,
      text: skillText,
    });
    const refused = await runCli(["skill", "install"], options);
    expect(refused.status).toBe(6);
    expect(refused.stdout).toBe("");
    expect(refused.stderr).toContain(
      `${process.platform === "win32" ? "USERPROFILE" : "HOME"} is unset`,
    );
    expect(await readdir(home)).toEqual([]);
  });

  it.each([false, true])("refuses a non-file target even with force=%s", async (force) => {
    const home = await tempDir();
    const target = join(home, ".claude", "skills", "foreman", "SKILL.md");
    await mkdir(target, { recursive: true });
    const result = await runCli(["skill", "install", ...(force ? ["--force"] : [])], { home });
    expect(result.status).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("regular file");
  });

  // Needs a file symlink as well as a directory alias, which requires Windows privileges.
  it.skipIf(process.platform === "win32")(
    "refuses linked install directories and files without writing through them",
    async () => {
      const home = await tempDir();
      const elsewhere = await tempDir();
      await symlink(elsewhere, join(home, ".claude"), "junction");
      const result = await runCli(["skill", "install", "--force"], { home });
      expect(result.status).toBe(6);
      expect(result.stdout).toBe("");
      expect(await readdir(elsewhere)).toEqual([]);
      const otherHome = await tempDir();
      const dir = join(otherHome, ".claude", "skills", "foreman");
      await mkdir(dir, { recursive: true });
      const external = join(elsewhere, "SKILL.md");
      await writeFile(external, "personal skill");
      await symlink(external, join(dir, "SKILL.md"));
      const linked = await runCli(["skill", "install", "--force"], { home: otherHome });
      expect(linked.status).toBe(6);
      expect(linked.stdout).toBe("");
      expect(await readFile(external, "utf8")).toBe("personal skill");
    },
  );

  // Uses chmod to deny directory writes.
  it.skipIf(process.platform === "win32")(
    "reports an unwritable directory as permission denied",
    async () => {
      const home = await tempDir();
      const dir = join(home, ".claude");
      await mkdir(dir);
      await chmod(dir, 0o500);
      try {
        const result = await runCli(["skill", "install"], { home });
        expect(result.status).toBe(6);
        expect(result.stdout).toBe("");
        expect(result.stderr).toContain("permissions");
      } finally {
        await chmod(dir, 0o700);
      }
    },
  );
});
