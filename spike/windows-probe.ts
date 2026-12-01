// Throwaway probe for the Windows port (Phase 0). Deleted after the answers are recorded.
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { BunServices, BunSocket, BunSocketServer } from "@effect/platform-bun";
import { Effect, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

const out: Record<string, unknown> = {};
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "probe-"));
const bin = path.join(tmp, "bin");
fs.mkdirSync(bin);
fs.writeFileSync(path.join(bin, "hello.cmd"), "@echo off\r\necho hello [%*]\r\n");
const pathKey = Object.keys(process.env).find((k) => k.toUpperCase() === "PATH") ?? "PATH";
out.pathKey = pathKey;
const env = { ...process.env, [pathKey]: `${bin}${path.delimiter}${process.env[pathKey]}` };

const nodeTry = (cmd: string, args: string[]) => {
  const r = spawnSync(cmd, args, { env, encoding: "utf8" });
  return { status: r.status, stdout: r.stdout?.trim(), error: r.error?.message };
};
out.nodeBare = nodeTry("hello", ["a b", "c"]);
out.nodeCmd = nodeTry("hello.cmd", ["a b", "c"]);
out.nodeFull = nodeTry(path.join(bin, "hello.cmd"), ["a b", "c"]);
out.nodeGit = nodeTry("git", ["--version"]);

const effectTry = (cmd: string, args: string[]) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    return yield* spawner.string(ChildProcess.make(cmd, args, { env, extendEnv: false }));
  }).pipe(
    Effect.map((s) => ({ ok: s.trim() })),
    Effect.exit,
    Effect.map((exit) => (exit._tag === "Success" ? exit.value : { failed: String(exit.cause) })),
  );

const statOf = (p: string) => {
  const s = fs.statSync(p, { bigint: true });
  const n = fs.statSync(p);
  return {
    ino: String(s.ino),
    inoNum: n.ino,
    dev: String(s.dev),
    birthtimeMs: n.birthtimeMs,
    mode: n.mode.toString(8),
  };
};
const file = path.join(tmp, "a.txt");
fs.writeFileSync(file, "x");
out.statFile = statOf(file);
out.statFileAgain = statOf(file);
out.statDir = statOf(tmp);
fs.renameSync(file, path.join(tmp, "b.txt"));
out.statRenamed = statOf(path.join(tmp, "b.txt"));

try {
  const dbPath = path.join(tmp, "guard.sqlite");
  const a = new DatabaseSync(dbPath);
  a.exec("PRAGMA journal_mode = MEMORY; BEGIN EXCLUSIVE");
  const b = new DatabaseSync(dbPath);
  try {
    b.exec("PRAGMA journal_mode = MEMORY; BEGIN EXCLUSIVE");
    out.sqlite = "second lock SUCCEEDED (bad)";
  } catch (e) {
    out.sqlite = { secondLockErrcode: (e as { errcode?: number }).errcode, message: String(e) };
  }
  a.close();
  b.close();
} catch (e) {
  out.sqlite = { error: String(e) };
}

const pipe = `\\\\.\\pipe\\foreman-probe-${process.pid}`;
const socketProbe = Effect.gen(function* () {
  const missing = yield* Effect.scoped(
    BunSocket.makeNet({ path: `\\\\.\\pipe\\foreman-missing-${process.pid}` }).pipe(
      Effect.flatMap((s) => s.writer.pipe(Effect.flatMap((w) => w(new Uint8Array([1]))))),
      Effect.map(() => "connected?"),
      Effect.catch((e) =>
        Effect.succeed({
          error: String(e),
          cause: JSON.stringify(e, Object.getOwnPropertyNames(e)),
        }),
      ),
    ),
  );
  const server = yield* Effect.scoped(
    Effect.gen(function* () {
      const srv = yield* BunSocketServer.make({ path: pipe });
      return { address: srv.address };
    }),
  ).pipe(Effect.catch((e) => Effect.succeed({ error: String(e) })));
  return { missing, server };
});

const guard = <A>(label: string, effect: Effect.Effect<A, unknown>) =>
  effect.pipe(
    Effect.exit,
    Effect.map((exit) => {
      out[label] = exit._tag === "Success" ? exit.value : { failed: String(exit.cause) };
      return label;
    }),
  );
const program = Effect.gen(function* () {
  yield* guard("effectBare", effectTry("hello", ["a b", "c"]));
  yield* guard("effectCmd", effectTry("hello.cmd", ["a b", "c"]));
  yield* guard("effectFull", effectTry(path.join(bin, "hello.cmd"), ["a b", "c"]));
  yield* guard("effectGit", effectTry("git", ["--version"]));
  yield* guard("gitToplevel", effectTry("git", ["rev-parse", "--show-toplevel"]));
  out.cwd = process.cwd();
  out.realCwd = fs.realpathSync(process.cwd());
  yield* guard("sockets", socketProbe);
});
await Effect.runPromise(program.pipe(Effect.provide(BunServices.layer))).catch((e) => {
  out.programDefect = String(e);
});
out.home = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, homedir: os.homedir() };
out.comspec = process.env.ComSpec;
console.log(JSON.stringify(out, null, 2));
void Stream;
