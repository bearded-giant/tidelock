/** The fillable contract for an independent test author, written ahead of the implementer's. */
export const contractTestsText = `# Contract: acceptance tests for {TITLE}

<!-- Claude: copy outside the worktree, fill task placeholders and remove this comment.
Leave REVIEW DIR for the delegate's mktemp output.
Choose a model from foreman models and pass it to foreman start --model. Fill REVIEW MODEL and REVIEW EFFORT
with the model and effort the digest's run: header shows ("<model> on agy, <effort>": the family,
without any agy: prefix or effort suffix), and check them there. When the effort is none (a
model with a fixed effort), delete --effort "{REVIEW EFFORT}" from the review command.
Use foreman start <name> --worktree <path> --contract
<this-file> --write --model <model>, then background the printed next: wait command and follow
each next:.
agy loads GEMINI.md, AGENTS.md, .agents/rules/ and .agents/skills/ itself, walking from the
worktree to the repo root, so don't ask it to read those.
Every file listed below is read before the first edit and resent on every later model call:
list only what this task needs. Fill Entry points, Invalid inputs and Mutations from the code,
and check every name and value you quote against it. If you review the tests with your own
reviewer, delete the Review before hand-off section and hand-off item 7. -->

You are the test author, separate from the implementer.

## Goal

Write failing acceptance tests for {WHAT THE IMPLEMENTER WILL BUILD}. Cover every acceptance
behaviour in the design and the realistic edge cases you identify. {Changed premises and
design items that belong elsewhere rather than in tests.}

## Design

{Quoted design or its path and sections with acceptance behaviours.}

## Interface

{Module paths, exports, signatures, fields, flags and error types from the design, checked
against the existing code. Existing tests and fixtures whose patterns to follow.}

## Entry points, invalid inputs and mutations

- Entry points: {every function or path that creates, updates, re-renders or tears down the
  state under test, such as mount, update, option and theme changes, deferred renders, destroy
  and sibling variants, with the state each must preserve}.
- Invalid inputs: {wrong values the code can receive (unknown enum values, wrong types, empty,
  missing or out-of-range) and the required result for each}.
- Mutations: {two to four specific wrong implementations the tests must reject, chosen by the
  orchestrator}.

Test every behaviour through each entry point that reaches it, and each invalid input. Add
entry points and inputs you find that aren't listed and name them in the hand-off. The
mutations are the bar: an implementation with any one of them must fail at least one test.

## Scope

- May change: {actual test and fixture paths, each in backticks; a directory ends in \`/\`}.
- Must not change: {actual backticked source, existing test and design paths}.
- Locked: {actual backticked paths, or none}.

Only edit the May change paths. Write no implementation code; test fixtures are fine. Ask the
orchestrator if scope or the interface needs to change. Do not edit existing tests, commit,
merge, remove worktrees or clean up the orchestrator's scratch files.

## Read first

- {Existing tests, helpers and fixtures whose patterns to follow.}
- {Testing instructions agy does not load itself, such as CLAUDE.md sections or \`.claude/rules/\`
  files with no copy in \`.agents/rules/\`,
  only where they apply.}

Read anything else when the work reaches it, not up front.

## Skills to apply

{Optional; delete this section if not needed. Name installed skills that must apply, and when,
for example "the testing skill for every test". agy finds them by name.} If a named skill
is not installed, say so in the hand-off and continue with the repo's rules. The repo's testing
rules win where they differ. Report where the skills changed your approach.

## Acceptance and test authoring

Tests must assert behaviour through real interfaces with real project dependencies. Stub a
third-party model or API at its boundary. Automated tests must never run real inference.
Real-model checks are development-only and stay out of the project gate, hooks and CI.

Import new symbols from the module paths the design names. A missing export or wrong result
is an expected failure; a typo or broken fixture is not. Name each test after the behaviour
it checks, and make wrong implementations fail without pinning internal structure.

For interruption tests, make the target block at an observable point before interrupting it.
Wait for a socket, marker file or other condition rather than racing a timer against a fast
process. Use isolated resources per test and resolve symlinks in temp paths where relevant.
Read the function producing an id, digest or path rather than guessing its format. Build
expensive shared artifacts once per test file where possible; compare large artifacts by
digest instead of loading both into buffers.

1. Check every design acceptance item against the code. Follow its intent where its description
   of existing code is wrong, and report the discrepancy. For a reversible ambiguity, take the
   reading most consistent with the design, note it under Decisions and continue; ask only
   about a consequential one. Where a skill's guidance differs from this contract, the
   contract wins.
2. Choose realistic edge cases and write a test for each, alongside the acceptance tests.
3. Run the new test files, filtered to them, in one command. Confirm each new test fails for
   the intended missing behaviour. Run them again only after changing them, not to confirm a
   result. Distinguish failures in files you didn't write from your new expected failures; fix
   fixture or isolation failures.
4. Run lint and typecheck. Missing imports or exports for not-yet-implemented design symbols
   are expected type errors; everything else in your files must be clean. Do not suppress them.

Run these from the worktree root:

\`\`\`sh
{scoped test command for the new test files, all in one run}
{lint command}
{typecheck command}
\`\`\`

Do not run the full suite or the aggregate project gate unless this contract names it. The
orchestrator runs it once after implementation and refactoring; parallel delegates repeating it
can saturate a shared machine. QA the tests as the implementer would: check that their
failure messages identify the missing behaviour and the fixtures reach the intended boundary.

## Do not

- Commit or push, or write implementation code.
- Edit an existing or locked test, weaken an assertion or skip a test to get a different result.
- Disable lint, add a cast or suppress a type error to hide a missing import.
- Add mechanisms the design's tests do not need.
- Edit \`~/.gemini\` config, hooks or sign-in. agy's own conversation and log writes there are
  fine, including during the independent review.
- Mention any repository outside this one in a tracked file. External references are for
  reading only.

## Review before hand-off

Once the tests fail for the right reasons and the other checks are clean as described above,
get one independent review in a fresh agy process. Run it from the worktree root, where agy
loads GEMINI.md, AGENTS.md and \`.agents/\` itself.

Run separate simple commands from the worktree root. First:

\`\`\`sh
mktemp -d
\`\`\`

Keep its printed absolute directory outside the worktree.

The reviewer can't run shell commands, so save the changes and the contract for it with three more plain
commands, replacing \`{REVIEW DIR}\` with that printed absolute path:

\`\`\`sh
git diff HEAD --output="{REVIEW DIR}/changes.diff"
git status --short --untracked-files=all > "{REVIEW DIR}/status.txt"
cp "{ABSOLUTE CONTRACT PATH}" "{REVIEW DIR}/contract.md"
\`\`\`

The copy matters: print mode reads only the worktree and the review directory, and a read
outside them waits for a permission prompt that never shows.

With the file-writing tool, write
\`<review-directory>/prompt.md\`: the body of \`{REPO REVIEWER PATH OR NONE}\` without
frontmatter, if present, then these task instructions:

"Review uncommitted changes and new files in {ABSOLUTE WORKTREE PATH} against base
{BASE BRANCH}. Read the contract at <review-directory>/contract.md first. These are failing
acceptance tests written ahead of implementation. Check that they assert the design's
behaviour, reject wrong implementations and avoid races and coupling to internals, following
the repo's rules, including path-scoped rules (such as \`.claude/rules/\`) covering the changed
files. The diff is in <review-directory>/changes.diff and new files are the ?? lines in <review-directory>/status.txt. Make no edits and run no shell commands, not even git: read files with your file tools. A refused edit or command ends this review. The author ran the checks. Report every real defect with a file:line reference."

Then run this one plain command, filling \`{REVIEW DIR}\` with that printed absolute path:

\`\`\`sh
agy -p "Follow the instructions in {REVIEW DIR}/prompt.md." --add-dir "{REVIEW DIR}" --model "{REVIEW MODEL}" --effort "{REVIEW EFFORT}" --output-format text > "{REVIEW DIR}/review.md" 2> "{REVIEW DIR}/review-errors.txt"
\`\`\`

agy's print mode can't ask for permission. It refuses any edit or shell command the reviewer
tries, writes the reason to \`review-errors.txt\` and exits 0 with an empty \`review.md\`. If
\`review.md\` is empty, read that file and ask the orchestrator; the review did not pass.

Use the literal \`{REVIEW MODEL}\` Claude filled in and verified against the run's digest header,
not an environment variable. Do not wrap these steps in a function, braces, a heredoc or a
script. Read \`review.md\`, fix every finding or explain why it is wrong. Do not edit locked
files to resolve findings; report them. Rerun affected checks after fixes and confirm the
tests still fail for the intended reasons. One review only, with no second pass after fixes.
If the review cannot run, ask the orchestrator rather than claiming it passed.

## Hand-off

Leave everything uncommitted and end with this report, naming files and symbols:

1. Summary: what you wrote, in two or three sentences.
2. Files: each created or changed file and why.
3. Interface the tests assume: every new export, module path and signature, field and flag,
   so the implementer's contract can name and lock them.
4. Tests and edge cases: each new test, the behaviour it pins down, its observed failure reason
   before implementation and whether it failed before the fix (or why not applicable). Map
   each entry point, invalid input and mutation to the tests that cover it.
5. Decisions: choices left open, design discrepancies and where skills changed the approach.
   Name every new mechanism and the acceptance test or contract line that needed it.
6. Checks: each command and result with counts, and the QA you ran and what it showed.
7. Review: the review file's absolute path, each finding and its resolution or dispute.
8. Look closer at: tests or assumptions the orchestrator should examine.
9. Open: unfinished work, blockers and questions.
`;
