/**
 * The errors model routing raises: one ModelUnresolved per row of docs/rfcs/0002-providers.md
 * "Model routing and its errors", with near-miss suggestions from agy's catalog. Pure.
 */
import { ModelUnresolved } from "../errors";
import type { ModelCandidate } from "../schemas/models";
import type { AgyCatalog } from "./agy/catalog";
import { agyFamilies } from "./agy/models";

/** Why routing failed, with the values its message names. */
export type RoutingFailure =
  /** agy's catalog doesn't list the input; `nearMisses` may be empty. */
  | {
      readonly _tag: "UnknownModel";
      readonly input: string;
      readonly nearMisses: readonly ModelCandidate[];
    }
  /** The model's effort suffix and --effort disagree. */
  | {
      readonly _tag: "EffortConflict";
      readonly model: string;
      readonly family: string;
      readonly modelEffort: string;
      readonly effort: string;
    }
  /** --effort isn't one the model accepts; no `efforts` means the model's effort is fixed. */
  | {
      readonly _tag: "InvalidEffort";
      readonly effort: string;
      readonly model: string;
      readonly efforts: readonly string[];
    }
  /** `<prefix>:model` names a provider other than agy. */
  | { readonly _tag: "UnknownProvider"; readonly prefix: string; readonly input: string }
  /**
   * agy's catalog couldn't be read. `installed` is false when agy's executable is missing,
   * which changes the next step.
   */
  | {
      readonly _tag: "CatalogUnavailable";
      readonly model: string;
      readonly reason: string;
      readonly installed: boolean;
    };

/** A model near misses are scored against: the candidate and every id that names it. */
export interface NearMissOption {
  readonly candidate: ModelCandidate;
  /** Other ids for the model, such as agy's suffixed `gemini-4-neon-high`. */
  readonly ids: readonly string[];
}

const MAX_EDIT_DISTANCE = 2;
// Enough choices for an agent to act on; a short prefix could otherwise match every model.
const MAX_NEAR_MISSES = 5;
const MODELS_HINT = "Run tidelock models to see the available models.";
const NEAR_MISS_HINT = "Run tidelock models to see every model.";
const INSTALL_HINT = "Install agy or set AGY_BIN.";
const DOCTOR_HINT = "Run tidelock doctor.";

/** The Levenshtein distance between two strings: inserts, deletes and substitutions. */
function editDistance(left: string, right: string): number {
  let previous = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (const [row, leftChar] of [...left].entries()) {
    const current = [row + 1];
    for (const [column, rightChar] of [...right].entries()) {
      const substitution = (previous[column] ?? 0) + (leftChar === rightChar ? 0 : 1);
      const deletion = (previous[column + 1] ?? 0) + 1;
      const insertion = (current[column] ?? 0) + 1;
      current.push(Math.min(substitution, deletion, insertion));
    }
    previous = current;
  }
  return previous[right.length] ?? 0;
}

/** The option's closest distance to `input` when one of its ids is a near miss, else null. */
function nearMissDistance(input: string, option: NearMissOption): number | null {
  const names = [option.candidate.model, ...option.ids];
  if (names.includes(input)) return null;
  const close = names.some(
    (name) => name.startsWith(input) || editDistance(input, name) <= MAX_EDIT_DISTANCE,
  );
  return close ? Math.min(...names.map((name) => editDistance(input, name))) : null;
}

/**
 * The catalog models with an id within edit distance 2 of `input`, or starting with it, closest
 * first and at most five. Ties keep catalog order.
 * @throws Never; pure.
 */
export function nearMisses(
  input: string,
  catalog: readonly NearMissOption[],
): readonly ModelCandidate[] {
  const scored = catalog.flatMap((option) => {
    const distance = nearMissDistance(input, option);
    return distance === null ? [] : [{ candidate: option.candidate, distance }];
  });
  // Array.prototype.sort is stable, so equal distances keep catalog order.
  scored.sort((left, right) => left.distance - right.distance);
  return scored.slice(0, MAX_NEAR_MISSES).map(({ candidate }) => candidate);
}

