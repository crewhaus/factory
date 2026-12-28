/**
 * `crewhaus propose` and `crewhaus plugins publish` through the real command line, with a
 * git and a gh that only write down what they were asked: each command runs once and in
 * order, the pull request's address is the one gh printed, and a command that fails, or a
 * git that never starts, is told as what it is.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CLI_PATH = join(import.meta.dir.replace(/([/\\])dist$/, "$1src"), "index.ts");
const URL = "https://example.invalid/acme/app/pull/41";
const SPEC = (instructions: string): string =>
  `name: hello\ntarget: cli\nagent:\n  model: m\n  instructions: ${instructions}\n`;

const roots: string[] = [];
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

/** A folder with a spec, a changed one and a plugin's manifest, and the two programs in `bin`. */
function setup(git = ""): { root: string; asked: () => string[] } {
  const root = mkdtempSync(join(tmpdir(), "crewhaus-pr-drivers-"));
  roots.push(root);
  mkdirSync(join(root, "bin"));
  mkdirSync(join(root, "registry"));
  writeFileSync(join(root, "crewhaus.yaml"), SPEC("hi"));
  writeFileSync(join(root, "proposed.yaml"), SPEC("hello there"));
  writeFileSync(join(root, "plugin.json"), '{"name":"greeter","version":"1.0.0"}');
  const program = (name: string, body: string): void =>
    writeFileSync(
      join(root, "bin", name),
      `#!/bin/sh\necho "${name} $1 $2" >> '${join(root, "asked")}'\n${body}\n`,
      { mode: 0o755 },
    );
  program("git", `${git}\n[ "$1" = rev-parse ] && echo true\nexit 0`);
  program(
    "gh",
    `echo "Creating pull request" >&2\necho "Warning: 1 uncommitted change"\necho ${URL}`,
  );
  return {
    root,
    asked: () => readFileSync(join(root, "asked"), "utf8").trim().split("\n"),
  };
}

async function runCli(root: string, args: readonly string[], env: Record<string, string> = {}) {
  const proc = Bun.spawn([process.execPath, CLI_PATH, ...args], {
    cwd: root,
    env: {
      PATH: `${join(root, "bin")}:${process.env["PATH"] ?? ""}`,
      HOME: root,
      CREWHAUS_NO_REGISTRY: "1",
      ...env,
    },
    stdin: "ignore",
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

const PROPOSE = ["propose", "proposed.yaml"];
const PUBLISH = ["plugins", "publish", "--manifest", "plugin.json", "--registry", "registry"];

/** POSIX only: the two programs are shell scripts. */
describe.if(process.platform !== "win32")("the drivers that open a pull request", () => {
  for (const [name, args, said] of [
    ["propose", PROPOSE, "[propose] opened PR #41"],
    ["plugins publish", PUBLISH, "[publish] opened PR #41"],
  ] as const) {
    test(`${name}: each command once, in order, and the address gh printed`, async () => {
      const { root, asked } = setup();
      const ran = await runCli(root, args);
      expect({ exitCode: ran.exitCode, stderr: ran.stderr }).toEqual({ exitCode: 0, stderr: "" });
      expect(ran.stdout).toContain(`${said}: ${URL}\n`);
      const commands = asked();
      const adds = commands.filter((command) => command.startsWith("git add "));
      expect(adds.length).toBeGreaterThan(0);
      expect(new Set(adds).size).toBe(adds.length);
      expect(commands).toEqual([
        "git rev-parse --is-inside-work-tree",
        "git checkout -b",
        ...adds,
        "git commit -m",
        "git push -u",
        "gh pr create",
      ]);
    }, 20_000); // slow by construction: the command line is started

    test(`${name}: a push that fails ends it, with what git said`, async () => {
      const { root, asked } = setup('[ "$1" = push ] && { echo "remote: no" >&2; exit 3; }');
      const ran = await runCli(root, args);
      expect(ran.exitCode).toBe(1);
      expect(ran.stderr).toContain("`git push -u origin ");
      expect(ran.stderr).toContain("` failed (exit 3): remote: no");
      expect(asked().filter((command) => command.startsWith("git push"))).toHaveLength(1);
      expect(asked().some((command) => command.startsWith("gh "))).toBe(false);
    }, 20_000); // slow by construction: the command line is started

    test(`${name}: a git that can't run is not told as a folder without a repository`, async () => {
      const { root, asked } = setup('echo "xcrun: error: no tools" >&2; exit 1');
      const ran = await runCli(root, args);
      expect(ran.exitCode).toBe(1);
      expect(ran.stderr).toContain(
        "git gave no answer (git exit 1: xcrun: error: no tools), so no pull request was opened",
      );
      expect(ran.stderr).not.toContain("not inside a git repository");
      expect(asked()).toEqual(["git rev-parse --is-inside-work-tree"]);
    }, 20_000); // slow by construction: the command line is started

    test(`${name}: outside a repository, and without git, it says which of the two it is`, async () => {
      const outside = setup('[ "$1" = rev-parse ] && exit 128');
      const refused = await runCli(outside.root, args);
      expect(refused.exitCode).toBe(1);
      expect(refused.stderr).toContain("not inside a git repository");
      expect(outside.asked()).toEqual(["git rev-parse --is-inside-work-tree"]);

      const { root } = setup();
      const missing = await runCli(root, args, { PATH: join(root, "nothing-here") });
      expect(missing.exitCode).toBe(1);
      expect(missing.stderr).toContain("git gave no answer (");
      expect(missing.stderr).not.toContain("not inside a git repository");
    }, 20_000); // slow by construction: the command line is started twice
  }
});
