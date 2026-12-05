// Model routing rules and their errors (docs/rfcs/0002-providers.md "Model routing and its
// errors") against fixture catalogs, near-miss ranking, the refresh-once rule, and `tidelock
// models` in both output formats.
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { AgyUnavailable, ModelUnresolved } from "../src/errors";
import type { AgyCatalog } from "../src/providers/agy/catalog";
import { type ModelCatalogs, type ModelRequest, resolveModel } from "../src/providers/routing";
import { type NearMissOption, nearMisses } from "../src/providers/routing-errors";
import { runCli, tempDir } from "./helpers/cli";

const FETCHED_AT = "2026-11-22T00:00:00.000Z";
const HOUR = 60 * 60 * 1000;

const agyModel = (id: string, family: string, effort: string | null, name = id) => ({
  id,
  family,
  effort,
  name,
});

const agyCatalog: AgyCatalog = {
  fetchedAt: FETCHED_AT,
  agyVersion: "1.5.25",
  models: [
    agyModel("gemini-4-neon-low", "gemini-4-neon", "low"),
    agyModel("gemini-4-neon-high", "gemini-4-neon", "high"),
    agyModel("gemini-4-neon-medium", "gemini-4-neon", "medium"),
    agyModel("gemini-4-neon-xhigh", "gemini-4-neon", "xhigh"),
    agyModel("gemini-3.8-flash-low", "gemini-3.8-flash", "low"),
    agyModel("gemini-3.8-flash-medium", "gemini-3.8-flash", "medium"),
    agyModel("claude-opus-5-5", "claude-opus-5-5", null),
    agyModel("gpt-oss-120b-medium", "gpt-oss-120b-medium", "medium"),
  ],
};

const neverReadAgy = () => Effect.die(new Error("agy's catalog must not be read for this model"));
const agyBroken = () =>
  Effect.fail(new AgyUnavailable({ detail: "`agy models` exited with code 1" }));
const agyMissing = () =>
  Effect.succeed({ _tag: "NotInstalled", reason: "agy not found on PATH" } as const);
const agyRead = (catalog: AgyCatalog) => Effect.succeed({ _tag: "Read", catalog } as const);

const catalogs = (options: { agy?: ModelCatalogs["agy"] } = {}): ModelCatalogs => ({
  agy: options.agy ?? (() => agyRead(agyCatalog)),
});

const neonCandidate = {
  provider: "agy",
  model: "gemini-4-neon",
  efforts: ["low", "medium", "high", "xhigh"],
} as const;

