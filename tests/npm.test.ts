import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { constants as fsConstants } from "node:fs";
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { constants, tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { Schema } from "effect";
import { afterAll, beforeAll, expect, it, onTestFinished, vi } from "vitest";
import targets from "../npm/targets.cjs";
import manifest from "../package.json";
import { platformManifest } from "../scripts/build";
import { DoctorResult } from "../src/schemas/doctor";

const exec = promisify(execFile);
const repo = resolve(".");
const target = `${process.platform}-${process.arch}`;
const packageName = `@steamfield/foreman-${target}`;
const packResult = Schema.Array(Schema.Struct({ filename: Schema.String }));
const daemonHomes = new Set<string>();
const windows = process.platform === "win32";
let root: string;
let installed: string;
let native: string;
let env: NodeJS.ProcessEnv;

// Windows runs npm's .cmd shims only through cmd.exe; quote each argument the way cmd expects.
function commandLine(command: string, args: string[]): [string, string[], boolean] {
  if (!windows || command.endsWith(".exe")) return [command, args, false];
  // A quoted bare name breaks %~dp0 inside the .cmd, so quote the command only when it needs it.
  const name = command.includes(" ") ? `"${command}"` : command;
  const line = [name, ...args.map((part) => `"${part}"`)].join(" ");
  return [process.env.ComSpec ?? "cmd.exe", ["/d", "/s", "/c", `"${line}"`], true];
}

async function run(command: string, args: string[], cwd = root, environment = env) {
  try {
    const [file, argv, windowsVerbatimArguments] = commandLine(command, args);
    const result = await exec(file, argv, {
      cwd,
      env: environment,
      timeout: 60_000,
      windowsVerbatimArguments,
    });
    return { status: 0, stdout: result.stdout, stderr: result.stderr };
  } catch (error) {
    if (
      !(error instanceof Error) ||
      !("code" in error) ||
      typeof error.code !== "number" ||
      !("stdout" in error) ||
      typeof error.stdout !== "string" ||
      !("stderr" in error) ||
      typeof error.stderr !== "string"
    )
      throw error;
    return { status: error.code, stdout: error.stdout, stderr: error.stderr };
  }
}

function processAlive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ESRCH") return false;
    throw error;
  }
}

async function stopDaemonHomes(homes: readonly string[]) {
  const results = await Promise.allSettled(
    homes.map(async (home) => {
      const environment = { ...env, FOREMAN_HOME: home };
      const diagnostic = await run(native, ["doctor", "--json"], root, environment);
      expect(diagnostic.status).toBe(0);
      const { daemon } = Schema.decodeUnknownSync(DoctorResult)(JSON.parse(diagnostic.stdout));
      expect(daemon.state).not.toBe("unavailable");
      expect(await run(native, ["daemon", "stop"], root, environment)).toMatchObject({
        status: 0,
        stderr: "",
      });
      if (daemon.state === "running")
        await vi.waitFor(() => expect(processAlive(daemon.pid)).toBe(false), {
          timeout: 5000,
          interval: 10,
        });
      daemonHomes.delete(home);
    }),
  );
  const errors = results
    .filter((result) => result.status === "rejected")
    .map((result) => result.reason);
  if (errors.length) throw new AggregateError(errors, "Could not stop npm test daemons");
}

