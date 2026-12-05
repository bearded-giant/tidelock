# foreman

foreman lets Claude Code delegate coding tasks to agy, Google's Antigravity CLI serving Gemini models, in git worktrees. Claude writes a contract, starts a run, answers the delegate's questions and sends corrections, then reviews the diff before committing. A local daemon keeps runs alive between CLI calls, and `foreman monitor` gives you a live terminal view of every run on your machine.

foreman drives `agy acp` (the Agent Client Protocol) using your agy sign-in, so you don't need an API key. foreman strips Gemini, Google and Antigravity key variables from agy's environment, so a run never bills to a key by accident. foreman is a CLI; there's no MCP server wrapper.

The full guide lives in [docs/guide](docs/guide/README.md).

## How it works

![Claude Code writes contracts, foreman dispatches them to delegated runs in separate worktrees, and the runs report back](docs/media/foreman.webp)

Claude Code is the orchestrator and agy is the delegate. You ask Claude to hand a task to Gemini; Claude does the rest through foreman commands, and you can watch.

| Term | Meaning |
| --- | --- |
| Run | One delegated task with a short unique name, such as `fix-hooks`. It has its own git worktree and branch, so it never touches your checkout. |
| Contract | The written task: the goal, the files the run may change and the files it must not. Scope is a review aid, not a sandbox. |
| Turn | One round of work in a run. Turn 1 is the start; later turns come from follow-ups or the automatic hand-off. |
| Question | The delegate pausing to ask. It waits for an answer, and after a timeout (100 seconds by default) is deferred so the delegate continues on its best guess. A late answer is still accepted. |
| Budget | A time limit per working turn (60 minutes by default). At expiry foreman interrupts and asks for a read-only hand-off. |
| Hand-off | The summary the delegate writes when a turn ends. |
| Daemon | A local process that owns run state and the agy sessions, so a turn outlives the command that started it. |

A run is in one of these states: `starting`, `running`, `waiting` (a question needs a person), `idle` (turn finished), `failed`, `interrupted`, `lost` (supervision was lost) or `unknown`.

## Models

`start --model` looks the model up in agy's catalog, so a model agy adds works without a foreman release. `foreman models` lists every model with its efforts and defaults, or says why agy is unavailable.

| Models | Sign-in | With no `--model` |
| --- | --- | --- |
| Gemini models, plus the other models agy lists for your account | Run `agy` once and sign in | `defaultModel` from config, else `gemini-4-neon`; `high` effort |

An id with an effort suffix, such as `gemini-4-neon-high`, means the family plus that effort, so `--model gemini-4-neon --effort high` is the same run. An `agy:` prefix is dropped; any other prefix is refused. An unknown model fails before a worktree or the daemon is touched, with exit 2, a near-miss suggestion when there is one, and with `--json` a `candidates` list.

A few agy behaviors shape how runs work. Read-only isn't a sandbox: a read-only run refuses agy's edit tools but allows shell commands, carries a warning, and fails if a shell command changed files. agy ends its turn when foreman refuses a permission, so a refused edit in a read-only run fails the run rather than letting agy carry on. agy holds a question's tool call for 180 seconds, so the question timeout tops out at 100 seconds; an explicit `--question-timeout` above that is cut to 100 seconds and recorded as a warning.

## Watch your runs

`foreman monitor` opens a live terminal view of every run across repositories, grouped by repo and updated as work happens. Each run shows its state, task, model, activity and budget as space allows. Pending questions and attention rows sit above the groups; a preview of the selected run appears when there is room. Press Enter, or run `foreman monitor <name>`, for its contract, digest, questions, hand-off, changed files, timeline and live event feed.

```sh
foreman monitor              # every run on this machine
foreman monitor fix-hooks    # one run's detail and live feed
```

The live view opens watching, with a passive connection that does not keep the daemon alive. The first action asks you to switch to acting, which lets you answer, defer, steer, follow up, interrupt, archive and mark reviewed. Its acting connection keeps the running daemon alive while open. Press `w` to return to watching; the next action asks again. The live monitor never starts or replaces a daemon. Without a compatible running daemon it shows saved state and cannot act.