describe("model routing", () => {
  it.effect.each<[string, ModelRequest, ModelCatalogs, unknown]>([
    [
      "no model runs agy's default without reading agy's catalog",
      {},
      catalogs({ agy: neverReadAgy }),
      { provider: "agy", model: "gemini-4-neon" },
    ],
    [
      "no model checks --effort against agy's default",
      { effort: "low" },
      catalogs(),
      { provider: "agy", model: "gemini-4-neon", effort: "low" },
    ],
    [
      "no model uses the configured default",
      { defaultModel: "gemini-4-neon" },
      catalogs(),
      { provider: "agy", model: "gemini-4-neon", effort: "high" },
    ],
    [
      "a configured default may carry the agy: prefix",
      { defaultModel: "agy:gemini-4-neon-low" },
      catalogs(),
      { provider: "agy", model: "gemini-4-neon", effort: "low" },
    ],
    [
      "--model wins over the configured default",
      { model: "gemini-3.8-flash", defaultModel: "gemini-4-neon" },
      catalogs(),
      { provider: "agy", model: "gemini-3.8-flash", effort: "medium" },
    ],
    [
      "an agy family runs at high effort",
      { model: "gemini-4-neon" },
      catalogs(),
      { provider: "agy", model: "gemini-4-neon", effort: "high" },
    ],
    [
      "an agy family takes a listed --effort",
      { model: "gemini-4-neon", effort: "low" },
      catalogs(),
      { provider: "agy", model: "gemini-4-neon", effort: "low" },
    ],
    [
      "an agy id with an effort suffix splits into family and effort",
      { model: "gemini-4-neon-xhigh" },
      catalogs(),
      { provider: "agy", model: "gemini-4-neon", effort: "xhigh" },
    ],
    [
      "a suffixed id and a matching --effort agree",
      { model: "gemini-4-neon-low", effort: "low" },
      catalogs(),
      { provider: "agy", model: "gemini-4-neon", effort: "low" },
    ],
    [
      "a family without high defaults to its highest effort",
      { model: "gemini-3.8-flash" },
      catalogs(),
      { provider: "agy", model: "gemini-3.8-flash", effort: "medium" },
    ],
    [
      "agy:model is the same as the bare model",
      { model: "agy:claude-opus-5-5" },
      catalogs(),
      { provider: "agy", model: "claude-opus-5-5", effort: "none" },
    ],
    [
      "a fixed-effort agy model records effort none",
      { model: "claude-opus-5-5" },
      catalogs(),
      { provider: "agy", model: "claude-opus-5-5", effort: "none" },
    ],
    [
      "a fixed-effort agy model accepts --effort none",
      { model: "claude-opus-5-5", effort: "none" },
      catalogs(),
      { provider: "agy", model: "claude-opus-5-5", effort: "none" },
    ],
    [
      "a lone suffixed agy id keeps its fixed effort",
      { model: "gpt-oss-120b-medium" },
      catalogs(),
      { provider: "agy", model: "gpt-oss-120b-medium", effort: "medium" },
    ],
  ])("%s", ([, request, given, expected]) =>
    Effect.gen(function* () {
      expect(yield* resolveModel(request, given)).toEqual(expected);
    }),
  );

  // One row per RFC table row, plus the prefixed and fixed-effort variants.
  it.effect.each<[string, ModelRequest, ModelCatalogs, ModelUnresolved]>([
    [
      "a near miss, with its candidates",
      { model: "gemini-4-neo" },
      catalogs(),
      new ModelUnresolved({
        detail:
          'Unknown model "gemini-4-neo": agy doesn\'t list it. Did you mean gemini-4-neon (agy)? Run tidelock models to see every model.',
        candidates: [neonCandidate],
      }),
    ],
    [
      "no near miss",
      { model: "gemini-9-ultra" },
      catalogs(),
      new ModelUnresolved({
        detail:
          'Unknown model "gemini-9-ultra": agy doesn\'t list it. Run tidelock models to see the available models.',
      }),
    ],
    [
      "an effort suffix that disagrees with --effort",
      { model: "gemini-4-neon-high", effort: "low" },
      catalogs(),
      new ModelUnresolved({
        detail:
          "--model gemini-4-neon-high sets effort high, but --effort is low. Use --model gemini-4-neon --effort low.",
      }),
    ],
    [
      "an effort the family doesn't offer",
      { model: "gemini-4-neon", effort: "minimal" },
      catalogs(),
      new ModelUnresolved({
        detail:
          "--effort minimal is not valid for gemini-4-neon (agy). Use one of: low, medium, high, xhigh.",
        candidates: [neonCandidate],
      }),
    ],
    [
      "an effort agy's default model doesn't offer",
      { effort: "minimal" },
      catalogs(),
      new ModelUnresolved({
        detail:
          "--effort minimal is not valid for gemini-4-neon (agy). Use one of: low, medium, high, xhigh.",
        candidates: [neonCandidate],
      }),
    ],
    [
      "an effort on a fixed-effort agy model",
      { model: "claude-opus-5-5", effort: "low" },
      catalogs(),
      new ModelUnresolved({
        detail:
          "--effort low is not valid for claude-opus-5-5 (agy), which has a fixed effort. Remove --effort.",
      }),
    ],
    [
      "a lone suffixed agy id given another effort",
      { model: "gpt-oss-120b-medium", effort: "high" },
      catalogs(),
      new ModelUnresolved({
        detail:
          "--effort high is not valid for gpt-oss-120b-medium (agy), which has a fixed effort. Remove --effort.",
      }),
    ],
    [
      "an unknown provider prefix",
      { model: "gemni:gemini-4-neon" },
      catalogs(),
      new ModelUnresolved({
        detail: 'Unknown provider "gemni" in --model gemni:gemini-4-neon. Use agy or no prefix.',
      }),
    ],
    [
      "an openai: prefix, without reading agy's catalog",
      { model: "openai:gpt-6.1-sol" },
      catalogs({ agy: neverReadAgy }),
      new ModelUnresolved({
        detail: 'Unknown provider "openai" in --model openai:gpt-6.1-sol. Use agy or no prefix.',
      }),
    ],
    [
      "a model when agy isn't installed",
      { model: "gemini-4-neon" },
      catalogs({ agy: agyMissing }),
      new ModelUnresolved({
        detail:
          'Can\'t check model "gemini-4-neon": agy is unavailable (agy not found on PATH). Install agy or set AGY_BIN.',
      }),
    ],
    [
      "agy:model when agy isn't installed",
      { model: "agy:gemini-4-neon" },
      catalogs({ agy: agyMissing }),
      new ModelUnresolved({
        detail:
          'Can\'t check model "gemini-4-neon": agy is unavailable (agy not found on PATH). Install agy or set AGY_BIN.',
      }),
    ],
    [
      "an installed agy failing",
      { model: "gemini-4-neon" },
      catalogs({ agy: agyBroken }),
      new ModelUnresolved({
        detail:
          'Can\'t check model "gemini-4-neon": agy is unavailable (`agy models` exited with code 1). Run tidelock doctor.',
      }),
    ],
    [
      "an agy id misspelled past its effort suffix",
      { model: "gemini-4-neon-hihg" },
      catalogs(),
      new ModelUnresolved({
        detail:
          'Unknown model "gemini-4-neon-hihg": agy doesn\'t list it. Did you mean gemini-4-neon (agy)? Run tidelock models to see every model.',
        candidates: [neonCandidate],
      }),
    ],
    [
      "a prefix of a suffixed agy id",
      { model: "gemini-4-neon-hig" },
      catalogs(),
      new ModelUnresolved({
        detail:
          'Unknown model "gemini-4-neon-hig": agy doesn\'t list it. Did you mean gemini-4-neon (agy)? Run tidelock models to see every model.',
        candidates: [neonCandidate],
      }),
    ],
    [
      "an agy: model agy doesn't list",
      { model: "agy:gpt-6.1-sol" },
      catalogs(),
      new ModelUnresolved({
        detail:
          'Unknown model "gpt-6.1-sol": agy doesn\'t list it. Run tidelock models to see the available models.',
      }),
    ],
  ])("refuses %s", ([, request, given, expected]) =>
    Effect.gen(function* () {
      expect(yield* resolveModel(request, given).pipe(Effect.flip)).toEqual(expected);
    }),
  );
});

