import { Schema } from "effect";

/** Which coding agent drives a run: agy is the only one, and a record without the field is agy's. */
export const ProviderId = Schema.Literal("agy");
export type ProviderId = typeof ProviderId.Type;

/** The effort a start uses when it names none and its model offers it. */
export const DEFAULT_EFFORT = "high";

/** Access a run grants its agent: read-only, or write with no approval prompts. */
export const Access = Schema.Literals(["read-only", "write"]);
export type Access = typeof Access.Type;
