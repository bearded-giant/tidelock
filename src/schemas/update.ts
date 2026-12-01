import { Schema } from "effect";

export const InstallMethod = Schema.Literals(["npm", "bun", "pnpm", "npx", "project", "source"]);

export const UpdateResult = Schema.Struct({
  current: Schema.String,
  latest: Schema.String,
  method: InstallMethod,
  action: Schema.Literals(["updated", "current", "available", "manual"]),
  // The install command foreman ran (updated), would run (available) or leaves to the user
  // (manual, where the OS can't replace a running binary); null when it can't update.
  command: Schema.NullOr(Schema.String),
});
