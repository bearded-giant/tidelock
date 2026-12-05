import { readFileSync } from "node:fs";
import { DateTime, Schema } from "effect";
import { describe, expect, it } from "vitest";
import { buildDigest, renderDigest, renderStatus } from "../src/core/runs/digest";
import {
  Digest,
  QuestionLine,
  RunEvent,
  type RunEventBody,
  RunRecord,
} from "../src/schemas/daemon";

const run = Schema.decodeUnknownSync(Schema.fromJsonString(RunRecord))(
  readFileSync(new URL("./fixtures/runs/run.json", import.meta.url), "utf8"),
);
const now = DateTime.toEpochMillis(run.createdAt) + 724_000;
const at = run.createdAt;
const event = (body: RunEventBody, index: number): RunEvent => ({
  seq: index + 1,
  at,
  event: body,
});
const questions = [
  Schema.decodeUnknownSync(QuestionLine)({
    _tag: "Asked",
    id: "q1",
    turn: 1,
    kind: "question",
    question: "Already answered?",
    at: "2026-11-05T19:00:00Z",
  }),
  Schema.decodeUnknownSync(QuestionLine)({
    _tag: "Resolved",
    id: "q1",
    resolution: "answered",
    text: "yes",
    at: "2026-11-05T19:00:10Z",
  }),
  Schema.decodeUnknownSync(QuestionLine)({
    _tag: "Asked",
    id: "q2",
    turn: 2,
    kind: "blocked",
    question: "lint rejects the CLI-help test's runtime imports under src/",
    at: "2026-11-05T19:10:54Z",
  }),
];

const commands = Array.from({ length: 84 }, (_, index) =>
  event(
    {
      _tag: "Command",
      command: "bun run test:unit tests/cli.test.ts",
      status: index === 81 ? "failed" : "completed",
      exitCode: index >= 82 ? 1 : 0,
      outputTail: "",
    },
    index,
  ),
);
const events = [
  ...commands,
  event({ _tag: "HookBlocked", event: "preToolUse", feedback: "denied" }, 84),
  event({ _tag: "McpStartupFailed", server: "private-server", error: "no login" }, 85),
  event({ _tag: "Retrying", message: "reconnecting silently" }, 86),
];
const tokens = {
  input: 4_100_000,
  cachedInput: 3_936_000,
  output: 31_000,
  reasoningOutput: 20_000,
};

function fullDigest(): Digest {
  return buildDigest({ ...run, tokens }, events, questions, "~/.foreman/runs/unit-a", now, {
    filesWritten: ["src/cli.ts", "src/commands/run.ts", "tests/cli.test.ts"],
    outsideMayChange: [],
    newInGitStatus: ["?? src/commands/run.ts"],
  });
}

