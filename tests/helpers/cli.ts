import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NodeServices, NodeSocket, NodeSocketServer } from "@effect/platform-node";
import { Effect, Layer } from "effect";
import { onTestFinished } from "vitest";
import { DaemonSockets } from "../../src/daemon/sockets";
import { jsonRequested, main } from "../../src/main";
import { CurrentPlatform, type Platform, platformFor } from "../../src/platform";
import { AppLayer, runInvocation } from "../../src/runtime";
import { Host } from "../../src/services/host";
import type { Writer } from "../../src/services/output";
import { systemEnvironment } from "./platform";

// SocketServer.make completes when the real listener is bound.
export const listeningSockets = (ready: Effect.Effect<unknown>) =>
  DaemonSockets.layer({
    connect: (path) => NodeSocket.makeNet({ path }),
    listen: (path) => NodeSocketServer.make({ path }).pipe(Effect.tap(() => ready)),
  });

export async function tempDir() {
  const dir = await mkdtemp(join(tmpdir(), "cli-test-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

export const ndjson = (text: string): unknown[] =>
  text.trim()
    ? text
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as unknown)
    : [];

export async function runCli(
  args: readonly string[],
  options: {
    home?: string;
    env?: Readonly<Record<string, string | undefined>>;
    program?: Parameters<typeof main>[1];
    stdout?: Writer;
    stderr?: Writer;
    executable?: readonly string[];
    signal?: AbortSignal;
    /** Runs the CLI with another OS's conventions, such as platformFor("win32"). */
    os?: Platform;
  } = {},
) {
  const home = options.home ?? (await tempDir());
  const env = {
    ...systemEnvironment(),
    HOME: home,
    CODEX_BIN: join(home, "missing-codex"),
    ...options.env,
  };
  let stdout = "";
  let stderr = "";
  const app = AppLayer(
    env,
    jsonRequested(args),
    options.stdout ??
      (async (text) => {
        stdout += text;
      }),
    options.stderr ??
      (async (text) => {
        stderr += text;
      }),
  );
  const platform = Layer.mergeAll(
    NodeServices.layer,
    DaemonSockets.layer({
      connect: (path) => NodeSocket.makeNet({ path }),
      listen: (path) => NodeSocketServer.make({ path }),
    }),
    Host.layer({
      name: "test-cli",
      version: "dev",
      build: "test",
      platform: "test",
      compiled: false,
      executable: options.executable ?? [process.execPath],
      pid: process.pid,
    }),
  );
  const status = await runInvocation(
    main(args, options.program).pipe(
      Effect.provide(app),
      Effect.provide(platform),
      Effect.scoped,
      Effect.provideService(CurrentPlatform, options.os ?? platformFor(process.platform)),
    ),
    options.signal,
  );
  return { status, stdout, stderr };
}
