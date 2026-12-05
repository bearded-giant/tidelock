import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { Schema } from "effect";
import { Method } from "../src/schemas/acp";
import { DaemonResult } from "../src/schemas/daemon";
import { AcpScenario } from "../tests/fixtures/fake-acp-agent/scenario";
import { held } from "../tests/fixtures/fake-acp-agent/scenarios";
import { acpEnvironment } from "../tests/helpers/agy";
import { testTempRoot } from "../tests/helpers/platform";
import { binaryPath } from "./binary-path";

const binary = binaryPath();
const interruptedRow = /\bunit\s+(?:\S+(?: \S+)? · \S+\s+)?interrupted\b/;

function monitor(repo: string, env: Record<string, string>) {
  let output = "";
  const decoder = new TextDecoder();
  const listeners = new Set<() => void>();
  let closeTerminal = () => {};
  const closed = new Promise<void>((resolve) => {
    closeTerminal = resolve;
  });
  const child = Bun.spawn([binary, "monitor"], {
    cwd: repo,
    env,
    timeout: 15_000,
    terminal: {
      cols: 100,
      rows: 30,
      data(_terminal, bytes) {
        output += decoder.decode(bytes, { stream: true });
        for (const notify of listeners) notify();
      },
      exit: () => closeTerminal(),
    },
  });
  const terminal = child.terminal;
  if (!terminal) throw new Error("Expected a Bun PTY");
  const waitFor = async (text: string | RegExp, after = 0) => {
    let notify = () => {};
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        new Promise<void>((resolve, reject) => {
          notify = () => {
            const raw = output.slice(after);
            if (!raw.endsWith("\x1b[?2026l")) return;
            const frame = stripVTControlCharacters(raw);
            if (typeof text === "string" ? frame.includes(text) : text.test(frame)) resolve();
          };
          listeners.add(notify);
          notify();
          timer = setTimeout(
            () => reject(new Error(`No frame matching ${String(text)}:\n${output}`)),
            5_000,
          );
        }),
        child.exited.then((status) => {
          throw new Error(`Monitor exited ${status} waiting for ${text}:\n${output}`);
        }),
      ]);
    } finally {
      clearTimeout(timer);
      listeners.delete(notify);
    }
  };
  const key = (text: string) => {
    const after = output.length;
    terminal.write(text);
    return after;
  };
  return {
    key,
    waitFor,
    async redraw(text: string | RegExp) {
      // Ink paints incremental updates; resizing obtains a fresh, complete visible frame.
      const wider = output.length;
      terminal.resize(101, 30);
      await waitFor("foreman", wider);
      const restored = output.length;
      terminal.resize(100, 30);
      await waitFor(text, restored);
      return stripVTControlCharacters(output.slice(restored));
    },
    async quit() {
      key("q");
      const [status] = await Promise.all([child.exited, closed]);
      expect(status, output).toBe(0);
      expect(output).toContain("\x1b[?1049h");
      expect(output.split("\x1b[?1049l")).toHaveLength(2);
      expect(output).not.toContain("Internal error.");
    },
    async close() {
      child.kill();
      await Promise.all([child.exited, closed]);
      terminal.close();
    },
  };
}

// Every prompt (the start, a steer merged into its turn, a follow-up) holds its turn open until
// foreman cancels it, so s is eligible and the session accepts the interrupted turn's follow-up.
const openTurns = (): AcpScenario => ({ rules: [{ ...held([]), repeat: true }] });

const PromptParams = Schema.Struct({
  sessionId: Schema.String,
  prompt: Schema.Array(Schema.Struct({ type: Schema.String, text: Schema.String })),
});