describe("digest data", () => {
  it("removes the obsolete resume tool warning from saved runs", () => {
    const digest = buildDigest(
      {
        ...run,
        warnings: [
          "Thread resumed: questions may not reach Claude in this turn.",
          "Protocol mismatch.",
        ],
      },
      [],
      [],
      "/runs/unit-a",
      now,
      null,
    );
    expect(digest.warnings).toEqual(["Protocol mismatch."]);
  });
  it.each(["readOnly", "dangerFullAccess", "workspaceWrite"])(
    "warns only when the resumed sandbox %s differs from the run",
    (sandbox) => {
      const resumed = Schema.decodeUnknownSync(RunEvent)({
        seq: 1,
        at: "2026-11-05T19:00:00Z",
        event: { _tag: "Resumed", sandbox, model: run.model },
      });
      const digest = buildDigest(run, [resumed], [], "/runs/unit-a", now, null);
      expect(digest.warnings).toEqual(
        sandbox === "dangerFullAccess"
          ? []
          : [`resumed with sandbox ${sandbox}, run expects dangerFullAccess`],
      );
    },
  );

  it("gives an agy resume (sandbox default) no sandbox warning", () => {
    const resumed = Schema.decodeUnknownSync(RunEvent)({
      seq: 1,
      at: "2026-11-05T19:00:00Z",
      event: { _tag: "Resumed", sandbox: "default", model: run.model },
    });
    const digest = buildDigest(
      { ...run, provider: "agy" },
      [resumed],
      [],
      "/runs/unit-a",
      now,
      null,
    );
    expect(digest.warnings).toEqual([]);
  });

  it.each(["starting", "running", "waiting", "unknown", "interrupted", "idle"] as const)(
    "shows the current sandbox for a hand-off in state %s",
    (state) => {
      const digest = buildDigest(
        { ...run, state, turnKind: "handoff", restoreSandbox: true },
        [],
        [],
        "/runs/unit-a",
        now,
        null,
      );
      const active = ["starting", "running", "waiting", "unknown"].includes(state);
      expect(digest.sandbox).toBe(active ? "read-only" : "danger-full-access");
      expect(renderDigest(digest).split("\n")[0]).toContain(
        active ? "read-only (hand-off turn)" : "priority, write)",
      );
      const restored = buildDigest(
        { ...run, state: "running", turnKind: "followup", restoreSandbox: false },
        [],
        [],
        "/runs/unit-a",
        now,
        null,
      );
      expect(renderDigest(restored).split("\n")[0]).toContain("priority, write)");
    },
  );
  it.each(["idle", "failed", "interrupted", "lost"] as const)(
    "freezes elapsed time at the last state change for %s, even after later record updates",
    (state) => {
      const stoppedAt = DateTime.makeUnsafe(DateTime.toEpochMillis(at) + 65_000);
      const digest = buildDigest(
        { ...run, state, updatedAt: DateTime.makeUnsafe(now) },
        [{ seq: 1, at: stoppedAt, event: { _tag: "StateChanged", from: "running", to: state } }],
        [],
        "/runs/unit-a",
        now + 3_600_000,
        null,
      );
      expect(digest.elapsedMs).toBe(65_000);
      expect(renderDigest(digest).split("\n")[0]).toContain(`${state}  1m05s`);
    },
  );

  it("names the latest interruption cause only while the run is interrupted", () => {
    const interrupted = (by: "budget" | "orchestrator" | "repo-hooks", index: number) =>
      event({ _tag: "Interrupted", by }, index);
    const budget = buildDigest(
      { ...run, state: "interrupted", turnKind: "handoff" },
      [interrupted("orchestrator", 0), interrupted("budget", 1)],
      [],
      "/runs/unit-a",
      now,
      null,
    );
    expect(budget.interruptedBy).toBe("budget");
    expect(renderStatus(budget)).toContain("interrupted  turn 2 (handoff)  12m04s  budget expired");
    expect(renderDigest(budget)).toContain(
      "interrupted: turn budget expired; foreman result shows the hand-off",
    );
    const byOrchestrator = buildDigest(
      { ...run, state: "interrupted" },
      [interrupted("orchestrator", 0)],
      [],
      "/runs/unit-a",
      now,
      null,
    );
    expect(renderDigest(byOrchestrator)).toContain("interrupted: by the orchestrator");
    expect(renderStatus(byOrchestrator)).not.toContain("budget");
    const resumed = buildDigest(
      { ...run, state: "idle" },
      [interrupted("budget", 0)],
      [],
      "/runs/unit-a",
      now,
      null,
    );
    expect(resumed.interruptedBy).toBeUndefined();
    expect(renderDigest(resumed)).not.toContain("interrupted:");
  });

  it("uses the record timestamp for an inactive run without state events", () => {
    expect(
      buildDigest({ ...run, state: "idle" }, [], [], "/runs/unit-a", now + 3_600_000, null)
        .elapsedMs,
    ).toBe(DateTime.toEpochMillis(run.updatedAt) - DateTime.toEpochMillis(run.createdAt));
  });

  it("counts commands, failed status or nonzero exits and hook blocks, selecting the last command", () => {
    const digest = fullDigest();
    expect(digest.commands).toEqual({
      total: 84,
      failed: 3,
      blockedByHooks: 1,
      last: { command: "bun run test:unit tests/cli.test.ts", exitCode: 1 },
    });
    expect(digest.elapsedMs).toBe(724_000);
    expect(digest.questions).toEqual([
      {
        id: "q2",
        kind: "blocked",
        pendingMs: 70_000,
        question: "lint rejects the CLI-help test's runtime imports under src/",
      },
    ]);
    expect(digest.tokens).toEqual(tokens);
    expect(digest.failure).toBeNull();
    expect(Schema.decodeUnknownSync(Digest)(Schema.encodeSync(Digest)(digest))).toEqual(digest);
    expect(renderDigest(digest)).not.toMatch(/private-server|reconnecting silently|no login/);
  });

  it("counts a failed command once, handles a missing exit code, and ignores file-change items for counts", () => {
    const digest = buildDigest(
      run,
      [
        event(
          { _tag: "Command", command: "bad", status: "failed", exitCode: 2, outputTail: "" },
          0,
        ),
        event(
          {
            _tag: "Command",
            command: "declined",
            status: "declined",
            exitCode: null,
            outputTail: "",
          },
          1,
        ),
        event({ _tag: "FileChange", paths: ["x"] }, 2),
      ],
      [],
      "/runs/unit-a",
      now,
      null,
    );
    expect(digest.commands).toEqual({
      total: 2,
      failed: 1,
      blockedByHooks: 0,
      last: { command: "declined", exitCode: null },
    });
    expect(digest.filesWritten).toBeNull();
    expect(digest.newInGitStatus).toBeNull();
    expect(renderDigest(digest)).toContain("  last:    declined  exit=(none)");
  });

  it.each([
    "serverOverloaded",
    "rateLimitExceeded",
    "policyCapacityUnavailable",
    "responseStreamDisconnected",
    "responseTooManyFailedAttempts",
    "httpConnectionFailed",
  ])("classifies %s as transient, in both string and object forms", (kind) => {
    for (const codexErrorInfo of [kind, { [kind]: { detail: "capacity" } }]) {
      const digest = buildDigest(
        { ...run, state: "failed", failure: { message: "Failed", codexErrorInfo } },
        [],
        [],
        "/runs/unit-a",
        now,
        null,
      );
      expect(digest.failure).toEqual({ message: "Failed", hint: "transient" });
      expect(renderDigest(digest)).toContain(
        "failure:   Failed\ntransient: send a short followup like 'continue'",
      );
    }
  });

  it.each(["usageLimitExceeded", { usageLimitExceeded: {} }])(
    "classifies usage limits: %j",
    (codexErrorInfo) => {
      const digest = buildDigest(
        { ...run, failure: { message: "Limit", codexErrorInfo } },
        [],
        [],
        "/runs/unit-a",
        now,
        null,
      );
      expect(digest.failure).toEqual({ message: "Limit", hint: "usage-limit" });
      expect(renderDigest(digest)).toContain("usage-limit: the plan's usage limit was reached");
    },
  );

  it.each([null, "somethingNew", { somethingNew: {} }, "internalServerError", 1])(
    "keeps unknown failures without guessing a hint: %j",
    (codexErrorInfo) => {
      expect(
        buildDigest(
          { ...run, failure: { message: "Unknown", codexErrorInfo } },
          [],
          [],
          "/runs/unit-a",
          now,
          null,
        ).failure,
      ).toEqual({ message: "Unknown", hint: null });
    },
  );

  it("passes through warnings and clamps negative question ages and elapsed time", () => {
    const digest = buildDigest(
      { ...run, warnings: ["Protocol mismatch."] },
      [],
      questions,
      "/runs/unit-a",
      0,
      null,
    );
    expect(digest.elapsedMs).toBe(0);
    expect(digest.questions[0]?.pendingMs).toBe(0);
    expect(digest.warnings).toEqual(["Protocol mismatch."]);
    expect(renderDigest(digest)).toContain("warning:   Protocol mismatch.");
  });
});

