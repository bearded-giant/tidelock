const { execFileSync } = require("node:child_process");
const { mkdirSync, readFileSync, readdirSync, writeFileSync } = require("node:fs");
const { join, resolve } = require("node:path");

const targets = require("./targets.cjs").map(({ id }) => id);
// What each npm failure code means in this pipeline, shown under the failure so a red run explains itself.
const hints = {
  EOTP: "npm asked for a one-time password, so this was not an OIDC publish. Check the package's Trusted Publisher (steamfield/foreman, release.yml) and that no NODE_AUTH_TOKEN is set.",
  ENEEDAUTH: "npm had no credentials. Trusted publishing needs `id-token: write` on the job and a Trusted Publisher on the package.",
  E401: "npm rejected the credentials. Check the package's Trusted Publisher (steamfield/foreman, release.yml).",
  E403: "npm refused this publish: the package's Trusted Publisher is missing or does not match this repository and workflow, or the version already exists.",
  E404: "npm returned 404 for a package that may exist: on publish this usually means the OIDC login failed, so check the package's Trusted Publisher matches this repository and workflow exactly (steamfield/foreman, release.yml, no environment) and that the runner npm is 11.5.1 or newer. It can also mean the scope does not exist or a new package was never published by hand.",
  E422: "npm rejected the provenance. Provenance needs a public repository and `id-token: write`.",
};

// A hung registry call fails the step instead of running until the job's timeout.
const timeouts = {
  view: Number(process.env.RELEASE_VIEW_TIMEOUT_MS ?? 60000),
  publish: Number(process.env.RELEASE_PUBLISH_TIMEOUT_MS ?? 300000),
  pack: 300000,
};

// Run npm and fail with the command, npm's own error lines and a hint, not a dump of the child process.
// stdout is kept on the error because `npm view --json` reports registry errors there.
function npm(args) {
  const timeout = timeouts[args[0]];
  try {
    return execFileSync("npm", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout, killSignal: "SIGKILL" });
  } catch (error) {
    const target = args.map((arg) => (arg.includes("/") ? arg.split("/").slice(-1)[0] : arg)).slice(0, 2).join(" ");
    if (error.code === "ETIMEDOUT") {
      const failure = new Error(
        `npm ${target} timed out after ${Math.round(timeout / 1000)}s. The registry is slow or unreachable; rerun the failed job.`,
        { cause: error },
      );
      failure.npmCode = "ETIMEDOUT";
      throw failure;
    }
    const stderr = String(error.stderr ?? "");
    const code = /^npm error code (\w+)/m.exec(stderr)?.[1];
    const lines = stderr
      .split("\n")
      .filter((line) => line.startsWith("npm error") && !line.startsWith("npm error code") && !line.includes("A complete log"))
      .map((line) => line.replace(/^npm error ?/, "").trim())
      .filter(Boolean)
      .slice(0, 6);
    const failure = new Error(
      [`npm ${target} failed${code ? ` (${code})` : ""}`, ...lines.map((line) => `  ${line}`), ...(hints[code] ? [`Hint: ${hints[code]}`] : [])].join("\n"),
      { cause: error },
    );
    failure.stdout = error.stdout;
    failure.npmCode = code;
    throw failure;
  }
}

function pack(source, destination) {
  mkdirSync(destination, { recursive: true });
  const packages = [...targets.map((target) => `foreman-${target}`), "foreman"].map((name) => {
    const [packed] = JSON.parse(npm(["pack", resolve(source, name), "--json", "--pack-destination", resolve(destination)]));
    return { name: packed.name, version: packed.version, filename: packed.filename, integrity: packed.integrity };
  });
  writeFileSync(join(destination, "packages.json"), JSON.stringify(packages));
}

// Failures worth another try: registry overload (429, 5xx), our own call timeout and network drops.
// Auth, 404 and anything else npm reports are answers, not hiccups, and fail at once.
const transient = /^(E429|E5\d\d|ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ENETUNREACH|EPIPE)$/;
const viewAttempts = Number(process.env.RELEASE_VIEW_ATTEMPTS ?? 4);
const retryBaseMs = Number(process.env.RELEASE_RETRY_BASE_MS ?? 5000);

