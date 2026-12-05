/**
 * The agy catalog start routing and `tidelock models` read, from this invocation's
 * configuration, and the `tidelock models` listing built from it.
 */
import { Clock, Effect, type FileSystem, type Path, type Result } from "effect";
import type { ChildProcessSpawner } from "effect/process";
import { AppConfig } from "../config";
import type { AgyUnavailable } from "../errors";
import { CurrentPlatform } from "../platform";
import { type AgyCatalogRead, readAgyCatalogIfInstalled } from "../providers/agy/catalog";
import { agyEnvironment } from "../providers/agy/environment";
import { agyFamilies } from "../providers/agy/models";
import { DEFAULT_MODEL } from "../providers/agy/provider";
import type { ModelCatalogs } from "../providers/routing";
import type { ModelsResult, ProviderModels } from "../schemas/models";

// Listing models needs no SSH agent, so the catalog read skips the probe the daemon runs.
const NO_SSH_PROBE = { alive: true, launchdSocket: undefined };

type CatalogServices = FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner;

/**
 * The catalog start routing and `tidelock models` read, from this invocation's configuration.
 * agy runs only when the catalog effect is run.
 * @throws Never; the catalog reports its own failure when run.
 */
export const modelCatalogs = Effect.fnUntraced(function* () {
  const config = yield* AppConfig;
  const services = yield* Effect.context<CatalogServices>();
  const platform = yield* CurrentPlatform;
  const agy = (refresh: boolean) =>
    Effect.gen(function* () {
      const env = agyEnvironment(config.inheritedEnvironment, NO_SSH_PROBE, platform);
      return yield* readAgyCatalogIfInstalled({
        agyBin: config.agyBin,
        searchPath: platform.envValue(config.inheritedEnvironment, "PATH") ?? "",
        env,
        home: config.home,
        now: yield* Clock.currentTimeMillis,
        refresh,
      });
    }).pipe(Effect.provide(services));
  const catalogs: ModelCatalogs = { agy };
  return catalogs;
});

/** agy's families for the listing, or the reason agy is unavailable. */
function agyModels(
  read: Result.Result<AgyCatalogRead, AgyUnavailable>,
  defaultId: string,
): ProviderModels {
  if (read._tag === "Failure")
    return { provider: "agy", unavailable: read.failure.detail ?? "no detail", models: [] };
  if (read.success._tag === "NotInstalled")
    return { provider: "agy", unavailable: read.success.reason, models: [] };
  const models = agyFamilies(read.success.catalog).map(
    ({ model, efforts, defaultEffort, ids }) => ({
      model,
      efforts,
      defaultEffort,
      default: model === defaultId || ids.includes(defaultId),
    }),
  );
  return { provider: "agy", unavailable: null, models };
}

/** The model a start without --model uses: config.json's `defaultModel`, else agy's default. */
const startDefaultModel = Effect.fnUntraced(function* () {
  const config = yield* AppConfig;
  return config.defaultModel?.replace(/^agy:/, "") ?? DEFAULT_MODEL;
});

/**
 * Lists agy's models with their efforts and defaults. When agy's catalog can't be read, agy
 * appears with the reason instead of its models.
 * @throws Never; an unavailable agy is part of the result.
 */
export const listModels = Effect.fn("models.listModels")(function* () {
  const catalogs = yield* modelCatalogs();
  const agy = yield* catalogs.agy(false).pipe(Effect.result);
  const result: ModelsResult = { providers: [agyModels(agy, yield* startDefaultModel())] };
  return result;
});