describe("human digest", () => {
  it("matches the full RFC example layout", () => {
    expect(renderDigest(fullDigest())).toBe(
      [
        "run:       unit-a  running  12m04s  (gpt-6.1-sol, high, priority, write)",
        "dir:       ~/.foreman/runs/unit-a",
        "worktree:  /repo/.claude/worktrees/unit-a",
        "turn:      2 (followup)",
        "question:  q2 (blocked) pending 1m10s: lint rejects the CLI-help test's runtime imports under src/",
        "commands:  84 (3 failed, 1 blocked by repo hooks)",
        "  last:    bun run test:unit tests/cli.test.ts  exit=1",
        "files written:",
        "  src/cli.ts",
        "  src/commands/run.ts",
        "  tests/cli.test.ts",
        "outside May change:  (none)",
        "new in git status since start:",
        "  ?? src/commands/run.ts",
        "tokens:    4.1M in (96% cached), 31K out",
      ].join("\n"),
    );
  });

  it.each([
    { command: "python <<'PY'\nprint('hello')\nPY", rendered: "python <<'PY'" },
    { command: "x".repeat(300), rendered: `${"x".repeat(159)}…` },
    { command: "x".repeat(160), rendered: "x".repeat(160) },
    { command: "bun run lint", rendered: "bun run lint" },
  ])(
    "keeps the last command to one line and 160 characters: $rendered",
    ({ command, rendered }) => {
      const digest = fullDigest();
      const text = renderDigest({
        ...digest,
        commands: { ...digest.commands, last: { command, exitCode: 0 } },
      });
      expect(text.split("\n").filter((line) => line.includes("last:"))).toEqual([
        `  last:    ${rendered}  exit=0`,
      ]);
      expect(text).not.toContain("print('hello')");
    },
  );

  it("indents and caps each file list at 50 entries, preserving git status codes", () => {
    const entries = Array.from({ length: 53 }, (_, i) => `src/file-${i}.ts`);
    const text = renderDigest({
      ...fullDigest(),
      filesWritten: entries,
      outsideMayChange: entries,
      newInGitStatus: entries.map((path) => ` M ${path}`),
    });
    for (const label of ["files written", "outside May change", "new in git status since start"]) {
      const expected = entries
        .slice(0, 50)
        .map((path) => `  ${label.startsWith("new") ? "M  " : ""}${path}`);
      expect(text).toContain([`${label}:`, ...expected, "  … 3 more"].join("\n"));
    }
    expect(text).not.toContain("file-50.ts");
    expect(
      renderDigest({
        ...fullDigest(),
        newInGitStatus: ["M  staged.ts", "MM both.ts", "?? new.ts"],
      }),
    ).toContain("new in git status since start:\n  M  staged.ts\n  MM both.ts\n  ?? new.ts");
  });

  it("renders a minimal digest and all none cases", () => {
    const minimal = buildDigest(
      { ...run, state: "starting", sandbox: "read-only", turns: 0, turnKind: null },
      [],
      [],
      "/runs/unit-a",
      DateTime.toEpochMillis(run.createdAt),
      {
        filesWritten: [],
        newInGitStatus: [],
        outsideMayChange: null,
      },
    );
    expect(renderDigest(minimal)).toBe(
      [
        "run:       unit-a  starting  0s  (gpt-6.1-sol, high, priority, read-only)",
        "dir:       /runs/unit-a",
        "worktree:  /repo/.claude/worktrees/unit-a",
        "turn:      0",
        "question:  (none)",
        "commands:  0 (0 failed, 0 blocked by repo hooks)",
        "  last:    (none)",
        "files written:  (none)",
        "outside May change:  (no May change entry)",
        "new in git status since start:  (none)",
        "tokens:    (none)",
      ].join("\n"),
    );
  });

  it("keeps unavailable worktree fields distinct from empty lists and handles zero input tokens", () => {
    const digest = buildDigest(
      { ...run, tokens: { input: 0, cachedInput: 0, output: 12, reasoningOutput: 0 } },
      [],
      [],
      "/runs/unit-a",
      now,
      null,
    );
    expect(renderDigest(digest)).toContain("files written:  (not computed)");
    expect(renderDigest(digest)).toContain("outside May change:  (not computed)");
    expect(renderDigest(digest)).toContain("new in git status since start:  (not computed)");
    expect(renderDigest(digest)).toContain("tokens:    0 in (0% cached), 12 out");
  });
});
