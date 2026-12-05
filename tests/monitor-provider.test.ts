import { stripVTControlCharacters } from "node:util";
import { NodeServices } from "@effect/platform-node";
import { describe, expect, it } from "@effect/vitest";
import chalk from "chalk";
import { DateTime, Effect, FileSystem, Schema } from "effect";
import { renderToString } from "ink";
import { createElement } from "react";
import { detailHeader } from "../src/core/monitor/detail-facts";
import { initialState, reduce, view } from "../src/core/monitor/model";
import { diskRunView } from "../src/core/runs/disk-overview";
import * as Store from "../src/core/runs/store";
import { RunName, type RunRecord } from "../src/schemas/daemon";
import type { RunView } from "../src/schemas/monitor";
import { projectRun } from "../src/supervisor/overview";
import { makeRegistry } from "../src/supervisor/registry";
import { Screen } from "../src/tui/screen";
import { theme } from "../src/tui/theme";
import { defaults, detail, live, now, run } from "./helpers/monitor";

const agy = (name: string, model: string, effort: string) =>
  run(name, { provider: "agy", model, effort });
const neon = agy("neon", "gemini-4-neon", "high");
const flash = agy("flash", "gemini-3.8-flash", "low");
const fixed = agy("fixed", "claude-opus-4-7", "none");
const { provider: _provider, ...untagged } = run("untagged");
const state = (runs: readonly RunView[], columns: number) =>
  reduce(initialState({ group: "/repo", defaults, version: "test", now, columns, rows: 40 }), {
    type: "feed",
    value: live(runs),
  });
const rendered = (runs: readonly RunView[], columns: number) => {
  const previous = chalk.level;
  chalk.level = 0;
  try {
    return stripVTControlCharacters(
      renderToString(
        createElement(Screen, { model: view(state(runs, columns)), colors: theme(3, true) }),
        { columns },
      ),
    ).split("\n");
  } finally {
    chalk.level = previous;
  }
};
const modelFact = (data: RunView) =>
  detailHeader(state([data], 140), detail(data), "live").find(([label]) => label === "model")?.[1];

describe("monitor model cell", () => {
  it.each([90, 100, 140])(
    "shows the model and effort without a provider tag in the rendered model cell at %i columns",
    (columns) => {
      const lines = rendered([neon, flash, fixed, untagged], columns);
      const row = (name: string) => lines.find((line) => line.includes(` ${name} `)) ?? "";
      expect(row("neon")).toContain(" 4-neon · high ");
      expect(row("flash")).toContain(" 3.8-flash · low ");
      expect(row("fixed")).toContain(" claude-opus-4-7 ");
      expect(row("fixed")).not.toContain("none");
      expect(row("untagged")).toContain(" 4-neon · high ");
      expect(lines.join("\n")).not.toContain("agy ");
    },
  );

  it("drops the model column below 90 columns", () => {
    const lines = rendered([neon], 80);
    expect(lines.slice(1).join("\n")).not.toMatch(/agy|4-ne|MODEL/);
  });

  it("shows the model alone on the detail model fact and omits effort none", () => {
    expect(modelFact(neon)).toBe("gemini-4-neon · high");
    expect(modelFact(fixed)).toBe("claude-opus-4-7");
    expect(modelFact(untagged)).toBe("gemini-4-neon · high");
  });
});

const record = (provider?: "agy"): RunRecord => ({
  name: Schema.decodeUnknownSync(RunName)("unit"),
  ...(provider ? { provider } : {}),
  threadId: null,
  group: "/repo",
  worktree: "/repo/work",
  baseCommit: "base",
  model: "model",
  effort: "high",
  sandbox: "read-only",
  questionTimeoutMs: 1000,
  state: "idle",
  turns: 0,
  turnKind: null,
  activeTurnId: null,
  turnBudgetMs: null,
  turnStartedAt: null,
  restoreSandbox: false,
  tokens: null,
  failure: null,
  warnings: [],
  createdAt: DateTime.makeUnsafe(0),
  updatedAt: DateTime.makeUnsafe(0),
});

describe("overview builders", () => {
  it.effect.each(["agy", undefined] as const)(
    "carry provider agy from a run record with provider %s in live and saved views",
    (stored) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const home = yield* fs.makeTempDirectoryScoped();
        const dir = `${home}/runs/unit`;
        yield* fs.makeDirectory(dir, { recursive: true });
        yield* Store.writeRun(dir, record(stored));
        const registry = yield* makeRegistry(home);
        const liveView = projectRun(yield* registry.lookup(record().name), "repo", 1);
        const savedView = yield* diskRunView(dir, record(stored));
        expect(liveView.provider).toBe("agy");
        expect(savedView.provider).toBe("agy");
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
