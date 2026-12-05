/**
 * The in-memory live state a provider event updates on a run: the open item and the latest
 * commentary.
 *
 * Plain mutations of `Run`; each returns whether the change is visible, so the caller can
 * wake waiters.
 */
import type { ProviderEvent } from "../providers/contract";
import type { Run } from "./registry";

type EventOf<Tag extends ProviderEvent["_tag"]> = Extract<ProviderEvent, { _tag: Tag }>;

/** Records the item as the run's open item. */
export function openItem(run: Run, event: EventOf<"ItemStarted">, now: number): boolean {
  run.openItem = { id: event.id, kind: event.kind, command: event.command, startedAt: now };
  return true;
}

/** Clears the open item when the completed item is the one that was open. */
export function closeItem(run: Run, event: EventOf<"ItemCompleted">): boolean {
  if (run.openItem?.id !== event.item.id) return false;
  run.openItem = null;
  return true;
}

/** Keeps the latest agent message that isn't the final answer as the run's commentary. */
export function noteCommentary(run: Run, event: EventOf<"AgentMessage">, now: number): boolean {
  if (event.phase === "final_answer") return false;
  run.lastCommentary = { text: event.text, at: now };
  return true;
}

/** Ends the turn's live state: nothing is open. */
export function endTurn(run: Run): void {
  run.openItem = null;
}