async function withDaemonHomes(homes: readonly string[], body: () => Promise<void>) {
  for (const home of homes) daemonHomes.add(home);
  const cleanup = () => stopDaemonHomes(homes.filter((home) => daemonHomes.has(home)));
  onTestFinished(cleanup);
  const outcome = await Promise.allSettled([body()]);
  const cleaned = await Promise.allSettled([cleanup()]);
  const errors = [...outcome, ...cleaned]
    .filter((result) => result.status === "rejected")
    .map((result) => result.reason);
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) throw new AggregateError(errors, "npm assertion and cleanup failed");
}

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "foreman-npm-"));
  env = {
    HOME: root,
    PATH: process.env.PATH,
    SYSTEMROOT: process.env.SYSTEMROOT,
    FOREMAN_HOME: join(root, "state"),
    CODEX_HOME: join(root, "codex"),
    CODEX_BIN: join(root, "missing-codex"),
    LOG_LEVEL: "none",
    npm_config_cache: join(root, "cache"),
    npm_config_offline: "true",
    npm_config_audit: "false",
    npm_config_fund: "false",
    CI: "1",
  };
  expect(await run("bun", ["scripts/build.ts", "--npm-host"], repo)).toMatchObject({ status: 0 });
  const tarballs: string[] = [];
  for (const cwd of [join(repo, "dist/npm/foreman"), join(repo, "dist/npm", `foreman-${target}`)]) {
    const packed = await run("npm", ["pack", "--json", "--pack-destination", root], cwd);
    expect(packed.status, packed.stderr).toBe(0);
    const [result] = Schema.decodeUnknownSync(packResult)(JSON.parse(packed.stdout));
    if (!result) throw new Error("npm pack returned no tarball");
    tarballs.push(join(root, result.filename));
  }
  const prefix = join(root, "prefix with spaces");
  if (windows) {
    // Node's own folder holds node.exe and npm.cmd; Git's cmd folder holds only git.exe. Neither has Bun.
    const git = await run("where.exe", ["git"], root, process.env);
    expect(git.status, git.stderr).toBe(0);
    env.PATH = [
      dirname(process.execPath),
      dirname(git.stdout.split(/\r?\n/)[0] ?? ""),
      join(process.env.SystemRoot ?? "C:\\Windows", "System32"),
    ].join(delimiter);
    env.PATHEXT = process.env.PATHEXT;
    env.ComSpec = process.env.ComSpec;
    env.USERPROFILE = root;
    await expect(exec("bun", ["--version"], { env })).rejects.toMatchObject({ code: "ENOENT" });
    const installation = await run("npm", ["install", "-g", "--prefix", prefix, ...tarballs]);
    expect(installation.status, installation.stderr).toBe(0);
    // npm's Windows layout: shims in the prefix, packages under node_modules.
    installed = join(prefix, "foreman.cmd");
    native = join(prefix, "node_modules", packageName, "bin", "foreman.exe");
    return;
  }
  const npmCli = await run("npm", [
    "exec",
    "--offline",
    "--call",
    "node -p process.env.npm_execpath",
  ]);
  expect(npmCli.status, npmCli.stderr).toBe(0);
  const runtimeBin = join(root, "runtime-bin");
  await mkdir(runtimeBin);
  await symlink(process.execPath, join(runtimeBin, "node"));
  await symlink(npmCli.stdout.trim(), join(runtimeBin, "npm"));
  // Group discovery needs Git; keep Bun absent to exercise the packed native install.
  const git = await run("which", ["git"]);
  expect(git.status, git.stderr).toBe(0);
  await symlink(git.stdout.trim(), join(runtimeBin, "git"));
  env.PATH = runtimeBin;
  await expect(exec("bun", ["--version"], { env })).rejects.toMatchObject({ code: "ENOENT" });
  const installation = await run("npm", ["install", "-g", "--prefix", prefix, ...tarballs]);
  expect(installation.status, installation.stderr).toBe(0);
  expect(installation.stderr).not.toContain("prepare");
  const published: unknown = JSON.parse(
    await readFile(join(prefix, "lib/node_modules/@steamfield/foreman/package.json"), "utf8"),
  );
  expect(published).not.toHaveProperty("scripts");
  expect(published).not.toHaveProperty("dependencies");
  expect(published).not.toHaveProperty("devDependencies");
  installed = join(prefix, "bin/foreman");
  native = join(prefix, "lib/node_modules", packageName, "bin/foreman");
}, 120_000);

afterAll(async () => {
  if (root) {
    await stopDaemonHomes([...daemonHomes]);
    await rm(root, { recursive: true, force: true });
  }
});

it("lists exactly the supported platform dependencies at the main version", () => {
  expect(manifest.optionalDependencies).toEqual(
    Object.fromEntries(targets.map(({ id }) => [`@steamfield/foreman-${id}`, manifest.version])),
  );
});

it("targets Bun's Windows x64 compiler and packages its .exe", () => {
  const target = targets.find(({ id }) => id === "win32-x64");
  if (!target) throw new Error("Missing win32-x64 build target");
  expect(target.bunTarget).toBe("bun-windows-x64");
  expect(platformManifest(target, manifest.version)).toEqual({
    name: "@steamfield/foreman-win32-x64",
    version: manifest.version,
    description: "foreman native binary for win32-x64",
    license: manifest.license,
    repository: manifest.repository,
    os: ["win32"],
    cpu: ["x64"],
    files: ["bin/foreman.exe", "LICENSE"],
  });
});

function runBuild(args: string[], cwd = root, bunArgs: string[] = []) {
  return run("bun", [...bunArgs, join(repo, "scripts/build.ts"), ...args], cwd, {
    ...env,
    PATH: process.env.PATH,
  });
}

it("rejects an unknown build flag", async () => {
  const result = await runBuild(["--unknown"]);
  expect(result).toMatchObject({ status: 1, stdout: "" });
  expect(result.stderr).toContain("error: Usage: bun scripts/build.ts [--all | --npm-host]");
});

