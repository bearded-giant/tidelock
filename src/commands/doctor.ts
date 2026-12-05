import { Effect } from "effect";
import { Command } from "effect/cli";
import { renderOrphan } from "../core/command-output";
import { doctor } from "../core/doctor";
import type { DoctorResult } from "../schemas/doctor";
import { Invocation } from "../services/invocation";
import { Output } from "../services/output";

function daemonSummary(daemon: typeof DoctorResult.Type.daemon): string {
  switch (daemon.state) {
    case "running":
      return `Daemon: running ${daemon.version} (pid ${daemon.pid})`;
    case "unavailable":
      return `Daemon: unavailable (${daemon.detail})`;
    case "not running":
      return "Daemon: not running (normal before first use: the first run command, such as `tidelock status`, starts it)";
  }
}

function agySummary(agy: typeof DoctorResult.Type.agy): string[] {
  if (!agy.installed) return ["agy: not installed", ...agy.findings.map((line) => `  ${line}`)];
  return [
    `agy: ${agy.version ?? agy.agentVersion ?? "version unavailable"} (${agy.bin})`,
    `  Signed in: ${agy.signedIn ?? "unavailable"}`,
    `  Protocol matches: ${agy.protocolMatches ?? "unavailable"}`,
    `  Repo hooks: ${agy.hookTrust}`,
    `  Models: ${agy.catalogSize ?? "unavailable"}`,
    ...agy.findings.map((line) => `  ${line}`),
  ];
}

export const doctorCommand = Command.make(
  "doctor",
  {},
  Effect.fn(function* () {
    yield* Effect.flatMap(Invocation, (invocation) => invocation.named("doctor"));
    const output = yield* Output;
    const result = yield* doctor();
    yield* output.result(
      result,
      [
        `${result.name} ${result.version} (${result.platform}, compiled: ${result.compiled})`,
        `tidelock on PATH is this binary: ${result.tidelockOnPath}`,
        `Config: ${result.configError ?? "ok"}`,
        `Config file: ${result.configFile}`,
        `Home: ${result.home}`,
        `Home permissions: ${result.homePermissions.state === "missing" ? "not created yet" : result.homePermissions.state}${result.homePermissions.detail === null ? "" : ` (${result.homePermissions.detail})`}`,
        ...("orphans" in result ? (result.orphans ?? []).map(renderOrphan) : []),
        ...("orphanError" in result ? [`Orphans: ${result.orphanError}`] : []),
        ...agySummary(result.agy),
        daemonSummary(result.daemon),
        ...(result.daemon.state === "running"
          ? [
              `Daemon build: ${result.daemon.build ?? "unknown"}`,
              `Daemon build matches this CLI: ${result.daemon.buildMatches ?? "unknown"}`,
            ]
          : []),
      ].join("\n"),
    );
  }),
).pipe(
  Command.withDescription(
    "Inspect config, executable identity, agy install, sign-in, ACP protocol, repo hook trust and model count (a missing agy is reported as `agy: not installed`, not a failure), home permissions, orphan worktrees and daemon build. Works in any directory and run state, without starting an agy session or a turn, or starting or replacing a daemon. Read every probe even on exit 0; unavailable probes and invalid configuration are reported in the result. Never changes hooks, trust or sign-in. Exits 0 with the probe report, 2 for usage, 6 when output is refused, 130 when interrupted, 1 on an internal error.",
  ),
  Command.withShortDescription("Inspect config, agy, repo hook trust and daemon state."),
  Command.withExamples([
    {
      command: "tidelock doctor",
      description: "Check setup and hook trust from the main checkout",
    },
    {
      command: "tidelock doctor --json",
      description: "Inspect probes and daemon build as one JSON result",
    },
  ]),
);
