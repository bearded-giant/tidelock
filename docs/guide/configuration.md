# Configuration

tidelock's optional config file, its environment variables and defaults, and where it keeps run state and logs under TIDELOCK_HOME.

tidelock needs no configuration to run. Settings come from the environment first, then `$TIDELOCK_HOME/config.json`, then built-in defaults. The CLI never reads a `.env` file.

## Config file

`$TIDELOCK_HOME/config.json` (default `~/.tidelock/config.json`) is optional and accepts three keys:

```json
{
  "agyBin": "agy",
  "defaultModel": "gemini-4-neon",
  "logLevel": "info"
}
```

| Key | Meaning |
| --- | --- |
| `agyBin` | agy executable: a name looked up on `PATH`, or a path |
| `defaultModel` | The model `start` uses when `--model` is omitted. It's routed like `--model` |
| `logLevel` | One of `trace`, `debug`, `info`, `warn`, `error`, `fatal`, `none` |

An unknown key, a blank value or invalid JSON makes the file invalid. Commands that need config then fail with exit 3 and a message naming the problem; `tidelock doctor` reports it and still exits 0.

## Environment variables

| Variable | Config key | Default |
| --- | --- | --- |
| `TIDELOCK_HOME` | | `~/.tidelock` |
| `AGY_BIN` | `agyBin` | `agy`, resolved through `PATH` |
| | `defaultModel` | Unset: `gemini-4-neon` |
| `LOG_LEVEL` | `logLevel` | `warn` |
| `TIDELOCK_LOG_FORMAT` | | Pretty stderr; `json` switches to JSON lines |
| `TIDELOCK_LOG_FILE` | | No CLI log file; when set, the CLI also writes JSON records there and the daemon uses it instead of `logs/daemon.jsonl` |
| `AGY_DELEGATE` | | Unset. Any nonblank value marks the process as running inside a delegate, which makes `tidelock monitor` print a snapshot instead of the live view |

`~` is `$HOME`. Blank variables count as unset. Relative paths resolve from the directory you run the command in. tidelock sets `AGY_DELEGATE` in the delegate's environment itself; you don't normally set it.

Start defaults that have no setting: `high` effort, a 60-minute turn budget, a 100-second question timeout and a 60-minute wait timeout. Override them per run with flags; see [Command reference](cli.md#start).

## TIDELOCK_HOME

Everything tidelock keeps lives under one directory, created with mode `0700`:

| Path | Contents |
| --- | --- |
| `config.json` | The optional config file |
| `tidelock.sock` | The daemon's socket |
| `daemon.guard.sqlite`, `daemon.lock` | Daemon ownership: an advisory lock and the owner's PID. Don't delete them |
| `runs/<name>/` | One directory per run; see [How it works](how-it-works.md#storage) |
| `runs/.archive/` | Archived runs |
| `providers/agy/models.json` | agy's cached model catalog |
| `logs/` | Logs, below |

Put it on a local filesystem with working advisory locks, and keep the path short enough that the socket path fits in 104 bytes. Two homes mean two independent daemons: run names are global within a home, not across homes.

## Logs

| File | Written by |
| --- | --- |
| `logs/daemon.jsonl` | Daemon diagnostics (or `TIDELOCK_LOG_FILE` when set) |
| `logs/agy-stderr.log` | agy's stderr |
| `logs/agy-acp.log` | agy's own log |

tidelock rotates the first two past 5 MB; agy manages its own. The CLI logs to stderr. Each command writes one record with the command, exit code, error tag and duration: at debug level on success and error level on failure, filtered by `LOG_LEVEL`. Raise the level with `LOG_LEVEL=debug` when diagnosing a problem.

agy messages for a single run are in `runs/<name>/agy.jsonl`, redacted.

## Executables and versions

tidelock's protocol check is recorded against agy 1.5.25. An older agy still starts runs, with a warning on each new run; newer agy releases pass unless the ACP protocol changes. `tidelock doctor` shows which agy it found, its version and whether the protocol matches.