describe("near misses", () => {
  const option = (model: string, ids: readonly string[] = []): NearMissOption => ({
    candidate: { provider: "agy", model, efforts: [] },
    ids,
  });
  const candidate = (model: string) => option(model).candidate;

  it("scores every id of a model and reports the model once", () => {
    const neon = option("gemini-4-neon", ["gemini-4-neon-low", "gemini-4-neon-high"]);
    expect(nearMisses("gemini-4-neon-hihg", [neon])).toEqual([neon.candidate]);
    expect(nearMisses("gemini-4-neon-hig", [neon])).toEqual([neon.candidate]);
  });

  it("ranks by edit distance, keeps prefix matches and drops the rest", () => {
    const catalog = [
      option("gemini-4-neon-preview"),
      option("gemini-4-n"),
      option("gemini-4-neon"),
      option("gemini-9-ultra"),
      option("gpt-6.1-sol"),
    ];
    expect(nearMisses("gemini-4-neo", catalog).map(({ model }) => model)).toEqual([
      "gemini-4-neon",
      "gemini-4-n",
      "gemini-4-neon-preview",
    ]);
  });

  it("keeps catalog order for ties", () => {
    const catalog = [option("gpt-6.1-sol"), option("gpt-6.1-sal")];
    expect(nearMisses("gpt-6.1-sel", catalog)).toEqual([
      candidate("gpt-6.1-sol"),
      candidate("gpt-6.1-sal"),
    ]);
  });

  it("suggests at most five models for a short prefix", () => {
    const catalog = ["a1", "a2", "a3", "a4", "a5", "a6"].map((model) => option(`gemini-${model}`));
    expect(nearMisses("gemini-", catalog)).toHaveLength(5);
  });

  it("never suggests the input itself", () => {
    expect(nearMisses("gemini-4-neon", [option("gemini-4-neon")])).toEqual([]);
  });
});