| Screen | Main keys |
| --- | --- |
| List | `↑↓` or `j`/`k` select, Enter opens or expands older idle runs, `/` filters, `!` toggles `needs:me`, `:` opens the palette, `g` cycles grouping, `h` opens history. |
| List and detail | `a` answers, `d` defers (except in Files, where it opens a diff), `s` steers, `F` follows up, `i` interrupts, `x` archives. Actions apply when the run's state allows them. |
| Answer or compose box | Enter or Ctrl-S sends, Ctrl-E opens `$EDITOR`, Esc cancels and keeps the draft. Ctrl-D defers a pending answer. Interrupt and archive have separate confirms. |
| Detail and review | Tab changes pane, `j`/`k` moves, `D` opens the tracked diff in `$PAGER`, `R` refreshes files. Use `d` on an untracked file to read its diff. In detail, `f` toggles feed follow, `1`–`5` filters the feed and `/` searches it. `r` opens review for a finished run; `r` there marks it reviewed. Esc goes back. |

`?` shows help and the legend; `q` quits when no action overlay or text input is open. For a one-row pane use `foreman monitor --line`; for a status bar use `foreman monitor --line --once` to print one update and exit. Line mode stays passive, works with redirected streams and cannot take a run name or `--json`.

Without interactive stdin and stdout, with `--json`, or inside an agy delegate (`AGY_DELEGATE` set), the ordinary monitor prints a snapshot: `status <name>` for a named run, otherwise `status --all`. That path may start the daemon. Agents use `status --all`, `wait` and `events`. [The design contract](docs/design/monitor.md) describes the screens and keys in full.

## Install

You need git, a repo with a commit, Bun 1.4 or newer and the Antigravity CLI. foreman is verified against agy **1.5.25**; an older agy still starts runs, but each new run carries a version warning. Build foreman from this checkout, put it on `PATH`, run `agy` once to sign in with your Google account, then check the setup:

```sh
bun install && bun run build
mkdir -p "$HOME/.local/bin"
cp dist/foreman "$HOME/.local/bin/foreman.new" && mv -f "$HOME/.local/bin/foreman.new" "$HOME/.local/bin/foreman"
foreman skill install
agy
foreman doctor
foreman models
```

Copy to a new name and rename it into place, never overwrite the installed binary: on macOS that can get it killed (exit 137). Keep the directory on `PATH` in your shell's startup file.

Read doctor's probes even when it exits 0. It checks config, agy (the executable and version, whether `agy models` succeeds, which means you're signed in, protocol compatibility, hook trust for the current repo and the catalog size), home permissions and daemon state, without starting a turn or starting or replacing the daemon. Without agy it prints `agy: not installed` and still exits 0. Set `AGY_BIN` when `agy` isn't on `PATH`. foreman starts one `agy acp` process for all runs, and agy keeps each run's conversation in its own history.

### Use the Claude Code skill

The binary installs its matching entry point for Claude Code:

```sh
foreman skill install
```

An identical installed file is unchanged; inspect a different copy before replacing it with `foreman skill install --force`. Other agents can read `foreman skill install --print`. Open Claude Code in the repo and ask: "Use the foreman skill to delegate this task to Gemini, then review its work".

The [skill](skills/foreman/SKILL.md) requires `foreman guide` before the first command in a session. The guide ships the workflow and contract templates with the installed binary; `foreman <command> --help` owns arguments, flags, defaults, accepted states, exit codes and examples.

## One-time repo setup

agy has no trust step: it runs `hooks.json` from `.agents/` (or `.agent/`, `_agents/`, `_agent/`) in the worktree it works in, so the copy that matters is the committed one. foreman refuses a start (exit 10) when that file doesn't match agy's hook schema. To guard agy with your repo's scripts, add an `.agents/hooks.json` whose PreToolUse hooks match agy's tool names (`run_command`, `write_file`, `edit_file`), as this repo's [`.agents/hooks.json`](.agents/hooks.json) does through [`guard-adapter.sh`](.agents/hooks/guard-adapter.sh). agy reports no hook runs over ACP, so foreman can't confirm a hook ran during a turn; a command a hook denied shows up as an ordinary failed tool call. foreman never edits hooks.

Check the repo from its main checkout:

