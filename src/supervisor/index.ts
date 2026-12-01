/**
 * The supervisor: routes provider messages and questions to runs, dispatches daemon requests
 * and maps their failures to public errors.
 */
import {
  Cause,
  Clock,
  DateTime,
  Deferred,
  Effect,
  Exit,
  Fiber,
  type FileSystem,
  Path,
  PlatformError,
  Predicate,
  Schema,
  Scope,
} from "effect";
import type { ChildProcessSpawner } from "effect/process";
import { AppConfig } from "../config";
import { orphanWorktrees } from "../core/managed-worktree";
import * as Store from "../core/runs/store";
import { failure, PermissionDenied, RunConflict } from "../errors";
import { defectTrace } from "../logging";
import {
  type Inbound,
  isProviderUnavailable,
  type ProviderDescriptor,
  type ProviderId,
  type QuestionCall,
  QuestionCancelled,
  QuestionRefused,
} from "../providers/contract";
import { RpcError, RpcRequestTimeout } from "../providers/jsonrpc";
import { wordingFor } from "../providers/wording";
import {
  activeStates,
  type DaemonRequestBody,
  type DaemonResult,
  providerOf,
} from "../schemas/daemon";
import { Host } from "../services/host";
import { type LiveConnection, makeConnections, makeProviders, type Providers } from "./connections";
import { detail } from "./detail";
import { handleNotification } from "./notifications";
import { overview } from "./overview";
import { deferral } from "./prompts";
import { makeQuestions } from "./questions";
import { makeRegistry, type Run } from "./registry";
import { makeTurns } from "./turns";
import { acceptedCursor, groupFor, wait } from "./wait";

/**
 * Maps a request's failure to a public error. Provider failures are worded and tagged for
 * `provider`, the provider of the run the request names.
 */
const requestFailure = (
  error: unknown,
  body: DaemonRequestBody,
  home: string,
  provider: ProviderDescriptor,
  path: Path.Path,
) => {
  const run =
    "name" in body && body.name !== undefined
      ? `run data for ${body.name} in ${path.join(home, "runs", body.name)}`
      : `run data in ${path.join(home, "runs")}`;
  if (isProviderUnavailable(error) && "name" in body && body.name !== undefined) {
    const detail = error.detail ?? `${provider.displayName} is unavailable`;
    return provider.unavailable(
      `Run ${body.name}, ${provider.displayName} ${JSON.stringify(provider.binary)}: ${detail}${detail.includes("foreman doctor") ? "" : `. Run foreman doctor and inspect ${wordingFor(provider.id).logs} under ${home} before retrying.`}`,
    );
  }
  if (error instanceof RpcRequestTimeout)
    return provider.unavailable(
      `${error.method} timed out after ${error.timeoutMs} ms${"name" in body && body.name !== undefined ? ` for run ${body.name}` : ""}. Run foreman status and foreman doctor before retrying.`,
    );
  if (error instanceof RpcError)
    return new RunConflict({
      detail: `${provider.displayName} refused ${body._tag}${"name" in body && body.name !== undefined ? ` for run ${body.name}` : ""}; check the requested model and settings, then run foreman status before retrying.`,
    });
  if (PlatformError.isPlatformError(error) && error.reason._tag === "PermissionDenied")
    return new PermissionDenied({
      detail: `Cannot access ${run}${"pathOrDescriptor" in error.reason && error.reason.pathOrDescriptor !== undefined ? `: ${error.reason.pathOrDescriptor}` : ""}. Check file and directory permissions, then retry.`,
    });
  if (PlatformError.isPlatformError(error))
    return new RunConflict({
      detail: `Cannot access ${run}${"pathOrDescriptor" in error.reason && error.reason.pathOrDescriptor !== undefined ? `: ${error.reason.pathOrDescriptor}` : ""} (${error.reason._tag}); check the path, file permissions and required commands, then retry.`,
    });
  if (Schema.isSchemaError(error))
    return new RunConflict({
      detail: `Cannot decode ${run}; the records may be damaged or from a newer version. Preserve and inspect the run directory, and use a compatible foreman version before retrying.`,
    });
  return failure(Cause.fail(error));
};

