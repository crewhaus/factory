/**
 * The command line as a process, started the way Home starts a run for someone whose part it
 * did not decide: a verb that acts as this computer's user answers why it does not start,
 * and changes no file. From a person's terminal the same command does its work.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { homeSpawnEnv } from "@crewhaus/harness-supervisor/job-kinds";

const CLI = join(import.meta.dir, "index.ts");
// Each command is a process of its own; CI starts one far slower than a laptop.
const SLOW = 90_000;

let base: string;
let harness: string;
let hangarRoot: string;
let registryRoot: string;

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "crewhaus-person-commands-")));
  harness = join(base, "harness");
  hangarRoot = join(base, "hangar");
  registryRoot = join(base, "registry");
  for (const dir of [harness, hangarRoot, registryRoot, join(base, "home")]) mkdirSync(dir);
  writeFileSync(
    join(harness, "crewhaus.yaml"),
    "name: demo\ntarget: cli\nagent:\n  model: claude-opus-4-7\n  instructions: Help.\n",
  );
  mkdirSync(join(harness, ".crewhaus"));
  writeFileSync(join(harness, ".crewhaus", "kept.txt"), "kept");
});
afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

/** Every file and folder under the test's folder, with each file's bytes. */
function tree(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const entry of readdirSync(base, { recursive: true, withFileTypes: true })) {
    const path = join(entry.parentPath, entry.name);
    out[path.slice(base.length)] = entry.isFile() ? readFileSync(path, "base64") : "";
  }
  return out;
}

async function crewhaus(
  argv: readonly string[],
  extra: Readonly<Record<string, string>> = {},
): Promise<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }> {
  const proc = Bun.spawn([process.execPath, CLI, ...argv], {
    cwd: harness,
    env: {
      PATH: process.env["PATH"] ?? "",
      HOME: join(base, "home"),
      CREWHAUS_HANGAR_ROOT: hangarRoot,
      CREWHAUS_REGISTRY_ROOT: registryRoot,
      // Bun keeps what it compiled under HOME, which is no change of the command's.
      BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
      ...extra,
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

const REASON = "this command was run by Home for someone it did not decide is the owner";

describe("a command that acts as this computer's user", () => {
  for (const argv of [
    ["access", "invite", "--role", "owner", "--home"],
    ["plugins", "grant", "x"],
    ["harness", "adopt", "."],
    ["retire", "crewhaus.yaml"],
    ["daemon", "enable"],
    ["hangar", "open", "--print"],
    ["review", "next"],
    ["rate", "--session", "sess_0123456789abcdef", "--thumbs", "up", "--adjudicate"],
  ]) {
    test(
      `${argv.join(" ")} does not start in a run Home decided for nobody, and changes no file`,
      async () => {
        const before = tree();
        const out = await crewhaus(argv, homeSpawnEnv({}, undefined, {}));
        expect(out.stderr).toContain(REASON);
        expect(out.stderr).toContain("run the command in your own terminal");
        expect(out.stdout).toBe("");
        expect(out.exitCode).toBe(51);
        expect(tree()).toEqual(before);
      },
      SLOW,
    );
  }

  test(
    "starts from a person's terminal, and does its work",
    async () => {
      const invited = await crewhaus(["access", "invite", "--role", "owner", "--home"]);
      expect([invited.exitCode, invited.stderr]).toEqual([0, ""]);
      expect(readFileSync(join(hangarRoot, "access", "invites.jsonl"), "utf8")).toContain("owner");
      expect(existsSync(join(registryRoot, "harnesses.json"))).toBe(false);
      const adopted = await crewhaus(["harness", "adopt", "."]);
      expect(adopted.exitCode).toBe(0);
      expect(readFileSync(join(registryRoot, "harnesses.json"), "utf8")).toContain(harness);
    },
    SLOW,
  );

  test(
    "answers its usage in such a run",
    async () => {
      const before = tree();
      const out = await crewhaus(["access", "--help"], homeSpawnEnv({}, undefined, {}));
      expect(out.exitCode).toBe(0);
      expect(out.stdout).toContain("crewhaus access invite");
      expect(tree()).toEqual(before);
    },
    SLOW,
  );
});
