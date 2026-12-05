# Getting started

Install foreman, sign in to agy, install the Claude Code skill and run your first delegated task from a clean repository.

You need git, a repository with at least one commit, [Bun 1.4 or newer](https://bun.sh) to build foreman, and agy, Google's Antigravity CLI.

## Install foreman

From a checkout of the foreman repository:

```sh
bun install && bun run build
mkdir -p "$HOME/.local/bin"
cp dist/foreman "$HOME/.local/bin/foreman.new" && mv -f "$HOME/.local/bin/foreman.new" "$HOME/.local/bin/foreman"
```

Copy to a new name and rename it into place, never overwrite the installed binary: on macOS that can get it killed with exit 137. Keep the directory on `PATH`, then check it with `foreman --version`.

## Sign in to agy

Install the Antigravity CLI. foreman is verified against agy 1.5.25 and accepts newer releases; an older agy still starts runs, but each new run carries a version warning. Run it once and sign in with your Google account:

```sh
agy
```

Set `AGY_BIN` when `agy` isn't on `PATH`. foreman uses agy's keyring sign-in, so Gemini API key variables are removed from the delegate's environment.

## Install the Claude Code skill

```sh
foreman skill install
```

This writes `$HOME/.claude/skills/foreman/SKILL.md`, the entry point that tells Claude to run `foreman guide` before its first command in a session. An identical file is left alone. If you edited your copy, inspect it, then replace it with `foreman skill install --force`. Other agents can read the same text from `foreman skill install --print`.

Rerun `foreman skill install` after each upgrade so the skill matches the binary.

## Check the setup

Run doctor from the main checkout of the repo you plan to delegate into:

```sh
foreman doctor
foreman models
```

Doctor checks config, agy, hook trust, home permissions and the daemon without starting a turn or a daemon. It exits 0 even when a probe fails, so read every line. The agy section should show the version, `Signed in: true`, `Protocol matches: true`, `Repo hooks: accepted` and a model count. `agy: not installed` means foreman can't find agy on `PATH` or at `AGY_BIN`.

If doctor shows `Repo hooks: refused`, follow [Repo setup](repo-setup.md) first. `foreman models` lists every model agy offers; see [Models and agy](providers.md).

## Your first delegation

Open Claude Code in the repo and ask:

> Use the foreman skill to delegate this task to Gemini, then review its work.

Name a model (for example "delegate this to gemini-3.8-flash") to pick one other than the default. Claude reads `foreman guide`, fills a contract, starts the run with `--wait` in the background and handles questions as they come.

To try it by hand, write a small contract and start a read-only run:

```sh
contract=$(mktemp /tmp/foreman-contract.XXXXXX)
cat > "$contract" <<'CONTRACT'
Summarize how errors become exit codes in this repo.
- May change: `docs/notes.md`
Report what you found and any open questions.
CONTRACT
foreman start first-run --new-worktree --contract "$contract" --wait
```

Without `--model` the run uses `gemini-4-neon` (or your `defaultModel`). Without `--write` the run is read-only, which on agy means its edit tools are refused. The command returns when the run needs attention. Then:

```sh
foreman result first-run     # the hand-off
foreman archive first-run    # free the name and remove the clean worktree
```

To watch while it works, open `foreman monitor` in another terminal ([Watching runs](monitor.md)). [Delegating a task](delegating.md) covers the full loop.
