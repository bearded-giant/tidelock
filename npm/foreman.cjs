#!/usr/bin/env node
const { spawn } = require("node:child_process");
const { constants } = require("node:os");
const targets = require("./targets.cjs");

const target = `${process.platform}-${process.arch}`;
const packageName = `@steamfield/foreman-${target}`;
const platform = targets.find(({ id }) => id === target);
if (!platform) {
  console.error(`foreman: unsupported platform ${target}; no binary package ${packageName} is available.`);
  process.exit(1);
}

let binary;
try {
  binary = require.resolve(`${packageName}/bin/${platform.binary}`);
} catch (error) {
  if (error.code !== "MODULE_NOT_FOUND") throw error;
  console.error(
    `foreman: missing binary package ${packageName}. Reinstall @steamfield/foreman with optional dependencies enabled.`,
  );
  process.exit(1);
}

const child = spawn(binary, process.argv.slice(2), {
  stdio: "inherit",
  env: { ...process.env, FOREMAN_LAUNCHER: __filename },
});
const forward = (signal) => child.kill(signal);
// Windows delivers Ctrl+C and Ctrl+Break to every process on the console. Forwarding would
// terminate the binary mid-cleanup, so keep the launcher alive until the binary exits.
const interrupt = platform.os === "win32" ? () => {} : forward;
process.on("SIGINT", interrupt);
process.on("SIGTERM", forward);
if (platform.os === "win32") process.on("SIGBREAK", interrupt);
else process.on("SIGHUP", forward);
child.on("error", (error) => {
  console.error(`foreman: could not run ${packageName}: ${error.message}`);
  process.exitCode = 1;
});
child.on("exit", (code, signal) => {
  process.off("SIGINT", interrupt);
  process.off("SIGTERM", forward);
  if (platform.os === "win32") process.off("SIGBREAK", interrupt);
  else process.off("SIGHUP", forward);
  if (signal) {
    if (platform.os === "win32") {
      const number = constants.signals[signal];
      process.exitCode = number === undefined ? 1 : 128 + number;
      return;
    }
    // Node ignores some signals, so retain a failing status if re-emitting it returns.
    process.exitCode = 128 + constants.signals[signal];
    process.kill(process.pid, signal);
  } else process.exitCode = code ?? 1;
});
