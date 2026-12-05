# Changelog

## [Unreleased]

### Removed

- foreman delegates only to agy. The OpenAI provider is gone with everything tied to it: its app-server driver and model catalog, `--tier`, its probes in `foreman doctor`, its environment variables and config keys (a `config.json` that still sets one is invalid, and the error names the key), its repo hook-trust check, and the `contract agy` and `contract tests agy` guide topics, because `contract` and `contract tests` are now the agy templates. A stored run that names another provider is skipped as unreadable, and a run with no provider reads as agy.
- Windows support, the npm packages and `foreman update`. foreman builds from source for macOS and Linux.
- Fields nothing fills any more leave `status --json` and the digest: the service tier, failure hints, hook-block counts, sub-agents and retry state. The monitor drops the matching rows, flags and panes.

### Added

- `--worktree` accepts any linked worktree of a bare repository, so bare-repo layouts with sibling worktrees work.

### Changed

- foreman is verified against agy 1.5.25 and treats it as the minimum. An older agy still starts runs, with a version warning on each new run; later releases pass unless the ACP protocol changes.
- A start with no `--model` and no `defaultModel` runs `gemini-4-neon`, and the question timeout defaults to 100 seconds, the longest agy's 180-second hold allows.
- Exit 10 means agy can't load the repo's hooks.

### Fixed

- `foreman interrupt` no longer waits 30 seconds when agy exits after the cancel; it fails at once with agy's exit code.
- agy shell calls count as open commands, so `foreman monitor` shows a running command instead of marking the run quiet.
- Diagnostic redaction catches a secret pair inside another key's value, such as `agy refused the turn: token=...`.
- A managed start that fails before its first turn with work in the new worktree keeps the worktree and reports the original failure instead of the rollback refusal.
- Resuming an agy run no longer warns that it resumed with a different sandbox.

## [0.6.0] - 2026-12-01

### Added

- Windows x64 support, published as `@steamfield/foreman-win32-x64`. `npm install --global @steamfield/foreman` works from PowerShell, cmd or Git Bash and needs Git for Windows. The daemon listens on a named pipe whose name is kept in `daemon.pipe` under the foreman home, the home defaults to `%USERPROFILE%\.foreman`, and npm's `.cmd` shims for Codex and agy are found through `PATHEXT`. `--setup` runs through `cmd.exe`, environment names match case-insensitively, `foreman doctor` reports home permissions as not checked, and `foreman update` prints the install command to run from a new shell because Windows can't replace a running executable. The printed continuation commands stay in sh syntax, so run them from Git Bash.

### Changed

- foreman finds the files a turn wrote by walking the worktree itself instead of running `find`, with the same pruned directories, on every platform.
- The release workflow checks that every platform package already exists on npm before it builds or publishes anything, and names any package that needs its first manual publish.

## [0.5.1] - 2026-12-01

### Changed

- The contract templates no longer tell delegates to run each new test file three times on its own and then the full suite. Delegates run the tests for the files they changed in one command, rerun only after changing code, filter a mutation check to the tests that should catch it, and report a timeout instead of rerunning it. The orchestrator runs the full gate once when the work lands, so parallel delegates no longer saturate a shared machine with repeated test runs.

## [0.5.0] - 2026-11-30

### Added

