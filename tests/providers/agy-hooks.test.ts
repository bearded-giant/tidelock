import { dirname, join } from "node:path";
import { NodeServices } from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import { Effect, FileSystem, type Path, type Scope } from "effect";
import { PermissionDenied, RepoHooksUntrusted } from "../../src/errors";
import { agyHookTrust, findAgyHooks } from "../../src/providers/agy/hooks";

const VALID_HOOKS = JSON.stringify({
  guard: {
    PreToolUse: [
      { matcher: "run_command", hooks: [{ type: "command", command: "./guard.sh", timeout: 10 }] },
    ],
  },
  off: { enabled: false, PreInvocation: [{ command: "./remind.sh" }] },
});

/** A worktree in a temp directory; `files` are relative to its root. */
const repoWith = Effect.fnUntraced(function* (files: { work?: Record<string, string> }) {
  const fs = yield* FileSystem.FileSystem;
  const work = join(yield* fs.makeTempDirectoryScoped(), "work");
  for (const [name, text] of Object.entries(files.work ?? {})) {
    const file = join(work, name);
    yield* fs.makeDirectory(dirname(file), { recursive: true });
    yield* fs.writeFileString(file, text);
  }
  yield* fs.makeDirectory(work, { recursive: true });
  return { fs, work };
});

const run = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path | Scope.Scope>) =>
  effect.pipe(Effect.scoped, Effect.provide(NodeServices.layer));

it.effect.each([".agents", ".agent", "_agents", "_agent"])("finds hooks.json under %s", (dir) =>
  run(
    Effect.gen(function* () {
      const { work } = yield* repoWith({ work: { [`${dir}/hooks.json`]: VALID_HOOKS } });
      expect(yield* findAgyHooks(work)).toBe(join(work, dir, "hooks.json"));
    }),
  ),
);

it.effect("prefers .agents over the other directories", () =>
  run(
    Effect.gen(function* () {
      const { work } = yield* repoWith({
        work: { "_agent/hooks.json": "{}", ".agents/hooks.json": "{}" },
      });
      expect(yield* findAgyHooks(work)).toBe(join(work, ".agents/hooks.json"));
    }),
  ),
);

it.effect("counts a dangling symlink as present and returns null when there is none", () =>
  run(
    Effect.gen(function* () {
      const { fs, work } = yield* repoWith({});
      expect(yield* findAgyHooks(work)).toBeNull();
      yield* fs.makeDirectory(join(work, ".agents"));
      yield* fs.symlink("/nonexistent/hooks.json", join(work, ".agents/hooks.json"));
      expect(yield* findAgyHooks(work)).toBe(join(work, ".agents/hooks.json"));
    }),
  ),
);

// Uses chmod to deny directory reads.
it.effect.skipIf(process.getuid?.() === 0)(
  "reports an unreadable hook directory as PermissionDenied naming the path",
  () =>
    run(
      Effect.gen(function* () {
        const { fs, work } = yield* repoWith({ work: { ".agents/hooks.json": "{}" } });
        yield* fs.chmod(join(work, ".agents"), 0o000);
        const error = yield* findAgyHooks(work).pipe(
          Effect.flip,
          Effect.ensuring(fs.chmod(join(work, ".agents"), 0o755).pipe(Effect.ignore)),
        );
        expect(error).toBeInstanceOf(PermissionDenied);
        expect(error.detail).toMatch(
          new RegExp(
            `^Cannot inspect agy hooks at ${work}/.agents/hooks.json \\(.+\\)\\. Fix the permissions, then run tidelock doctor\\.$`,
          ),
        );
      }),
    ),
);

it.effect("treats a hook directory that is a regular file as no hooks there", () =>
  run(
    Effect.gen(function* () {
      const { work } = yield* repoWith({
        work: { ".agents": "not a directory", "_agents/hooks.json": "{}" },
      });
      expect(yield* findAgyHooks(work)).toBe(join(work, "_agents/hooks.json"));
      const { work: bareWork } = yield* repoWith({ work: { ".agents": "not a directory" } });
      expect(yield* findAgyHooks(bareWork)).toBeNull();
      expect(yield* agyHookTrust(bareWork)).toEqual({ required: false });
      expect(yield* agyHookTrust(work)).toEqual({ required: true });
    }),
  ),
);

it.effect("requires hooks when a valid file exists, in either entry shape", () =>
  run(
    Effect.gen(function* () {
      const { work } = yield* repoWith({ work: { ".agents/hooks.json": VALID_HOOKS } });
      expect(yield* agyHookTrust(work)).toEqual({ required: true });
    }),
  ),
);

it.effect.each([
  { name: "bad JSON", text: "{not json" },
  { name: "a non-object top level", text: "[]" },
  { name: "a non-boolean enabled", text: JSON.stringify({ guard: { enabled: "yes" } }) },
  {
    name: "a handler with no command",
    text: JSON.stringify({ guard: { PreToolUse: [{ hooks: [{}] }] } }),
  },
  { name: "a non-array event", text: JSON.stringify({ guard: { PreToolUse: "x" } }) },
])("refuses a hooks file with $name", ({ text }) =>
  run(
    Effect.gen(function* () {
      const { work } = yield* repoWith({ work: { ".agents/hooks.json": text } });
      const error = yield* agyHookTrust(work).pipe(Effect.flip);
      expect(error).toBeInstanceOf(RepoHooksUntrusted);
      expect(error.detail).toContain(`agy can't load ${join(work, ".agents", "hooks.json")}:`);
      expect(error.detail).toContain("Fix the file, then run tidelock doctor.");
    }),
  ),
);

it.effect("refuses a dangling hooks symlink because agy would fail to load it", () =>
  run(
    Effect.gen(function* () {
      const { fs, work } = yield* repoWith({});
      yield* fs.makeDirectory(join(work, ".agents"));
      yield* fs.symlink("/nonexistent/hooks.json", join(work, ".agents/hooks.json"));
      const error = yield* agyHookTrust(work).pipe(Effect.flip);
      expect(error).toBeInstanceOf(RepoHooksUntrusted);
      expect(error.detail).toContain("it can't be read");
    }),
  ),
);

it.effect("does not require hooks in a repo with none", () =>
  run(
    Effect.gen(function* () {
      const { work } = yield* repoWith({});
      expect(yield* agyHookTrust(work)).toEqual({ required: false });
    }),
  ),
);
