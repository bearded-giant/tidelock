import { DateTime, Effect, FileSystem, Path } from "effect";
import { AppConfig } from "../config";
import { CurrentPlatform } from "../platform";
import type { DaemonResult, Handoff, OrphanWorktree, RunEventBody } from "../schemas/daemon";
import { Host } from "../services/host";
import { renderOverview } from "./monitor/status-all";
import { renderDigest, renderStatus } from "./runs/digest";

// Keep multiline event payloads on one line without losing their boundaries.
const oneLine = (text: string) => text.replace(/\r/g, "\\r").replace(/\n/g, "\\n");
// Guidance is printed in sh syntax on every OS: agents run it through a POSIX shell (Git Bash
// on Windows).
const shellQuote = (text: string) =>
  /^[a-zA-Z0-9_./:-]+$/.test(text) ? text : `'${text.replaceAll("'", "'\\''")}'`;

export const renderEventLines = (
  result: Extract<DaemonResult, { _tag: "Events" }>,
  verbose = false,
) => [
  ...(result.gap ? ["gap: true"] : []),
  ...result.events
    .filter(({ event }) => verbose || (event._tag !== "Other" && event._tag !== "TokenUsage"))
    .map(
      ({ seq, at, event }) =>
        `${seq} ${DateTime.formatIso(at)} ${event._tag} ${oneLine(eventSummary(event))}`,
    ),
];

export const foremanExecutable = Effect.fn("output.foremanExecutable")(function* () {
  const host = yield* Host;
  const config = yield* AppConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* CurrentPlatform;
  const executable =
    config.launcher === null
      ? host.executable.map((part) => path.resolve(part))
      : [config.launcher];
  const running = yield* fs.realPath(executable[0] ?? "").pipe(Effect.result);
  const candidate = yield* platform.findExecutable("foreman", config.inheritedEnvironment);
  const resolved =
    candidate === undefined ? undefined : yield* fs.realPath(candidate).pipe(Effect.option);
  const hit = resolved?._tag === "Some" ? resolved.value : undefined;
  const shim = hit === undefined ? undefined : platform.shimTarget(hit);
  const target = shim === undefined ? undefined : yield* fs.realPath(shim).pipe(Effect.option);
  const samePath = (left: string, right: string) =>
    platform.pathKey(left) === platform.pathKey(right);
  const onPath =
    executable.length === 1 &&
    running._tag === "Success" &&
    ((hit !== undefined && samePath(hit, running.success)) ||
      (target?._tag === "Some" && samePath(target.value, running.success)));
  const command = onPath ? "foreman" : executable.map(shellQuote).join(" ");
  return {
    onPath,
    command: samePath(config.home, config.defaultHome)
      ? command
      : `FOREMAN_HOME=${shellQuote(config.home)} ${command}`,
  };
});

function eventSummary(event: RunEventBody): string {
  switch (event._tag) {
    case "Resumed":
      return `sandbox=${event.sandbox} model=${event.model}`;
    case "TurnStarted":
      return `turn ${event.turn} (${event.kind})`;
    case "TurnCompleted":
      return `turn ${event.turn} ${event.status}${event.failure ? `: ${event.failure.message}` : ""}`;
    case "Command":
      return `${event.command}  ${event.status} exit=${event.exitCode ?? "(none)"}`;
    case "FileChange":
      return event.paths.join(", ");
    case "AgentMessage":
      return event.text;
    case "HookBlocked":
      return `${event.event}: ${event.feedback}`;
    case "QuestionAsked":
      return `${event.id} (${event.kind}): ${event.question}`;
    case "QuestionResolved":
      return `${event.id} ${event.resolution}`;
    case "Steered":
    case "Retrying":
      return event.message;
    case "Interrupted":
      return event.by;
    case "TokenUsage":
      return `${event.totals.input} in, ${event.totals.cachedInput} cached, ${event.totals.output} out, ${event.totals.reasoningOutput} reasoning`;
    case "McpStartupFailed":
      return `${event.server}${event.error === null ? "" : `: ${event.error}`}`;
    case "StateChanged":
      return `${event.from} -> ${event.to}`;
    case "Permission":
      return `${event.decision} ${event.kind}: ${event.title}`;
    case "Other":
      return event.method;
  }
}

