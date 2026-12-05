# Repo setup

Commit agy hooks under .agents/, give agy the rules it can't see, and check that tidelock doctor accepts runs in the repository you delegate into.

Do this once per repository, from its main checkout. tidelock never edits hooks for you: when doctor or start refuses because of hooks, fix the hooks file or ask the repo owner.

## Commit an .agents/hooks.json

agy has no trust step. It runs `hooks.json` from `.agents/` (or `.agent/`, `_agents/`, `_agent/`) in the worktree it works in, so the committed copy is the one that matters. tidelock refuses a start with exit 10 when that file doesn't match agy's hook schema, because agy can't load it.

To guard agy with your repo's scripts, add an `.agents/hooks.json` whose `PreToolUse` hooks match agy's tool names: `run_command`, `write_file` and `edit_file`. tidelock's own repo does this with [`.agents/hooks.json`](../../.agents/hooks.json) and an adapter script, [`guard-adapter.sh`](../../.agents/hooks/guard-adapter.sh), that turns agy's hook input into the payload the existing guards expect and denies the call when a guard is missing or fails.

ACP reports no hook runs, so tidelock can't confirm a hook ran during a turn. A command a hook denied shows up as an ordinary failed tool call.

Then check the repo:

```sh
tidelock doctor
```

`Repo hooks: accepted` means start will accept runs here. `refused` comes with the reason agy can't load the file, and `not applicable` means doctor ran outside a git repo. `tidelock start` repeats the check on every start.

## Instructions agy loads itself

agy reads `GEMINI.md` and `AGENTS.md`, walking from the worktree to the repo root, plus `.agents/rules/` and `.agents/skills/`, so a contract doesn't need to repeat them.

Claude Code's path-scoped rules in `.claude/rules/` don't reach agy. Keep a copy of the rules a delegate needs in `.agents/rules/`, or name them in the contract's "Read first" section. A symlink from `.agents/skills` to `.claude/skills` shares skills the same way.

## Before the first start

Start validates more than hooks. A prepared worktree passed with `--worktree` must be its own git root, inside and distinct from the main checkout (or, when the main entry is a bare repository, any of its linked worktrees), and in a repo with `package.json` it needs `node_modules/` or `.pnp.cjs` unless you pass `--skip-deps-check`. With `--new-worktree`, pass `--setup "bun install"` (or your repo's install command) so dependencies exist before the delegate starts. See [Delegating a task](delegating.md#start-a-run).
