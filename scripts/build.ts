import { mkdir, readFile } from "node:fs/promises";
import { Schema } from "effect";
import { buildIdentity } from "../src/daemon/build";
import { PackageInfo } from "../src/schemas/package";

async function compile(outfile: string, build: string) {
  const child = Bun.spawn(
    [
      process.execPath,
      "build",
      "src/bin.ts",
      // Bun resolves tsconfig paths for the compiled host target.
      "--compile",
      "--minify",
      "--no-compile-autoload-dotenv",
      "--no-compile-autoload-bunfig",
      "--env=disable",
      "--define=COMPILED=true",
      `--define=BUILD=${JSON.stringify(build)}`,
      "--outfile",
      outfile,
    ],
    { stdin: "inherit", stdout: "inherit", stderr: "inherit" },
  );
  const code = await child.exited;
  if (code !== 0) throw new Error(`Build failed (exit ${code})`);
}

async function main(args: string[]) {
  if (args.length > 0) throw new Error("Usage: bun scripts/build.ts");
  Schema.decodeUnknownSync(PackageInfo)(JSON.parse(await readFile("package.json", "utf8")));
  await mkdir("dist", { recursive: true });
  const build = await buildIdentity(process.cwd(), Bun.version);
  await compile("dist/tidelock", build);
}

if (import.meta.main) await main(process.argv.slice(2));
