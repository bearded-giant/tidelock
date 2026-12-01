import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { tempDir } from "./helpers/cli";
import { fixtureExecutable, testTempRoot } from "./helpers/platform";

it("uses a short POSIX root and the system temp directory on Windows", () => {
  expect(testTempRoot("darwin")).toBe("/tmp");
  expect(testTempRoot("linux")).toBe("/tmp");
  expect(testTempRoot("win32")).toBe(tmpdir());
});

it("launches a Windows fixture with quoted paths and forwards its arguments", async () => {
  const root = await tempDir();
  const script = "C:\\Test Fixtures\\provider 100%\\agy.mjs";
  const runtime = "C:\\Program Files\\nodejs\\node.exe";
  expect(fixtureExecutable(root, script, "linux", runtime)).toBe(script);
  const launcher = fixtureExecutable(root, script, "win32", runtime);
  expect(launcher).toBe(join(root, "agy.mjs.cmd"));
  expect(await readFile(launcher, "utf8")).toBe(
    '@echo off\r\n"C:\\Program Files\\nodejs\\node.exe" "C:\\Test Fixtures\\provider 100%%\\agy.mjs" %*\r\n',
  );
});