- `foreman archive --merged-into <ref>` removes a managed worktree whose branch merged into a landing branch rather than its `--from` ref, with the same clean-worktree and branch checks.
- `foreman doctor` lists the AGENTS.md files Codex loads in the current directory and warns when the repo root has none (Codex doesn't read CLAUDE.md) or when they exceed `project_doc_max_bytes`, past which Codex drops them without saying so.
- The contract templates ask for a Done when line, the entry points that create, update or tear down the changed state, the invalid inputs to handle, and two to four orchestrator-chosen mutations the tests must catch. The implementer may carry a change into sibling code paths outside May change with a note, and continues on reversible choices instead of stopping to ask. The review section can be dropped when the orchestrator reviews with its own reviewer, and `foreman guide review` lists what reviewers look for.
- Every run's opening message tells the delegate not to stop while the task is incomplete and that the task's instructions take precedence over skills and global instruction files.

## [0.4.2] - 2026-11-29

### Fixed

- An agy reviewer no longer hangs waiting on a permission prompt. agy's print mode can only read the worktree and the directories passed with its add-dir flag, so `foreman guide contract agy` now copies the contract into the review directory and points the review prompt at the copy. The Codex templates keep the absolute path.
- Command help text is provider-neutral, and the agy steer documentation matches what agy does.

## [0.4.1] - 2026-11-22

### Fixed

- 0.4.1 is the first published 0.4 release. 0.4.0 was tagged, but its release run stopped on a test race and never reached npm, so everything listed under 0.4.0 ships here.

## [0.4.0] - 2026-11-22

### Added

- foreman can delegate to agy, Google's Antigravity CLI, alongside Codex. The model a start names picks the provider: `foreman start --model gemini-4-neon` runs on agy, a Codex model runs on Codex, and the run keeps its provider for every follow-up. agy runs support questions, steering, interrupts, budgets, follow-ups and resume after a daemon restart, the same commands as Codex runs.
- `foreman models` lists the models each installed provider offers, with their effort levels. A model name that is close but not exact (a missing effort suffix, a typo, a model neither provider lists) is refused with the nearest matches and the command to list them.
- agy runs use agy's own sign-in. foreman strips Gemini and Google API keys from agy's environment and answers agy's permission requests itself by the run's access: read-only runs and hand-off turns refuse edits, and a read-only agy turn that changes the worktree anyway is recorded as failed.
- agy reaches the orchestrator's questions through `foreman mcp-question`, an MCP server foreman passes to each agy session. agy holds a question for a limited time, so an agy run's question timeout is capped below that hold and the cap is recorded as a warning.
- `foreman doctor` reports agy's version, sign-in and protocol next to Codex, and the guide and skill explain agy runs (`foreman guide contract agy`). agy reads committed `.agents/hooks.json` repo hooks; an agy start is refused in a repo whose only hooks are Codex hooks.

### Changed

- An agy run's `run.json` uses storage format 3, so 0.3.x binaries refuse agy runs instead of misreading them. Codex runs keep format 1 and stay readable by older versions.
- When Codex doesn't confirm an interrupt, the run moves to `unknown` with a warning that gives Codex's reason, and a question Codex is still holding stays answerable. When agy doesn't confirm a cancel within 30 seconds, foreman abandons the prompt and the run ends interrupted, ready for a follow-up.
- foreman now checks the Codex protocol against Codex 0.171.0 instead of 0.169.0, so `doctor` and new runs stop warning about a protocol mismatch on 0.171.0. Install it with `npm i -g @openai/codex@0.171.0`; on 0.169.0 you now see that warning instead.

### Fixed

- In `foreman monitor`, the Feed pane header shows its filter once, unfocused detail pane titles stay readable, and the run list keeps a gap between the task and the next column.

## [0.3.1] - 2026-11-17

### Changed

- foreman now checks the Codex protocol against Codex 0.169.0 instead of 0.166.0, so `doctor` and new runs stop warning about a protocol mismatch on 0.169.0. Install it with `npm i -g @openai/codex@0.169.0`; on 0.166.0 you now see that warning instead.

### Fixed

- `foreman status --all` and `status --all --json` now say who interrupted an interrupted run (the orchestrator, the turn budget, repo hooks or foreman monitor), as single-run `status` already did.
- Sub-agent activity from Codex 0.169.0 no longer fails to decode when Codex leaves out the sub-agent's model, effort or timestamps, so `status --all` and the monitor keep tracking those sub-agents.

## [0.3.0] - 2026-11-17

### Added

- `foreman monitor` can act on runs. It opens watching; the first action asks once per session before switching to acting, and `w` goes back to watching. While acting you can answer or defer a question, steer a running turn, send a follow-up, interrupt, archive and mark a run reviewed, with a confirm before interrupt and archive. Ctrl-e edits any text box in `$EDITOR`. While acting, the monitor keeps the running daemon alive; it still never starts or replaces one.
- Actions taken in the monitor are recorded with their source, so a run's events say "from foreman monitor". When the monitor and Claude Code answer the same question, the first answer wins; the monitor's later answer is refused and its draft kept.
- The run list shows task, model, progress and pace columns that drop out as the terminal narrows, pins failed, over-budget and quiet runs to the top, and shows a preview strip for the selected run.
- `/` filters the list, `:` opens a command palette, `g` changes grouping and `h` shows a history of finished and archived runs. A filter never hides a run that is waiting on you without saying so.
- Run detail shows changed files with line counts, a file's diff, the whole diff in `$PAGER`, a timeline, feed filters and search, and a review screen that combines the hand-off, files and diff.
- A first-run screen doubles as the legend for states and glyphs. The layout works at 80 columns, and `NO_COLOR` keeps bold and inverse video so state stays readable without color.
- `foreman monitor --line` prints a compact, passive one-line feed for tmux status bars and one-row panes; `--once` prints the first update and exits.

## [0.2.1] - 2026-11-17

### Fixed

- Test runs no longer leave daemon fixture processes running at full CPU. A fixture daemon that lost the startup lock race, or whose test run crashed, used to spin forever after its parent and temp directory were gone; it now waits for its socket with a deadline and exits once orphaned. No change to the shipped CLI.

## [0.2.0] - 2026-11-16

### Added

- `foreman monitor` opens a live, read-only terminal view of every run across repositories, grouped by repo. Each run shows its state, budget, attention flags and what it is doing right now, with its Codex subagents listed underneath. Pending questions appear at the top with the command to answer them. Enter, or `foreman monitor <name>`, opens a run's detail: task, digest, questions, subagents, a live event feed, the last hand-off and copyable commands. The monitor never starts or keeps alive a daemon. Without a running daemon of this build it shows saved state from disk. Without a terminal, with `--json` or inside a Codex delegate it prints a snapshot instead.
- `foreman status --all` lists every run on the machine in one call, as text or JSON. It suggests next steps only for runs in the current repository; runs in other repos are labelled as supervised by their own session.
- `foreman events <name> --follow` prints a run's events as they happen and exits once the run is no longer active. It never starts a daemon; with none running it prints the saved events and stops.

### Changed

- Run event logs no longer store command output deltas, moderation metadata or diff updates, which made up most of a busy run's log.

### Fixed

- The daemon writes its ownership lock atomically, so another foreman process can no longer read a half-written lock file while a daemon starts.

## [0.1.3] - 2026-11-15

### Added

- `foreman update` installs the latest release with the package manager that installed foreman (npm, bun or pnpm global installs); `--check` only reports. Other installs are told how to update. A failed check or install exits 11 with the package manager's error and a next step.

### Changed

- A usage error leads with what was wrong, such as `Unknown command "updat". Did you mean "update"?`, then points to `--help`. The internal command log record no longer prints above it; it stays in the log file and in `--json` output.

## [0.1.2] - 2026-11-15

### Changed

- Releases publish from CI through npm trusted publishing with provenance, and `bun run release <version>` prepares the version bump. A failed publish now explains its cause and which packages already went out.

## [0.1.1] - 2026-11-15

### Added

- Codex threads are titled `<run> (<repo>)` before the first turn, so Codex and the ChatGPT app no longer name every run after the shared preamble.
- Status and digests name why an interrupted run stopped; a turn budget expiry shows as `budget expired`.

### Changed

- Wait text repeats its outcome above `cursor:` and `next:`, so tailed output and background task previews still show which question or completion woke it.
- Contract templates list only task-specific reading instead of having Codex re-read guidance it already loads.
- The supervise guide points to multi-name `foreman wait` instead of status polling loops.

## [0.1.0] - 2026-11-06

### Added

- `foreman guide [topic]` for the agent workflow and fillable contract templates, with command help covering accepted states, exit codes and examples.
- `foreman skill install` to install or print the bundled thin agent entry point without cloning the repository.
- The `foreman` command for delegating coding tasks to Codex in managed or prepared git worktrees, using the Codex CLI's ChatGPT login.
- A local daemon that keeps runs alive between CLI calls, with replacement of an idle outdated daemon on the next run command after an upgrade.
- Questions during a turn, with explicit or timeout deferral, late answers and corrections.
- Steering, follow-up turns and interruption, with waits and cursors scoped to the named run.
- Run digests, event history and turn hand-offs in text or JSON, including deferred decisions and changes outside the contract's scope.
- Turn budgets, with a read-only hand-off turn when time runs out.
- Repo hook trust checks before a run starts, and interruption of command execution when required project hooks didn't run.
- Archiving of run records, with guarded cleanup of managed worktrees and an option to keep unfinished work.
- Native npm packages for macOS and Linux on arm64 and x64, a `doctor` command and a Claude Code delegation skill.
