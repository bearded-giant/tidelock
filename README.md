# foreman

foreman lets Claude Code hand coding tasks to Gemini models and keep a hand on them while they work. It drives agy, Google's Antigravity CLI, over the Agent Client Protocol (`agy acp`), gives every delegated task its own git worktree, and runs a local daemon that owns each turn, so a delegate keeps working after the command that started it exits. It uses your agy sign-in, so there's no API key to manage.

Claude Code stays the orchestrator. It writes the contract, answers or defers the delegate's questions, reviews the diff, runs the repo's checks and lands the work. foreman never commits or merges anything.

The full guide lives in [docs/guide](docs/guide/README.md); this page is the short version.

## The loop

1. **Contract.** Claude writes a Markdown contract: the goal, what to read first, a `- May change:` scope line, the checks to run and the hand-off it expects. `foreman guide contract` prints a fillable template.
2. **Start.** `foreman start <name> --new-worktree --contract <file>` creates `.claude/worktrees/<name>` on branch `foreman/<name>`, runs an optional `--setup` command, validates the worktree and hands the contract to agy. `--worktree <path>` uses a worktree you prepared instead.
3. **Questions.** The delegate asks through an `ask_orchestrator` tool and the run goes `waiting` with an id like `q1`. Claude answers with `foreman answer`, or uses `foreman defer` when a person has to decide, which lets the delegate carry on with independent work. An unanswered question defers itself after the question timeout: 100 seconds by default, which is also the cap, since agy only holds a question for about 180 seconds. A late answer still lands: it steers a running turn or starts a follow-up.
4. **Steer and follow up.** `foreman steer` changes a running turn. `foreman followup` starts another turn on a finished run, in the same agy session and worktree. `foreman interrupt` stops the active turn.
5. **Budgets.** Every working turn gets a budget, 60 minutes unless you pass `--budget`. When it runs out, foreman interrupts the turn and asks for a read-only hand-off with its own 10-minute budget. The run ends `interrupted`; a follow-up restores its normal access.
6. **Wait, status, events.** `foreman wait` blocks until a run needs attention (a question, or a turn that ended done, failed, interrupted or lost) and prints a `next:` command carrying a cursor. `foreman status` prints digests and `foreman events` reads the stored event log.
7. **Result.** `foreman result` prints the digest and the latest hand-off. Claude then reviews `git diff` in the worktree, runs the repo's gate and commits or merges.
8. **Archive.** `foreman archive` keeps the run's records, frees the name, and removes the managed worktree and branch once they're clean and merged.

Runs that are `starting`, `running`, `waiting` or `unknown` own their worktree. Runs that are `idle`, `failed`, `interrupted` or `lost` can be followed up, inspected or archived. [Delegating a task](docs/guide/delegating.md) walks the whole loop.

## How this fork differs from upstream