// `npm view` is a read, so retrying it is safe. Backoff doubles from the base with full jitter
// (about 5s, 10s, 20s by default), keeping the worst case under a minute on top of the call timeouts.
// `npm publish` is never retried here: a rerun of the job re-checks the registry first.
function viewWithRetry(spec, field = "dist.integrity") {
  for (let attempt = 1; ; attempt++) {
    try {
      return npm(["view", spec, field, "--json"]);
    } catch (error) {
      const code = error.npmCode ?? registryCode(error);
      if (!transient.test(code ?? "") || attempt >= viewAttempts) {
        if (attempt > 1) error.message += `\n(gave up after ${attempt} attempts)`;
        throw error;
      }
      const delay = Math.round(Math.random() * retryBaseMs * 2 ** (attempt - 1));
      console.log(`npm view ${spec} failed with ${code}; retrying in ${Math.round(delay / 1000)}s (attempt ${attempt + 1} of ${viewAttempts}).`);
      sleep(delay);
    }
  }
}

function registryCode(error) {
  try {
    return JSON.parse(error.stdout).error?.code;
  } catch {
    return undefined;
  }
}

function publishedIntegrity(spec) {
  let output;
  try {
    output = viewWithRetry(spec);
  } catch (error) {
    // Only an explicit registry 404 means the version can be published.
    let diagnostic;
    try {
      diagnostic = JSON.parse(error.stdout);
    } catch {
      throw error;
    }
    if (diagnostic.error?.code === "E404") return null;
    throw error;
  }
  return JSON.parse(output);
}

// npm trusted publishing can only publish to a package that already exists, so a new package has to be
// published once by hand. Check every package before publishing any, so a missing one stops the
// release before it is half out instead of failing later with npm's misleading 404.
function preflight(names) {
  const missing = names.filter((name) => {
    try {
      viewWithRetry(name, "name");
      return false;
    } catch (error) {
      if (registryCode(error) === "E404") return true;
      throw error;
    }
  });
  if (missing.length > 0)
    throw new Error(
      `${missing.join(", ")} ${missing.length === 1 ? "has" : "have"} never been published to npm, and trusted publishing cannot create a package. Publish ${missing.length === 1 ? "it" : "each"} once by hand, add its Trusted Publisher on npmjs.com (steamfield/foreman, release.yml, Allow npm publish ticked), then rerun this job.`,
    );
}

const packageNames = () => [...targets.map((target) => `@steamfield/foreman-${target}`), "@steamfield/foreman"];

const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const specOf = (entry) => `${entry.name}@${entry.version}`;

// npm reports a publish well before the registry serves it, usually within 3-5 minutes. Wait for the
// first check, then poll. A different integrity is a real conflict and fails at once. With `required`
// false, a version npm accepted but the registry has not shown yet is a warning, not a failure.
function confirmPublished(entries, state, required) {
  if (entries.length === 0) return;
  const delay = Number(process.env.RELEASE_CONFIRM_DELAY_MS ?? 120000);
  const interval = Number(process.env.RELEASE_CONFIRM_INTERVAL_MS ?? 15000);
  const attempts = Number(process.env.RELEASE_CONFIRM_ATTEMPTS ?? 20);
  console.log(`Waiting for the registry to show ${entries.map(specOf).join(", ")}`);
  sleep(delay);
  let waiting = entries;
  for (let attempt = 1; ; attempt++) {
    waiting = waiting.filter((entry) => {
      const found = publishedIntegrity(specOf(entry));
      if (found === null) return true;
      if (found !== entry.integrity) throw new Error(`${specOf(entry)} is on npm with different contents than the build.`);
      console.log(`Confirmed ${specOf(entry)}`);
      state.unconfirmed.splice(state.unconfirmed.indexOf(specOf(entry)), 1);
      state.done.push(specOf(entry));
      return false;
    });
    if (waiting.length === 0) return;
    if (attempt >= attempts) {
      const specs = waiting.map(specOf).join(", ");
      const seconds = Math.round((delay + attempts * interval) / 1000);
      if (!required) {
        warn(
          "Release not yet visible on npm",
          `npm accepted ${specs} but the registry had not shown it after ${seconds}s. Check \`npm view ${waiting[0].name} version\` in a few minutes; rerun this job only if it never appears.`,
        );
        return;
      }
      throw new Error(
        `Could not confirm ${specs} on the registry after ${seconds}s. npm reported the publish, so rerun the job: it skips versions already published.`,
      );
    }
    sleep(interval);
  }
}