it("rejects a host npm build for an unsupported platform", async () => {
  const preload = join(root, "freebsd.cjs");
  await writeFile(
    preload,
    'Object.defineProperty(process, "platform", { value: "freebsd" });\n' +
      'Object.defineProperty(process, "arch", { value: "x64" });\n',
  );
  const result = await runBuild(["--npm-host"], root, ["--preload", preload]);
  expect(result).toMatchObject({ status: 1, stdout: "" });
  expect(result.stderr).toContain("error: Unsupported npm build target: freebsd-x64");
});

it("rejects an npm platform dependency at a different version", async () => {
  const fixture = join(root, "version-mismatch");
  await mkdir(fixture);
  await writeFile(
    join(fixture, "package.json"),
    JSON.stringify({
      ...manifest,
      optionalDependencies: {
        ...manifest.optionalDependencies,
        "@steamfield/foreman-win32-x64": "0.0.0",
      },
    }),
  );
  const result = await runBuild(["--all"], fixture);
  expect(result).toMatchObject({ status: 1, stdout: "" });
  expect(result.stderr).toContain(
    `error: @steamfield/foreman-win32-x64 must use the main package version ${manifest.version}`,
  );
});

it("packed npm launcher preserves native version, doctor output and usage failures", async () => {
  const version = await run(installed, ["--version"]);
  expect(version).toEqual(await run(native, ["--version"]));
  expect(version).toMatchObject({
    status: 0,
    stdout: `foreman v${manifest.version}\n`,
    stderr: "",
  });
  const doctor = await run(installed, ["doctor", "--json"]);
  expect(doctor).toEqual(await run(native, ["doctor", "--json"]));
  expect(doctor).toMatchObject({ status: 0, stderr: "" });
  expect(Schema.decodeUnknownSync(DoctorResult)(JSON.parse(doctor.stdout))).toMatchObject({
    name: "foreman",
    version: manifest.version,
    compiled: true,
  });
  const args = ["doctor", "argument with spaces", "--json"];
  const failed = await run(installed, args);
  expect(failed).toEqual(await run(native, args));
  expect(failed).toMatchObject({ status: 2, stdout: "" });
  expect(JSON.parse(failed.stderr)).toEqual({
    error: {
      tag: "Usage",
      message: "Invalid command. Run --help for usage.",
      detail: 'Unexpected positional argument: "argument with spaces"',
      retryable: false,
    },
  });
});

// The printed continuation is sh syntax, run by /bin/sh, or on Windows by Git Bash (Claude Code's shell).
it("packed install works on PATH from a scratch directory", async () => {
  const pathEnv = {
    ...env,
    PATH: `${dirname(installed)}${delimiter}${env.PATH}`,
    FOREMAN_LAUNCHER: "/ignored/inherited-launcher",
  };
  await withDaemonHomes([env.FOREMAN_HOME ?? "", join(root, "wrong-home")], async () => {
    const help = await run("foreman", ["--help"], root, pathEnv);
    expect(help).toMatchObject({ status: 0, stderr: "" });
    expect(help.stdout).toContain("foreman");
    const doctor = await run("foreman", ["doctor"], root, pathEnv);
    expect(doctor).toMatchObject({ status: 0, stderr: "" });
    expect(doctor.stdout).toContain("not running");
    expect(doctor.stdout).toContain("foreman on PATH is this binary: true");
    const diagnostic = await run("foreman", ["doctor", "--json"], root, pathEnv);
    expect(JSON.parse(diagnostic.stdout)).toMatchObject({ foremanOnPath: true });
    const waiting = await run("foreman", ["wait", "--all", "--timeout", "0ms"], root, pathEnv);
    expect(waiting).toMatchObject({ status: 0, stderr: "" });
    const next = waiting.stdout.trimEnd().split("\n").at(-1)?.slice("next: ".length);
    expect(next).toMatch(/^FOREMAN_HOME=\S+ foreman wait /);
    if (!next) throw new Error("No continuation printed");
    const continued = await run(await shell(), ["-c", next], root, {
      ...pathEnv,
      FOREMAN_HOME: join(root, "wrong-home"),
    });
    expect(continued).toMatchObject({ status: 0, stderr: "" });
    // The same home again, quoted the same way.
    expect(continued.stdout).toContain(`${next.split(" foreman wait ")[0]} foreman wait `);
  });
});

