import { DateTime } from "effect";
import {
  activeStates,
  type Digest,
  providerOf,
  type QuestionLine,
  type RunEvent,
  type RunRecord,
} from "../../schemas/daemon";
import { pendingQuestions, unansweredQuestions } from "./store";
import type { WorktreeFields } from "./worktree";

const transientKinds = new Set([
  "serverOverloaded",
  "rateLimitExceeded",
  "policyCapacityUnavailable",
  "responseStreamDisconnected",
  "responseTooManyFailedAttempts",
  "httpConnectionFailed",
]);

function failureHint(info: unknown): "transient" | "usage-limit" | null {
  let kinds: string[] = [];
  if (typeof info === "string") kinds = [info];
  else if (info !== null && typeof info === "object") kinds = Object.keys(info);
  if (kinds.includes("usageLimitExceeded")) return "usage-limit";
  return kinds.some((kind) => transientKinds.has(kind)) ? "transient" : null;
}

export function buildDigest(
  run: RunRecord,
  events: readonly RunEvent[],
  questions: readonly QuestionLine[],
  runDir: string,
  now: number,
  worktree: WorktreeFields | null,
): Digest {
  const commands = events.map((entry) => entry.event).filter((event) => event._tag === "Command");
  const last = commands.at(-1);
  const endedAt =
    events.findLast(({ event }) => event._tag === "StateChanged")?.at ?? run.updatedAt;
  const elapsedUntil = activeStates.has(run.state) ? now : DateTime.toEpochMillis(endedAt);
  const handoffActive =
    run.restoreSandbox && run.turnKind === "handoff" && activeStates.has(run.state);
  const expectedSandbox = run.sandbox === "read-only" ? "readOnly" : "dangerFullAccess";
  // only Codex resumes carry a sandbox policy to compare; agy always reports "default"
  const resumeWarnings = events.flatMap(({ event }) =>
    event._tag === "Resumed" && providerOf(run) === "codex" && event.sandbox !== expectedSandbox
      ? [`resumed with sandbox ${event.sandbox}, run expects ${expectedSandbox}`]
      : [],
  );
  const warnings = run.warnings.filter(
    (warning) => warning !== "Thread resumed: questions may not reach Claude in this turn.",
  );
  const interruption =
    run.state === "interrupted"
      ? events.findLast(({ event }) => event._tag === "Interrupted")?.event
      : undefined;
  const unanswered = unansweredQuestions(questions).map(({ id, kind, question }) => ({
    id,
    kind,
    question,
  }));
  return {
    name: run.name,
    provider: providerOf(run),
    state: run.state,
    elapsedMs: Math.max(0, Math.trunc(elapsedUntil - DateTime.toEpochMillis(run.createdAt))),
    model: run.model,
    effort: run.effort,
    tier: run.tier,
    sandbox: handoffActive ? "read-only" : run.sandbox,
    runDir,
    worktree: run.worktree,
    ...(run.managedWorktree ? { managedWorktree: run.managedWorktree } : {}),
    turn: run.turns,
    turnKind: run.turnKind,
    questions: pendingQuestions(questions).map((question) => ({
      id: question.id,
      kind: question.kind,
      question: question.question,
      pendingMs: Math.max(0, Math.trunc(now - DateTime.toEpochMillis(question.at))),
    })),
    ...(unanswered.length ? { unansweredQuestions: unanswered } : {}),
    commands: {
      total: commands.length,
      failed: commands.filter(
        (command) =>
          command.status === "failed" || (command.exitCode !== null && command.exitCode !== 0),
      ).length,
      blockedByHooks: events.filter((entry) => entry.event._tag === "HookBlocked").length,
      last: last === undefined ? null : { command: last.command, exitCode: last.exitCode },
    },
    filesWritten: worktree?.filesWritten ?? null,
    outsideMayChange: worktree?.outsideMayChange ?? null,
    newInGitStatus: worktree?.newInGitStatus ?? null,
    tokens: run.tokens,
    failure:
      run.failure === null
        ? null
        : {
            message: run.failure.message,
            hint: failureHint(run.failure.codexErrorInfo),
          },
    ...(interruption?._tag === "Interrupted" ? { interruptedBy: interruption.by } : {}),
    warnings: [...new Set([...warnings, ...resumeWarnings])],
  };
}

