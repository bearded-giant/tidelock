import { join } from "node:path";
import { NodeServices } from "@effect/platform-node";
import { assert, it } from "@effect/vitest";
import { DateTime, Effect, FileSystem, Logger, References, Schema } from "effect";
import { TestClock } from "effect/testing";
import { diskOverview } from "../src/core/runs/disk-overview";
import { readHistory } from "../src/core/runs/history";
import { readHistoryEvents } from "../src/core/runs/history-events";
import * as Store from "../src/core/runs/store";
import { CurrentPlatform, platformFor } from "../src/platform";
import { RunName, RunRecord } from "../src/schemas/daemon";

const at = DateTime.makeUnsafe("2026-11-16T12:00:00Z");
const record = (name: string, state: RunRecord["state"]): RunRecord => ({
  name: Schema.decodeUnknownSync(RunName)(name),
  threadId: null,
  group: "/repos/example",
  worktree: "/repos/example/work/unit",
  baseCommit: "abc",
  model: "gpt-6.1-sol",
  effort: "high",
  tier: "fast",
  sandbox: "danger-full-access",
  questionTimeoutMs: 60_000,
  state,
  turns: 3,
  turnKind: "start",
  activeTurnId: null,
  turnBudgetMs: 30_000,
  turnStartedAt: at,
  restoreSandbox: false,
  tokens: { input: 10, output: 5, cachedInput: 2, reasoningOutput: 1 },
  failure: null,
  warnings: [],
  createdAt: at,
  updatedAt: at,
});

const save = Effect.fnUntraced(function* (home: string, saved: RunRecord, archived = false) {
  const fs = yield* FileSystem.FileSystem;
  const dir = join(home, `runs/${saved.name}`);
  yield* fs.makeDirectory(dir, { recursive: true });
  yield* Store.writeRun(dir, saved);
  return archived ? yield* Store.archiveRun(home, saved.name) : dir;
});

const withLogs = Effect.fnUntraced(function* (home: string, limit: number) {
  const logs: {
    level: string;
    message: unknown;
    annotations: Readonly<Record<string, unknown>>;
  }[] = [];
  const logger = Logger.make((input) => {
    logs.push({
      level: input.logLevel,
      message: input.message,
      annotations: input.fiber.getRef(References.CurrentLogAnnotations),
    });
  });
  const result = yield* readHistory(home, limit).pipe(
    Effect.provide(Logger.layer([logger])),
    Effect.provideService(References.MinimumLogLevel, "Debug"),
  );
  return { ...result, logs };
});

