import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { NodeServices } from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import { Clock, DateTime, Effect, FileSystem, Path, PlatformError, Schema, Stream } from "effect";
import { TestClock } from "effect/testing";
import { readHistoryEvents } from "../src/core/runs/history-events";
import * as Store from "../src/core/runs/store";
import {
  QuestionId,
  QuestionLine,
  RunEvent,
  RunRecord,
  type RunState,
} from "../src/schemas/daemon";

const record = Schema.decodeUnknownSync(Schema.fromJsonString(RunRecord))(
  readFileSync(new URL("./fixtures/runs/run.json", import.meta.url), "utf8"),
);

const setup = Effect.fnUntraced(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped();
  const worktree = path.join(root, "worktree");
  yield* fs.makeDirectory(worktree);
  execFileSync("git", ["init", "-q", worktree]);
  const run = { ...record, worktree };
  const dir = yield* Store.createRun(root, run, "- May change: `src/`\n");
  return { fs, path, root, dir, run };
});

it.effect("reuses the format check for the log just written and detects external changes", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* fs.makeTempDirectoryScoped();
    const raw = path.join(dir, "agy.jsonl");
    let blockRead = false;
    const observed: FileSystem.FileSystem = {
      ...fs,
      stream: (file, options) =>
        blockRead && file === raw
          ? Stream.fail(
              PlatformError.systemError({
                _tag: "Busy",
                module: "FileSystem",
                method: "readFile",
                pathOrDescriptor: file,
              }),
            )
          : fs.stream(file, options),
    };
    const write = (method: string) =>
      Store.appendProviderMessage(dir, { method }).pipe(
        Effect.provideService(FileSystem.FileSystem, observed),
      );
    yield* write("first");
    blockRead = true;
    yield* write("second");
    expect(
      (yield* fs.readFileString(raw))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line)),
    ).toEqual([
      { method: "first", formatVersion: 1 },
      { method: "second", formatVersion: 1 },
    ]);
    blockRead = false;
    yield* fs.writeFileString(raw, '{"formatVersion":99}\n', { flag: "a" });
    expect((yield* write("third").pipe(Effect.flip))._tag).toBe("SchemaError");
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "creates five start files, round-trips the record and ignores a stray atomic-write temp",
  () =>
    Effect.gen(function* () {
      const { fs, path, dir, run } = yield* setup();
      expect((yield* fs.readDirectory(dir)).sort()).toEqual([
        "baseline.txt",
        "contract.md",
        "events.jsonl",
        "run.json",
        "start-mark",
      ]);
      expect(yield* fs.readFileString(path.join(dir, "contract.md"))).toBe(
        "- May change: `src/`\n",
      );
      expect(yield* Store.readRun(dir)).toEqual(run);
      yield* fs.writeFileString(path.join(dir, "run.json.tmp"), "partially written");
      expect(yield* Store.readRun(dir)).toEqual(run);
      const updated = { ...run, state: "idle" as const };
      yield* Store.writeRun(dir, updated);
      expect(yield* Store.readRun(dir)).toEqual(updated);
      expect(yield* fs.exists(path.join(dir, "run.json.tmp"))).toBe(false);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "rebuilds the registry, reporting corrupt runs and ignoring archives and non-directories",
  () =>
    Effect.gen(function* () {
      const { fs, path, root, run } = yield* setup();
      const corrupt = path.join(root, "runs", "bad");
      yield* fs.makeDirectory(corrupt);
      yield* fs.writeFileString(path.join(corrupt, "run.json"), '{"name":3}');
      yield* fs.makeDirectory(path.join(root, "runs", ".archive"));
      yield* fs.writeFileString(path.join(root, "runs", "stray"), "ignore");
      const result = yield* Store.readAllRuns(root);
      expect(result.runs).toEqual([run]);
      expect(result.skipped).toEqual([
        { name: "bad", reason: expect.stringContaining("SchemaError") },
      ]);
      expect(yield* Store.readAllRuns(path.join(root, "absent"))).toEqual({
        runs: [],
        skipped: [],
      });
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("removes incomplete creation on failure so a valid retry can use the same name", () =>
  Effect.gen(function* () {
    const { fs, path, root, run } = yield* setup();
    const dataDir = path.join(root, "retry");
    const invalid = { ...run, questionTimeoutMs: 1.5 };
    expect((yield* Effect.flip(Store.createRun(dataDir, invalid, "contract")))._tag).toBe(
      "SchemaError",
    );
    expect(yield* fs.exists(path.join(dataDir, "runs", run.name))).toBe(false);
    expect(yield* Store.readAllRuns(dataDir)).toEqual({ runs: [], skipped: [] });
    const dir = yield* Store.createRun(dataDir, run, "contract");
    expect(yield* Store.readRun(dir)).toEqual(run);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("archives an inactive run with all its files", () =>
  Effect.gen(function* () {
    const { fs, path, root, dir, run } = yield* setup();
    yield* Store.writeRun(dir, { ...run, state: "idle" });
    yield* TestClock.setTime(1234);
    const target = yield* Store.archiveRun(root, run.name);
    expect(target).toBe(path.join(root, "runs", ".archive", "unit-a-1234"));
    expect(yield* fs.exists(dir)).toBe(false);
    expect((yield* Store.readRun(target)).state).toBe("idle");
    expect(yield* fs.exists(path.join(target, "contract.md"))).toBe(true);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.each<RunState>(["starting", "running", "waiting", "unknown"])(
  "refuses to archive active state %s",
  (state) =>
    Effect.gen(function* () {
      const { fs, root, dir, run } = yield* setup();
      yield* Store.writeRun(dir, { ...run, state });
      const error = yield* Effect.flip(Store.archiveRun(root, run.name));
      expect(error).toMatchObject({ _tag: "RunConflict", detail: expect.stringContaining(state) });
      expect(yield* fs.exists(dir)).toBe(true);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("keeps contiguous event sequences across fresh reads and pages without gaps", () =>
  Effect.gen(function* () {
    const { root, run } = yield* setup();
    const dir = yield* Store.runDirectory(root, run.name);
    yield* TestClock.setTime(1000);
    expect(
      (yield* Store.appendEvent(dir, { _tag: "TurnStarted", turn: 1, kind: "start" })).seq,
    ).toBe(1);
    const freshDir = yield* Store.runDirectory(root, run.name);
    const second = yield* Store.appendEvent(freshDir, {
      _tag: "AgentMessage",
      text: "done",
      phase: null,
    });
    expect(second.seq).toBe(2);
    expect(DateTime.toEpochMillis(second.at)).toBe(yield* Clock.currentTimeMillis);
    yield* Store.appendEvent(freshDir, {
      _tag: "TurnCompleted",
      turn: 1,
      status: "completed",
      failure: null,
    });
    expect(yield* Store.readEvents(dir, 0, 1)).toMatchObject({
      events: [{ seq: 1 }],
      gap: false,
      next: 1,
    });
    expect(yield* Store.readEvents(dir, 1, 1)).toMatchObject({
      events: [{ seq: 2 }],
      gap: false,
      next: 2,
    });
    expect(yield* Store.readEvents(dir, 2, 10)).toMatchObject({
      events: [{ seq: 3 }],
      gap: false,
      next: 3,
    });
    expect(yield* Store.readEvents(dir, 3, 10)).toEqual({
      _tag: "Events",
      events: [],
      gap: false,
      next: 3,
    });
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("reports an on-disk prefix gap and propagates corrupt event lines", () =>
  Effect.gen(function* () {
    const { fs, path, dir } = yield* setup();
    const event = yield* Store.appendEvent(dir, { _tag: "Other", method: "probe" });
    const file = path.join(dir, "events.jsonl");
    yield* fs.writeFileString(
      file,
      `${Schema.encodeSync(Schema.fromJsonString(RunEvent))({ ...event, seq: 5 })}\n`,
    );
    expect(yield* Store.readEvents(dir, 1)).toMatchObject({ gap: true, next: 5 });
    yield* fs.writeFileString(file, "bad\n", { flag: "a" });
    expect((yield* Effect.flip(Store.readEvents(dir)))._tag).toBe("SchemaError");
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "reads stored lines of retired event kinds as Other and still refuses unknown kinds",
  () =>
    Effect.gen(function* () {
      const { fs, path, dir } = yield* setup();
      const file = path.join(dir, "events.jsonl");
      const retired = [
        { _tag: "HookBlocked", event: "PreToolUse", feedback: "denied" },
        { _tag: "Retrying", message: "reconnecting" },
        { _tag: "McpStartupFailed", server: "docs", error: null },
        { _tag: "Interrupted", by: "repo-hooks" },
      ];
      yield* fs.writeFileString(
        file,
        retired
          .map((event, index) =>
            JSON.stringify({
              seq: index + 1,
              at: "2026-01-01T00:00:00.000Z",
              event,
              formatVersion: 2,
            }),
          )
          .join("\n")
          .concat("\n"),
      );
      const expected = ["HookBlocked", "Retrying", "McpStartupFailed", "Interrupted"].map(
        (method) => ({ _tag: "Other", method }),
      );
      expect((yield* Store.readEvents(dir)).events.map((entry) => entry.event)).toEqual(expected);
      expect((yield* readHistoryEvents(dir)).events.map((entry) => entry.event)).toEqual(expected);
      expect((yield* Store.appendEvent(dir, { _tag: "Other", method: "probe" })).seq).toBe(5);
      yield* fs.writeFileString(
        file,
        `${JSON.stringify({ seq: 6, at: "2026-01-01T00:00:00.000Z", event: { _tag: "Future" }, formatVersion: 2 })}\n`,
        { flag: "a" },
      );
      expect((yield* Effect.flip(Store.readEvents(dir)))._tag).toBe("SchemaError");
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("allocates sequences from only the final record, including a large UTF-8 record", () =>
  Effect.gen(function* () {
    const { fs, path, dir } = yield* setup();
    const file = path.join(dir, "events.jsonl");
    const entry: RunEvent = {
      seq: 41,
      at: DateTime.makeUnsafe(0),
      event: { _tag: "AgentMessage", phase: null, text: "é".repeat(10_000) },
    };
    const encoded = Schema.encodeSync(Schema.fromJsonString(RunEvent))(entry);
    yield* fs.writeFileString(file, `unrecognized historical record\n${encoded}\n`);
    expect((yield* Store.appendEvent(dir, { _tag: "Other", method: "probe" })).seq).toBe(42);
    const last = (yield* fs.readFileString(file)).trim().split("\n").at(-1);
    expect(Schema.decodeUnknownSync(Schema.fromJsonString(RunEvent))(last).seq).toBe(42);
    yield* fs.writeFileString(file, "bad final record\n", { flag: "a" });
    expect(
      (yield* Effect.flip(Store.appendEvent(dir, { _tag: "Other", method: "probe" })))._tag,
    ).toBe("SchemaError");
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("derives pending questions after answered, auto-answered and cancelled resolutions", () =>
  Effect.gen(function* () {
    const { dir } = yield* setup();
    const at = DateTime.makeUnsafe(0);
    for (let id = 1; id <= 4; id++)
      yield* Store.appendQuestion(dir, {
        _tag: "Asked",
        id: Schema.decodeUnknownSync(QuestionId)(`q${id}`),
        turn: 1,
        kind: "blocked",
        question: `Question ${id}`,
        at,
      });
    for (const [index, resolution] of ["answered", "auto-answered", "cancelled"].entries()) {
      const decoded = Schema.decodeUnknownSync(QuestionLine)({
        _tag: "Resolved",
        id: `q${index + 1}`,
        resolution,
        text: null,
        at: "1970-01-01T00:00:01Z",
      });
      yield* Store.appendQuestion(dir, decoded);
    }
    const lines = yield* Store.readQuestions(dir);
    expect(lines).toHaveLength(7);
    expect(Store.pendingQuestions(lines)).toMatchObject([{ id: "q4", question: "Question 4" }]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("deferred questions stay unanswered until a late answer or superseding message", () =>
  Effect.gen(function* () {
    const { fs, dir } = yield* setup();
    for (const [index, resolution] of (
      ["auto-answered", "cancelled", "deferred", "late", "superseded"] as const
    ).entries()) {
      const id = Schema.decodeUnknownSync(QuestionId)(`q${index + 1}`);
      yield* Store.appendQuestion(dir, {
        _tag: "Asked",
        id,
        turn: 1,
        kind: "blocked",
        question: `Question ${index}`,
        at: DateTime.makeUnsafe(0),
      });
      if (index >= 2)
        yield* Store.appendQuestion(dir, {
          _tag: "Deferred",
          id,
          by: "timeout",
          at: DateTime.makeUnsafe(1),
        });
      if (resolution !== "deferred")
        yield* Store.appendQuestion(dir, {
          _tag: "Resolved",
          id,
          resolution,
          text: null,
          at: DateTime.makeUnsafe(2),
        });
    }
    const history = yield* Store.readQuestions(dir);
    expect(Store.pendingQuestions(history)).toEqual([]);
    expect(Store.unansweredQuestions(history)).toMatchObject([
      { id: "q3", question: "Question 2" },
    ]);
    for (const file of ["questions.jsonl", "events.jsonl"]) {
      if (file === "events.jsonl")
        yield* Store.appendEvent(dir, {
          _tag: "QuestionResolved",
          id: Schema.decodeUnknownSync(QuestionId)("q3"),
          resolution: "deferred",
        });
      const lines = (yield* fs.readFileString(`${dir}/${file}`)).trim().split("\n");
      const oldHeader = Schema.Struct({ formatVersion: Schema.optionalKey(Schema.Literal(1)) });
      for (const line of lines) {
        const value: unknown = JSON.parse(line);
        expect(value).toHaveProperty("formatVersion", 2);
        expect(Schema.decodeUnknownResult(oldHeader)(value)._tag).toBe("Failure");
      }
    }
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("reads the newest available hand-off when the interrupted latest turn has none", () =>
  Effect.gen(function* () {
    const { fs, path, dir } = yield* setup();
    expect(yield* Store.readHandoff(dir, 0)).toEqual({
      handoff: null,
      latestTurnWithoutHandoff: false,
    });
    expect(yield* Store.readHandoff(dir, 1)).toEqual({
      handoff: null,
      latestTurnWithoutHandoff: true,
    });
    yield* Store.writeHandoff(dir, 1, "first");
    yield* Store.writeHandoff(dir, 2, "second");
    expect(yield* fs.readFileString(path.join(dir, "turns", "1.md"))).toBe("first");
    expect(yield* fs.readFileString(path.join(dir, "last-message.md"))).toBe("second");
    expect(yield* Store.readHandoff(dir, 3)).toEqual({
      handoff: { turn: 2, text: "second" },
      latestTurnWithoutHandoff: true,
    });
    expect(yield* Store.readHandoff(dir, 2)).toEqual({
      handoff: { turn: 2, text: "second" },
      latestTurnWithoutHandoff: false,
    });
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("captures unfamiliar provider fields with an explicit storage version", () =>
  Effect.gen(function* () {
    const { fs, path, dir } = yield* setup();
    const message = { method: "new/method", params: { future: true } };
    yield* Store.appendProviderMessage(dir, message);
    yield* Store.appendProviderMessage(dir, message);
    expect(yield* fs.readFileString(path.join(dir, "agy.jsonl"))).toBe(
      `${JSON.stringify({ ...message, formatVersion: 1 })}\n${JSON.stringify({ ...message, formatVersion: 1 })}\n`,
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.each([false, true])("ignores and repairs torn JSONL tails, prior record=%s", (prior) =>
  Effect.gen(function* () {
    const { fs, dir } = yield* setup();
    const asked: QuestionLine = {
      _tag: "Asked",
      id: Schema.decodeUnknownSync(QuestionId)("q1"),
      turn: 1,
      kind: "blocked",
      question: "Choose?",
      at: DateTime.makeUnsafe(0),
    };
    if (prior) {
      yield* Store.appendEvent(dir, { _tag: "Other", method: "before" });
      yield* Store.appendQuestion(dir, asked);
    }
    for (const file of ["events.jsonl", "questions.jsonl"])
      yield* fs.writeFileString(`${dir}/${file}`, '{"torn":"é', { flag: "a" });
    expect((yield* Store.readEvents(dir)).events).toHaveLength(prior ? 1 : 0);
    expect(yield* Store.readQuestions(dir)).toHaveLength(prior ? 1 : 0);
    expect((yield* Store.appendEvent(dir, { _tag: "Other", method: "after" })).seq).toBe(
      prior ? 2 : 1,
    );
    yield* Store.appendQuestion(dir, {
      _tag: "Resolved",
      id: asked.id,
      resolution: "cancelled",
      text: null,
      at: asked.at,
    });
    expect((yield* Store.readEvents(dir)).events).toHaveLength(prior ? 2 : 1);
    expect(yield* Store.readQuestions(dir)).toHaveLength(prior ? 2 : 1);
    for (const file of ["events.jsonl", "questions.jsonl"])
      expect(yield* fs.readFileString(`${dir}/${file}`)).not.toContain("torn");
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("does not discover unpublished staging directories", () =>
  Effect.gen(function* () {
    const { fs, root, dir } = yield* setup();
    yield* fs.rename(dir, `${root}/runs/.tmp-unit-a-crash`);
    expect(yield* Store.readAllRuns(root)).toEqual({ runs: [], skipped: [] });
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("reads a stored failure that still carries a hint key", () =>
  Effect.gen(function* () {
    const { fs, dir, run } = yield* setup();
    const stored = {
      ...Schema.encodeSync(RunRecord)(run),
      state: "failed",
      failure: { message: "exit 1", hint: "transient" },
      formatVersion: 3,
    };
    yield* fs.writeFileString(`${dir}/run.json`, JSON.stringify(stored));
    expect((yield* Store.readRun(dir)).failure).toEqual({ message: "exit 1" });
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("writes versioned records and reads the legacy unversioned format", () =>
  Effect.gen(function* () {
    const { fs, dir, run } = yield* setup();
    const json = Schema.decodeUnknownSync(
      Schema.fromJsonString(Schema.Struct({ formatVersion: Schema.Number })),
    );
    expect(json(yield* fs.readFileString(`${dir}/run.json`)).formatVersion).toBe(3);
    yield* Store.appendEvent(dir, { _tag: "Other", method: "probe" });
    expect(json((yield* fs.readFileString(`${dir}/events.jsonl`)).trim()).formatVersion).toBe(2);
    yield* fs.writeFileString(
      `${dir}/run.json`,
      Schema.encodeSync(Schema.fromJsonString(RunRecord))(run),
    );
    expect(yield* Store.readRun(dir)).toEqual(run);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.each<"run.json" | "events.jsonl" | "questions.jsonl" | "agy.jsonl">([
  "run.json",
  "events.jsonl",
  "questions.jsonl",
  "agy.jsonl",
])("refuses a future %s format without changing any published bytes", (file) =>
  Effect.gen(function* () {
    const { fs, dir, run } = yield* setup();
    const values = {
      "run.json": Schema.encodeSync(RunRecord)(run),
      "events.jsonl": {
        seq: 1,
        at: "1970-01-01T00:00:00Z",
        event: { _tag: "Other", method: "future" },
      },
      "questions.jsonl": {
        _tag: "Asked",
        id: "q1",
        turn: 1,
        kind: "question",
        question: "future",
        at: "1970-01-01T00:00:00Z",
      },
      "agy.jsonl": { method: "future" },
    };
    const value = values[file];
    const bytes = `${JSON.stringify({ ...value, formatVersion: 4 })}\n`;
    yield* fs.writeFileString(`${dir}/${file}`, bytes);
    const attempts = [
      Store.writeRun(dir, { ...run, state: "lost" }),
      Store.appendEvent(dir, { _tag: "Other", method: "probe" }),
      Store.appendProviderMessage(dir, { method: "probe" }),
    ];
    for (const attempt of attempts) expect((yield* Effect.result(attempt))._tag).toBe("Failure");
    expect(yield* fs.readFileString(`${dir}/${file}`)).toBe(bytes);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "publishes hand-offs atomically and preserves the previous complete file on staging failure",
  () =>
    Effect.gen(function* () {
      const { fs, dir } = yield* setup();
      yield* Store.writeHandoff(dir, 1, "complete");
      yield* fs.makeDirectory(`${dir}/turns/1.md.tmp`);
      expect((yield* Effect.result(Store.writeHandoff(dir, 1, "partial replacement")))._tag).toBe(
        "Failure",
      );
      expect(yield* Store.readHandoff(dir, 2)).toEqual({
        handoff: { turn: 1, text: "complete" },
        latestTurnWithoutHandoff: true,
      });
      expect(yield* fs.readFileString(`${dir}/last-message.md`)).toBe("complete");
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("pages committed events without decoding the rest of the history", () =>
  Effect.gen(function* () {
    const { fs, dir } = yield* setup();
    yield* Store.appendEvent(dir, { _tag: "Other", method: "first" });
    yield* fs.writeFileString(`${dir}/events.jsonl`, "invalid later record\n", { flag: "a" });
    expect(yield* Store.readEvents(dir, 0, 1)).toMatchObject({ next: 1, events: [{ seq: 1 }] });
    expect((yield* Effect.result(Store.readEvents(dir, 1, 1)))._tag).toBe("Failure");
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.each([
  "sk-testPrivateSentinel",
  "ghp_testPrivateSentinel",
  "Bearer testPrivateSentinel",
  "API_KEY=testPrivateSentinel",
  '"password":"short-secret"',
  "a1".repeat(32),
  "QWJjZGVmZ2hpamtsbW5vcHFyc3R1dnd4eXo=",
])("redacts secret-looking values in wire capture and command tails: %s", (secret) =>
  Effect.gen(function* () {
    const { fs, dir } = yield* setup();
    yield* Store.appendProviderMessage(dir, {
      method: "item/completed",
      params: { output: `useful ${secret}`, secret: "private-value" },
    });
    yield* Store.appendEvent(dir, {
      _tag: "Command",
      command: "test",
      status: "failed",
      exitCode: 1,
      outputTail: `useful ${secret}`,
    });
    for (const file of ["agy.jsonl", "events.jsonl"]) {
      const text = yield* fs.readFileString(`${dir}/${file}`);
      expect(text).not.toContain(secret);
      expect(text).not.toContain("private-value");
      expect(text).toContain("useful ");
      expect(text).toContain("[redacted]");
    }
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("bounds diagnostic capture and retains one rotated file", () =>
  Effect.gen(function* () {
    const { fs, dir } = yield* setup();
    yield* fs.writeFileString(
      `${dir}/agy.jsonl`,
      `${JSON.stringify({ method: "legacy", params: "x".repeat(5_000_001) })}\n`,
    );
    yield* Store.appendProviderMessage(dir, {
      method: "after-rotation",
      params: "PRIVATE_SENTINEL",
    });
    expect((yield* fs.stat(`${dir}/agy.jsonl`)).size).toBeLessThan(1000n);
    expect(yield* fs.exists(`${dir}/agy.jsonl.1`)).toBe(true);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("versions the bounded omission of an oversized incoming raw record", () =>
  Effect.gen(function* () {
    const { fs, dir } = yield* setup();
    yield* Store.appendProviderMessage(dir, {
      method: "probe",
      params: "ordinary ".repeat(600_000),
    });
    const marker = Schema.decodeUnknownSync(
      Schema.fromJsonString(
        Schema.Struct({ formatVersion: Schema.Literal(1), msg: Schema.String }),
      ),
    )(yield* fs.readFileString(`${dir}/agy.jsonl`));
    expect(marker.msg).toBe("log.record.omitted");
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("preserves normalized file-change identities used for scope reporting", () =>
  Effect.gen(function* () {
    const { dir } = yield* setup();
    const paths = ["src/components/LongComponentNameUsedForScopeReporting.ts"];
    yield* Store.appendEvent(dir, { _tag: "FileChange", paths });
    expect((yield* Store.readEvents(dir)).events[0]?.event).toEqual({ _tag: "FileChange", paths });
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "checks existing formats once and does not reread unchanged history on each mutation",
  () =>
    Effect.gen(function* () {
      const { fs, dir } = yield* setup();
      yield* fs.writeFileString(
        `${dir}/agy.jsonl`,
        `${JSON.stringify({ method: "legacy", params: "ordinary ".repeat(100_000) })}\n`,
      );
      let streamed = 0;
      // Instrument real filesystem reads; all operations still use the Node filesystem.
      const observed = {
        ...fs,
        stream: (file: string, options?: Parameters<typeof fs.stream>[1]) =>
          fs.stream(file, options).pipe(
            Stream.tap((bytes) =>
              Effect.sync(() => {
                streamed += bytes.length;
              }),
            ),
          ),
      };
      yield* Effect.gen(function* () {
        yield* Store.appendEvent(dir, { _tag: "Other", method: "warm" });
        expect(streamed).toBeGreaterThan(800_000);
        streamed = 0;
        yield* Store.appendEvent(dir, { _tag: "Other", method: "next" });
        expect(streamed).toBeLessThan(1000);
      }).pipe(Effect.provideService(FileSystem.FileSystem, observed));
    }).pipe(Effect.provide(NodeServices.layer)),
);
it("redacts credentials while retaining known run paths", () => {
  const path = "/private/tmp/a-long-repository-name/work/unit";
  const failure = Store.redactFailure(
    {
      message: `Inspect ${path}; token=${path}PRIVATE_SUFFIX`,
    },
    [path],
  );
  expect(failure?.message).toBe(`Inspect ${path}; token=[redacted]`);
  expect(JSON.stringify(failure)).not.toContain("PRIVATE_");
});
