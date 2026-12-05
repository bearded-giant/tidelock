/**
 * The thin Claude Code skill `tidelock skill install` writes. It only points at `tidelock guide`;
 * scripts/generate-skill.ts writes the checked-in copy under skills/tidelock/.
 */
export const skillText = `---
name: tidelock
description: Delegate coding work to agy (Antigravity, serving Gemini models) through tidelock, supervise its questions and progress, then review, refactor, check and commit the work yourself. Use when the user asks for Gemini, agy or delegation, or for substantial implementation, test authoring or mechanical refactors with a clear contract, including independent tasks that can run in parallel.
---

# Delegate through tidelock

Before the first tidelock command in a session, run \`tidelock guide\`. This is required.
Run \`tidelock guide <topic>\` when the situation calls for it, and \`tidelock <command> --help\` for a command's arguments, flags, states, exit codes and examples.

- Never work around a guard or hook refusal, or edit agy's config, hooks or sign-in; ask the user.
- Never commit delegated work without reviewing the diff and running the repo's gate yourself.
- Run \`--wait\` commands as background tasks, and stop any wait or loop you started once its run is archived or replaced.
- A question that needs a person gets \`tidelock defer\`, not a guessed answer; answer it later with the same \`tidelock answer\` command.
`;
