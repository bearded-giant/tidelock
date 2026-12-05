import { execFileSync } from "node:child_process";
import { symlinkSync } from "node:fs";
import { join } from "node:path";
import { NodeFileSystem } from "@effect/platform-node";
import { Effect } from "effect";
import { posix } from "../../src/platform/posix";

export const testPlatform = posix;

export const daemonEndpoint = (home: string) =>
  testPlatform
    .daemonEndpoint(home)
    .pipe(
      Effect.flatMap((address) =>
        address === null
          ? Effect.die(new Error(`No daemon endpoint in ${home}`))
          : Effect.succeed(address),
      ),
    );
export const daemonEndpointPath = (home: string) =>
  Effect.runPromise(daemonEndpoint(home).pipe(Effect.provide(NodeFileSystem.layer)));

// Raw server fixtures publish an endpoint themselves. Real daemons claim it under their lock.
export const claimFixtureEndpoint = (home: string) => testPlatform.claimDaemonEndpoint(home);
export const claimFixtureEndpointPath = (home: string) =>
  Effect.runPromise(claimFixtureEndpoint(home).pipe(Effect.provide(NodeFileSystem.layer)));

// macOS's per-user temp directory can exceed the socket path limit.
export const testTempRoot = () => "/tmp";

export function executableOnPath(name: string) {
  const [first] = execFileSync("which", [name], { encoding: "utf8" }).trim().split("\n");
  if (!first) throw new Error(`${name} was not found on PATH`);
  return first;
}

// Vitest runs on Node, but the TypeScript daemon and CLI entry fixtures run on Bun.
export const bunExecutable = () =>
  process.versions.bun ? process.execPath : executableOnPath("bun");

/** Give launcher-identity tests an executable tidelock entry on their isolated PATH. */
export function tidelockAlias(directory: string) {
  symlinkSync(process.execPath, join(directory, "tidelock"));
  return process.execPath;
}

const shellQuote = (text: string) =>
  /^[a-zA-Z0-9_./:-]+$/.test(text) ? text : `'${text.replaceAll("'", "'\\''")}'`;

export const nextPrefix = (home: string, executable: readonly string[] = ["tidelock"]) =>
  `TIDELOCK_HOME=${shellQuote(home)} ${executable.map(shellQuote).join(" ")}`;

export const nodeSetup = (code: string) =>
  `"${process.execPath}" -e "eval(Buffer.from('${Buffer.from(code).toString("base64")}','base64').toString())"`;