describe("refreshing agy's catalog for an unknown model", () => {
  const recordingAgy = (fresh: AgyCatalog) => {
    const refreshes: boolean[] = [];
    const agy = (refresh: boolean) =>
      Effect.sync(() => {
        refreshes.push(refresh);
        return { _tag: "Read", catalog: refresh ? fresh : agyCatalog } as const;
      });
    return { agy, refreshes };
  };
  const added: AgyCatalog = {
    ...agyCatalog,
    fetchedAt: "2026-11-22T02:00:00.000Z",
    models: [...agyCatalog.models, agyModel("gemini-5-low", "gemini-5-low", "low")],
  };

  it.effect("refreshes once when the cache is over an hour old and then resolves", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(FETCHED_AT) + HOUR + 1);
      const { agy, refreshes } = recordingAgy(added);
      const routed = yield* resolveModel({ model: "gemini-5-low" }, catalogs({ agy }));
      expect(routed).toEqual({ provider: "agy", model: "gemini-5-low", effort: "low" });
      expect(refreshes).toEqual([false, true]);
    }),
  );

  it.effect("refreshes only once before failing", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(FETCHED_AT) + 2 * HOUR);
      const { agy, refreshes } = recordingAgy(agyCatalog);
      const error = yield* resolveModel({ model: "gemini-9-ultra" }, catalogs({ agy })).pipe(
        Effect.flip,
      );
      expect(error._tag).toBe("ModelUnresolved");
      expect(refreshes).toEqual([false, true]);
    }),
  );

  it.effect("fails without refreshing when the cache is under an hour old", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(FETCHED_AT) + HOUR - 1);
      const { agy, refreshes } = recordingAgy(added);
      const error = yield* resolveModel({ model: "gemini-5-low" }, catalogs({ agy })).pipe(
        Effect.flip,
      );
      expect(error.detail).toContain('Unknown model "gemini-5-low"');
      expect(refreshes).toEqual([false]);
    }),
  );
});

describe("tidelock models", () => {
  /** tidelock's home, with agy uninstalled, or installed and listing two models. */
  async function setup(options: { agy: boolean; defaultModel?: string }) {
    const home = await tempDir();
    const tidelockHome = join(home, "tidelock");
    const bin = join(home, "bin");
    await mkdir(tidelockHome, { recursive: true });
    await mkdir(bin, { recursive: true });
    if (options.defaultModel !== undefined)
      await writeFile(
        join(tidelockHome, "config.json"),
        JSON.stringify({ defaultModel: options.defaultModel }),
      );
    if (options.agy) {
      const script = join(bin, "agy");
      await writeFile(
        script,
        String.raw`#!${process.execPath}
if (process.argv[2] === "--version") console.log("1.5.25");
else if (process.argv[2] === "models") {
  console.log("gemini-4-neon-low\tLow\ngemini-4-neon-high\tHigh\nclaude-opus-5-5\tOpus");
} else process.exit(2);
`,
        { mode: 0o755 },
      );
    }
    const env = { TIDELOCK_HOME: tidelockHome, PATH: bin };
    return (args: readonly string[]) => runCli(["models", ...args], { home, env });
  }

  it("prints a compact table with the default model marked", async () => {
    const models = await setup({ agy: true });
    const result = await models([]);
    expect(result).toEqual({
      status: 0,
      stderr: "",
      stdout: [
        "PROVIDER  MODEL                    EFFORTS   DEFAULT EFFORT",
        "agy       gemini-4-neon (default)  low,high  high",
        "agy       claude-opus-5-5          fixed     -",
        "",
      ].join("\n"),
    });
  });

  it("names an unavailable agy and its reason", async () => {
    const models = await setup({ agy: false });
    const result = await models([]);
    expect(result).toEqual({
      status: 0,
      stderr: "",
      stdout: "agy: unavailable (agy not found on PATH)\n",
    });
  });

  it("marks a configured agy: default in --json", async () => {
    const models = await setup({ agy: true, defaultModel: "agy:claude-opus-5-5" });
    const result = await models(["--json"]);
    expect(result).toMatchObject({ status: 0, stderr: "" });
    expect(JSON.parse(result.stdout)).toEqual({
      providers: [
        {
          provider: "agy",
          unavailable: null,
          models: [
            {
              model: "gemini-4-neon",
              efforts: ["low", "high"],
              defaultEffort: "high",
              default: false,
            },
            { model: "claude-opus-5-5", efforts: [], defaultEffort: null, default: true },
          ],
        },
      ],
    });
  });
});
