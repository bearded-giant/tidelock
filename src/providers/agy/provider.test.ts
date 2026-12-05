import { describe, expect, it } from "vitest";
import { supportedAgy, versionWarning } from "./provider";

describe("versionWarning", () => {
  it("accepts the verified agy release and anything newer", () => {
    for (const version of [supportedAgy.version, "1.5.99", "1.6.0", "2.0.0"])
      expect(versionWarning("agy", version)).toBeNull();
  });

  it("warns for an older, unparseable or missing agy version", () => {
    for (const version of ["1.5.13", "1.4.99", "1.5.25-rc.1", "dev", null])
      expect(versionWarning("agy", version)).toContain("compatibility is unverified");
  });

  it("stays silent before agy has reported anything", () => {
    expect(versionWarning("agy", undefined)).toBeNull();
  });
});