it("packed-install cleanup stops both homes after an assertion fails", async () => {
  const homes = [join(root, "a"), join(root, "b")];
  const pids: number[] = [];
  onTestFinished(() => stopDaemonHomes(homes));
  await expect(
    withDaemonHomes(homes, async () => {
      for (const home of homes) {
        const environment = { ...env, FOREMAN_HOME: home };
        expect(
          await run(installed, ["wait", "--all", "--timeout", "0ms"], root, environment),
        ).toMatchObject({ status: 0 });
        const diagnostic = await run(installed, ["doctor", "--json"], root, environment);
        const { daemon } = Schema.decodeUnknownSync(DoctorResult)(JSON.parse(diagnostic.stdout));
        expect(daemon.state).toBe("running");
        if (daemon.state === "running") pids.push(daemon.pid);
      }
      expect.fail("simulated assertion failure");
    }),
  ).rejects.toThrow("simulated assertion failure");
  expect(pids).toHaveLength(2);
  for (const pid of pids) expect(processAlive(pid)).toBe(false);
});

// Git Bash sits beside Git's cmd folder; System32's bash.exe would be WSL instead.
async function shell() {
  if (!windows) return "/bin/sh";
  const git = await run("where.exe", ["git"], root, process.env);
  return join(dirname(dirname(git.stdout.split(/\r?\n/)[0] ?? "")), "bin", "bash.exe");
}

async function copyLauncher(directory: string) {
  const launcher = join(directory, "foreman.cjs");
  await mkdir(directory, { recursive: true });
  await Promise.all(
    ["foreman.cjs", "targets.cjs"].map((file) =>
      copyFile(join(repo, "npm", file), join(directory, file)),
    ),
  );
  return launcher;
}

// Node arguments that run the launcher as if on Windows x64.
function windowsLauncherArgs(launcher: string, args: string[], afterLaunch = "") {
  return [
    "-e",
    'Object.defineProperty(process, "platform", { value: "win32" });\n' +
      'Object.defineProperty(process, "arch", { value: "x64" });\n' +
      `process.argv.splice(1, 0, ${JSON.stringify(launcher)}); require(process.argv[1]);\n` +
      afterLaunch,
    "--",
    ...args,
  ];
}

function runWindowsLauncher(launcher: string, args: string[]) {
  return run(process.execPath, windowsLauncherArgs(launcher, args));
}

it("launcher runs bin/foreman.exe for Windows x64", async () => {
  const fixture = join(root, "windows-launcher");
  const launcher = await copyLauncher(fixture);
  const binary = join(fixture, "node_modules/@steamfield/foreman-win32-x64/bin/foreman.exe");
  await mkdir(dirname(binary), { recursive: true });
  await copyFile(process.execPath, binary, fsConstants.COPYFILE_FICLONE);
  expect(
    await runWindowsLauncher(launcher, [
      "-p",
      "JSON.stringify([require('node:path').basename(process.execPath), ...process.argv.slice(1)])",
      "--",
      "argument with spaces",
    ]),
  ).toEqual({ status: 0, stdout: '["foreman.exe","argument with spaces"]\n', stderr: "" });
});

// POSIX provides child exit by signal for the simulated Windows launcher.
it.skipIf(windows)("Windows launcher reports a child's signal as an exit code", async () => {
  const fixture = join(root, "windows-signal");
  const launcher = await copyLauncher(fixture);
  const binary = join(fixture, "node_modules/@steamfield/foreman-win32-x64/bin/foreman.exe");
  await mkdir(dirname(binary), { recursive: true });
  await writeFile(binary, "#!/bin/sh\nkill -TERM $$\n", { mode: 0o755 });
  expect(await runWindowsLauncher(launcher, [])).toEqual({
    status: 128 + constants.signals.SIGTERM,
    stdout: "",
    stderr: "",
  });
});

// POSIX delivers SIGINT to the launcher alone here; Windows would send Ctrl+C to the whole console.
it.skipIf(windows)(
  "Windows launcher leaves Ctrl+C and Ctrl+Break to the binary and waits for it",
  async () => {
    const fixture = join(root, "windows-interrupt");
    const launcher = await copyLauncher(fixture);
    const binary = join(fixture, "node_modules/@steamfield/foreman-win32-x64/bin/foreman.exe");
    await mkdir(dirname(binary), { recursive: true });
    await writeFile(
      binary,
      `#!${process.execPath}
console.log("ready");
setTimeout(() => console.log("done"), 500);
`,
      { mode: 0o755 },
    );
    // POSIX has no SIGBREAK. Emit the Node event when the real SIGINT arrives.
    const observeBreak = `
process.once("SIGINT", () => console.log("break handled:", process.emit("SIGBREAK")));
process.once("beforeExit", () => console.log("break listeners:", process.listenerCount("SIGBREAK")));
`;
    const child = spawn(process.execPath, windowsLauncherArgs(launcher, [], observeBreak), {
      cwd: root,
      env,
      stdio: "pipe",
      timeout: 5000,
      killSignal: "SIGKILL",
    });
    onTestFinished(() => {
      child.kill("SIGKILL");
    });
    const closed = once(child, "close", { signal: AbortSignal.timeout(5000) });
    let stdout = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
    });
    await once(child.stdout, "data", { signal: AbortSignal.timeout(5000) });
    child.kill("SIGINT");
    expect(await closed).toEqual([0, null]);
    expect(stdout).toBe("ready\nbreak handled: true\ndone\nbreak listeners: 0\n");
  },
);