```sh
foreman doctor
```

`Repo hooks: accepted` means start will accept runs here, and `not applicable` means doctor ran outside a git repo. `refused` comes with the reason agy can't load the file. Start also validates the worktree and dependencies.

agy loads `GEMINI.md`, `AGENTS.md`, `.agents/rules/` and `.agents/skills/` itself, walking from the worktree to the repo root, so contracts don't need to repeat them. It doesn't read `.claude/rules/`; copy the rules a delegate needs into `.agents/rules/`.

## Delegate and supervise

Run `foreman guide` before the first delegation in a session. It walks through writing a contract, starting a background wait, handling questions, reviewing the diff and archiving. Fill a template from `foreman guide contract`, or `foreman guide contract tests` for a test author; both ask the delegate for a self-review with `agy -p`.

Read `foreman guide supervise` when a question or correction arrives, `foreman guide review` before landing work, and `foreman guide recover` before retrying a failed run or upgrading. Use the printed `next:` command after each result. Run waits in the background so the orchestrator remains available.

A question that needs a person gets `foreman defer`; send `foreman answer` on the same id when the decision arrives. Timeout does the same after 100 seconds by default. Never bypass hook or trust refusals; ask the user. Review the diff and run the repo's gate yourself before committing. Honor instructions to leave work uncommitted.

`--budget` defaults to 60 minutes per working turn. On expiry, foreman interrupts, then requests a read-only hand-off with a separate 10-minute budget. The run ends interrupted; a later follow-up restores its configured access.

## Command reference

All commands accept `--json` and `--help`. Commands below follow `foreman`; angle brackets mark values to supply. Answer, steer and followup require one message argument or `--file`.

