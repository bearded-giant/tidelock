/**
 * Model routing: the agy model and effort a start runs with, from the model it names.
 * docs/rfcs/0002-providers.md "Model routing and its errors" is the rule set and the error wording.
 *
 * Rules: an `agy:` prefix is dropped and any other prefix is an unknown provider; agy's catalog is
 * read and an exact id or family there picks the model, with an effort suffix split off the id. A
 * model agy doesn't list refreshes agy's catalog once when it is more than an hour old. No model
 * uses the configured default model, else agy's default. The catalog is passed in, so the rules
 * themselves do no I/O.
 */
import { Clock, Effect } from "effect";
import type { AgyUnavailable, ModelUnresolved } from "../errors";
import type { AgyCatalog, AgyCatalogRead } from "./agy/catalog";
import { type AgyMatch, agySettings, matchAgyModel } from "./agy/models";
import { DEFAULT_MODEL } from "./agy/provider";
import { agyUnavailable, type RoutingFailure, routingError, unknownModel } from "./routing-errors";

/** What the start asked for. */
export interface ModelRequest {
  readonly model?: string;
  readonly effort?: string;
  /** `defaultModel` from config.json, used when no model is given. */
  readonly defaultModel?: string;
}

/** Where the start goes and with what settings; an omitted effort keeps the daemon's default. */
export interface RoutedModel {
  readonly provider: "agy";
  readonly model: string;
  readonly effort?: string;
}

/** The catalog routing consults, read lazily. */
export interface ModelCatalogs {
  /** agy's catalog, from its cache or `agy models`; `refresh` forces `agy models`. */
  readonly agy: (refresh: boolean) => Effect.Effect<AgyCatalogRead, AgyUnavailable>;
}

const PROVIDER = "agy";
const AGY_REFRESH_AGE_MS = 60 * 60 * 1000;

/** agy's catalog as read for one model: not installed, or the catalog and the model's match. */
type AgyLookup =
  | { readonly _tag: "NotInstalled"; readonly reason: string }
  | { readonly _tag: "Read"; readonly catalog: AgyCatalog; readonly match: AgyMatch | null };

const fail = (failure: RoutingFailure) => Effect.fail(routingError(failure));

/**
 * Reads agy's catalog and matches `model` in it, refreshing once when the model isn't there
 * and the catalog is more than an hour old.
 * @throws {AgyUnavailable} When agy is installed and its catalog can't be read.
 */
const findInAgy = Effect.fnUntraced(function* (model: string, catalogs: ModelCatalogs) {
  const lookup = (read: AgyCatalogRead): AgyLookup =>
    read._tag === "NotInstalled" ? read : { ...read, match: matchAgyModel(model, read.catalog) };
  const first = lookup(yield* catalogs.agy(false));
  if (first._tag === "NotInstalled" || first.match !== null) return first;
  const age = (yield* Clock.currentTimeMillis) - Date.parse(first.catalog.fetchedAt);
  if (age <= AGY_REFRESH_AGE_MS) return first;
  return lookup(yield* catalogs.agy(true));
});

/**
 * Routes a model id, which agy's catalog must resolve.
 * @throws {ModelUnresolved} When agy is unavailable, doesn't list the model, or the effort
 * doesn't fit it.
 */
const routeAgy = Effect.fnUntraced(function* (
  request: ModelRequest,
  model: string,
  catalogs: ModelCatalogs,
) {
  const found = yield* findInAgy(model, catalogs).pipe(
    Effect.mapError((error) =>
      routingError(agyUnavailable(model, error.detail ?? "no detail", true)),
    ),
  );
  if (found._tag === "NotInstalled") return yield* fail(agyUnavailable(model, found.reason, false));
  if (found.match === null) return yield* fail(unknownModel(model, found.catalog));
  const settings = agySettings(request, model, found.match, found.catalog);
  if (settings._tag !== "AgySettings") return yield* fail(settings);
  const routed: RoutedModel = {
    provider: PROVIDER,
    model: settings.family,
    effort: settings.effort,
  };
  return routed;
});

/**
 * Drops an `agy:` prefix.
 * @throws {ModelUnresolved} When the model names another provider.
 */
function withoutPrefix(model: string): Effect.Effect<string, ModelUnresolved> {
  const colon = model.indexOf(":");
  if (colon === -1) return Effect.succeed(model);
  const prefix = model.slice(0, colon);
  if (prefix !== PROVIDER) return fail({ _tag: "UnknownProvider", prefix, input: model });
  return Effect.succeed(model.slice(colon + 1));
}

/**
 * Resolves a start's model, or the configured default when none is given, against agy's
 * catalog. With neither, agy's default model runs, and agy's catalog is read only to check an
 * effort.
 * @throws {ModelUnresolved} When the model is unknown or can't be checked, or the effort
 * doesn't apply.
 */
export const resolveModel = (
  request: ModelRequest,
  catalogs: ModelCatalogs,
): Effect.Effect<RoutedModel, ModelUnresolved> =>
  Effect.gen(function* () {
    const model = request.model ?? request.defaultModel;
    if (model === undefined && request.effort === undefined)
      return { provider: PROVIDER, model: DEFAULT_MODEL };
    return yield* routeAgy(request, yield* withoutPrefix(model ?? DEFAULT_MODEL), catalogs);
  });