function renderHandoff(handoff: typeof Handoff.Type | null): string {
  return handoff === null
    ? "No hand-off available."
    : `Hand-off (turn ${handoff.turn}):\n${handoff.text}`;
}

export const renderOrphan = (orphan: typeof OrphanWorktree.Type) =>
  `orphan: ${orphan.path}  ${orphan.branch}  ${orphan.holdsWork ? "holds work" : "clean"}`;

const renderSkipped = (entry: { path: string; reason: string; action: string }) =>
  `skipped: ${oneLine(entry.path)}  ${oneLine(entry.reason)} ${oneLine(entry.action)}`;

const worktreeLines = (started: { worktree?: string; branch?: string }) =>
  started.worktree ? [`worktree: ${started.worktree}`, `branch: ${started.branch}`] : [];

export function renderResult(
  result: DaemonResult,
  compact = false,
  executable = "foreman",
  eventsName?: string,
  verbose = false,
  overviewContext = { group: "", now: 0 },
): string {
  switch (result._tag) {
    case "Detail":
      return renderDigest(result.digest);
    case "Overview":
      return renderOverview(result, overviewContext.group, executable, overviewContext.now);
    case "Pong":
      return `running ${result.version} (pid ${result.pid})`;
    case "Started":
      return [
        result.name,
        result.runDir,
        ...worktreeLines(result),
        `next: ${executable} wait ${result.name}`,
      ].join("\n");
    case "Archived":
      return result.archivePath;
    case "Digests":
      return [
        ...(result.digests.length === 0
          ? ["no runs"]
          : result.digests.map(compact ? renderStatus : renderDigest)),
        ...(result.orphans ?? []).map(renderOrphan),
        ...(result.skipped ?? []).map(renderSkipped),
      ].join(compact ? "\n" : "\n\n");
    case "Events":
      return [
        ...renderEventLines(result, verbose),
        `next: ${executable} events ${eventsName} --after ${result.next}${verbose ? " --verbose" : ""}`,
      ].join("\n");
    case "Ok":
      return "ok";
    // Only the question bridge receives this, and it never prints it.
    case "AskAnswer":
      return result.text;
    case "Accepted":
      return `ok${result.delivery === "queued" ? " (answer queued for the next available turn)" : ""}\nnext: ${result.next}`;
    case "Result":
      return [
        renderDigest(result.digest),
        renderHandoff(result.handoff),
        ...(result.latestTurnWithoutHandoff
          ? [`Latest turn (${result.digest.turn}) ended without a hand-off.`]
          : []),
      ].join("\n\n");
    case "Waited": {
      const outcome =
        result.outcome === "events"
          ? result.runs.map(
              ({ kind, name, summary }) => `${kind.padEnd(12)}${name} ${oneLine(summary)}`,
            )
          : [result.outcome];
      return [
        ...(result.started
          ? [result.started.name, result.started.runDir, ...worktreeLines(result.started)]
          : []),
        ...outcome,
        ...result.runs.flatMap(({ kind, digest, handoff }) => [
          "",
          renderDigest(digest),
          ...(["done", "failed", "interrupted"].includes(kind) ? ["", renderHandoff(handoff)] : []),
        ]),
        ...(result.skipped ?? []).map(renderSkipped),
        // Agents tail long wait output and task previews show its end, so repeat the outcome there.
        ...(result.runs.length === 0 ? [] : ["", ...outcome]),
        `cursor: ${result.cursor}`,
        `next: ${result.next}`,
        ...(result.alternative ? [`or: ${result.alternative}`] : []),
      ].join("\n");
    }
  }
}
