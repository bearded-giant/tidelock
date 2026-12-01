import { execFileSync } from "node:child_process";
import { symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import { NodeFileSystem } from "@effect/platform-node";
import { Effect, type FileSystem, type PlatformError } from "effect";
import { platformFor } from "../../src/platform";

export const testPlatform = platformFor(process.platform);

// Accept the current worktree's synchronous lookup and the target branch's token-backed lookup.
const endpointEffect = (
  address: string | Effect.Effect<string, PlatformError.PlatformError, FileSystem.FileSystem>,
) => (typeof address === "string" ? Effect.succeed(address) : address);
export const daemonEndpoint = (home: string) => endpointEffect(testPlatform.daemonEndpoint(home));
export const daemonEndpointPath = (home: string) =>
  Effect.runPromise(daemonEndpoint(home).pipe(Effect.provide(NodeFileSystem.layer)));

// macOS's per-user temp directory can exceed the socket path limit.
export const testTempRoot = (os: string = process.platform) => (os === "win32" ? tmpdir() : "/tmp");

/** Install the launcher in a directory owned and cleaned up by the caller. */
export function fixtureExecutable(
  directory: string,
  script: string,
  os: string = process.platform,
  runtime = process.execPath,
) {
  if (os !== "win32") return script;
  const name = win32.basename(script);
  const command = name === "main.mjs" ? win32.basename(win32.dirname(script)) : name;
  const launcher = join(directory, `${command}.cmd`);
  const quote = (path: string) => `"${path.replaceAll("%", "%%")}"`;
  writeFileSync(launcher, `@echo off\r\n${quote(runtime)} ${quote(script)} %*\r\n`);
  return launcher;
}

/** Only pass through system variables needed by Windows process startup. */
export const systemEnvironment = (): Record<string, string> => {
  if (process.platform !== "win32") return {};
  return Object.fromEntries(
    ["SystemRoot", "ComSpec", "PATHEXT", "WINDIR", "TEMP", "TMP"].flatMap((name) => {
      const value = process.env[name];
      return value === undefined ? [] : [[name, value]];
    }),
  );
};

export const testPath = (posix: string, ...prepend: string[]) =>
  process.platform === "win32"
    ? [...prepend, testPlatform.envValue(process.env, "PATH") ?? ""].join(";")
    : posix;

export function executableOnPath(name: string) {
  const command = process.platform === "win32" ? "where.exe" : "which";
  const [first] = execFileSync(command, [name], { encoding: "utf8" }).trim().split(/\r?\n/);
  if (!first) throw new Error(`${name} was not found on PATH`);
  return first;
}

// Vitest runs on Node, but the TypeScript daemon and CLI entry fixtures run on Bun.
export const bunExecutable = () =>
  process.versions.bun ? process.execPath : executableOnPath("bun");

/** Give launcher-identity tests an executable foreman entry on their isolated PATH. */
export function foremanAlias(directory: string) {
  if (testPlatform.endpointIsFile) {
    const alias = join(directory, "foreman");
    symlinkSync(process.execPath, alias);
    return process.execPath;
  }
  const alias = join(directory, "foreman.cmd");
  writeFileSync(alias, `@echo off\r\n"${process.execPath}" %*\r\n`);
  return alias;
}

const shellQuote = (text: string) =>
  /^[a-zA-Z0-9_./:-]+$/.test(text) ? text : `'${text.replaceAll("'", "'\\''")}'`;

export const nextPrefix = (home: string, executable: readonly string[] = ["foreman"]) =>
  `FOREMAN_HOME=${shellQuote(home)} ${executable.map(shellQuote).join(" ")}`;

// Git Bash is only the CI runner shell. Foreman sends setup to cmd.exe on Windows.
export const nodeSetup = (code: string) =>
  `"${process.execPath}" -e "eval(Buffer.from('${Buffer.from(code).toString("base64")}','base64').toString())"`;