it("launcher names the missing package and unsupported platform", async () => {
  const launcher = await copyLauncher(join(root, "isolated"));
  expect(await runWindowsLauncher(launcher, ["--version"])).toEqual({
    status: 1,
    stdout: "",
    stderr:
      "foreman: missing binary package @steamfield/foreman-win32-x64. Reinstall @steamfield/foreman with optional dependencies enabled.\n",
  });
  const unsupported = await run(process.execPath, [
    "-e",
    `Object.defineProperty(process, "platform", { value: "freebsd" }); require(${JSON.stringify(launcher)});`,
  ]);
  expect(unsupported).toEqual({
    status: 1,
    stdout: "",
    stderr: `foreman: unsupported platform freebsd-${process.arch}; no binary package @steamfield/foreman-freebsd-${process.arch} is available.\n`,
  });
});

// The executable fixture uses a POSIX shebang, chmod and SIGHUP.
it.skipIf(windows)("launcher forwards stdin, arguments, exit codes and signals", async () => {
  const fixture = join(root, "signals");
  const launcher = await copyLauncher(fixture);
  const binary = join(fixture, "node_modules", packageName, "bin/foreman");
  await mkdir(dirname(binary), { recursive: true });
  await writeFile(
    binary,
    `#!${process.execPath}
process.stdin.once("data", (data) => {
  console.error(data.toString().trim());
  console.log(JSON.stringify(process.argv.slice(2)));
  process.exit(42);
});
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(signal, () => {
    console.error("forwarded " + signal);
    process.removeAllListeners(signal);
    process.kill(process.pid, signal);
  });
}
console.log("ready:" + process.pid);
`,
  );
  await chmod(binary, 0o755);
  const child = spawn(process.execPath, [launcher, "argument with spaces", "literal;$value"], {
    cwd: root,
    env,
    stdio: "pipe",
    timeout: 5000,
    killSignal: "SIGKILL",
  });
  const closed = once(child, "close");
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => {
    stdout += chunk.toString();
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk.toString();
  });
  child.stdin.end("stdin passed through\n");
  expect(await closed).toEqual([42, null]);
  expect(stdout).toMatch(/^ready:\d+\n\["argument with spaces","literal;\$value"\]\n$/);
  expect(stderr).toBe("stdin passed through\n");

  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    const signalled = spawn(process.execPath, [launcher], {
      cwd: root,
      env,
      stdio: "pipe",
      timeout: 5000,
      killSignal: "SIGKILL",
    });
    const exited = once(signalled, "close", { signal: AbortSignal.timeout(5000) });
    let signalError = "";
    let pid: number | undefined;
    signalled.stderr.on("data", (chunk) => {
      signalError += chunk.toString();
    });
    onTestFinished(() => {
      signalled.kill("SIGKILL");
      if (pid !== undefined) {
        try {
          process.kill(pid, "SIGKILL");
        } catch (error) {
          if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) throw error;
        }
      }
    });
    const [ready] = await once(signalled.stdout, "data", { signal: AbortSignal.timeout(5000) });
    pid = Schema.decodeUnknownSync(Schema.NumberFromString)(ready.toString().trim().split(":")[1]);
    signalled.kill(signal);
    expect(await exited).toEqual([null, signal]);
    expect(signalError).toBe(`forwarded ${signal}\n`);
  }
});

// The executable fixture uses a POSIX shell, chmod and SIGXFSZ.
it.skipIf(windows)(
  "launcher exits nonzero when Node ignores a child's termination signal",
  async () => {
    const fixture = join(root, "signal-exit");
    const launcher = await copyLauncher(fixture);
    const binary = join(fixture, "node_modules", packageName, "bin/foreman");
    await mkdir(dirname(binary), { recursive: true });
    await writeFile(binary, "#!/bin/sh\nkill -XFSZ $$\n");
    await chmod(binary, 0o755);
    expect(await run(process.execPath, [launcher])).toEqual({
      status: 128 + constants.signals.SIGXFSZ,
      stdout: "",
      stderr: "",
    });
  },
);