This is a personal fork of [steamfield/foreman](https://github.com/steamfield/foreman), cut down to a single provider. Upstream fixes get cherry-picked on demand.

1. agy is the only provider. Models come from agy's own catalog (`foreman models`), and a start without `--model` uses `defaultModel` from config, else `gemini-4-neon`.
2. It works in bare-repo layouts with sibling worktrees. When the main entry is a bare repository, `--worktree` accepts any of its linked worktrees, including ones beside it, and `--new-worktree` puts managed worktrees under the bare repo's `.claude/worktrees/`.
3. It runs on macOS and Linux and is built from source. There's no npm package and no `update` command.
4. The agy version check is a floor. foreman records the agy release it was verified against; that release or anything later passes, and an older agy still starts runs with a warning on each one.

foreman is MIT licensed, and [LICENSE](LICENSE) keeps the upstream copyright.

## Requirements

| Need | Why |
| --- | --- |
| Bun 1.4.2 (the `packageManager` pin in `package.json`) | Installs dependencies and compiles the binary |
| agy, signed in with a Google account | The delegate. Run `agy` once and sign in |
| git | Worktrees, branches and the review diff; the repo needs at least one commit |
| Node 26 or newer | Only for running the test suite, which uses Vitest on Node |

## Install

```sh
git clone <repo-url> <your-checkout>
cd <your-checkout>
bun install --frozen-lockfile
bun run build
mkdir -p ~/.local/bin
cp dist/foreman ~/.local/bin/foreman.tmp
mv -f ~/.local/bin/foreman.tmp ~/.local/bin/foreman
agy            # once, to sign in
foreman doctor
```

Always copy to a temp name and `mv -f` it into place. On macOS, overwriting a binary in place can get it killed (exit 137) because the kernel caches its code signature by inode. Keep `~/.local/bin` (or wherever you put it) on `PATH`.

To upgrade, pull, rebuild and repeat the copy and rename, then run `foreman skill install`. The next run command replaces an idle daemon from an older build; a busy one keeps serving its runs until they finish. Stop any polling loops still using the old binary, since they can swap the daemon back.

## One-time repo setup

agy has no trust step: it runs the committed `hooks.json` under `.agents/` (or `.agent/`, `_agents/`, `_agent/`) in the worktree it works in. `foreman start` refuses with exit 10 when agy can't load that file, and `foreman doctor`, run from the repo's main checkout, shows `Repo hooks: accepted`, `refused` with the reason, or `not applicable` outside a git repo. foreman never edits hooks for you.

agy loads `GEMINI.md`, `AGENTS.md`, `.agents/rules/` and `.agents/skills/` on its own, so contracts don't need to repeat them. It doesn't read `.claude/rules/`; copy the rules a delegate needs into `.agents/rules/`. [Repo setup](docs/guide/repo-setup.md) covers guarding agy's tools with your repo's hook scripts.

## Quick start

A contract is plain Markdown. This one targets this repo; swap the goal, scope and checks for yours:

```sh
cat > /tmp/doctor-help.md <<'CONTRACT'
Make the doctor help description clearer for a first-time user.
- May change: `src/commands/doctor.ts`
Change description text only; keep flags and behavior as they are.
Run bun run lint and bun run typecheck, then read foreman doctor --help.
Leave changes uncommitted. Report what changed, the checks you ran and any open questions.
CONTRACT
```

Then run one delegation:

```sh
foreman start doctor-help --new-worktree --contract /tmp/doctor-help.md \
  --write --setup "bun install --frozen-lockfile"
foreman wait doctor-help
foreman answer doctor-help q1 "Keep the existing flag names"   # if it asked
foreman result doctor-help
foreman archive doctor-help
```

Between `result` and `archive`, review the diff in `.claude/worktrees/doctor-help`, run the repo's gate and commit or merge. `archive` refuses (exit 8) while the worktree is dirty or holds commits not merged into its source ref; pass `--merged-into <branch>` when it landed on a different branch, or `--keep-worktree` to keep unfinished work.

A worktree with a `package.json` needs `node_modules/` or `.pnp.cjs` before the delegate starts, and a fresh managed worktree has neither. Pass `--setup` with your install command (it runs through `/bin/sh` in the worktree, limited to 10 minutes or the explicit `--budget`), or `--skip-deps-check` when the task doesn't need dependencies.

Runs are read-only unless you pass `--write`. Read-only blocks agy's edit tools but not shell commands, and the run fails if a shell command changed files, so treat it as a guard rail, not a sandbox. `--write` gives the delegate full host access with no approval prompts.

## Using it from Claude Code

Install the skill:

```sh
foreman skill install
```

It writes `$HOME/.claude/skills/foreman/SKILL.md`, a short entry point that tells Claude to run `foreman guide` before its first foreman command in a session. An identical file is left alone; a different one needs `--force` after you've looked at it. `foreman skill install --print` prints the same text for other agents without writing anything. Rerun it after each rebuild so the skill matches the binary.

Then ask Claude something like "use the foreman skill to delegate this to Gemini, then review its work". `foreman guide` prints the workflow that ships with the installed build, and `foreman guide contract` (or `foreman guide contract tests` for a test author) prints a contract to fill. The other topics are `supervise`, `review` and `recover`.

Claude should run every `--wait` command and `foreman wait` as a background task, so it stays available while the delegate works, and follow each printed `next:` command. Don't pipe wait output through `head` or `grep`: the outcome and `next:` line come last, and a pipe hides the exit status.

## Command reference

Every command takes `--json` (one JSON value on stdout) and `--help`, which is the final word on its flags, accepted states and exit codes. [Command reference](docs/guide/cli.md) has the long form.

| Command | What it does |
| --- | --- |
| `start <name>` | Start an agy run in a managed (`--new-worktree`) or prepared (`--worktree`) worktree |
| `status [<name>]` | Show a run digest, or one line per run in the current group; `--all` covers every repo |
| `monitor [<name>]` | Watch a live list or run detail; otherwise print a snapshot |
| `events <name>` | Read run events; text omits protocol chatter unless `--verbose`; `--follow` streams |
| `steer <name> [<message>]` | Send a change to the active turn |
| `followup <name> [<message>]` | Start a turn on an inactive run; refuses while answers are queued |
| `interrupt <name>` | Interrupt the active turn or cancel start preflight |
| `answer <name> <question-id> [<text>]` | Answer a question or correct an earlier answer with text or a file |
| `defer <name> <question-id> [<note>]` | Release a pending question and leave the decision unanswered |
| `result <name>` | Read the digest and latest available hand-off |
| `archive <name>` | Archive an inactive run and print its archive path |
| `wait [<name>...]` | Wait for attention (`--all` for the repo group); default timeout is 60 minutes |
| `doctor` | Inspect config, agy, repo hook trust and daemon state |
| `models` | List the models agy offers |
| `guide [<topic>]` | Print the agent workflow or a contract template |
| `skill install` | Install or `--print` the bundled agent skill |
| `daemon`, `daemon stop` | Run the supervisor in the foreground; stop an idle daemon without starting one |
| `mcp-question` | Internal: agy's `ask_orchestrator` MCP server |

`steer`, `followup` and `answer` take one message argument or `--file`, never both. Mutations accept `--wait` and `--timeout`, and wait on that run only. Durations are whole numbers with `ms`, `s`, `m` or `h`, such as `90s` or `45m`.

## Configuration

foreman runs with no configuration. Environment variables win over `$FOREMAN_HOME/config.json`, which wins over the defaults. Blank variables count as unset, relative paths resolve from the directory you run in, and the CLI never reads `.env`.

| Setting | Environment | `config.json` key | Default |
| --- | --- | --- | --- |
| Home directory | `FOREMAN_HOME` | | `~/.foreman` |
| agy executable | `AGY_BIN` | `agyBin` | `agy`, found on `PATH` |
| Default model | | `defaultModel` | `gemini-4-neon` |
| Log level | `LOG_LEVEL` | `logLevel` | `warn` (`trace`, `debug`, `info`, `warn`, `error`, `fatal`, `none`) |
| Log format | `FOREMAN_LOG_FORMAT` | | Pretty stderr; `json` for JSON lines |
| Extra log file | `FOREMAN_LOG_FILE` | | None; when set, the CLI also writes JSON records there and the daemon uses it in place of `logs/daemon.jsonl` |
| Delegate marker | `AGY_DELEGATE` | | Unset; foreman sets it for agy children, and any nonblank value makes `monitor` print a snapshot |

`config.json` accepts only those three keys. An unknown key, a blank value or bad JSON makes it invalid: commands that need config exit 3, and `foreman doctor` reports the problem. Per-run defaults that have no setting are `high` effort, a 60-minute budget, a 100-second question timeout and a 60-minute wait.

`FOREMAN_HOME` (mode `0700`) holds `config.json`, the daemon socket `foreman.sock`, the ownership files `daemon.guard.sqlite` and `daemon.lock`, one directory per run under `runs/<name>/`, archived runs under `runs/.archive/`, agy's cached model catalog at `providers/agy/models.json`, and `logs/`. Keep it on a local filesystem with working advisory locks, with a path short enough that the socket path fits in 104 bytes. [Configuration](docs/guide/configuration.md) has the details.

## Watching runs

`foreman monitor` opens a live terminal view of every run on the machine, grouped by repo; `foreman monitor <name>` opens one run's contract, digest, questions, hand-off, changed files and live feed. It opens watching, with a passive connection that never starts or keeps a daemon alive. The first action (answer, defer, steer, follow up, interrupt, archive or mark reviewed) asks you to switch to acting; `w` goes back to watching. Press `?` for keys.

For a tmux pane, `foreman monitor --line` streams one compact passive line. For the status bar, `foreman monitor --line --once` prints one update and exits:

```tmux
set -g status-right '#(foreman monitor --line --once)'
```

Without an interactive terminal, with `--json`, or inside a delegate, `monitor` prints a `status` snapshot instead. Agents use `status --all`, `wait` and `events`. See [Watching runs](docs/guide/monitor.md).

## Exit codes

| Code | Error | Meaning |
| --- | --- | --- |
| 0 | | Success, including every wait outcome, doctor with failing probes, and a closed output pipe |
| 1 | `Defect` | Internal error |
| 2 | `Usage`, `InputError`, `ModelUnresolved` | Invalid command or arguments, an unreadable input file, or a model agy doesn't list |
| 3 | `InvalidConfig` | Invalid `config.json` or environment settings |
| 4 | `DaemonUnavailable` | The daemon request couldn't be completed (retryable) |
| 5 | `AgyUnavailable` | agy is missing, not signed in, or an incompatible version (retryable) |
| 6 | `PermissionDenied` | Permission denied: input files, run data, repo hooks, daemon socket or output |
| 7 | `RunNotFound` | No such run or question |
| 8 | `RunConflict` | State conflict: a refused steer, unsafe archive cleanup, queued answers, or unreadable run data |
| 9 | `WorktreeInvalid` | The checkout or worktree can't be used, or dependencies are missing |
| 10 | `RepoHooksUntrusted` | agy can't load the repo's hooks |
| 130 | `Interrupted` | The CLI was interrupted |

On failure stdout stays empty and the error prints once on stderr. With `--json`, the last stderr line is an error envelope with `tag`, `message`, `detail` and `retryable`; an unknown model adds a `candidates` list.

## Troubleshooting

Start with `foreman doctor`. It checks config, which `foreman` is on `PATH`, agy's version, sign-in, protocol, repo hooks and model count, home permissions, orphan worktrees and the daemon build, without starting a turn or a daemon. It exits 0 even when a probe fails, so read every line.

| Doctor says | Fix |
| --- | --- |
| `agy: not installed` | Install agy, or point `AGY_BIN` (or `agyBin`) at it |
| `Signed in: false` | Run `agy` once and sign in, then rerun doctor |
| `Protocol matches: false` | Install the verified agy release or a later one |
| `Repo hooks: refused` | Fix the repo's `.agents/hooks.json`; see [One-time repo setup](#one-time-repo-setup) |
| `Config:` followed by an error | Fix the named key or JSON syntax in `config.json` |
| `Home permissions: unsafe` | Run the `chmod 700` command it prints, or fix the home's ownership |
| `foreman on PATH is this binary: false` | Another build is earlier on `PATH`; reinstall with the copy and rename |
| `Daemon build matches this CLI: false` | The next run command replaces an idle daemon; `foreman daemon stop` stops one by hand |
| `orphan:` lines | Worktrees left behind by a crash or `--keep-worktree`; inspect them before removing anything |

`Daemon: not running` is normal before the first run command starts it.

When a run fails or goes `lost`, read `foreman status`, `foreman result` and `foreman events <name> --verbose` before retrying, and check its worktree. `lost` means supervision ended, so make sure nothing is still writing before you follow up. `unknown` keeps the worktree reserved; don't start another run there. `foreman guide recover` has the full procedure.

Logs live under `$FOREMAN_HOME/logs/`: `daemon.jsonl` for daemon diagnostics, `agy-stderr.log` for agy's stderr, and `agy-acp.log` for agy's own log. Each run's directory has `events.jsonl`, `questions.jsonl`, redacted agy messages in `agy.jsonl` and hand-offs in `turns/<n>.md`. Set `LOG_LEVEL=debug` for more detail.

## Development

[AGENTS.md](AGENTS.md) is the contributor guide and [architecture](docs/architecture.md) covers supervision and storage. The commands, run from the repo root:

| Command | What it does |
| --- | --- |
| `bun install` | Install dependencies and the lefthook git hooks |
| `bun run dev <args>` | Run the CLI from source, with state in `.dev/home` and logs in `logs/` |
| `bun run test` | Vitest unit suite on Node; `bun run test:unit <file>` runs one file |
| `bun run e2e` | Build, then test the compiled binary |
| `bun run lint`, `bun run format` | Biome checks, and Biome formatting with safe fixes |
| `bun run typecheck` | `tsc --noEmit` |
| `bun run build` | Compile `dist/foreman` for this host |
| `bun run check` | Lint, typecheck, unit tests and e2e: the gate before a commit |
| `bun scripts/generate-skill.ts` | Regenerate `skills/foreman/SKILL.md` from `src/guide/skill.ts` |

The test suite never runs real inference. A fake ACP agent in `tests/fixtures/fake-acp-agent/` stands in for agy. `FOREMAN_SMOKE=1 bun run smoke`, after a build, runs real agy turns with your sign-in in temporary repos; `FOREMAN_SMOKE_AGY_MODEL` picks the model (`gemini-4-neon` by default). Smoke is a development tool and stays out of `check`, git hooks and CI.

## License

MIT, inherited from [steamfield/foreman](https://github.com/steamfield/foreman). See [LICENSE](LICENSE).
