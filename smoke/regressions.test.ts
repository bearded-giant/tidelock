import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Schema } from "effect";
import { cleanupFixture } from "./cleanup";
import { fixture, nextCommand } from "./helpers";

const enabled = process.env.TIDELOCK_SMOKE === "1";
const regression = test.skipIf(!enabled);
if (!enabled)
  console.log("Harness regressions skipped: enable with TIDELOCK_SMOKE=1 bun run smoke");
regression("continuations accept shell-quoted executable paths", () => {
  expect(
    nextCommand(
      "next: '/tmp/build path'\\''s/tidelock' wait smoke --after cursor",
      "/tmp/build path's/tidelock",
    ),
  ).toEqual(["wait", "smoke", "--after", "cursor"]);
});
regression("continuations accept a quoted home assignment before the executable", () => {
  expect(
    nextCommand(
      "next: TIDELOCK_HOME='/tmp/home path' '/tmp/build path/tidelock' wait smoke --after cursor",
      "/tmp/build path/tidelock",
    ),
  ).toEqual(["wait", "smoke", "--after", "cursor"]);
});
regression.each(["answer smoke q1 '<answer>'", "defer smoke q1"])(
  "question continuations keep polling from the printed cursor: %s",
  (command) => {
    expect(
      nextCommand(
        `question smoke q1\ncursor: cursor\nnext: TIDELOCK_HOME='/tmp/home path' tidelock ${command}\nor: tidelock defer smoke q1\n`,
        "/tmp/tidelock",
      ),
    ).toEqual(["wait", "smoke", "--after", "cursor"]);
  },
);
regression("question continuations refuse polling without a printed cursor", () => {
  expect(() => nextCommand("next: tidelock answer smoke q1 '<answer>'", "/tmp/tidelock")).toThrow(
    "Missing printed cursor",
  );
});

const exists = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ESRCH") return false;
    throw error;
  }
};

regression("failed shutdown terminates the owned process tree before removing state", async () => {
  const root = await mkdtemp("/tmp/fm-reg-");
  const script = join(root, "tree.ts");
  await writeFile(
    script,
    `import { spawn } from "node:child_process";
const child = spawn(process.execPath, ["-e", "process.stdin.resume()"], { stdio: ["pipe", "ignore", "inherit"] });
child.on("spawn", () => process.stdout.write(JSON.stringify({ pid: child.pid }) + "\\n"));
process.stdin.resume();`,
  );
  const child = Bun.spawn([process.execPath, script], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "inherit",
  });
  const reader = child.stdout.getReader();
  const ready = Schema.decodeUnknownSync(Schema.Struct({ pid: Schema.Int }))(
    JSON.parse(new TextDecoder().decode((await reader.read()).value)),
  );
  try {
    await expect(
      cleanupFixture(root, child.pid, async () => {
        throw new Error("daemon stop refused");
      }),
    ).rejects.toThrow("daemon stop refused");
    expect(exists(child.pid)).toBe(false);
    expect(exists(ready.pid)).toBe(false);
    await expect(stat(root)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    for (const pid of [child.pid, ready.pid]) if (exists(pid)) process.kill(pid, "SIGKILL");
    await child.exited;
    await reader.cancel();
    await rm(root, { recursive: true, force: true });
  }
});

regression("scratch Git ignores signing config and inherited repository selectors", async () => {
  const root = await mkdtemp("/tmp/fm-reg-");
  const config = join(root, "gitconfig");
  await writeFile(config, "[commit]\n  gpgsign = true\n[gpg]\n  program = /does-not-exist\n");
  try {
    const f = await fixture({
      ...process.env,
      GIT_CONFIG_GLOBAL: config,
      GIT_DIR: join(root, "wrong.git"),
      GIT_WORK_TREE: root,
    });
    try {
      const head = execFileSync("git", ["-C", f.worktree, "rev-parse", "--show-toplevel"], {
        env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
        encoding: "utf8",
      });
      expect(head.trim()).toBe(await realpath(f.worktree));
      expect(await readFile(join(f.worktree, ".git"), "utf8")).toContain("gitdir:");
    } finally {
      await f.cleanup();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