// Transport errors are logged under the provider's own tags, which operators search for.
const TRANSPORT_LOG_TAGS: Readonly<Record<ProviderId, Readonly<Record<string, string>>>> = {
  codex: { RpcError: "CodexRpcError", RpcRequestTimeout: "CodexRequestTimeout" },
  agy: { RpcError: "AgyRpcError", RpcRequestTimeout: "AgyRequestTimeout" },
};

function reasonTagOf(cause: Cause.Cause<unknown>, error: unknown, provider: ProviderId): string {
  if (Cause.hasDies(cause)) return "Defect";
  if (!Predicate.hasProperty(error, "_tag") || typeof error._tag !== "string") return "Unknown";
  return TRANSPORT_LOG_TAGS[provider][error._tag] ?? error._tag;
}

/** Logs a failed request once and fails with its public error. */
const rejectRequest = Effect.fnUntraced(function* (
  body: DaemonRequestBody,
  cause: Cause.Cause<unknown>,
  home: string,
  provider: ProviderDescriptor,
  path: Path.Path,
) {
  if (Cause.hasInterruptsOnly(cause)) return yield* Effect.interrupt;
  const error = cause.reasons.find(Cause.isFailReason)?.error;
  const platform = PlatformError.isPlatformError(error) ? error.reason : undefined;
  yield* Effect.logError("supervisor.request.failed").pipe(
    Effect.annotateLogs({
      request: body._tag,
      name: "name" in body ? body.name : null,
      reasonTag: reasonTagOf(cause, error, provider.id),
      method: platform?.method ?? null,
      path: platform && "pathOrDescriptor" in platform ? (platform.pathOrDescriptor ?? null) : null,
      ...(Cause.hasDies(cause) ? { trace: defectTrace(Cause.squash(cause)) } : {}),
    }),
  );
  return yield* Effect.fail(
    Cause.hasDies(cause) ? failure(cause) : requestFailure(error, body, home, provider, path),
  );
});

/** The bridge's refusal when the run has no turn a question could belong to. */
const TURN_NOT_ACTIVE = "turn is no longer active";

/** The reason a cancelled question carries, or "cancelled" when it names none. */
const cancelReason = (cancelled: QuestionCancelled): string =>
  Predicate.hasProperty(cancelled, "reason") && typeof cancelled.reason === "string"
    ? cancelled.reason
    : "cancelled";

/** Refuses a call for no known run; an agy asker that already left has nobody to refuse. */
const rejectUnknownThread = (call: QuestionCall) =>
  call
    .reject("unknown thread")
    .pipe(
      Effect.catchTag("QuestionCallEnded", () =>
        Effect.logDebug("supervisor.question.unknownThreadEnded").pipe(
          Effect.annotateLogs({ callId: call.callId }),
        ),
      ),
    );

/** The bridge's reply when the run refused or cancelled its question; other failures pass. */
function askFailure<E>(error: E | QuestionRefused | QuestionCancelled): E | RunConflict {
  if (error instanceof QuestionRefused) return new RunConflict({ detail: error.reason });
  if (error instanceof QuestionCancelled)
    return new RunConflict({
      detail: `question cancelled by the orchestrator: ${cancelReason(error)}`,
    });
  return error;
}

/** The monitor's refusal when another actor already answered or ended a question. */
const alreadyResolved = (name: string, id: string, state: string | undefined) =>
  new RunConflict({
    detail: `Question ${id} in run ${name} was resolved as ${state}; nothing was sent. Use foreman answer ${name} ${id} "<text>" to send a late answer or correction.`,
  });