it.effect("merges archived and inactive current runs newest-ended first", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const home = yield* fs.makeTempDirectoryScoped();
    const expected = [];
    for (const [name, state, archived, time] of [
      ["old", "idle", true, 1000],
      ["current", "idle", false, 2000],
      ["new", "failed", true, 3000],
    ] as const) {
      const saved = { ...record(name, state), updatedAt: DateTime.makeUnsafe(time) };
      const dir = yield* save(home, saved, archived);
      expected.push({
        name: saved.name,
        repo: "example",
        title: null,
        state,
        archived,
        model: saved.model,
        effort: saved.effort,
        createdAt: at,
        endedAt: saved.updatedAt,
        turns: 3,
        tokensTotal: 15,
        commands: { total: 0, failed: 0 },
        filesWritten: 0,
        dir,
      });
    }
    for (const state of ["starting", "running", "waiting"] as const)
      yield* save(home, record(state, state));
    assert.deepStrictEqual(yield* readHistory(home, 10), {
      entries: expected.toReversed(),
      skipped: 0,
    });
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("uses the last StateChanged time, falling back to updatedAt without state events", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const home = yield* fs.makeTempDirectoryScoped();
    const saved = { ...record("unit", "idle"), updatedAt: DateTime.makeUnsafe(9000) };
    const dir = yield* save(home, saved);
    yield* TestClock.setTime(2000);
    yield* Store.appendEvent(dir, { _tag: "StateChanged", from: "idle", to: "running" });
    yield* TestClock.setTime(3000);
    yield* Store.appendEvent(dir, { _tag: "StateChanged", from: "running", to: "idle" });
    yield* TestClock.setTime(8000);
    yield* Store.appendEvent(dir, { _tag: "Other", method: "later activity" });
    assert.deepStrictEqual(
      (yield* readHistory(home, 10)).entries[0]?.endedAt,
      DateTime.makeUnsafe(3000),
    );
    yield* fs.writeFileString(join(dir, "events.jsonl"), "");
    assert.deepStrictEqual((yield* readHistory(home, 10)).entries[0]?.endedAt, saved.updatedAt);
    yield* Store.appendEvent(dir, { _tag: "Other", method: "no transition" });
    assert.deepStrictEqual((yield* readHistory(home, 10)).entries[0]?.endedAt, saved.updatedAt);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("matches saved overview titles, completed commands and distinct written files", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const home = yield* fs.makeTempDirectoryScoped();
    const dir = yield* save(home, record("unit", "idle"));
    yield* fs.writeFileString(
      join(dir, "contract.md"),
      "Preamble\n\n## Task title ##\n# Later heading",
    );
    for (const exitCode of [0, 1, 0, null])
      yield* Store.appendEvent(dir, {
        _tag: "Command",
        command: "check",
        status: "completed",
        exitCode,
        outputTail: "",
      });
    for (const paths of [["a.ts"], ["a.ts", "b.ts"]])
      yield* Store.appendEvent(dir, { _tag: "FileChange", paths });
    const overview = (yield* diskOverview(home)).runs[0];
    const history = (yield* readHistory(home, 10)).entries[0];
    assert.isDefined(overview);
    assert.isDefined(history);
    assert.strictEqual(history.title, "Task title");
    assert.strictEqual(history.title, overview.title);
    assert.deepStrictEqual(history.commands, { total: 3, failed: 1 });
    assert.deepStrictEqual(history.commands, overview.commands);
    assert.strictEqual(history.filesWritten, 2);
    assert.strictEqual(history.filesWritten, overview.filesWritten);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("limits journal reads to the two newest record mtimes before sorting by endedAt", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const home = yield* fs.makeTempDirectoryScoped();
    for (const [name, mtime, ended] of [
      ["first", 4000, 1000],
      ["second", 3000, 2000],
      ["corrupt", 2000, 9000],
      ["outside", 1000, 8000],
    ] as const) {
      const dir = yield* save(home, record(name, "idle"), true);
      yield* TestClock.setTime(ended);
      yield* Store.appendEvent(dir, { _tag: "StateChanged", from: "running", to: "idle" });
      if (name === "corrupt") yield* fs.writeFileString(join(dir, "events.jsonl"), "broken\n");
      yield* fs.utimes(join(dir, "run.json"), new Date(mtime), new Date(mtime));
    }
    const result = yield* withLogs(home, 2);
    assert.deepStrictEqual(
      result.entries.map((entry) => entry.name),
      ["second", "first"],
    );
    assert.deepStrictEqual(result.logs, []);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.each(["run.json", "events.jsonl"] as const)(
  "reports corrupt %s in skipped and logs its path and error tag once at warn",
  (file) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped();
      yield* save(home, record("good", "idle"));
      const bad = yield* save(home, record("bad", "failed"), true);
      yield* fs.writeFileString(join(bad, `${file}`), "broken\n");
      const { entries, skipped, logs } = yield* withLogs(home, 10);
      assert.deepStrictEqual(
        entries.map((entry) => entry.name),
        ["good"],
      );
      assert.strictEqual(logs.length, 1);
      assert.strictEqual(skipped, 1);
      assert.strictEqual(logs[0]?.level, "Warn");
      assert.strictEqual(logs[0]?.annotations.path, bad);
      assert.strictEqual(logs[0]?.annotations.errorTag, "SchemaError");
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.each(["runs", "archive"] as const)("returns [] with missing %s", (missing) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const home = yield* fs.makeTempDirectoryScoped();
    if (missing === "archive") yield* fs.makeDirectory(join(home, "runs"));
    assert.deepStrictEqual(yield* withLogs(home, 10), { entries: [], skipped: 0, logs: [] });
    assert.isFalse(yield* fs.exists(join(home, "runs/.archive")));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("logs decode failures without copying stored content into the log message", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const home = yield* fs.makeTempDirectoryScoped();
    const dir = yield* save(home, record("bad", "idle"));
    yield* fs.writeFileString(join(dir, "run.json"), "private contract text\n");
    const { entries, logs } = yield* withLogs(home, 10);
    assert.deepStrictEqual(entries, []);
    assert.deepStrictEqual(
      logs.map((log) => log.message),
      [["history.skip"]],
    );
    assert.deepStrictEqual(logs[0]?.annotations, { path: dir, errorTag: "SchemaError" });
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("includes every specified inactive outcome and orders equal end times by name", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const home = yield* fs.makeTempDirectoryScoped();
    for (const state of ["unknown", "lost", "interrupted", "failed", "idle"] as const)
      yield* save(home, { ...record(state, state), tokens: null });
    assert.deepStrictEqual(
      (yield* readHistory(home, 10)).entries.map(({ name, state, tokensTotal }) => ({
        name,
        state,
        tokensTotal,
      })),
      ["failed", "idle", "interrupted", "lost", "unknown"].map((state) => ({
        name: state,
        state,
        tokensTotal: 0,
      })),
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("skips staging directories and non-directory entries in either source", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const home = yield* fs.makeTempDirectoryScoped();
    yield* save(home, record("good", "idle"));
    for (const root of [join(home, "runs"), join(home, "runs/.archive")]) {
      yield* fs.makeDirectory(join(root, ".tmp-staging"), { recursive: true });
      yield* fs.writeFileString(join(root, ".tmp-staging/run.json"), "broken");
      yield* fs.writeFileString(join(root, "ordinary-file"), "ignore");
    }
    const { entries, logs } = yield* withLogs(home, 10);
    assert.deepStrictEqual(
      entries.map((entry) => entry.name),
      ["good"],
    );
    assert.deepStrictEqual(logs, []);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("reports a directory in place of a history journal as unreadable", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const dir = yield* fs.makeTempDirectoryScoped();
    const journal = join(dir, "events.jsonl");
    yield* fs.makeDirectory(journal);
    const error = yield* Effect.flip(readHistoryEvents(dir));
    assert(error._tag === "PlatformError");
    assert.deepInclude(error.reason, {
      _tag: "BadResource",
      method: "readEvents",
      pathOrDescriptor: journal,
    });
  }).pipe(
    Effect.provide(NodeServices.layer),
    Effect.provideService(CurrentPlatform, platformFor("win32")),
  ),
);

it.effect("recovers from journal and archive I/O failures without hiding healthy runs", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const home = yield* fs.makeTempDirectoryScoped();
    yield* save(home, record("good", "idle"));
    const bad = yield* save(home, record("bad", "idle"));
    yield* fs.makeDirectory(join(bad, "events.jsonl"));
    yield* fs.writeFileString(join(home, "runs/.archive"), "not a directory");
    const { entries, logs } = yield* withLogs(home, 10);
    assert.deepStrictEqual(
      entries.map((entry) => entry.name),
      ["good"],
    );
    assert.strictEqual(logs.length, 2);
    assert.deepStrictEqual(logs.map((log) => log.annotations.path).sort(), [
      join(home, "runs/.archive"),
      bad,
    ]);
    assert.isTrue(
      logs.every((log) => log.level === "Warn" && log.annotations.errorTag === "PlatformError"),
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("preserves store tolerance for legacy records and uncommitted journal tails", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const home = yield* fs.makeTempDirectoryScoped();
    const dir = yield* save(home, record("unit", "idle"));
    yield* fs.writeFileString(
      join(dir, "run.json"),
      JSON.stringify(Schema.encodeSync(RunRecord)(record("unit", "idle"))),
    );
    yield* Store.appendEvent(dir, { _tag: "StateChanged", from: "running", to: "idle" });
    yield* fs.writeFileString(join(dir, "events.jsonl"), "torn", { flag: "a" });
    assert.deepStrictEqual(
      (yield* readHistory(home, 10)).entries.map((entry) => entry.name),
      ["unit"],
    );
    assert.isTrue((yield* fs.readFileString(join(dir, "events.jsonl"))).endsWith("torn"));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("decodes only the latest 10,000 committed events and marks counts as lower bounds", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const home = yield* fs.makeTempDirectoryScoped();
    const dir = yield* save(home, record("bounded", "idle"));
    const lines = Array.from({ length: 10_000 }, (_, index) =>
      JSON.stringify({
        seq: index + 2,
        at: "2026-11-16T12:00:00Z",
        event:
          index === 9_999
            ? { _tag: "FileChange", paths: ["a.ts", "a.ts", "b.ts"] }
            : {
                _tag: "Command",
                command: "check",
                status: "completed",
                exitCode: 0,
                outputTail: "",
              },
      }),
    );
    yield* fs.writeFileString(
      join(dir, "events.jsonl"),
      `broken old event\n${lines.join("\n")}\ntorn`,
    );
    const { entries, skipped, logs } = yield* withLogs(home, 1);
    assert.strictEqual(skipped, 0);
    assert.deepStrictEqual(logs, []);
    assert.strictEqual(entries.length, 1);
    assert.deepStrictEqual(entries[0]?.commands, { total: 9_999, failed: 0 });
    assert.strictEqual(entries[0]?.filesWritten, 2);
    assert.strictEqual(entries[0]?.countsAtLeast, true);
  }).pipe(Effect.provide(NodeServices.layer)),
);
