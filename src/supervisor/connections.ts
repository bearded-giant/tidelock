/**
 * The lazily started provider connection, and what happens when it goes away.
 *
 * A connection starts on first use and gets a new generation each time; runs and held
 * questions are tied to the generation they used. When a connection ends unexpectedly, every
 * active run on it becomes lost. A deliberate close (retirement or daemon shutdown) loses
 * nothing more. Each child's stderr is redacted into a log under the home.
 *
 * This is the composition root for the provider: the only supervisor module that imports the
 * provider's own modules.
 */
import {
  Cause,
  Deferred,
  Effect,
  Exit,
  type FileSystem,
  Path,
  Scope,
  Semaphore,
  Stream,
} from "effect";
import type { ChildProcessSpawner } from "effect/process";
import type { AppConfig } from "../config";
import { causeFields } from "../logging";
import { makeAgyProvider } from "../providers/agy/provider";
import {
  type Inbound,
  isProviderUnavailable,
  type Provider,
  type ProviderConnection,
  type QuestionCall,
} from "../providers/contract";
import { providerWording } from "../providers/wording";
import type { Registry } from "./registry";
import { makeStderrLog } from "./stderr-log";

/** A started provider connection and the scope that owns its child process. */
export interface LiveConnection extends ProviderConnection {
  readonly scope: Scope.Closeable;
}

type Services = FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner;

/** Applies one routed notification; a failure ends the connection's supervision. */
export type InboundHandler = (
  connection: LiveConnection,
  inbound: Inbound,
) => Effect.Effect<void, unknown, Services>;
/** Takes one held question call; a failure ends the connection's supervision. */
export type QuestionHandler = (
  connection: LiveConnection,
  call: QuestionCall,
) => Effect.Effect<void, unknown, FileSystem.FileSystem | Path.Path>;

/** Builds the daemon's provider. Building starts no child. */
export const makeProvider = (
  config: AppConfig["Service"],
  version: string,
  executable: readonly string[],
) =>
  makeAgyProvider({
    agyBin: config.agyBin,
    home: config.home,
    inheritedEnvironment: config.inheritedEnvironment,
    version,
    executable,
  });

const STDERR_LOG = "logs/agy-stderr.log";
const retiredReason = `${providerWording.server} retired after unconfirmed execution`;

function lossReason(cause: Cause.Cause<unknown>): string {
  const error = cause.reasons.find(Cause.isFailReason)?.error;
  if (isProviderUnavailable(error)) return error.detail ?? `${providerWording.server} unavailable`;
  return `${providerWording.server} supervision failed`;
}

/** The lifecycle of the provider's connection: start, loss, retirement and diagnostics. */
const makeSlot = Effect.fnUntraced(function* (
  config: AppConfig["Service"],
  provider: Provider,
  registry: Registry,
  inbound: InboundHandler,
  question: QuestionHandler,
) {
  const owner = yield* Effect.scope;
  const context = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
  const lock = yield* Semaphore.make(1);
  const path = yield* Path.Path;
  const stderrLog = yield* makeStderrLog(
    path.join(config.home, STDERR_LOG),
    provider.displayName,
    registry,
  );
  let current: LiveConnection | undefined;
  const cleanup = new WeakMap<LiveConnection, Effect.Effect<void>>();
  const closedDeliberately = new WeakSet<LiveConnection>();

  const close = Effect.fnUntraced(function* (live: LiveConnection) {
    yield* Scope.close(live.scope, Exit.void);
    const completed = cleanup.get(live);
    if (completed) yield* completed;
  });

  const loseRuns = Effect.fnUntraced(function* (live: LiveConnection, cause: Cause.Cause<unknown>) {
    const affected = [...registry.runs.values()].filter(
      (run) => run.serverGeneration === live.generation,
    );
    const reason = lossReason(cause);
    yield* Effect.logError("supervisor.appServer.ended").pipe(
      Effect.annotateLogs({
        names: affected.map((run) => run.record.name).join(", "),
        ...causeFields(cause),
        lossReason: reason,
      }),
    );
    yield* close(live);
    for (const run of affected)
      yield* registry.enqueue(
        run,
        Effect.gen(function* () {
          if (run.serverGeneration === live.generation && registry.isCurrent(run))
            yield* registry.lost(run, reason);
        }),
      );
  });

  const ended = Effect.fnUntraced(function* (live: LiveConnection, cause: Cause.Cause<unknown>) {
    if (current !== live) return;
    current = undefined;
    if (Cause.hasInterruptsOnly(cause) || closedDeliberately.has(live)) return;
    yield* loseRuns(live, cause);
  });

  const superviseStreams = Effect.fnUntraced(function* (live: LiveConnection) {
    yield* live.inbound.pipe(
      Stream.runForEach((message) => inbound(live, message)),
      Effect.matchCauseEffect({
        onFailure: (cause) => ended(live, cause),
        onSuccess: () => live.termination.pipe(Effect.flatMap((cause) => ended(live, cause))),
      }),
      registry.fork,
    );
    yield* live.questions.pipe(
      Stream.runForEach((call) => question(live, call)),
      Effect.catchCause((cause) => ended(live, cause)),
      registry.fork,
    );
  });

  const start = Effect.gen(function* () {
    yield* stderrLog.reset;
    const scope = yield* Scope.fork(owner);
    const completed = yield* Deferred.make<void>();
    // Registered before the process resources, so this runs after their finalizers.
    yield* Scope.addFinalizer(scope, Deferred.succeed(completed, undefined));
    let generation: symbol | undefined;
    const connection = yield* provider.connect(stderrLog.sink(() => generation)).pipe(
      Scope.provide(scope),
      // A failed start closes the child it may have launched.
      Effect.tapCause((cause) => Scope.close(scope, Exit.failCause(cause))),
    );
    generation = connection.generation;
    const live: LiveConnection = { ...connection, scope };
    // Registered last, so it runs first: the streams then see a deliberate close.
    yield* Scope.addFinalizer(
      scope,
      Effect.sync(() => closedDeliberately.add(live)),
    );
    cleanup.set(live, Deferred.await(completed));
    current = live;
    yield* superviseStreams(live);
    return live;
  });

  return {
    get: lock.withPermits(1)(Effect.suspend(() => (current ? Effect.succeed(current) : start))),
    retire: (live: LiveConnection) =>
      ended(live, Cause.fail(provider.unavailable(retiredReason))).pipe(
        Effect.andThen(close(live)),
        Effect.provide(context),
      ),
    warnings: stderrLog.warnings,
  };
});

/**
 * Builds the provider's connection slot; `get` starts the connection on first use and returns
 * the live one after that. Builds the provider when the caller hasn't.
 */
export const makeConnections = Effect.fn("supervisor.connections")(function* (
  config: AppConfig["Service"],
  version: string,
  registry: Registry,
  inbound: InboundHandler,
  question: QuestionHandler,
  built?: Provider,
) {
  const provider = built ?? (yield* makeProvider(config, version, []));
  const slot = yield* makeSlot(config, provider, registry, inbound, question);
  return {
    get: slot.get,
    retire: slot.retire,
    /** The provider's names, wording and checks, without starting it. */
    provider,
    warnings: slot.warnings,
  };
});

/** The supervisor's provider connections. */
export type Connections = Effect.Success<ReturnType<typeof makeConnections>>;
