/**
 * `crewhaus init` writes exactly these bytes. The goldens under
 * `__fixtures__/init-goldens/` are the spec files `init` writes for every
 * scripted shape (cli, workflow, research), the hybrid scaffold and each
 * provability rung, through the real binary. Any change to what `init` writes
 * shows up here as a byte diff.
 *
 * To record new goldens on purpose: `INIT_GOLDENS_UPDATE=1 bun test
 * apps/cli/src/init-goldens.test.ts`, then say why in the commit.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SRC_DIR = import.meta.dir.replace(/([/\\])dist$/, "$1src");
const CLI_PATH = join(SRC_DIR, "index.ts");
const GOLDENS = join(SRC_DIR, "__fixtures__", "init-goldens");
const UPDATE = process.env["INIT_GOLDENS_UPDATE"] === "1";

const ROOTS: string[] = [];
afterAll(() => {
  for (const root of ROOTS.splice(0)) rmSync(root, { recursive: true, force: true });
});

function freshDir(label: string): string {
  const dir = mkdtempSync(join(tmpdir(), `crewhaus-init-golden-${label}-`));
  ROOTS.push(dir);
  return dir;
}

/** The CLI with an empty HOME, so no installed pricing table or registry row leaks in. */
async function cli(
  args: ReadonlyArray<string>,
  opts: { cwd: string; stdin?: string },
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const home = freshDir("home");
  const proc = Bun.spawn([process.execPath, CLI_PATH, ...args], {
    cwd: opts.cwd,
    env: {
      PATH: process.env["PATH"] ?? "",
      HOME: home,
      CREWHAUS_REGISTRY_ROOT: join(home, "registry"),
      CREWHAUS_WATCHME_ROOT: join(home, "watchme"),
    },
    stdin: opts.stdin !== undefined ? Buffer.from(opts.stdin) : "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { exitCode, stdout, stderr };
}

type Case = {
  readonly id: string;
  readonly args: ReadonlyArray<string>;
  readonly stdin?: string;
};

const CASES: ReadonlyArray<Case> = [
  { id: "cli", args: ["init", "bot"] },
  { id: "cli-hybrid", args: ["init", "bot", "--hybrid"] },
  ...(["off", "cited", "grounded", "checked", "proven"] as const).map((level) => ({
    id: `cli-provability-${level}`,
    args: ["init", "bot", "--provability", level],
  })),
  {
    id: "cli-hybrid-provability-grounded",
    args: ["init", "bot", "--hybrid", "--provability", "grounded"],
  },
  // The scripted questionnaire: name, shape, model, instructions, tools, then
  // the shape's own questions (hybrid on cli, goal on research, the proof rung).
  {
    id: "scripted-cli",
    args: ["init", "--interactive", "--yes", "bot"],
    stdin: "\n\n\nhelp users\n\n\n\n",
  },
  {
    id: "scripted-cli-hybrid",
    args: ["init", "--interactive", "--yes", "bot"],
    stdin: "\n\n\nhelp users\n\nyes\n\n",
  },
  {
    id: "scripted-workflow",
    args: ["init", "--interactive", "--yes", "flow"],
    stdin: "\nworkflow\n\ndo the thing\nread, write\n",
  },
  {
    id: "scripted-research",
    args: ["init", "--interactive", "--yes", "res"],
    stdin: "\nresearch\n\ninvestigate\n\nfind the best framework\n\n",
  },
  {
    id: "scripted-research-proven",
    args: ["init", "--interactive", "--yes", "res"],
    stdin: "\nresearch\n\ninvestigate\n\nfind the best framework\nproven\n",
  },
];

describe("crewhaus init writes the recorded bytes", () => {
  for (const c of CASES) {
    // Each case spawns the CLI once; a loaded CI runner needs more than bun's 5 s.
    test(c.id, async () => {
      const cwd = freshDir(c.id);
      const r = await cli(c.args, { cwd, ...(c.stdin !== undefined ? { stdin: c.stdin } : {}) });
      expect(r.stderr).toBe("");
      expect(r.exitCode).toBe(0);
      const name = c.args.find(
        (a, i) => i > 0 && !a.startsWith("--") && c.args[i - 1] !== "--provability",
      );
      const written = readFileSync(join(cwd, name ?? "", "crewhaus.yaml"), "utf-8");
      const golden = join(GOLDENS, `${c.id}.yaml`);
      if (UPDATE) {
        mkdirSync(GOLDENS, { recursive: true });
        writeFileSync(golden, written);
      }
      expect(existsSync(golden)).toBe(true);
      expect(written).toBe(readFileSync(golden, "utf-8"));
    }, 20_000);
  }

  test("init with an empty environment still writes a spec", async () => {
    const cwd = freshDir("empty-env");
    const proc = Bun.spawn([process.execPath, CLI_PATH, "init", "bot"], {
      cwd,
      env: {},
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(await proc.exited).toBe(0);
    expect(readFileSync(join(cwd, "bot", "crewhaus.yaml"), "utf-8")).toBe(
      readFileSync(join(GOLDENS, "cli.yaml"), "utf-8"),
    );
  }, 20_000);
});
