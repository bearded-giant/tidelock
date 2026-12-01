import { expect, it } from "vitest";
import targets from "../npm/targets.cjs";
import manifest from "../package.json";
import { platformManifest } from "../scripts/build";

it("lists exactly the supported platform dependencies at the main version", () => {
  expect(manifest.optionalDependencies).toEqual(
    Object.fromEntries(targets.map(({ id }) => [`@steamfield/foreman-${id}`, manifest.version])),
  );
});

it("targets Bun's Windows x64 compiler and packages its .exe", () => {
  const target = targets.find(({ id }) => id === "win32-x64");
  if (!target) throw new Error("Missing win32-x64 build target");
  expect(target.bunTarget).toBe("bun-windows-x64");
  expect(platformManifest(target, manifest.version)).toEqual({
    name: "@steamfield/foreman-win32-x64",
    version: manifest.version,
    description: "foreman native binary for win32-x64",
    license: manifest.license,
    repository: manifest.repository,
    os: ["win32"],
    cpu: ["x64"],
    files: ["bin/foreman.exe", "LICENSE"],
  });
});
