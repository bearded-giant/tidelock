/** The fillable implementation contract Claude copies, fills and passes to foreman start. */
// agy's print mode takes the prompt as the -p argument (stdin is not read) and can't show a
// permission prompt: it refuses the tool, prints nothing and exits 0. Checked against agy 1.5.14.
export const contractText = `# Contract: {TITLE}

<!-- Claude: copy to a scratch file outside the worktree, fill task placeholders and remove
this comment and inapplicable sections. Leave REVIEW DIR for the delegate's mktemp output.
Choose a model from foreman models and pass it to foreman start --model. Fill REVIEW MODEL and REVIEW EFFORT
with the model and effort the digest's run: header shows ("<model> on agy, <effort>": the family,
without any agy: prefix or effort suffix), and check them there. When the effort is none (a
model with a fixed effort), delete --effort "{REVIEW EFFORT}" from the review command.
Start with foreman start <name> --worktree <path> --contract <this-file> --write --model <model>.
Run the printed next: wait command in the background and follow each subsequent next: command.
agy loads GEMINI.md, AGENTS.md, .agents/rules/ and .agents/skills/ itself, walking from the
worktree to the repo root, so don't ask it to read those.
Every file listed below is read before the first edit and resent on every later model call:
list only what this task needs. Fill Entry points, Invalid inputs and Mutations from the code
(search for every function that creates, updates or tears down the changed state), and check
every name, value and data source you quote against the code: a wrong contract is the most
expensive defect. If you review delegated work with your own reviewer, delete the Review
before hand-off section and hand-off item 5. -->

## Goal

{The observable behaviour to add or change, why, and the design path and section or quoted task.}

Done when: {the observable conditions that end the task, such as behaviours a user can see and
the checks below passing}.

## How to work

This contract is the task. Where a skill or a global instruction file says otherwise, the
contract wins; follow the repo's AGENTS.md and rules where the contract is silent. Keep going
until Done when holds: implement, run the checks, read their output, fix, repeat. Don't stop
while the task is incomplete. When something is unclear and the choice is reversible, take the
option most consistent with the goal and the existing code, record it under Decisions and
continue. Ask the orchestrator only for a choice that is hard to reverse, or one the contract
and code both leave open with real consequences. Where the contract disagrees with the code (a
name or value that doesn't exist, a data source it missed), follow the code and the goal's
intent and report the mismatch under Look closer at.

## Read first

- {Design sections and existing files whose patterns to follow, with line ranges where useful.}
- {Instructions agy does not load itself, such as CLAUDE.md sections or \`.claude/rules/\`
  files with no copy in \`.agents/rules/\`,
  only where they apply to this task.}

Read anything else when the work reaches it, not up front.

## Skills to apply

{Optional; delete this section if not needed. Name installed skills that must apply, and when,
for example "the testing skill for every test". agy finds them by name.} If a named skill
is not installed, say so in the hand-off and continue with the repo's rules. Say in the
hand-off where skills changed your approach. The repo's own rules win where they differ.

## Interface

{Signatures, types, schema names, error types and module paths. Cite shared contracts by symbol;
do not rename or redefine them.}

## Entry points

- {Every function or path that creates, updates, re-renders or tears down the state this change
  touches, with its file: for UI code that is mount, update, option and theme changes, deferred
  or scheduled renders and destroy, and each sibling variant (other mount types, adapters,
  callers). Name the state each must preserve, such as focus, selection or pending animations.}

Apply the change to every entry point listed, or say in the hand-off why one doesn't need it.
The list is a floor, not a fence: when you find another path that creates, updates or tears
down the same state, cover it too and name it in the hand-off.

## Invalid inputs

- {Wrong inputs the changed code can receive, each with the required result: unknown enum
  values, wrong types (a number where a string is expected), empty, missing or out-of-range
  values. Results are an error with given text, a fallback or ignoring the value.}

Each listed input gets a test. Input a user or spec author can supply must not crash or throw
an unhandled error, including inputs you find that aren't listed.

## Scope

- May change: {actual repo-relative paths, each in backticks; a directory ends in \`/\`}.
- Must not change: {actual backticked paths, plus any public contracts or other restrictions}.
- Locked: {actual backticked paths of tests another delegate wrote, or none}.

Edit no file outside May change, except to carry this change into a sibling code path the goal
needs (another entry point, variant or caller of code you changed); name each such file and why
under Decisions. Never edit Must not change or Locked paths. Ask the orchestrator only when the
goal needs one of those changed. Make locked tests pass without editing them; report a suspected error.
Do not commit, merge, remove worktrees or clean up the orchestrator's scratch files.

## Acceptance

{Required behaviours and tests. A bug fix starts with a failing regression test.}

Mutations the tests must catch:

- {Two to four specific wrong implementations, chosen by the orchestrator: for example "apply
  the change in mount but not update", "drop focus when the theme changes", "accept an unknown
  value instead of rejecting it".}

For each mutation, make that change in the code, run only the tests that should catch it
(filter by name), confirm at least one fails, then restore the code. A mutation no test catches means a test is missing: add it. Assert the
behaviour a user or caller sees (rendered output, returned values, the whole list or document),
not counts, call counts or object identity.

{For performance work: measure at the target size and report time per phase before optimizing,
unless the contract already identifies the hot path.}

{For a cache, cursor or incremental pass: list every table, setting and file read, with tests
that changing each one invalidates the result.}

Run from the worktree root and iterate until the checks pass:

\`\`\`sh
{scoped test command}
{lint command}
{typecheck command}
\`\`\`

Run only the tests for the files you changed, filtered to them, and pass every file in one
command rather than a loop of separate runs. Run them again only after changing code or tests,
not to confirm a pass. Don't run the full suite or the aggregate gate unless this contract names
it: the orchestrator runs it once when your work lands, and parallel delegates repeating it can
saturate a shared machine. A test that times out is a finding: report it with its duration
rather than rerunning it. Report unrelated failures without weakening or skipping tests. Name
any test file outside your scope that the change could affect.

Tests assert observable behaviour through real project interfaces and dependencies. Stub a
third-party model or API at its boundary. Automated tests must never run real inference.
Real-model checks are development-only and stay out of the project gate, hooks and CI.
Wait for observable conditions rather than sleeping; isolate temp files, ports and state so
the tests work together as well as alone.

Then QA as the first user: build and exercise the changed flow, including realistic failures.
Fix friction, with a regression test before each bug fix, then rerun affected checks. For work
with nothing new to run, explain that and QA what can be exercised.

## Do not

- Commit or push; leave changes for review.
- Disable lint, weaken a test, add a cast or suppress a type error to get green.
- Add features, options, abstractions or mechanisms the goal and acceptance do not need.
- Edit \`~/.gemini\` config, hooks or sign-in. agy's own conversation and log writes there are
  fine, including during the independent review.
- Mention any repository outside this one in a tracked file. External references in the
  contract are for reading only.

## Review before hand-off

Once acceptance checks pass, get one independent review in a fresh agy process and resolve
its findings. Run it from the worktree root, where agy
loads GEMINI.md, AGENTS.md and \`.agents/\` itself.

Use separate simple commands and the file-writing tool, not a shell function, grouped command,
heredoc or generated shell script. Run from the worktree root:

\`\`\`sh
mktemp -d
\`\`\`

Keep the printed absolute directory as the review directory, outside the worktree.

The reviewer can't run shell commands, so save the changes and the contract for it with three more plain
commands, replacing \`{REVIEW DIR}\` with that printed absolute path:

\`\`\`sh
git diff HEAD --output="{REVIEW DIR}/changes.diff"
git status --short --untracked-files=all > "{REVIEW DIR}/status.txt"
cp "{ABSOLUTE CONTRACT PATH}" "{REVIEW DIR}/contract.md"
\`\`\`

The copy matters: print mode reads only the worktree and the review directory, and a read
outside them waits for a permission prompt that never shows.

With the file-writing tool, write \`<review-directory>/prompt.md\` containing, in this order:

1. The body of \`{REPO REVIEWER PATH OR NONE}\` without YAML frontmatter, if present.
2. These task instructions:

   "Review uncommitted changes and new files in {ABSOLUTE WORKTREE PATH} against base
   {BASE BRANCH}. Read the contract at <review-directory>/contract.md first. The diff is in <review-directory>/changes.diff and new files are the ?? lines in <review-directory>/status.txt. Make no edits and run no shell commands, not even git: read files with your file tools. A refused edit or command ends this review.
   The author already ran the checks. Check the
   contract and repo rules, including path-scoped rules (such as \`.claude/rules/\`) covering
   the changed files, and report every real defect with a file:line reference."

Then run one plain command, replacing \`{REVIEW DIR}\` with that printed absolute path:

\`\`\`sh
agy -p "Follow the instructions in {REVIEW DIR}/prompt.md." --add-dir "{REVIEW DIR}" --model "{REVIEW MODEL}" --effort "{REVIEW EFFORT}" --output-format text > "{REVIEW DIR}/review.md" 2> "{REVIEW DIR}/review-errors.txt"
\`\`\`

agy's print mode can't ask for permission. It refuses any edit or shell command the reviewer
tries, writes the reason to \`review-errors.txt\` and exits 0 with an empty \`review.md\`. If
\`review.md\` is empty, read that file and ask the orchestrator; the review did not pass.

\`{REVIEW MODEL}\` is the literal model name Claude filled in and verified against the run's
digest header, not an environment variable. Read the resulting \`review.md\`. Fix every finding
or explain in the hand-off why it is wrong. A finding about a locked file goes to the
orchestrator. A bug finding gets a regression test before the fix, verified to fail without
the fix; a temporary probe does not count. Rerun affected acceptance checks after fixing.
One independent review only; do not review again after the fixes. If the review cannot run,
ask the orchestrator rather than claiming it passed.

## Hand-off

Finish when findings are resolved and acceptance passes, or when blocked. Leave everything
uncommitted and end with this report, naming files and symbols:

1. Summary: what you built, in two or three sentences.
2. Files: each file created or changed and why.
3. Decisions: choices left open, assumptions you made and continued on, deviations and why,
   files changed outside May change, and where skills changed the approach. Name every new
   mechanism and the acceptance test or contract line that needed it.
4. Checks: each command and result with test counts; each new test, the behaviour it pins down
   and whether it failed before the fix (or why not applicable). Each entry point and invalid input and the test that covers it;
   each mutation and the test that failed. Include QA: what you ran, judged and changed.
5. Review: the review file's absolute path, each finding and its resolution or dispute.
6. Look closer at: assumptions, contract mismatches, edge cases or tests the orchestrator
   should examine.
7. Open: unfinished work, blockers and questions.
`;
