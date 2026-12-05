/** The text `tidelock guide` prints: the core workflow and one topic per situation. */
import { contractText } from "./contract";
import { contractTestsText } from "./contract-tests";

export const coreText = `The tidelock CLI delegates coding tasks to agy (Antigravity's Gemini agent) in isolated git worktrees and supervises them through a local daemon.
You write the contract, handle decisions, then review and run the repo's gate before committing or merging.

Pick a model from tidelock models, which lists every id, effort and default, and use the same literal model for start and the contract's review command (replace gemini-4-neon in the example below if needed).
Without --model a run uses defaultModel from config, else gemini-4-neon; effort defaults to high, with low to xhigh by model.
Read-only refuses agy's edit tools but not shell commands, and the run fails if a shell command changed files. It is not a sandbox.

Before delegating:
- Read AGENTS.md, CLAUDE.md and .claude/delegate.md when present. Keep unresolved design decisions with the orchestrator; do small edits yourself.
- Have the tidelock CLI and agy on PATH, agy signed in (run agy once), and a repo with a commit.
- agy runs a committed .agents/hooks.json without a trust step; start refuses when agy can't load it. Run tidelock doctor and read every probe even on exit 0.

The delegation loop (replace doctor-help and the install/gate commands for your repo):
1. tidelock guide contract > /tmp/doctor-help-contract.md
   Fill every task placeholder outside the worktree, including the base branch, absolute contract path, checks and review model. Use tidelock guide contract tests for a test author.
2. tidelock start doctor-help --new-worktree --setup "bun install" --contract /tmp/doctor-help-contract.md --write --model gemini-4-neon --wait
   Run this in the background so you remain available; it returns when the run needs attention: a question, or the turn ending. Meanwhile, tidelock status doctor-help shows its progress and model.
3. tidelock answer doctor-help q1 "The contract's decision" --wait
   Use the actual question id. If it needs a person, use tidelock defer instead. Follow printed next: commands in the background until the turn ends.
4. tidelock result doctor-help
   Read the hand-off, inspect git diff and git status in its worktree, including new files and outside-scope edits. Refactor as needed.
5. Run the repo's gate yourself in that worktree (here: bun run check), then review and commit or merge as requested. Honor instructions to leave work uncommitted.
6. tidelock archive doctor-help
   After merge and a clean worktree, archive records and free the name (add --merged-into <branch> when it merged elsewhere than its --from ref). To retain unfinished work, use --keep-worktree.

Rules:
- Never bypass a guard or hook refusal, or edit agy's config, hooks or sign-in. Ask the user.
- Never commit delegated work without reviewing the diff and running the repo's gate yourself.
- Run waits in the background. Stop every wait or loop you started once its run is archived or replaced.
- Defer questions that need a person; answer the same id later. Progress belongs in the hand-off, not ask_orchestrator calls that pause the delegate.

Read tidelock <command> --help for that command's arguments, flags, defaults, states, exit codes and examples.
Topics:
  tidelock guide contract        Fillable implementation contract
  tidelock guide contract tests  Fillable test-author contract
  tidelock guide supervise       Questions, continuations, waits and parallel runs
  tidelock guide review          Review, refactor, gate, commit and archive
  tidelock guide recover         Failures, budgets, lost supervision and upgrades`;