async function runningRun(
  journey: (fixture: {
    run: (args: string[]) => Promise<string>;
    ui: ReturnType<typeof monitor>;
    untilState: (state: "running" | "interrupted", turn: number) => Promise<void>;
    requests: (method: string) => Promise<unknown[]>;
  }) => Promise<void>,
) {
  const root = await mkdtemp(join(testTempRoot(), "fm-act2-"));
  const repo = join(root, "repo");
  const env = {
    HOME: root,
    FOREMAN_HOME: join(root, "d"),
    ...acpEnvironment(root, join(root, "scenario.json")),
    PATH: `${root}:/usr/bin:/bin`,
    LOG_LEVEL: "none",
    NO_COLOR: "1",
    TERM: "xterm-256color",
  };
  const run = async (args: string[]) => {
    const child = Bun.spawn([binary, ...args], {
      cwd: repo,
      env,
      stdout: "pipe",
      stderr: "pipe",
      timeout: 8_000,
    });
    const [status, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect({ status, stderr }, `${args.join(" ")}\n${stdout}`).toEqual({
      status: 0,
      stderr: "",
    });
    return stdout;
  };
  const status = async () =>
    Schema.decodeUnknownSync(Schema.fromJsonString(DaemonResult))(
      await run(["status", "unit", "--json"]),
    );
  const untilState = async (state: "running" | "interrupted", turn: number) => {
    const deadline = Date.now() + 5_000;
    while (true) {
      const result = await status();
      if (
        result._tag === "Digests" &&
        result.digests[0]?.state === state &&
        result.digests[0]?.turn === turn
      )
        return;
      if (Date.now() >= deadline)
        throw new Error(`Expected unit ${state} turn ${turn}: ${JSON.stringify(result)}`);
    }
  };
  let ui: ReturnType<typeof monitor> | undefined;
  let started = false;
  try {
    await mkdir(repo);
    const git = (args: string[]) => execFileSync("git", args, { cwd: repo, env, stdio: "pipe" });
    git(["init", "-q"]);
    git([
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "--allow-empty",
      "-qm",
      "initial",
    ]);
    const contract = join(root, "contract.md");
    await writeFile(contract, "Keep working until interrupted; accept steers and follow-ups.");
    await writeFile(
      env.FAKE_ACP_SCENARIO,
      Schema.encodeSync(Schema.fromJsonString(AcpScenario))(openTurns()),
    );
    await mkdir(env.FOREMAN_HOME, { mode: 0o700 });
    await writeFile(
      join(env.FOREMAN_HOME, "config.json"),
      JSON.stringify({ defaultModel: "agy:gemini-4-neon" }),
    );
    started = true;
    await run(["start", "unit", "--new-worktree", "--contract", contract, "--write"]);
    await untilState("running", 1);
    ui = monitor(repo, env);
    await ui.waitFor("running");
    const frame = await ui.redraw("◇ watching");
    expect(frame).toContain("unit");
    await journey({
      run,
      ui,
      untilState,
      async requests(method) {
        const Message = Schema.Struct({
          method: Schema.optionalKey(Schema.String),
          params: Schema.optionalKey(Schema.Unknown),
        });
        return (await readFile(env.FAKE_ACP_LOG, "utf8"))
          .trim()
          .split("\n")
          .map((line) => Schema.decodeUnknownSync(Schema.fromJsonString(Message))(line))
          .filter((message) => message.method === method)
          .map((message) => message.params);
      },
    });
  } finally {
    try {
      await ui?.close();
      if (started) {
        const result = await status();
        if (
          result._tag === "Digests" &&
          result.digests.some((run) => ["starting", "running", "waiting"].includes(run.state))
        ) {
          await run(["interrupt", "unit"]);
          const turn = result.digests[0]?.turn;
          if (turn !== undefined) await untilState("interrupted", turn);
        }
      }
    } finally {
      try {
        await run(["daemon", "stop"]);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    }
  }
}

test("compiled monitor steers, interrupts with attribution, then follows up on the same run", async () => {
  await runningRun(async ({ ui, run, untilState, requests }) => {
    // The running header also contains ■; it must not satisfy the interrupted-row wait.
    expect(await ui.redraw("running")).not.toMatch(interruptedRow);
    await ui.waitFor("Switch to acting?", ui.key("s"));
    await ui.waitFor("steer unit", ui.key("y"));
    const steer = "Focus on café";
    await ui.waitFor(steer, ui.key(steer));
    const notice = `steered unit · ${Buffer.byteLength(steer)} bytes`;
    await ui.waitFor(notice, ui.key("\r"));
    expect(await ui.redraw(notice)).toContain("◆ acting");
    const steered = (await requests(Method.prompt)).map((params) =>
      Schema.decodeUnknownSync(PromptParams)(params),
    );
    expect(steered).toHaveLength(2);
    expect(steered[1]?.prompt).toEqual([{ type: "text", text: steer }]);

    await ui.waitFor("Interrupt unit?", ui.key("i"));
    await ui.waitFor("interrupted unit", ui.key("y"));
    await untilState("interrupted", 1);
    const interrupted = Schema.decodeUnknownSync(Schema.fromJsonString(DaemonResult))(
      await run(["status", "unit", "--json"]),
    );
    expect(interrupted).toMatchObject({
      _tag: "Digests",
      digests: [{ name: "unit", state: "interrupted", turn: 1, interruptedBy: "monitor" }],
    });
    expect(await run(["status", "unit"])).toContain("from foreman monitor");
    expect(await requests(Method.cancel)).toHaveLength(1);

    // Wait for the monitor's feed as well as CLI status before opening follow-up.
    await ui.redraw(interruptedRow);
    await ui.waitFor("follow up unit", ui.key("F"));
    const followup = "Continue with the café checks";
    await ui.waitFor(followup, ui.key(followup));
    await ui.waitFor("followed up unit", ui.key("\r"));
    await untilState("running", 2);
    const prompts = (await requests(Method.prompt)).map((params) =>
      Schema.decodeUnknownSync(PromptParams)(params),
    );
    expect(prompts).toHaveLength(3);
    expect(prompts[2]?.prompt).toEqual([{ type: "text", text: followup }]);
    expect(prompts[2]?.sessionId).toBe(prompts[0]?.sessionId);
    await ui.quit();
  });
}, 25_000);

test.each([
  ["n", "n"],
  ["escape", "\x1b"],
])(
  "compiled monitor cancels interrupt with %s and keeps the turn running",
  async (_name, cancel) => {
    await runningRun(async ({ ui, untilState, requests }) => {
      await ui.waitFor("Switch to acting?", ui.key("i"));
      await ui.waitFor("Interrupt unit?", ui.key("y"));
      await ui.waitFor("i interrupt", ui.key(cancel));
      const frame = await ui.redraw("◆ acting");
      expect(frame).toContain("running");
      expect(frame).not.toContain("Interrupt unit?");

      // A successful steer is a round trip after cancellation, without a timing-based absence check.
      await ui.waitFor("steer unit", ui.key("s"));
      const steer = "Keep working after cancel";
      await ui.waitFor(steer, ui.key(steer));
      await ui.waitFor(`steered unit · ${Buffer.byteLength(steer)} bytes`, ui.key("\r"));
      await untilState("running", 1);
      expect(await requests(Method.cancel)).toEqual([]);
      const prompts = (await requests(Method.prompt)).map((params) =>
        Schema.decodeUnknownSync(PromptParams)(params),
      );
      expect(prompts).toHaveLength(2);
      expect(prompts[1]?.prompt).toEqual([{ type: "text", text: steer }]);
      await ui.quit();
    });
  },
  25_000,
);
