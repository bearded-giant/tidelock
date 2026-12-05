import { Cause, Schema } from "effect";
import { CliError } from "effect/cli";
import { redactDiagnosticText } from "./diagnostic-redaction";
import { ModelCandidate } from "./schemas/models";

// `detail` is text foreman writes (which check failed, which run), never text from Codex.
const detail = { detail: Schema.optional(Schema.String) };
export class Usage extends Schema.TaggedError<Usage>()("Usage", detail) {}
export class InvalidConfig extends Schema.TaggedError<InvalidConfig>()("InvalidConfig", detail) {}
export class PermissionDenied extends Schema.TaggedError<PermissionDenied>()(
  "PermissionDenied",
  detail,
) {}
export class BrokenPipe extends Schema.TaggedError<BrokenPipe>()("BrokenPipe", {}) {}
export class Interrupted extends Schema.TaggedError<Interrupted>()("Interrupted", {}) {}
export class Defect extends Schema.TaggedError<Defect>()("Defect", {}) {}

export class InputError extends Schema.TaggedError<InputError>()("InputError", detail) {}
export class DaemonUnavailable extends Schema.TaggedError<DaemonUnavailable>()(
  "DaemonUnavailable",
  detail,
) {}
export class CodexUnavailable extends Schema.TaggedError<CodexUnavailable>()(
  "CodexUnavailable",
  detail,
) {}
export class AgyUnavailable extends Schema.TaggedError<AgyUnavailable>()(
  "AgyUnavailable",
  detail,
) {}
export class RunNotFound extends Schema.TaggedError<RunNotFound>()("RunNotFound", detail) {}
export class RunConflict extends Schema.TaggedError<RunConflict>()("RunConflict", detail) {}
export class WorktreeInvalid extends Schema.TaggedError<WorktreeInvalid>()(
  "WorktreeInvalid",
  detail,
) {}
export class RepoHooksUntrusted extends Schema.TaggedError<RepoHooksUntrusted>()(
  "RepoHooksUntrusted",
  detail,
) {}

// A --model that routes to no provider. `candidates` are the models the agent likely meant, for
// the --json envelope.
export class ModelUnresolved extends Schema.TaggedError<ModelUnresolved>()("ModelUnresolved", {
  ...detail,
  candidates: Schema.optional(Schema.Array(ModelCandidate)),
}) {}

export const errorClasses = [
  Usage,
  InvalidConfig,
  PermissionDenied,
  BrokenPipe,
  Interrupted,
  Defect,
  DaemonUnavailable,
  CodexUnavailable,
  AgyUnavailable,
  RunNotFound,
  RunConflict,
  WorktreeInvalid,
  RepoHooksUntrusted,
  InputError,
  ModelUnresolved,
] as const;
export type AppError = InstanceType<(typeof errorClasses)[number]>;
export const errorTable = {
  Usage: { code: 2, message: "Invalid command. Run --help for usage.", retryable: false },
  InvalidConfig: {
    code: 3,
    message: "Invalid configuration. Check config.json and environment settings.",
    retryable: false,
  },
  PermissionDenied: {
    code: 6,
    message: "Permission denied. Check file permissions.",
    retryable: false,
  },
  BrokenPipe: { code: 0, message: "Output pipe closed.", retryable: false },
  Interrupted: { code: 130, message: "Interrupted.", retryable: false },
  Defect: { code: 1, message: "Internal error.", retryable: false },
  DaemonUnavailable: {
    code: 4,
    message: "The daemon request could not be completed.",
    retryable: true,
  },
  CodexUnavailable: {
    code: 5,
    message: "Codex is unavailable or not the version foreman was built for.",
    retryable: true,
  },
  AgyUnavailable: {
    code: 5,
    message: "agy is unavailable, not signed in, or not the version foreman was built for.",
    retryable: true,
  },
  RunNotFound: { code: 7, message: "No such run or question.", retryable: false },
  RunConflict: {
    code: 8,
    message: "The request could not be completed.",
    retryable: false,
  },
  WorktreeInvalid: {
    code: 9,
    message: "The Git checkout or worktree could not be used.",
    retryable: false,
  },
  RepoHooksUntrusted: {
    code: 10,
    message:
      "Codex has not confirmed the repo's hooks are trusted. Open Codex in the main checkout, trust the project if asked, approve its hooks in /hooks, then run foreman doctor.",
    retryable: false,
  },
  InputError: { code: 2, message: "The input file can't be read.", retryable: false },
  ModelUnresolved: {
    code: 2,
    message: "The model doesn't match one provider's catalog. Run foreman models.",
    retryable: false,
  },
} as const satisfies Record<
  AppError["_tag"],
  { code: number; message: string; retryable: boolean }
