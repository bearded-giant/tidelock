# foreman

Instructions for coding agents working in this repository. Keep this file under 200 lines: it is loaded at the start of every session. Put area-specific detail in a doc and link it from Deeper context.

## Overview

foreman 0.6.0 lets Claude Code delegate coding tasks to Codex or agy (Google's Antigravity CLI, serving Gemini models) in git worktrees and supervise them through a local daemon. The model a start names picks the provider. foreman drives `codex app-server` with the Codex CLI's ChatGPT login and `agy acp` (the Agent Client Protocol) with agy's own sign-in, both over JSON-RPC. The TypeScript CLI uses Effect 4 and compiles to one binary with Bun. The command is `foreman`; npm installs use `@steamfield/foreman`.

The daemon owns turns, question deferral and late answers, budgets and repo hook enforcement. Mutation continuations wait on the named run; explicit `wait --all` supervises a repo group. `foreman monitor` is the human's live view and can act after confirmation; agents use `status --all`, `wait` and `events`. Agents learn the installed version through `foreman guide` and command `--help`; `foreman skill install` installs the thin entry point. Read [repo setup](README.md#one-time-repo-setup) before delegating into another repo and [architecture](docs/architecture.md) before changing supervision or storage.

## Commands

Run these from the repo root. They are the only supported way to build, test, and run the project; if a command here is wrong, fix it here in the same change.

| Command | What it does |
| --- | --- |
| `bun install` | Install dependencies; `prepare` then installs the lefthook git hooks (outside CI) |
| `bun run dev <args>` | Run the CLI from source; logs to `logs/cli.jsonl` and `logs/cli.log`, data under `.dev/home` |
| `bun run test` | The Vitest unit suite on Node (`src/**/*.test.ts`, `tests/`) |
| `bun run test:unit tests/cli.test.ts` | One test file (any path or name filter works) |
| `bun run coverage` | The unit suite with V8 coverage into `coverage/` |
| `bun run e2e` | Build, then run `e2e/` against the compiled binary with Bun's runner |
| `bun run smoke` | Development only: real Codex suite; build first, then set `FOREMAN_SMOKE=1` (uses your login and plan) |
| `bun run lint` | Biome checks, including the `biome-plugins/` Grit rules |
| `bun run format` | Biome formatting and safe fixes |
| `bun run typecheck` | `tsc --noEmit` |
| `bun run build` | Compile `dist/foreman` for this host |
| `bun scripts/generate-skill.ts` | Regenerate the checked-in skill from `src/guide/skill.ts` |
| `bun run build:npm` | Build the main and five platform npm packages under `dist/npm/` |
| `bun run build --npm-host` | Build the main and host platform npm packages for packaging tests |
| `bun run check` | lint, typecheck, test and e2e: the gate before a commit |
| `bun run release <x.y.z>` | Prepare a release: bump every version reference and the lockfile (see Releasing) |
| `bun run clean` | Remove `dist/`, `coverage/`, `logs/`, `.dev/` |
| `stacks verify` | The scaffold's definition of done (every check above plus doc and hook checks) |

## Architecture map

```
src/
  bin.ts         entry: supplies Bun platform services, Host and the process writers
  main.ts        the invocation boundary: runs the CLI, maps errors to exit codes, renders output once
  cli.ts         the Effect CLI command tree
  commands/      thin command handlers that call core/
  providers/     the provider contract, JSON-RPC transport, model routing and its errors
    codex/       Codex app-server adapter: connection, event decoding, questions, catalog, hooks
    agy/         agy ACP adapter: connection, events, permission policy, catalog, hooks
  core/          platform-free command programs and doctor
    preflight/   worktree validation and SSH probe
    runs/        persistence, normalization, worktree changes and digests
  daemon/        socket client/server, ownership lock, startup and build replacement
  supervisor/    provider connections, per-run queues, deferral/answers, budgets, hooks and waits
  guide/         guide topics, provider-aware contract templates and the skill text
  schemas/       Schema definitions for every boundary shape (args, config, machine output)
  services/      Context.Service classes: Host, Invocation, Output
  config.ts      file + environment config (only place that reads env)
  logging.ts     structured JSON logging, redaction, file sink
  errors.ts      tagged errors and the exit-code table
  runtime.ts     composes AppLayer
tests/           Vitest on Node: CLI through the real parser, config/logging, hook tests
e2e/             Bun tests against the compiled binary
scripts/         build, dev and prepare scripts
docs/            current architecture, historical RFC, area guidance, acceptance and harness notes
biome-plugins/   Grit lint rules for the platform and schema boundaries
site/           the landing page: a separate Astro project with its own AGENTS.md and toolchain
```

argv flows `bin.ts` -> `main.ts` -> `cli.ts` -> `commands/*` -> `core/*` -> daemon client. The daemon dispatches to the supervisor, which owns the provider connections and persisted runs. Results go through Output to stdout; diagnostics use stderr and the log file.

## Agent harness

Claude Code hooks live in `.claude/hooks/` and are wired in `.claude/settings.json`; [`.claude/README.md`](.claude/README.md) lists each one and [`docs/harness.md`](docs/harness.md) explains the layers. Codex runs the same shell guards through `.codex/hooks.json` (`block-destructive.sh` for Bash, `.codex/hooks/check-patch.sh` for `apply_patch`), refusing the call if a guard is missing; `.codex/hooks/inject-rules.ts` hands Codex the `.claude/rules/` files covering each patch's paths. agy runs them through `.agents/hooks.json`: `.agents/hooks/guard-adapter.sh` turns agy's PreToolUse input into the guards' payload, sending `run_command` to `block-destructive.sh` and `write_file`/`edit_file` to `detect-secrets.sh`, and denies whenever a guard is missing or fails. foreman refuses agy runs in a repo with `.codex/hooks.json` but no `.agents/hooks.json`, so keep both. Skills live in `.claude/skills/`; `.agents/skills` is a symlink to it, so Codex and agy see the same tree. Agents `architect` and `reviewer` are in `.claude/agents/`; commands `/check`, `/test`, `/feature` in `.claude/commands/`.

Codex has no path-scoped rules of its own. The `apply_patch` hook sends each matching rule once per session (again after a compaction), alongside the first edit to a covered file: check that edit against the rule when it arrives, or read the rule before editing.

| Rule | Covers |
| --- | --- |
| `.claude/rules/effect.md` | `**/*.ts`, `**/*.tsx` |
| `.claude/rules/src/cli.md` | `src/bin.ts`, `src/main.ts`, `src/cli.ts`, `src/commands/**`, `src/services/output.ts`, `src/errors.ts` |
| `.claude/rules/src/effect-services.md` | `src/services/**`, `src/core/**`, `src/runtime.ts`, `src/config.ts`, `src/errors.ts`, `src/logging.ts` |
| `.claude/rules/src/typescript.md` | `**/*.ts` under `src/`, `tests/`, `scripts/`, `e2e/`, `.claude/hooks/`, `.codex/hooks/` |
| `.claude/rules/src/testing.md` | `tests/**`, `e2e/**`, `vitest.config.ts`, `bunfig.toml` |
| `.claude/rules/src/verification.md` | `src/**`, `tests/**`, `e2e/**`, `scripts/**` |

## Conventions

- Commands follow `src/commands/doctor.ts`: a thin handler calling a program in `core/`, schemas in `schemas/`, results through Output. Register new commands in `cli.ts`.
- Services are namespaced `Context.Service` classes with static layers. Only `bin.ts` supplies Bun services; tests supply Node services. Core code stays platform-free (enforced by `guard-boundaries.ts` and `biome-plugins/boundaries.grit`).
- Only `config.ts` reads the environment. Project variables use the `FOREMAN_` prefix. A new setting gets schema validation, a precedence test, and entries in `.env.example` and README.
- stdout carries results only; `--json` prints one JSON value. Failures leave stdout empty and render once on stderr.
- Schema comes from `effect`; never add `@effect/schema` or zod.
- Prefer the project's existing patterns and dependencies over new ones. Add a dependency only when nothing in the project already covers the need.
- Keep changes scoped to the task. Mention unrelated problems you notice instead of fixing them in the same change.

## Effect

Look up names in [`docs/guidance/effect/api.md`](docs/guidance/effect/api.md), verified against the installed `effect` and rewritten on every Effect upgrade. `tests/effect-testkit.test.ts` is the pattern for Effect tests. Upgrade `effect` and all `@effect/*` packages together, with Vitest inside `@effect/vitest`'s peer range.

## Schemas

Boundary schemas live in `src/schemas/`, one dependency-free file per domain importing only `effect`. Decode incoming data and encode outgoing data through them; use branded ids and tagged errors, and derive JSON Schema from them rather than writing it by hand. `tests/schema-conventions.test.ts` is the pattern. Detail: [`docs/guidance/effect-schema/index.md`](docs/guidance/effect-schema/index.md).

## Guardrails

- Destructive commands, credential-shaped writes and real `.env` writes are guarded by native hooks when this project targets Claude Code, Codex, OpenCode or Cursor. A block means ask the user; never rephrase a command or use another tool to bypass it.
- Store credentials in environment variables or a secrets manager. Write variable names and placeholders in `.env.example`; ask the user to set real values.
- Load the selected agent's applicable project skills or rules before changing their area.
- Treat lint diagnostics as work to resolve. Run the project check command before finishing; instructions and hooks do not replace tests.

## Testing

Unit tests (`src/*.test.ts`) cover pure contracts. `tests/cli.test.ts` drives the real parser and invocation boundary with temporary files and real Node services through `tests/helpers/cli.ts`. `tests/config-logging.test.ts` implements the matrix in `docs/acceptance/typescript-cli.md`. `e2e/binary.test.ts` runs the compiled binary with a clean environment. Vitest always runs on Node; Bun's runner only runs `./e2e`. `tests/helpers/setup.ts` isolates tests from a local `.env`. No mocks of project services; nothing needs to be running first.

- Behavior-focused tests against real dependencies where practical. Fake only what crosses the network to third parties.
- Automated tests never run real inference. Codex and agy are the third parties: tests use the fake app server in `tests/fixtures/fake-app-server/` and the fake ACP agent in `tests/fixtures/fake-acp-agent/`. `bun run smoke` hits real Codex and is a development tool only; never add it to `check`, git hooks or CI.
- A bug fix starts with a test that reproduces the bug.
- Weakening or skipping a test to get green is a failure, not a fix.

## Error handling

Errors are `Schema.TaggedError` classes in `src/errors.ts`, each with a row in the exhaustive `errorTable` (exit code, safe message, retryable). `main.ts` is the only place errors become exit codes and stderr output: 2 usage, 3 invalid config, 6 permission denied, 130 interrupted, 1 internal error (defects stay generic). A new error gets a class and a table row.

- Never swallow an error. Handle it, or add context and pass it on.
- Log an error once, at the boundary that handles it.

## Debugging

- If a fix hasn't worked after two attempts with no new diagnostic step in between, stop. Write down what you learned, list two or three other root-cause hypotheses, and ask which to pursue. Running a new diagnostic between attempts resets the count.
- Read logs and error output before guessing.

`bun run dev` appends JSON records to `logs/cli.jsonl` and copies stderr to `logs/cli.log` (rotated past 5 MB). Set `LOG_LEVEL=debug` for more; `FOREMAN_LOG_FORMAT=json` switches stderr to JSON. Each run emits one `command` record (command, exit code, error tag, duration): debug on success, error on failure, filtered by the configured level.

## Git hooks

lefthook runs Biome on staged files at pre-commit (fixes are re-staged), `bun run typecheck` and `bun run test` in parallel at pre-push, and a Conventional Commits check (`type(scope): subject`) on commit messages. `bun install` installs the hooks through `scripts/prepare.ts`; install lefthook itself with `brew install lefthook`. Never `--no-verify`: fix the cause or the hook.

## CI

`.github/workflows/ci.yml` runs on pushes to `main`, pull requests and manual dispatch. A `check` matrix runs frozen install, lint, typecheck, tests (coverage on Linux), then e2e on Linux, macOS and Windows under bash, uploading logs per OS on failure; the `ci-ok` job passes only when every leg did, and is the required check. Actions are pinned by commit SHA with the tag in a comment; Dependabot (`.github/dependabot.yml`) proposes weekly grouped updates for actions and bun dependencies, or resolve a new SHA with `git ls-remote --tags`.

`.github/workflows/release.yml` runs on `v*` tags. The `verify` job checks the package version and that the tag is on `main`, then runs the full checks; `verify-windows` runs typecheck, tests and e2e on Windows. In parallel, `build` cross-compiles and packs all six packages into an artifact. The `publish` job then publishes the five platform packages before the main npm package with provenance. Only `publish` gets `id-token: write`. It runs one release at a time and authenticates through npm trusted publishing (OIDC).

## Releasing

Releases are tag-driven and the workflow publishes; agents never run `npm publish`. To cut `X.Y.Z` from a clean `main`:

1. Run `node npm/release.cjs preflight`. If it names a package that has never been published (a new platform), stop and ask the user to publish it once by hand and configure its Trusted Publisher; the release workflow runs the same check and would fail.
2. Add a `## [X.Y.Z] - YYYY-MM-DD` section to `CHANGELOG.md` describing user-visible changes in prose bullets under Added, Changed or Fixed.
3. `bun run release X.Y.Z` rewrites the version in `package.json` (and its five platform `optionalDependencies`), this file's overview, the `docs/architecture.md` title and `bun.lock`. It refuses uncommitted changes other than `CHANGELOG.md`, a branch other than `main`, an existing tag or a missing changelog section. It never commits or tags.
4. `bun run check`, then `git add -A && git commit -m "chore(release): X.Y.Z"`.
5. `git tag vX.Y.Z && git push origin main vX.Y.Z`. The pre-push hook takes a couple of minutes. The tag must equal the `package.json` version or the workflow stops.
6. Watch it with `gh run watch <id> --exit-status` (find the id with `gh run list --workflow Release`), then confirm every package with `npm view @steamfield/foreman version`, repeated for `foreman-darwin-arm64`, `-darwin-x64`, `-linux-x64`, `-linux-arm64` and `-win32-x64`.

If the publish job fails partway, fix the cause and rerun the failed job (`gh run rerun <id> --failed`): only `publish` runs again, with the same artifact. Every npm call has a timeout, and `npm view` retries registry 429/5xx, timeouts and network drops with jittered backoff (never auth errors or a 404, never `npm publish`), so a hiccup doesn't fail the job and a hang doesn't stall it. `npm/release.cjs` skips any version already on npm with the same integrity and fails on a mismatch, so a rerun never double-publishes. Never move or reuse a published version: bump the patch instead. Trusted publishing needs each of the six packages to list `steamfield/foreman` and `release.yml` as its Trusted Publisher on npmjs.com, with "Allow `npm publish`" ticked (without it npm answers the OIDC publish with a misleading 404); a new package must be published once by hand before it can be configured. The registry takes 3-5 minutes to show a new version, so the publish script waits for the platform packages before publishing the main one: expect a release run of 10-15 minutes. If the main package is still not visible when the wait ends, the run passes with a warning annotation; check `npm view @steamfield/foreman version` a few minutes later.

## Build workarounds

None yet.

## Deferred

The MCP server wrapper, Channels push, launchd installation and an archive-deletion command remain deferred. See the [current design and limits](docs/architecture.md).

## Pending user actions

Verify that the repository branch ruleset requires `ci-ok`; repository files do not establish the hosted setting. Confirm local repo trust and hook approval with `foreman doctor`; follow [README repo setup](README.md#one-time-repo-setup) for this repo and others.

Before the next release tag, publish `@steamfield/foreman-win32-x64` once by hand and configure its npm Trusted Publisher for `steamfield/foreman` and `release.yml`. Enable "Allow `npm publish`".

## Deeper context

Read these only when the task needs them.

| Need | Read |
| --- | --- |
| Usage and configuration | [`README.md`](README.md) |
| Processes, supervision, storage and recovery | [`docs/architecture.md`](docs/architecture.md) |
| The hook layers and why | [`docs/harness.md`](docs/harness.md) |
| CLI, services, testing and verification guidance | [`docs/guidance/typescript-cli/index.md`](docs/guidance/typescript-cli/index.md) |
| Effect names and patterns | [`docs/guidance/effect/index.md`](docs/guidance/effect/index.md) |
| Config and logging acceptance matrix | [`docs/acceptance/typescript-cli.md`](docs/acceptance/typescript-cli.md) |
| `foreman monitor` TUI colors, glyphs, motion and layout | [`docs/design/monitor.md`](docs/design/monitor.md) |
