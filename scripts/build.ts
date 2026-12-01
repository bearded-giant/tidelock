import { copyFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { Schema } from "effect";
import targets from "../npm/targets.cjs";
import manifest from "../package.json";
import { buildIdentity } from "../src/daemon/build";
import { PackageInfo } from "../src/schemas/package";

type Target = (typeof targets)[number];

async function compile(outfile: string, build: string, target?: Target) {
  const child = Bun.spawn(
    [
      process.execPath,
      "build",
      "src/bin.ts",
      // Bun resolves tsconfig paths for the host and every cross-compiled target.
      "--compile",
      "--minify",
      "--no-compile-autoload-dotenv",
      "--no-compile-autoload-bunfig",
      "--env=disable",
      ...(target ? [`--target=${target.bunTarget}`] : []),
      "--define=COMPILED=true",
      `--define=BUILD=${JSON.stringify(build)}`,
      "--outfile",
      outfile,
    ],
    { stdin: "inherit", stdout: "inherit", stderr: "inherit" },
  );
  const code = await child.exited;
  if (code !== 0) throw new Error(`Build failed for ${target?.id ?? "host"} (exit ${code})`);
}

export function platformManifest(target: Target, version: string) {
  const { id, os, cpu, binary } = target;
  return {
    name: `@steamfield/foreman-${id}`,
    version,
    description: `foreman native binary for ${id}`,
    license: manifest.license,
    repository: manifest.repository,
    os: [os],
    cpu: [cpu],
    files: [`bin/${binary}`, "LICENSE"],
  };
}

async function main(args: string[]) {
  if (args.length > 1 || (args.length === 1 && args[0] !== "--all" && args[0] !== "--npm-host"))
    throw new Error("Usage: bun scripts/build.ts [--all | --npm-host]");

  if (args.length === 0) {
    Schema.decodeUnknownSync(PackageInfo)(JSON.parse(await readFile("package.json", "utf8")));
    await mkdir("dist", { recursive: true });
    const build = await buildIdentity(process.cwd(), Bun.version);
    await compile("dist/foreman", build);
    return;
  }

  const hostId = `${process.platform}-${process.arch}`;
  const selected = args[0] === "--all" ? targets : targets.filter((target) => target.id === hostId);
  if (selected.length === 0) throw new Error(`Unsupported npm build target: ${hostId}`);

  const { version, optionalDependencies } = Schema.decodeUnknownSync(
    Schema.Struct({
      ...PackageInfo.fields,
      optionalDependencies: Schema.Record(Schema.String, Schema.String),
    }),
  )(JSON.parse(await readFile("package.json", "utf8")));
  if (!version) throw new Error("npm builds require a package version");
  const packages = selected.map((target) => {
    const metadata = platformManifest(target, version);
    if (optionalDependencies[metadata.name] !== version)
      throw new Error(`${metadata.name} must use the main package version ${version}`);
    return { target, metadata };
  });
  const build = await buildIdentity(process.cwd(), Bun.version);
  for (const { target, metadata } of packages) {
    const directory = `dist/npm/foreman-${target.id}`;
    const binaryPath = `${directory}/bin/${target.binary}`;
    await mkdir(`${directory}/bin`, { recursive: true });
    // Verify this compile produced the expected filename, even on a rebuild.
    await rm(binaryPath, { force: true });
    await compile(`${directory}/bin/foreman`, build, target);
    if (!(await Bun.file(binaryPath).exists()))
      throw new Error(`Build for ${target.id} did not produce ${binaryPath}`);
    await copyFile("LICENSE", `${directory}/LICENSE`);
    await writeFile(`${directory}/package.json`, `${JSON.stringify(metadata, null, 2)}\n`);
  }
  const main = "dist/npm/foreman";
  await mkdir(`${main}/npm`, { recursive: true });
  for (const file of ["LICENSE", "README.md", "npm/foreman.cjs", "npm/targets.cjs"])
    await copyFile(file, `${main}/${file}`);
  await writeFile(
    `${main}/package.json`,
    `${JSON.stringify(
      {
        name: manifest.name,
        version,
        description: manifest.description,
        license: manifest.license,
        repository: manifest.repository,
        homepage: manifest.homepage,
        bugs: manifest.bugs,
        keywords: manifest.keywords,
        type: manifest.type,
        bin: manifest.bin,
        files: manifest.files,
        engines: manifest.engines,
        optionalDependencies,
      },
      null,
      2,
    )}\n`,
  );
}

if (import.meta.main) await main(process.argv.slice(2));
