# Models and agy

Which models agy lists, how tidelock resolves the one you name, the defaults, and the agy behaviors that shape a run.

agy (Google's Antigravity CLI) is tidelock's only provider. `tidelock start --model <id>` looks the model up in agy's catalog, and the run keeps that model for every later turn. A follow-up can change the effort, but a different model means a new run.

## Listing models

```sh
tidelock models
```

```text
PROVIDER  MODEL                    EFFORTS                DEFAULT EFFORT
agy       gemini-4-neon (default)  low,medium,high,xhigh  high
agy       gemini-3.8-flash         low,medium,high        high
agy       gpt-oss-120b-medium      fixed                  -
```

The output above is trimmed, and the list changes as agy releases models. agy lists `gemini-4-neon`, `gemini-4-argon`, `gemini-4-hydrogen`, `gemini-3.8-flash` and models from other vendors that your account can use. A model marked `fixed` has one built-in effort. When agy isn't available, the output says why, and `--json` returns the same catalog as one value.

## Where the catalog comes from

tidelock runs `agy models` and caches the result at `$TIDELOCK_HOME/providers/agy/models.json`. It refreshes the cache when it's missing, older than a day or from another agy version, and once more when agy doesn't list a requested model and the cache is over an hour old. Because routing reads the catalog instead of matching name patterns, a model agy adds works without a tidelock release. Listing models creates no conversation.

## How a model is resolved

Resolution happens in the CLI before the daemon or a worktree is touched, so a wrong model costs nothing.

1. An `agy:` prefix is dropped. Any other prefix, such as `openai:`, fails as an unknown provider.
2. An exact id agy lists picks that model.
3. An id with an effort suffix (`-low`, `-medium`, `-high`, `-xhigh`) means the family plus that effort, so `--model gemini-4-neon-high` is the same run as `--model gemini-4-neon --effort high`.

An unknown model fails with exit 2 and a near-miss suggestion when there is one. With `--json` the error envelope includes a `candidates` list. A start with no `--model`, no `defaultModel` and no `--effort` sends `gemini-4-neon` without reading the catalog, so a missing agy surfaces from the daemon as exit 5.

## Defaults

| Setting | Default |
| --- | --- |
| Model when `--model` is omitted | `defaultModel` from config, else `gemini-4-neon` |
| Effort | `high` when the model offers it, else its highest effort; none for a fixed-effort model |
| Question timeout | 100 seconds, which is also the longest allowed (agy drops a held question after 180 seconds) |

`defaultModel` goes through the same routing as `--model`.

## Effort

`--effort` sets reasoning effort for the run. agy accepts only the efforts `tidelock models` lists for that family, and an effort that conflicts with a suffixed id (`--model gemini-4-neon-high --effort low`) fails. `followup --effort` changes the effort for that turn and every later one, checked the same way.

## How agy runs behave

| Behavior | What happens |
| --- | --- |
| Read-only runs | agy's edit tools are refused and shell commands are allowed. The run carries a warning and fails if a shell command changed files, so read-only isn't a sandbox |
| Write runs (`--write`) | tidelock allows every permission request |
| A refused permission | agy ends the turn, so tidelock records the run as failed, naming the refused tool |
| Questions | An `ask_orchestrator` tool served by an MCP server tidelock starts per session; agy drops a held call after about 180 seconds |
| Steering | The steer joins the running turn as a second prompt; one that arrives after agy finished the turn is refused with exit 8, so wait and follow up |
| Repo hooks | agy runs the worktree's `.agents/hooks.json`; tidelock can't see hook runs |
| Interrupt | tidelock waits up to 30 seconds for agy to confirm, then abandons the prompt and marks the run interrupted |
| Contract template | `tidelock guide contract`, with a self-review through `agy -p` |

[Repo setup](repo-setup.md) covers hooks, and [How it works](how-it-works.md#agy-sessions) covers the sessions behind them.
