import { describe, expect, it } from "vitest";
import type { ProviderEvent } from "../providers/contract";
import { isStaleMessage } from "./stale";

// Provider-neutral events.
// A turn completion reported with a decode diagnostic.
const diagnosedCompletion: readonly ProviderEvent[] = [
  { _tag: "DecodeIssue", turn: "turn-1", method: "session/update" },
  { _tag: "TurnCompleted", turn: "turn-1", status: "completed", failure: null, handoff: null },
];
const commandCompletion: readonly ProviderEvent[] = [
  {
    _tag: "ItemCompleted",
    turn: "turn-1",
    item: {
      kind: "command",
      id: "cmd",
      command: "true",
      status: "completed",
      exitCode: 0,
      outputTail: "",
    },
  },
];

describe("stale-turn filter", () => {
  it("keeps a turn completion with a decode diagnostic while no turn is active", () => {
    expect(isStaleMessage(diagnosedCompletion, null)).toBe(false);
  });

  it("drops a diagnosed completion of another turn once one is active", () => {
    expect(isStaleMessage(diagnosedCompletion, "turn-2")).toBe(true);
    expect(isStaleMessage(diagnosedCompletion, "turn-1")).toBe(false);
  });

  it("drops item events while no turn is active or for another turn", () => {
    expect(isStaleMessage(commandCompletion, null)).toBe(true);
    expect(isStaleMessage(commandCompletion, "turn-2")).toBe(true);
    expect(isStaleMessage(commandCompletion, "turn-1")).toBe(false);
  });
});