/** The unknown-model sentence: what wasn't found, the closest model if any, and where to look. */
function unknownModelDetail(failure: Extract<RoutingFailure, { _tag: "UnknownModel" }>): string {
  const subject = `Unknown model ${JSON.stringify(failure.input)}: agy doesn't list it.`;
  const [closest] = failure.nearMisses;
  if (closest === undefined) return `${subject} ${MODELS_HINT}`;
  return `${subject} Did you mean ${closest.model} (${closest.provider})? ${NEAR_MISS_HINT}`;
}

/** The catalog-unavailable sentence: the cause and the one next step. */
function catalogUnavailableDetail(
  failure: Extract<RoutingFailure, { _tag: "CatalogUnavailable" }>,
): string {
  const hint = failure.installed ? DOCTOR_HINT : INSTALL_HINT;
  return `Can't check model ${JSON.stringify(failure.model)}: agy is unavailable (${failure.reason}). ${hint}`;
}

/** The invalid-effort sentence: the efforts to pick from, or that the effort is fixed. */
function invalidEffortDetail(failure: Extract<RoutingFailure, { _tag: "InvalidEffort" }>): string {
  const subject = `--effort ${failure.effort} is not valid for ${failure.model} (agy)`;
  if (failure.efforts.length === 0) return `${subject}, which has a fixed effort. Remove --effort.`;
  return `${subject}. Use one of: ${failure.efforts.join(", ")}.`;
}

/** The message for a failure, worded as the RFC table says. */
function failureDetail(failure: RoutingFailure): string {
  switch (failure._tag) {
    case "UnknownModel":
      return unknownModelDetail(failure);
    case "EffortConflict":
      return `--model ${failure.model} sets effort ${failure.modelEffort}, but --effort is ${failure.effort}. Use --model ${failure.family} --effort ${failure.effort}.`;
    case "InvalidEffort":
      return invalidEffortDetail(failure);
    case "UnknownProvider":
      return `Unknown provider ${JSON.stringify(failure.prefix)} in --model ${failure.input}. Use agy or no prefix.`;
    case "CatalogUnavailable":
      return catalogUnavailableDetail(failure);
  }
}

/** The models an agent could pass instead, for the --json envelope; none when there are none. */
function failureCandidates(failure: RoutingFailure): readonly ModelCandidate[] {
  switch (failure._tag) {
    case "UnknownModel":
      return failure.nearMisses;
    case "InvalidEffort":
      return failure.efforts.length === 0
        ? []
        : [{ provider: "agy", model: failure.model, efforts: failure.efforts }];
    default:
      return [];
  }
}

/**
 * The failure for a model agy's catalog doesn't list: near misses from that catalog.
 * @throws Never; pure.
 */
export function unknownModel(model: string, catalog: AgyCatalog): RoutingFailure {
  const options = agyFamilies(catalog).map(({ model, efforts, ids }) => ({
    candidate: { provider: "agy", model, efforts } as const,
    ids,
  }));
  return { _tag: "UnknownModel", input: model, nearMisses: nearMisses(model, options) };
}

/**
 * The failure for a model agy's catalog couldn't vouch for, because agy is missing or failing.
 * @throws Never; pure.
 */
export function agyUnavailable(model: string, reason: string, installed: boolean): RoutingFailure {
  return { _tag: "CatalogUnavailable", model, reason, installed };
}

/**
 * The ModelUnresolved error for a failure, worded as the RFC table says, with the models the
 * input likely meant as `candidates`.
 * @throws Never; returns the error for the caller to fail with.
 */
export function routingError(failure: RoutingFailure): ModelUnresolved {
  const candidates = failureCandidates(failure);
  return new ModelUnresolved({
    detail: failureDetail(failure),
    ...(candidates.length === 0 ? {} : { candidates }),
  });
}
