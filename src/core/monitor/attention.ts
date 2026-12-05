import { DateTime } from "effect";
import {
  activeStates,
  type QuestionId,
  type QuestionLine,
  type RunState,
} from "../../schemas/daemon";
import { age, duration, oneLine } from "./format";
import { grouped } from "./list-groups";
import type { State } from "./model-types";

export const QUIET_AFTER_MS = 5 * 60_000;

type OpenItem = { kind: string; command: string | null; startedAt: number } | null;
type TextAt = { text: string; at: number };

export const quiet = (
  state: RunState,
  openItem: OpenItem,
  lastActivityAt: number | null,
  now: number,
) =>
  state === "running" &&
  openItem?.kind !== "command" &&
  lastActivityAt !== null &&
  now - lastActivityAt >= QUIET_AFTER_MS;

export const defersAt = (askedAt: number, timeoutMs: number, deferred: boolean) =>
  deferred ? null : askedAt + timeoutMs;

export function activity(input: {
  state: RunState;
  openItem: OpenItem;
  commentary: TextAt | null;
  handoff: TextAt | null;
  failure: TextAt | null;
}) {
  if (activeStates.has(input.state)) {
    if (input.openItem?.kind === "command")
      return {
        kind: "command" as const,
        text: shellCommand(input.openItem.command ?? ""),
        at: input.openItem.startedAt,
      };
    return input.commentary === null ? null : { kind: "message" as const, ...input.commentary };
  }
  if ((input.state === "failed" || input.state === "lost") && input.failure !== null)
    return { kind: "failure" as const, ...input.failure };
  return input.handoff === null ? null : { kind: "outcome" as const, ...input.handoff };
}

export interface QuestionCacheEntry {
  readonly asked: Extract<QuestionLine, { _tag: "Asked" }>;
  readonly deferred: boolean;
}

export function updateQuestion(cache: Map<QuestionId, QuestionCacheEntry>, line: QuestionLine) {
  if (line._tag === "Asked") cache.set(line.id, { asked: line, deferred: false });
  else if (line._tag === "Resolved") cache.delete(line.id);
  else {
    const previous = cache.get(line.id);
    if (previous) cache.set(line.id, { ...previous, deferred: true });
  }
}

const HEADING = /^(?:#{1,6}\s+|\d+\.\s+)(.*)$/;
const LABEL = /^[A-Za-z][A-Za-z -]{0,30}:\s+(.+)$/;

/** The first line of prose, skipping blank lines and headings such as `1. Summary` or `**Summary**`. */
export function firstProseLine(text: string): string {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim().replace(/^(\*\*|__)(.*)\1$/, "$2"))
    .filter((line) => line !== "");
  for (const line of lines) {
    const heading = HEADING.exec(line);
    const body = heading?.[1] ?? line;
    const labelled = LABEL.exec(body);
    if (labelled?.[1] && (heading || body.startsWith("Summary:"))) return labelled[1];
    if (heading && body.split(/\s+/).length <= 3 && !/[.!?]$/.test(body)) continue;
    return line;
  }
  return lines[0] ?? "";
}

export function handoffLine(text: string, at: number): TextAt {
  return { text: firstProseLine(text), at };
}

const SHELL_WRAPPER = /^\/bin\/(?:ba|z)?sh -l?c (["'])([\s\S]*)\1$/;
/** Codex runs commands as `/bin/zsh -lc '<command>'`; show the command itself. */
export function shellCommand(command: string): string {
  return SHELL_WRAPPER.exec(command.trim())?.[2] ?? command;
}

export const questionTime = (entry: QuestionCacheEntry, timeoutMs: number) =>
  defersAt(DateTime.toEpochMillis(entry.asked.at), timeoutMs, entry.deferred);

/** Builds question notices in the unfiltered run order. */
export function listNotes(state: State) {
  return grouped(state).flatMap(({ runs: entries }) =>
    entries.flatMap((run) =>
      run.questions.map((q) => ({
        id: `${run.name}:${q.id}`,
        title: `■ waiting  ${run.name} ${q.id} · ${age(q.askedAt, state.now)}${q.defersAt === null ? "" : ` · defers in ${duration(DateTime.toEpochMillis(q.defersAt) - state.now)}`}`,
        text: oneLine(q.text),
        command:
          run.group === state.group
            ? `foreman answer ${run.name} ${q.id} --file <path>`
            : "other repo: its own session supervises it",
      })),
    ),
  );
}