| Command | Purpose |
| --- | --- |
| `guide [<topic>]` | Print the agent workflow, or contract, contract tests, supervise, review or recover; `--json` includes text, topics and mentioned commands |
| `models` | List agy's models, efforts and defaults, or why agy is unavailable |
| `skill install [--force] [--print]` | Install the bundled skill under `$HOME/.claude/skills/foreman/`, leave an identical copy unchanged, or print it for another agent |
| `start <name> --new-worktree --contract <file>` | Create a worktree and start; accepts `--from`, `--setup`, `--write`, `--model`, `--effort`, `--budget`, `--question-timeout`, `--skip-deps-check` |
| `start <name> --worktree <path> --contract <file>` | Use a prepared linked worktree inside the main checkout (or beside a bare one); foreman never removes it or its branch |
| `status [<name>] [--all]` | Full digest for one run, or a line per run in the group (`Digests` in JSON). Use `--all` without a name for cached live activity across every repo (`Overview` in JSON); keep using `wait` for outcomes rather than polling |
| `monitor [name]` | Live terminal list or run detail; `--line [--once]` prints compact status. See [Watch your runs](#watch-your-runs). |
| `events <name> [--after <n>] [--limit <n>] [--verbose] [--follow]` | Read up to 100 stored events per page by default. Text hides protocol chatter and token usage unless `--verbose` is set. JSON includes every event in the selected page. `--follow` streams text until the run becomes inactive and all events are printed, or Ctrl-C (exit 130); it cannot be combined with `--json`. Follow connects passively and never starts, replaces or keeps a daemon alive. Without a compatible daemon it prints saved events and one stderr note explaining why follow stopped, then exits 0; `foreman status <name>` starts supervision. |
| `answer <name> <question-id> [<text>] [--file <path>]` | Answer now, send a late answer or correct a previous answer |
| `defer <name> <question-id> [<note>]` | Release a pending question early |
| `steer <name> [<message>] [--file <path>]` | Change the running turn |
| `followup <name> [<message>] [--file <path>]` | Start another turn; accepts `--budget` and persistent `--effort` |
| `interrupt <name>` | Request interruption, including cancellation during start preflight |
| `result <name>` | Digest and latest available hand-off, naming its turn |
| `archive <name> [--keep-worktree] [--merged-into <ref>]` | Archive an inactive run and clean up its managed worktree, or retain it explicitly; `--merged-into` checks the tip against a landing branch instead of the source ref |
| `wait <name>...` or `wait --all` | Wait for attention; accepts `--after <cursor>` and `--timeout <duration>` |
| `doctor` | Inspect config, agy, hook trust, home permissions and daemon state |
| `daemon` / `daemon stop` | Run in the foreground / stop when no runs or accepted answers need the daemon |

`--worktree` and `--new-worktree` are mutually exclusive; `--from` and `--setup` require `--new-worktree`. A prepared worktree must be its git root, distinct from and inside the main checkout; when the main entry is a bare repository, any of its linked worktrees qualifies. With `package.json`, it needs `node_modules/` or `.pnp.cjs` unless you pass `--skip-deps-check`.

Contracts declare scope with a line beginning `- May change:` and backticked paths. Entries ending in `/` cover directory prefixes; `*` matches within a path segment and `**` across directories. Literal paths also match suffixes. The digest reports dirty paths outside that scope; this is a review aid, not a write restriction. Follow-ups keep the original contract's scope.

For example, this small contract limits a help edit to one file:

```sh
contract=$(mktemp /tmp/foreman-contract.XXXXXX)
cat > "$contract" <<'CONTRACT'
Clarify the doctor help description for a new user.
- May change: `src/commands/doctor.ts`
Change description text only. Read AGENTS.md and the rules it names.
Run bun run lint and bun run typecheck; inspect doctor --help.
Leave changes uncommitted. Report the change, checks and open questions.
CONTRACT
```

### Wait outcomes

Wait defaults to 60 minutes. Use a shorter foreground wait, such as `--timeout 9m`. This bounds attention waiting only; setup and mutation delivery happen before it. Durations are nonnegative whole numbers with `ms`, `s`, `m` or `h`, such as `90s` or `45m`.

| Outcome | Meaning |
| --- | --- |
| `events` | Attention: `question`, `done`, `failed`, `interrupted` or `lost`, with a digest for each reported run |
| `timeout` | No new attention before the deadline; continue with the printed command |
| `none` | `--all` has no active runs or unseen attention in the group |

All wait outcomes exit 0 and include a cursor. Completed, failed and interrupted turns include their hand-off if available. Deferred decisions appear in digests and completion summaries, including `blocked on qN` for a deferred blocker. A cursor tracks run identity as well as event position, so reusing a name does not hide a new run. Group cursors retain the repo identity across directories.

On `failed` or `lost`, read status, result, events and the worktree before continuing. `lost` means supervision was lost. Check processes and logs before resuming to avoid two writers. `unknown` reserves the worktree while execution is unconfirmed; do not retry start there.

### Exit codes

| Code | Meaning |
| --- | --- |
| 0 | Success, including wait outcomes and doctor with unavailable probes |
| 1 | Internal error |
| 2 | Invalid command, arguments or input file, including a model agy doesn't list |
| 3 | Invalid configuration |
| 4 | Daemon unavailable |
| 5 | agy unavailable (`AgyUnavailable`) |
| 6 | Permission denied, including input files, run data, repo hooks, or daemon sockets |
| 7 | Run or question not found |
| 8 | Run conflict, including unreadable or unsupported run data |
| 9 | Invalid worktree or missing dependencies |
| 10 | agy can't load the repo's hooks |
| 130 | Interrupted CLI invocation |

Failures leave stdout empty and report on stderr. With `--json`, the last stderr line is an error envelope.

## Configuration, state and logs

Environment settings take precedence over `$FOREMAN_HOME/config.json`, then defaults. The file accepts only `agyBin`, `defaultModel` and `logLevel`; unknown keys make it invalid. The CLI never reads `.env`. See [.env.example](.env.example).

| Variable | Config key | Default |
| --- | --- | --- |
| `FOREMAN_HOME` | | `~/.foreman`, where `~` is `HOME` |
| `AGY_BIN` | `agyBin` | `agy`, resolved through `PATH` |
| `AGY_DELEGATE` | | Unset; any nonblank value marks the process as delegated |
| | `defaultModel` | Unset; a nonempty model name |
| `LOG_LEVEL` | `logLevel` | `warn`; accepts `trace`, `debug`, `info`, `warn`, `error`, `fatal`, `none` |
| `FOREMAN_LOG_FORMAT` | | Pretty stderr; `json` selects JSON lines |
| `FOREMAN_LOG_FILE` | | No additional CLI file; overrides the daemon JSON log path when set |

Relative paths resolve from the caller's directory. Start defaults to `defaultModel`, else `gemini-4-neon`, with `high` effort. foreman caches agy's catalog in `$FOREMAN_HOME/providers/agy/models.json` and refreshes it when it is missing, older than a day or from another agy version, or once when agy doesn't list a model and the cache is over an hour old.

`FOREMAN_HOME` holds the socket, ownership files, logs and `runs/<name>/` records, with home mode `0700`. Use a local filesystem with advisory locking; the socket path must fit within 104 bytes. Question and event lines use storage format **2**, and `run.json` uses **3**; older binaries refuse those runs.

Daemon diagnostics are in `logs/daemon.jsonl` and agy's stderr in `logs/agy-stderr.log`; these rotate past 5 MB. agy writes its own log to `logs/agy-acp.log`. CLI logs use stderr and optionally `FOREMAN_LOG_FILE`. Command records use debug on success, error on failure, filtered by `LOG_LEVEL`. The [architecture doc](docs/architecture.md) details storage and the child environment, which removes API key/base overrides and adds delegate markers.

## Upgrade

Rebuild and replace the installed binary by copying to a new file in the same directory, then renaming it:

```sh
bun install
bun run build
cp dist/foreman "$HOME/.local/bin/foreman.new" && mv -f "$HOME/.local/bin/foreman.new" "$HOME/.local/bin/foreman"
```

On macOS, copying over an existing binary can get it killed (exit 137) because the kernel caches its code signature by inode.

With one CLI build in use, the next run command replaces an idle outdated daemon with that build. An outdated busy daemon keeps serving its runs; the CLI prints a notice and retries replacement on a later call after they finish. Stop polling loops that still use an older executable: they can replace an idle new daemon with the old build again.

While an outdated daemon is busy, managed starts and `defer` are refused. Answers are allowed only for questions the old daemon still reports as pending; late answers and corrections are refused. Finish its runs before using those features. `foreman daemon stop` explicitly stops an idle daemon without starting a replacement, and succeeds if none is running. It refuses while runs, preflight or queued answers need the daemon. Doctor only reports the build comparison; it does not trigger replacement.

## Build and contribute

With Bun 1.4 or newer, build from this checkout:

```sh
bun install
bun run build
./dist/foreman --version
./dist/foreman doctor
```

Install the binary on `PATH` using a new file and rename, including when replacing an earlier build:

```sh
mkdir -p "$HOME/.local/bin"
cp dist/foreman "$HOME/.local/bin/foreman.new" && mv -f "$HOME/.local/bin/foreman.new" "$HOME/.local/bin/foreman"
export PATH="$HOME/.local/bin:$PATH"
```

Keep PATH in your shell's startup file. The rename avoids the macOS issue under [Upgrade](#upgrade). `bun run dev` uses `.dev/home` for state and `logs/` for logs. `bun install` adds git hooks when lefthook is available.

Then run `foreman skill install`. To update the generated repository copy after editing `src/guide/skill.ts`, run `bun scripts/generate-skill.ts`; the test suite checks it for drift. Guide topics and contract templates also live under `src/guide/` and compile into the binary.

`bun run check` runs lint, typecheck, unit and compiled-binary e2e tests, with a fake ACP agent standing in for agy. Contributor commands live in [AGENTS.md](AGENTS.md), design in [architecture](docs/architecture.md), agent guards in [harness](docs/harness.md) and releases in the [changelog](CHANGELOG.md).

### Smoke tests

After building, `FOREMAN_SMOKE=1 bun run smoke` runs real agy turns with your agy sign-in in temporary repos, plus harness regressions that run no model, with daemon cleanup. The agy turns need `agy` on `PATH`; `FOREMAN_SMOKE_AGY_MODEL` picks the model (`gemini-4-neon` by default). Without the flag it skips. Smoke is excluded from check, hooks and CI.

Its separate Bun config keeps the root test preload from replacing your environment. Typecheck with `bunx tsc --noEmit --project smoke/tsconfig.json`.

## License

MIT. See [LICENSE](LICENSE).