>;
export const ErrorEnvelope = Schema.Struct({
  error: Schema.Struct({
    tag: Schema.Literals(errorClasses.map((Class) => new Class()._tag)),
    message: Schema.String,
    detail: Schema.optionalKey(Schema.String),
    retryable: Schema.Boolean,
    // ModelUnresolved only: the models the input likely meant.
    candidates: Schema.optionalKey(Schema.Array(ModelCandidate)),
  }),
});
export const exitCodeFor = (error: AppError) => errorTable[error._tag].code;
export const retryableFor = (error: AppError) => errorTable[error._tag].retryable;
export const detailFor = (error: AppError): string | undefined =>
  "detail" in error ? error.detail : undefined;
export const errorEnvelope = (error: AppError): typeof ErrorEnvelope.Type => {
  const detail = detailFor(error);
  const candidates = error._tag === "ModelUnresolved" ? error.candidates : undefined;
  return {
    error: {
      tag: error._tag,
      message: errorTable[error._tag].message,
      ...(detail === undefined ? {} : { detail }),
      retryable: retryableFor(error),
      ...(candidates === undefined ? {} : { candidates }),
    },
  };
};
// The human rendering: the safe message, then the detail on its own line when there is one. A
// usage error leads with what was wrong and ends with where to look, since the generic message
// says nothing the detail doesn't.
export const errorText = (error: AppError): string => {
  const detail = detailFor(error);
  if (detail === undefined) return errorTable[error._tag].message;
  if (error._tag === "Usage") return `${detail}\nRun --help for usage.`;
  return `${errorTable[error._tag].message}\n${detail}`;
};

const unknownCommand = (error: CliError.UnknownSubcommand) => {
  const parent = error.parent && error.parent.length > 1 ? ` for "${error.parent.join(" ")}"` : "";
  const suggestion = error.suggestions.length
    ? ` Did you mean ${error.suggestions.map((name) => `"${name}"`).join(" or ")}?`
    : "";
  return `Unknown command "${error.subcommand}"${parent}.${suggestion}`;
};

export function failure(cause: Cause.Cause<unknown>): AppError {
  if (Cause.hasInterruptsOnly(cause)) return new Interrupted();
  if (cause.reasons.some(Cause.isDieReason)) return new Defect();
  for (const reason of cause.reasons) {
    if (!Cause.isFailReason(reason)) continue;
    for (const ErrorClass of errorClasses)
      if (reason.error instanceof ErrorClass) return reason.error;
    if (CliError.isCliError(reason.error)) {
      if (reason.error._tag === "DuplicateOption" || reason.error._tag === "UserError")
        return new Defect();
      const errors = reason.error._tag === "ShowHelp" ? reason.error.errors : [reason.error];
      const messages = errors.flatMap((error) => {
        switch (error._tag) {
          case "UnknownSubcommand":
            return [redactDiagnosticText(unknownCommand(error))];
          case "MissingOption":
          case "MissingArgument":
          case "ValidationError":
          case "UnrecognizedOption":
          case "UnexpectedArgument":
          case "InvalidValue":
            return [redactDiagnosticText(error.message)];
          default:
            return [];
        }
      });
      return new Usage({ detail: messages.length ? messages.join("\n") : undefined });
    }
  }
  return new Defect();
}