const buildSupervisor = Effect.fn("supervisor.build")(function* (providers: Providers) {
  const path = yield* Path.Path;
  const config = yield* AppConfig;
  const host = yield* Host;
  const context = yield* Effect.context<
    FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
  >();
  const registry = yield* makeRegistry(config.home);
  const overviewDaemon = {
    version: host.version,
    build: host.build,
    startedAt: DateTime.makeUnsafe(yield* Clock.currentTimeMillis),
  };
  // The session id is saved before the first turn starts; the run lock orders its reply and
  // early notifications.
  const route = (connection: LiveConnection, session: string) =>
    Effect.sync(() =>
      [...registry.runs.values()].find(
        (run) => run.record.threadId === session && providerOf(run.record) === connection.provider,
      ),
    );
  const notification = Effect.fnUntraced(function* (
    connection: LiveConnection,
    inbound: Inbound,
  ): Effect.fn.Return<
    void,
    unknown,
    FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
  > {
    if (inbound.session === null)
      return yield* Effect.logDebug("supervisor.notification.unrouted").pipe(
        Effect.annotateLogs({ method: inbound.method }),
      );
    const run = yield* route(connection, inbound.session);
    if (!run)
      return yield* Effect.logDebug("supervisor.thread.unknown").pipe(
        Effect.annotateLogs({ method: inbound.method }),
      );
    const provider = yield* connections.describe(connection.provider);
    const facts = {
      hookEvents: provider.capabilities.hookEvents,
      displayName: provider.displayName,
      hookBypassMessage: provider.hookBypassMessage,
    };
    yield* registry.enqueue(
      run,
      Effect.suspend(() =>
        registry.isCurrent(run)
          ? handleNotification(registry, turns, run, connection, facts, inbound)
          : Effect.void,
      ),
    );
  });
  const question = Effect.fnUntraced(function* (connection: LiveConnection, call: QuestionCall) {
    const run = yield* route(connection, call.session);
    if (!run) return yield* rejectUnknownThread(call);
    yield* registry.enqueue(
      run,
      Effect.gen(function* () {
        if (!registry.isCurrent(run)) return yield* rejectUnknownThread(call);
        yield* Store.appendProviderMessage(run.dir, connection.provider, call.raw);
        yield* questions.receive(run, connection.generation, call);
      }),
    );
  });
  const connections = yield* makeConnections(
    config,
    host.version,
    registry,
    notification,
    question,
    providers,
  );
  const questions = yield* makeQuestions(registry);
  const turns = yield* makeTurns(registry, connections, config);
  let stopping = false;
  const acceptingStarts = Effect.gen(function* () {
    if (stopping)
      return yield* new RunConflict({ detail: "Daemon is stopping; retry after it exits." });
  });
  // Called with the run lock, matching the public Followup reservation order.
  const followupLocked = Effect.fnUntraced(function* (
    run: Run,
    body: Extract<DaemonRequestBody, { _tag: "Followup" }>,
    supersede = true,
  ) {
    yield* turns.checkFollowupEffort(run, body.effort);
    const threadId = yield* registry.starts.withPermits(1)(
      Effect.gen(function* () {
        yield* acceptingStarts;
        yield* registry.requireCurrent(run);
        return yield* turns.reserveFollowup(run);
      }),
    );
    return yield* Effect.gen(function* () {
      const accepted = yield* acceptedCursor(run);
      yield* turns.followup(run, body, threadId);
      if (supersede) yield* questions.supersede(run);
      return { _tag: "Accepted" as const, ...accepted };
    }).pipe(Effect.tapCause((cause) => registry.recover(run, cause)));
  });
  // Waiting outside the per-run queue lets it process the completion that frees this turn.
  const followupAnswer = Effect.fnUntraced(function* (
    run: Run,
    id: Extract<DaemonRequestBody, { _tag: "Answer" }>["question"],
    text: string,
    message: string,
    resolution: "late" | "correction",
    continuation?: string,
    expectOpen?: true,
    source?: "monitor",
  ) {
    while (true) {
      const changed = yield* registry.change;
      const accepted = yield* run.lock.withPermits(1)(
        Effect.gen(function* () {
          yield* registry.requireCurrent(run);
          if (expectOpen) {
            const question = yield* questions.inspect(run, id);
            if (!question.open && question.state !== "deferred")
              return yield* alreadyResolved(run.record.name, id, question.state);
          }
          if (activeStates.has(run.record.state)) return null;
          const result = yield* followupLocked(
            run,
            { _tag: "Followup", name: run.record.name, message },
            false,
          );
          yield* questions.record(
            run,
            id,
            resolution,
            text,
            "followup",
            continuation === undefined ? undefined : { id: continuation, turn: run.record.turns },
            source,
          );
          return { ...result, delivery: "followup" as const };
        }),
      );
      if (accepted) return accepted;
      yield* changed;
    }
  });
  const answer = Effect.fnUntraced(function* (
    body: Extract<DaemonRequestBody, { _tag: "Answer" }>,
  ) {
    const run = yield* registry.lookup(body.name);
    const prepared = yield* run.lock.withPermits(1)(
      Effect.gen(function* () {
        yield* registry.requireCurrent(run);
        const question = yield* questions.inspect(run, body.question);
        if (body.expectOpen && !question.open && question.state !== "deferred")
          return yield* alreadyResolved(body.name, body.question, question.state);
        if (!question.open && question.pending[0])
          return yield* new RunConflict({
            detail: `Cannot answer ${body.question} in run ${body.name} while ${question.pending[0].id} is pending. Use foreman answer ${body.name} ${question.pending[0].id} "<answer>"; it can include this change.`,
          });
        if (question.open) {
          const accepted = yield* acceptedCursor(run);
          yield* questions.resolve(
            run,
            (yield* connections.forRun(run)).generation,
            body.question,
            body.text,
            "answered",
            "orchestrator",
            undefined,
            body.source,
          );
          return { _tag: "Accepted" as const, ...accepted, delivery: "response" as const };
        }
        const resolution: "correction" | "late" = question.correction ? "correction" : "late";
        const prefix = question.correction
          ? "Correction to your answer to"
          : "Answer to your earlier question";
        const message = `${prefix} ${body.question} (${JSON.stringify(question.question.question)}): ${body.text}`;
        if (
          run.queuedAnswers > 0 ||
          (run.record.turnKind === "handoff" && activeStates.has(run.record.state))
        ) {
          const continuation = crypto.randomUUID();
          const queued = yield* acceptedCursor(run, continuation);
          yield* questions.record(
            run,
            body.question,
            resolution,
            body.text,
            "queued",
            undefined,
            body.source,
          );
          yield* registry.enqueueAnswer(
            run,
            followupAnswer(
              run,
              body.question,
              body.text,
              message,
              resolution,
              continuation,
              undefined,
              body.source,
            ).pipe(Effect.asVoid),
          );
          return { _tag: "Accepted" as const, ...queued, delivery: "queued" as const };
        }
        if (run.record.state === "running") {
          const accepted = yield* acceptedCursor(run);
          const result = yield* turns.steerOrRefuse(run, message).pipe(Effect.result);
          if (result._tag === "Success") {
            yield* questions.record(
              run,
              body.question,
              resolution,
              body.text,
              "steer",
              undefined,
              body.source,
            );
            return { _tag: "Accepted" as const, ...accepted, delivery: "steer" as const };
          }
          // A refused steer falls back to a follow-up after the turn.
          if (result.failure._tag !== "SteerRefused") return yield* Effect.fail(result.failure);
        }
        return { _tag: "FollowupAnswer" as const, message, resolution };
      }),
    );
    if (prepared._tag === "Accepted") return prepared;
    return yield* followupAnswer(
      run,
      body.question,
      body.text,
      prepared.message,
      prepared.resolution,
      undefined,
      body.expectOpen,
      body.source,
    );
  });
  /**
   * Hands a bridge question to the run's connection and waits for its outcome. The run lock is
   * held only to read the session, so an answer can take it while the question is held.
   * @throws {RunConflict} When the connection refuses or the supervisor cancels the question.
   */
  const ask = Effect.fnUntraced(function* (body: Extract<DaemonRequestBody, { _tag: "Ask" }>) {
    const run = yield* registry.lookup(body.name);
    const { session, connection } = yield* run.lock.withPermits(1)(
      Effect.gen(function* () {
        yield* registry.requireCurrent(run);
        return { session: run.record.threadId, connection: yield* connections.forRun(run) };
      }),
    );
    if (session === null) return yield* new RunConflict({ detail: TURN_NOT_ACTIVE });
    const text = yield* connection
      .ask(session, {
        question: body.question,
        kind: body.kind,
        callId: body.callId,
        raw: body,
      })
      .pipe(Effect.mapError(askFailure));
    return { _tag: "AskAnswer" as const, text };
  });
  const dispatch = Effect.fnUntraced(function* (
    body: DaemonRequestBody,
  ): Effect.fn.Return<
    DaemonResult,
    unknown,
    FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
  > {
    switch (body._tag) {
      case "Overview":
        return yield* overview(registry, overviewDaemon, body);
      case "Detail":
        return yield* detail(registry, body);
      case "Shutdown":
        return yield* registry.starts.withPermits(1)(
          Effect.gen(function* () {
            const active = [...registry.runs.values()]
              .filter((run) => activeStates.has(run.record.state) || run.queuedAnswers > 0)
              .map((run) => run.record.name);
            const starting = [...registry.reservations.values()];
            if (active.length > 0 || starting.length > 0)
              return yield* new RunConflict({
                detail: `Active runs: ${[...new Set([...active, ...starting])].join(", ")}. Wait for them to finish or interrupt their active turns, then retry foreman daemon stop.`,
              });
            stopping = true;
            return { _tag: "Ok" as const };
          }),
        );
      case "Start":
        return yield* turns.start(body, acceptingStarts);
      case "Followup": {
        const run = yield* registry.lookup(body.name);
        return yield* run.lock.withPermits(1)(
          Effect.gen(function* () {
            if (run.queuedAnswers > 0)
              return yield* new RunConflict({
                detail: `Answers are queued for run ${body.name}; wait for their delivery before a followup.`,
              });
            return yield* followupLocked(run, body);
          }),
        );
      }
      case "Answer":
        return yield* answer(body);
      case "Ask":
        return yield* ask(body);
      case "Wait":
        return yield* wait(registry, body);
      case "Archive":
        return yield* registry.archive(body.name, body.keepWorktree, body.mergedInto);
      case "Status": {
        const group = body.name === undefined ? yield* groupFor(body.cwd) : "";
        const skipped = body.name === undefined ? yield* registry.skipped(group) : [];
        const runs =
          body.name === undefined
            ? [...registry.runs.values()].filter((run) => run.record.group === group)
            : [yield* registry.lookup(body.name)];
        return {
          _tag: "Digests",
          ...(skipped.length > 0 ? { skipped } : {}),
          ...((orphans) => (orphans.length > 0 ? { orphans } : {}))(
            yield* orphanWorktrees(
              runs[0]?.record.group || body.cwd,
              [...registry.runs.values()].map((run) => run.record),
            ),
          ),
          digests: (yield* Effect.forEach(runs, (run) =>
            run.lock.withPermits(1)(
              Effect.gen(function* () {
                if (body.name === undefined && !registry.isCurrent(run)) return [];
                return [yield* registry.digest(run, true)];
              }),
            ),
          )).flat(),
        };
      }
      default: {
        if (!("name" in body)) return yield* Effect.die("Supervisor received an unhandled request");
        if (body._tag === "Interrupt" && (yield* turns.cancelStart(body.name)))
          return { _tag: "Ok" };
        const run = yield* registry.lookup(body.name);
        if (body._tag === "Events") {
          const change = yield* registry.change;
          const read = run.lock.withPermits(1)(
            Effect.gen(function* () {
              yield* registry.requireCurrent(run);
              const page = yield* Store.readEvents(run.dir, body.after, body.limit);
              return { ...page, state: run.record.state };
            }),
          );
          const page = yield* read;
          if (page.events.length > 0 || body.waitMs === undefined || !activeStates.has(page.state))
            return page;
          yield* change.pipe(
            Effect.timeoutOrElse({ duration: body.waitMs, orElse: () => Effect.void }),
          );
          return yield* read;
        }
        return yield* run.lock.withPermits(1)(
          Effect.gen(function* (): Effect.fn.Return<
            DaemonResult,
            unknown,
            FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
          > {
            yield* registry.requireCurrent(run);
            if (body._tag === "Result") {
              const handoff = yield* Store.readHandoff(run.dir, run.record.turns);
              return {
                _tag: "Result",
                digest: yield* registry.digest(run, true),
                ...handoff,
                latestTurnWithoutHandoff:
                  !activeStates.has(run.record.state) && handoff.latestTurnWithoutHandoff,
              };
            }
            if (body._tag === "Review") {
              if (["starting", "running", "waiting"].includes(run.record.state))
                return yield* new RunConflict({
                  detail: `${body.name} is ${run.record.state}; wait until the run is inactive before marking it reviewed.`,
                });
              yield* registry.save(run, {
                reviewedAt: DateTime.makeUnsafe(yield* Clock.currentTimeMillis),
              });
              return { _tag: "Ok" };
            }
            const accepted = yield* acceptedCursor(run);
            switch (body._tag) {
              case "Steer":
                yield* turns.steer(run, body.message);
                yield* questions.supersede(run);
                break;
              case "Interrupt":
                yield* turns.interrupt(
                  run,
                  yield* connections.forRun(run),
                  body.source ?? "orchestrator",
                );
                break;
              case "Defer": {
                const question = yield* questions.inspect(run, body.question);
                if (!question.open)
                  return yield* new RunConflict({
                    detail: `${body.question} in run ${body.name} is ${question.state}; only a pending question can be deferred. Run foreman status ${body.name} to see its questions.`,
                  });
                yield* questions.resolve(
                  run,
                  (yield* connections.forRun(run)).generation,
                  body.question,
                  deferral + (body.note === undefined ? "" : `\n\nOrchestrator note: ${body.note}`),
                  "deferred",
                  "orchestrator",
                  body.note,
                  body.source,
                );
                break;
              }
            }
            return { _tag: "Accepted", ...accepted };
          }),
        );
      }
    }
  });
  // Start carries no provider until runs are routed by model, so a new run is a Codex run.
  const requestProvider = (body: DaemonRequestBody): ProviderId => {
    if (body._tag === "Start") return body.provider ?? "codex";
    if (!("name" in body) || body.name === undefined) return "codex";
    const run = registry.runs.get(body.name);
    return run === undefined ? "codex" : providerOf(run.record);
  };
  return {
    handler: (body: DaemonRequestBody) =>
      Effect.gen(function* () {
        const work = dispatch(body).pipe(
          Effect.catchCause((cause) =>
            providers
              .describe(requestProvider(body))
              .pipe(
                Effect.flatMap((provider) =>
                  rejectRequest(body, cause, config.home, provider, path),
                ),
              ),
          ),
          Effect.provide(context),
        );
        if (
          body._tag === "Start" ||
          body._tag === "Followup" ||
          body._tag === "Answer" ||
          body._tag === "Defer"
        ) {
          const exit = yield* Fiber.join(yield* registry.fork(Effect.exit(work)));
          return Exit.isFailure(exit) ? yield* Effect.failCause(exit.cause) : exit.value;
        }
        return yield* work;
      }),
    busy: registry.busy,
    failed: registry.failed.pipe(Effect.mapError((error) => failure(Cause.fail(error)))),
  };
});