const superviseText = `Handle attention

Run tidelock status doctor-help for the current state. Follow the printed next: command after each result.
Answer a pending question with tidelock answer doctor-help q1 "Decision" --wait; it resumes the held tool call.
If a person must decide, use tidelock defer doctor-help q1 "Waiting for the owner" --wait immediately.
Deferral or question timeout releases the call so the delegate can do independent work, avoid irreversible steps on the decision and report it under Open.
Questions arrive through tidelock's MCP tool, which agy holds for a limited time: the question timeout is capped below that hold, and its warnings name the cap.

Send the same answer command when the decision arrives, even after timeout, cancellation or supersession.
It includes the original question, steers a running turn or starts a follow-up on an inactive run. Answering again sends a correction.
If the delegate refuses the late steer, answer waits for inactivity and starts the follow-up in the same call.
If another question is pending, answer that id first and include both decisions in its text.
During a budget hand-off, answers queue in acceptance order; answer --wait waits for the delivered answer's turn.
Queued answers block followup, archive, daemon shutdown and name/worktree reuse. After a daemon crash, inspect history and resend undelivered decisions; the queue is not rebuilt.

Change the task

Use tidelock steer doctor-help "Include repo hook trust" --wait only on a running turn with no pending question.
A steer joins the running turn as a second prompt; once the turn has finished, agy refuses it (exit 8), so wait and send a followup. Only answer falls back to a follow-up on its own.
Use tidelock followup doctor-help "Fix the review findings and rerun the gate" --wait on an inactive run with a saved thread and existing worktree.
Explicit steer and followup supersede unanswered questions; their ids still accept late answers.
Use tidelock interrupt doctor-help --wait to stop an active turn or cancel start preflight, then read status before reusing its worktree.
Answer, steer and followup take one message argument or --file, never both. Ask the user only for decisions the contract and repo cannot settle.

Wait and supervise peers

Run every --wait command and tidelock wait --all as a background task so you remain available.
Use tidelock events <name> --follow in a terminal to watch a run live; agents keep using wait.
Follow connects passively: it never starts, replaces or keeps a daemon alive. Without a compatible daemon it prints saved events and one stderr note, then exits 0; tidelock status <name> starts supervision.
Mutation waits target the named run only. Explicit wait --all supervises the current repo and its linked worktrees.
tidelock wait a b returns as soon as any named run needs attention or ends a turn; use it instead of status polling loops or sleeps.
tidelock status --all lists runs across every repo; keep using wait for outcomes rather than polling.
Humans can open tidelock monitor for the live terminal list; agents use status --all.
Do not pipe wait output through head, grep or ||: the outcome line and next: are at its end, and a pipe hides the exit status.
Names are global within TIDELOCK_HOME, including across repos. Parallel tasks need separate worktrees and independent scopes.
Every wait outcome exits 0: events needs attention, timeout means continue the printed command, none means the group has no active runs or unseen attention.
Use the opaque --after cursor in next: commands to avoid repeated attention; an explicit wait timeout is preserved by wait continuations.
An attention timeout bounds waiting only, after setup and mutation delivery. Stop old waits and polling loops once a run is archived or replaced.
Start without waiting returns Started; with waiting it returns Waited with start metadata.
Other mutations normally return Accepted with a cursor (answers include delivery), or Waited with waiting. Cancelling start preflight returns Ok without a cursor or wait.
Deferred questions remain in digests until answered or superseded. A done outcome means the turn ended, not that review passed.`;

