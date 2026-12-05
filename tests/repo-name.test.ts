import { describe, expect, it } from "vitest";
import { repoName } from "../src/core/main-checkout";

describe("repoName", () => {
  it("names a plain checkout by its directory", () => {
    expect(repoName("/dev/claude-code-config")).toBe("claude-code-config");
  });

  it("names a bare repo with sibling worktrees by the directory that holds .bare", () => {
    expect(repoName("/dev/ai-platform-wt/.bare")).toBe("ai-platform-wt");
  });

  it("keeps any other bare repo's own name", () => {
    expect(repoName("/srv/git/tool.git")).toBe("tool.git");
  });
});