// daemon() calls busy only after it owns the socket lock. A losing launcher must not rebuild runs.
export const makeSupervisor = Effect.fn("supervisor.make")(function* () {
  const config = yield* AppConfig;
  const path = yield* Path.Path;
  const scope = yield* Effect.acquireRelease(Scope.make(), (scope) =>
    Scope.close(scope, Exit.void),
  );
  const context = yield* Effect.context<
    AppConfig | Host | FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
  >();
  const host = yield* Host;
  const providers = yield* makeProviders(config, host.version, host.executable);
  // Failures before the supervisor exists can't name a run's provider.
  const codex = yield* providers.describe("codex");
  const ready = yield* Deferred.make<Effect.Success<ReturnType<typeof buildSupervisor>>, unknown>();
  const initialize = yield* Effect.cached(
    buildSupervisor(providers).pipe(
      Scope.provide(scope),
      Effect.provide(context),
      Effect.tap((value) => Deferred.succeed(ready, value)),
      Effect.tapCause((cause) => Deferred.failCause(ready, cause)),
    ),
  );
  return {
    shutdown: Scope.close(scope, Exit.void),
    handler: (body: DaemonRequestBody) =>
      initialize.pipe(
        Effect.catchCause((cause) => rejectRequest(body, cause, config.home, codex, path)),
        Effect.flatMap((value) => value.handler(body)),
      ),
    busy: initialize.pipe(
      Effect.flatMap((value) => value.busy),
      Effect.orDie,
    ),
    failed: Deferred.await(ready).pipe(
      Effect.flatMap((value) => value.failed),
      Effect.mapError((error) => failure(Cause.fail(error))),
    ),
  };
});