const reviewText = `Review and land

1. Run tidelock result doctor-help and read the hand-off. It names the turn; an older hand-off may be the latest available if the new turn wrote none.
2. In the returned worktree, inspect git diff and git status. Read new files too. Compare every changed path with the contract and the digest's outside May change list.
3. Focus on Decisions, Look closer at and files changed outside May change. The bundled contract asks for one independent review in a fresh process of the run's provider.
   If you kept it, read its disputed findings and add no second reviewer; if implementation or that review is missing, send a follow-up contract with tidelock followup doctor-help --file /tmp/doctor-help-followup.md --wait. If you deleted it, run your own reviewer now.
   Whoever reviews looks for what green tests miss: an entry point or sibling variant without the change (search for every function that creates, updates or tears down the same state), state an update drops, invalid input that crashes, tests that still pass with one of the contract's mutations applied (apply one and run them), and contract lines that were wrong about the code.
4. Refactor with your own editing tools so repo hooks see the changes. Match the repo's idioms; remove unnecessary abstractions. Undo only the delegate's out-of-scope edits and preserve others' work.
5. Run the full repo gate yourself in that worktree. Inspect the revised diff, then commit using the repo convention and merge as requested. Honor instructions to leave work uncommitted; the CLI never commits or merges.
6. After merge and a clean worktree, run tidelock archive doctor-help. It preserves records and frees the name. When the branch merged into a landing branch rather than its --from ref, add --merged-into <landing branch>.

Managed cleanup refuses dirty or untracked files, an unexpected branch, or new commits not merged into the source ref.
Use tidelock archive doctor-help --keep-worktree to archive records while retaining unfinished work and its branch.
The CLI never removes a passed prepared worktree or branch; their cleanup belongs to the orchestrator.
Read orphan lines in tidelock status or tidelock doctor after a crash or retained archive. Inspect these worktrees before removing anything.

Scope is a review aid, not a write restriction. Contracts need a line beginning - May change: with backticked repo-relative paths.
A trailing slash covers a directory prefix; * matches within one segment, ** across directories, and literal paths also match suffixes.
Follow-ups retain the original contract's scope. If scope expands, prepare a new run and inspect the existing diff explicitly.`;

const recoverText = `Recover a run

Before retrying, run tidelock status doctor-help, tidelock result doctor-help and tidelock events doctor-help, then inspect its worktree.
Use tidelock events doctor-help --verbose for protocol chatter and token usage; JSON always includes every event in the selected page.
The digest names the run directory. Read its questions, events and turn hand-offs, plus TIDELOCK_HOME/logs/daemon.jsonl, logs/agy-acp.log and logs/agy-stderr.log (default home: ~/.tidelock).
Question and event storage is format 2, and run records are format 3; older binaries refuse those records. Preserve unreadable records and use a compatible version.

Failed and interrupted runs retain edits. If the approach is sound, send a short follow-up contract:
  tidelock followup doctor-help --file /tmp/doctor-help-retry.md --wait
An inactive run needs a saved thread and existing worktree to continue. Without them, inspect and preserve the diff, then start a new run with a new name.
After the same failure twice, stop and ask instead of retrying indefinitely.
Budget expiry interrupts work and requests a read-only hand-off with its own ten-minute budget. The run ends interrupted; a later follow-up restores its configured access.
The hand-off turn refuses edits and allows shell commands, as a read-only run does.
A read-only run fails when an agy edit is refused (agy ends the turn there) or a shell command changed files; follow up with narrower instructions, or use a write run.
Do not assume a hand-off exists if agy or supervision failed.

Lost means supervision ended. Inspect processes and logs before resuming to prevent two writers.
Unknown means execution is unconfirmed and ownership remains reserved. Do not start another writer in that worktree; read status and the recovery diagnostics.
Read resume warnings: agy resumes its session with the question tool and the run's model. Do not promise automatic recovery.
After a daemon crash, inspect question history and resend queued decisions that were not delivered; the in-memory queue is not restored.

Upgrade safely

Rebuild from source, then run tidelock skill install to refresh the entry point (use its help if an edited copy is refused).
On macOS, copy the new binary to a new file in the install directory and rename it over the old one; overwriting the existing inode can cause exit 137.
Stop polling loops using older executables: they can replace an idle new daemon with their old build.
The next run command replaces an idle outdated daemon automatically. A busy daemon stays until its runs finish; a later call retries replacement.
Managed starts and defer are refused while it is outdated and busy. Only questions it still reports pending can be answered; late answers and corrections need the new daemon.
Finish those runs first. Use tidelock daemon stop to stop an idle daemon without starting another; no running daemon is already success.
Run tidelock doctor to compare builds without starting or replacing the daemon. Never work around trust, auth or hook refusals; ask the user.`;

/** Every guide topic by the words that select it. */
export const guideTopics = {
  core: coreText,
  contract: contractText,
  "contract tests": contractTestsText,
  supervise: superviseText,
  review: reviewText,
  recover: recoverText,
};