// Publish every entry not yet on npm, then wait for the registry to show them as a group.
function publishEntries(directory, entries, state, required) {
  const published = [];
  for (const entry of entries) {
    const spec = specOf(entry);
    const existing = publishedIntegrity(spec);
    if (existing === null) {
      console.log(`Publishing ${spec}`);
      try {
        process.stdout.write(npm(["publish", resolve(directory, entry.filename), "--provenance", "--access", "public"]));
      } catch (error) {
        // An earlier run published this version and the registry is not serving it yet.
        if (error.npmCode !== "E409") throw error;
        console.log(`${spec} was already published; waiting for the registry.`);
      }
      state.unconfirmed.push(spec);
      published.push(entry);
    } else if (existing !== entry.integrity)
      throw new Error(`${spec} is already on npm with different contents. Never republish a version: bump the patch and tag again.`);
    else {
      console.log(`Verified ${spec}; skipping publish.`);
      state.done.push(spec);
    }
  }
  confirmPublished(published, state, required);
}

// The platform packages go first and must be visible before the main package that depends on them.
// Nothing depends on the main package, so its own confirmation only warns.
function publish(directory) {
  const packages = JSON.parse(readFileSync(join(directory, "packages.json"), "utf8"));
  const expectedNames = packageNames();
  if (packages.length !== expectedNames.length || packages.some((entry, index) => entry.name !== expectedNames[index]))
    throw new Error(
      `Release must contain every platform package followed by the main package. Expected ${expectedNames.join(", ")}. Found ${packages.map(({ name }) => name).join(", ")}.`,
    );
  const expectedTarballs = packages.map(({ filename }) => filename);
  const tarballs = readdirSync(directory, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".tgz"))
    .map(({ name }) => name);
  const missing = expectedTarballs.filter((filename) => !tarballs.includes(filename));
  const extra = tarballs.filter((filename) => !expectedTarballs.includes(filename));
  if (missing.length || extra.length)
    throw new Error(
      [missing.length && `Missing tarballs: ${missing.join(", ")}.`, extra.length && `Unexpected tarballs: ${extra.join(", ")}.`].filter(Boolean).join(" "),
    );
  const state = { done: [], unconfirmed: [] };
  try {
    preflight(expectedNames);
    publishEntries(directory, packages.slice(0, -1), state, true);
    publishEntries(directory, packages.slice(-1), state, false);
  } catch (error) {
    const rest = packages.map(specOf).filter((spec) => !state.done.includes(spec) && !state.unconfirmed.includes(spec));
    const list = (items) => (items.length === 0 ? "none" : items.join(", "));
    throw new Error(
      `${error.message}\nOn npm: ${list(state.done)}.\nPublished but not yet visible: ${list(state.unconfirmed)}.\nNot published: ${list(rest)}.\nAfter fixing the cause, rerun the failed job: it skips what is already on npm.`,
      { cause: error },
    );
  }
}

function warn(title, message) {
  if (process.env.GITHUB_ACTIONS) console.log(`::warning title=${title}::${message}`);
  else console.log(`warning: ${message}`);
}

// One readable line group on stderr plus a GitHub annotation, instead of Node's stack trace.
function report(error) {
  const message = error instanceof Error ? error.message : String(error);
  if (process.env.GITHUB_ACTIONS) console.error(`::error title=Release publish failed::${message.replace(/\n/g, "%0A")}`);
  console.error(`release: ${message}`);
  process.exitCode = 1;
}

const [command, source, destination] = process.argv.slice(2);
try {
  if (command === "pack" && source && destination) pack(source, destination);
  else if (command === "publish" && source && !destination) publish(source);
  else if (command === "preflight" && !source) preflight(packageNames());
  else throw new Error("Usage: node npm/release.cjs pack <packages> <artifacts> | publish <artifacts> | preflight");
} catch (error) {
  report(error);
}
