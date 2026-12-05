import { Schema } from "effect";

// The script a fake `agy acp` plays in tests. Tests point AGY_BIN at the fake and pass the
// scenario file in FAKE_ACP_SCENARIO. The fake speaks JSON-RPC over JSON lines on stdio like
// the real agent and appends every line it receives to FAKE_ACP_LOG (when set). It exits when
// foreman closes its stdin, unless a `gate` step is open; then it exits once the gate opens.
//
// Steps match the fake app server's steps (notify, request, awaitResponse, awaitRequest, sleepMs,
// stderr, writeFile, gate, exit). `awaitRequest` also matches notifications such as
// `session/cancel`, and only those of the rule's own session (any message that names no
// session matches).
//
// For each request foreman sends, the fake picks the first unused rule whose `method` matches
// and whose `when` is a subset of the params. Unlike Codex, an ACP prompt's reply ends the
// turn, so a rule with `respondAfterSteps` plays its steps first and replies afterwards.
// A `session/prompt` that arrives while an earlier prompt of the same session is still playing
// its `respondAfterSteps` rule merges into that turn, as agy does with a prompt sent mid-turn:
// the fake replies to the earlier prompt at once (before the new prompt's rule starts) with its
// rule's result and stopReason `end_turn`, the earlier rule's remaining steps still play, and
// its own reply is skipped. A rule that waits on `awaitRequest: session/prompt` holds the turn
// open until foreman steers.
//
// Requests with no rule get a default: `initialize` replies with FAKE_ACP_PROTOCOL as the
// protocol version (default 1) and FAKE_ACP_VERSION as agy's version (default 1.5.25),
// `session/new` and `session/load|resume` reply with a session id, `session/set_config_option`
// and `session/set_mode` reply `{}`, and anything else gets JSON-RPC error -32601. An
// `initialize` rule's result is merged over the default reply. A `session/new` rule whose
// result has a `sessionId` makes that the new session's id; otherwise it is a random UUID.
//
// Each request belongs to a session: session/new's new session, the session a load or resume
// names, or the `sessionId` in its params (otherwise the most recent session/new|load|resume).
// Placeholders, `awaitRequest` and MCP calls in its rule use that session. Step labels
// (request/awaitResponse, mcpCall/awaitMcpResult/killMcp) belong to one invocation of a rule,
// so a repeating rule or two sessions playing the same rule never see each other's labels.
//
// MCP steps drive the stdio MCP server foreman passed in `mcpServers`, as agy does for
// ask_orchestrator:
//   mcpCall: {tool, arguments, label}   launches the first stdio server of the rule's session
//                  with its command, args and env (on top of the fake's own environment),
//                  sends `initialize` and `notifications/initialized`, then
//                  `tools/call {name: tool, arguments}`. It does not wait: the call runs while
//                  the following steps play. Each call gets its own server child.
//   awaitMcpResult: {label, timeoutMs?}   waits until that call ends, or the timeout passes.
//   killMcp: label   kills that call's server child with SIGKILL, mid-call.
// Every call's outcome is appended to FAKE_ACP_MCP_LOG (when set) as one line:
// `{label, session, response}` with the JSON-RPC response to tools/call (or to initialize when
// that failed), or `{label, session, exited: {code, signal}}` when the server exited first. The
// fake closes a server's stdin once its call ended, and kills every server child when it exits
// itself.
//
// Placeholders in params and results, replaced before sending:
//   {{session}}   the id of the request's session
//   {{seq}}       a counter that increases on every use
//   {{cwd}}       the cwd of the request's session (from its session/new, load or resume)

const Json = Schema.Unknown;

// The fake app server's steps, repeated here because Node's type stripping can't follow an
// extensionless import into the other fixture.
export const Step = Schema.Union([
  Schema.Struct({ notify: Schema.String, params: Json }),
  Schema.Struct({ request: Schema.String, params: Json, label: Schema.String }),
  Schema.Struct({ awaitResponse: Schema.String, timeoutMs: Schema.optionalKey(Schema.Int) }),
  Schema.Struct({ awaitRequest: Schema.String, timeoutMs: Schema.optionalKey(Schema.Int) }),
  Schema.Struct({ sleepMs: Schema.Int }),
  Schema.Struct({ stderr: Schema.String }),
  Schema.Struct({ writeFile: Schema.String, text: Schema.String }),
  Schema.Struct({ gate: Schema.Struct({ ready: Schema.String, release: Schema.String }) }),
  Schema.Struct({ exit: Schema.Int }),
  Schema.Struct({
    mcpCall: Schema.Struct({ tool: Schema.String, arguments: Json, label: Schema.String }),
  }),
  Schema.Struct({
    awaitMcpResult: Schema.Struct({
      label: Schema.String,
      timeoutMs: Schema.optionalKey(Schema.Int),
    }),
  }),
  Schema.Struct({ killMcp: Schema.String }),
]);
export type Step = typeof Step.Type;

export const AcpRule = Schema.Struct({
  method: Schema.String,
  when: Schema.optionalKey(Schema.Record(Schema.String, Json)),
  repeat: Schema.optionalKey(Schema.Boolean),
  delayMs: Schema.optionalKey(Schema.Int),
  respondAfterSteps: Schema.optionalKey(Schema.Boolean),
  respond: Schema.Union([
    Schema.Struct({ result: Json }),
    Schema.Struct({ error: Schema.Struct({ code: Schema.Int, message: Schema.String }) }),
    Schema.Literal("none"),
  ]),
  steps: Schema.optionalKey(Schema.Array(Step)),
});
export type AcpRule = typeof AcpRule.Type;

export const AcpScenario = Schema.Struct({
  rules: Schema.Array(AcpRule),
});
export type AcpScenario = typeof AcpScenario.Type;