function duration(ms: number): string {
  const seconds = Math.floor(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  return `${Math.floor(seconds / 60)}m${String(seconds % 60).padStart(2, "0")}s`;
}

export function tokenCount(count: number): string {
  if (count >= 1_000_000) return `${Number((count / 1_000_000).toFixed(1))}M`;
  if (count >= 1000) return `${Number((count / 1000).toFixed(1))}K`;
  return String(count);
}

function files(
  label: string,
  value: readonly string[] | null,
  absent = "(not computed)",
  gitStatus = false,
): string[] {
  if (value === null) return [`${label}:  ${absent}`];
  if (value.length === 0) return [`${label}:  (none)`];
  return [
    `${label}:`,
    ...value.slice(0, 50).map((entry) => {
      const text = gitStatus ? `${entry.slice(0, 2).trim().padEnd(2)} ${entry.slice(3)}` : entry;
      return `  ${text}`;
    }),
    ...(value.length > 50 ? [`  … ${value.length - 50} more`] : []),
  ];
}

function commandPreview(command: string): string {
  const first = command.split(/\r?\n/, 1)[0] ?? "";
  return first.length > 160 ? `${first.slice(0, 159)}…` : first;
}

export const interruptions: Record<NonNullable<Digest["interruptedBy"]>, string> = {
  budget: "turn budget expired; foreman result shows the hand-off",
  orchestrator: "by the orchestrator",
  "repo-hooks": "repo hooks did not run",
  monitor: "from foreman monitor",
};

export function renderStatus(digest: Digest): string {
  return [
    digest.name,
    digest.state,
    `turn ${digest.turn}${digest.turnKind === null ? "" : ` (${digest.turnKind})`}`,
    duration(digest.elapsedMs),
    ...(digest.interruptedBy === "budget" ? ["budget expired"] : []),
    ...(digest.interruptedBy === "monitor" ? [interruptions.monitor] : []),
    ...digest.questions.map(({ id }) => `${id} pending`),
    ...(digest.unansweredQuestions ?? []).map(({ id }) => `${id} deferred, unanswered`),
    ...(digest.warnings.some((warning) => warning.startsWith("worktree removed: "))
      ? ["worktree removed"]
      : []),
  ].join("  ");
}

/** Model, effort and tier as the text digest shows them; non-Codex runs name their provider and have no tier. */
function runSettings(digest: Digest): string {
  const provider = digest.provider ?? "codex";
  if (provider === "codex") return `${digest.model}, ${digest.effort}, ${digest.tier}`;
  return `${digest.model} on ${provider}, ${digest.effort}`;
}

export function renderDigest(digest: Digest): string {
  let mode = digest.sandbox === "danger-full-access" ? "write" : "read-only";
  if (
    digest.turnKind === "handoff" &&
    activeStates.has(digest.state) &&
    digest.sandbox === "read-only"
  )
    mode = "read-only (hand-off turn)";
  const scopeAbsent =
    digest.filesWritten === null && digest.newInGitStatus === null
      ? "(not computed)"
      : "(no May change entry)";
  const lines = [
    `run:       ${digest.name}  ${digest.state}  ${duration(digest.elapsedMs)}  (${runSettings(digest)}, ${mode})`,
    `dir:       ${digest.runDir}`,
    `worktree:  ${digest.worktree}`,
    ...(digest.managedWorktree
      ? [
          `branch:    ${digest.managedWorktree.branch} (foreman-created, base ${digest.managedWorktree.baseCommit})`,
        ]
      : []),
    `turn:      ${digest.turn}${digest.turnKind === null ? "" : ` (${digest.turnKind})`}`,
  ];
  if (digest.interruptedBy !== undefined)
    lines.push(`interrupted: ${interruptions[digest.interruptedBy]}`);
  if (digest.questions.length === 0 && !digest.unansweredQuestions?.length)
    lines.push("question:  (none)");
  for (const question of digest.questions)
    lines.push(
      `question:  ${question.id} (${question.kind}) pending ${duration(question.pendingMs)}: ${question.question}`,
    );
  for (const question of digest.unansweredQuestions ?? [])
    lines.push(
      `question:  ${question.id} deferred, unanswered (${question.kind}): ${question.question}`,
    );
  lines.push(
    `commands:  ${digest.commands.total} (${digest.commands.failed} failed, ${digest.commands.blockedByHooks} blocked by repo hooks)`,
  );
  lines.push(
    digest.commands.last === null
      ? "  last:    (none)"
      : `  last:    ${commandPreview(digest.commands.last.command)}  exit=${digest.commands.last.exitCode ?? "(none)"}`,
  );
  lines.push(
    ...files("files written", digest.filesWritten),
    ...files("outside May change", digest.outsideMayChange, scopeAbsent),
    ...files("new in git status since start", digest.newInGitStatus, "(not computed)", true),
  );
  if (digest.tokens === null) lines.push("tokens:    (none)");
  else {
    const { input, cachedInput, output } = digest.tokens;
    const cached = input === 0 ? 0 : Math.round((100 * cachedInput) / input);
    lines.push(`tokens:    ${tokenCount(input)} in (${cached}% cached), ${tokenCount(output)} out`);
  }
  if (digest.failure !== null) {
    lines.push(`failure:   ${digest.failure.message}`);
    if (digest.failure.hint === "transient")
      lines.push("transient: send a short followup like 'continue'");
    if (digest.failure.hint === "usage-limit")
      lines.push("usage-limit: the plan's usage limit was reached");
  }
  for (const warning of digest.warnings) lines.push(`warning:   ${warning}`);
  return lines.join("\n");
}
