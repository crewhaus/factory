/**
 * `crewhaus compile --stage`: the digest a compile into the bundle directory gives, a kept
 * copy, a `prepared` record, and a bundle directory that is byte for byte as it was.
 */
import { afterAll, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { compile } from "@crewhaus/compiler";
import { readDeployments } from "@crewhaus/control-records";
import { keptSpecText, materializeBuild, verifyKept } from "@crewhaus/harness-supervisor";
import { HOME_JOB_COMMAND_ENV } from "@crewhaus/harness-supervisor/job-kinds";
import { runStage } from "./compile-stage";

const CLI_PATH = join(import.meta.dir.replace(/([/\\])dist$/, "$1src"), "index.ts");
const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});
function temp(name: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), `compile-stage-${name}-`)));
  dirs.push(dir);
  return dir;
}

const SPEC = [
  "name: staged",
  "target: cli",
  "agent:",
  "  model: claude-sonnet-4-6",
  "  instructions: Answer briefly.",
  "tools: [read]",
  "",
].join("\n");

function harness(name: string): string {
  const dir = temp(name);
  writeFileSync(join(dir, "crewhaus.yaml"), SPEC);
  return dir;
}

function filesIn(dir: string): Record<string, string> {
  if (!existsSync(dir)) return {};
  return Object.fromEntries(
    readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name))
      .map((path) => [relative(dir, path), readFileSync(path, "utf8")]),
  );
}

const stage = (dir: string, more: Partial<Parameters<typeof runStage>[0]> = {}) =>
  runStage({
    specPath: join(dir, "crewhaus.yaml"),
    yamlText: SPEC,
    bundle: compile(SPEC, { readme: true, specFile: join(dir, "crewhaus.yaml") }),
    check: false,
    env: {},
    ...more,
  });

type Row = Record<string, unknown> & {
  readonly artifact: { digest: string; entry: string; specHash: string; files?: string[] };
};
const rows = (dir: string): Row[] => {
  const read = readDeployments(dir);
  return read.state === "present" ? (read.records as unknown as Row[]) : [];
};
const left = (dir: string): string[] => readdirSync(join(dir, ".crewhaus", "run", "stage"));

async function cli(cwd: string, args: readonly string[]): Promise<{ code: number; out: string }> {
  const proc = Bun.spawn([process.execPath, "--no-install", CLI_PATH, "compile", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, CREWHAUS_REGISTRY_ROOT: temp("registry"), CREWHAUS_NO_REGISTRY: "1" },
  });
  const [out, err] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return { code: await proc.exited, out: out + err };
}

describe("crewhaus compile --stage", () => {
  test("gives the digest a compile into dist/ gives, and leaves no dist/ behind", async () => {
    const staged = harness("digest-staged");
    const got = await cli(staged, ["crewhaus.yaml", "--stage", "--no-register"]);
    expect([got.code, existsSync(join(staged, "dist"))]).toEqual([0, false]);
    const plain = harness("digest-plain");
    expect((await cli(plain, ["crewhaus.yaml", "-o", "dist", "--no-register"])).code).toBe(0);
    const [a, b] = [rows(staged)[0] as Row, rows(plain)[0] as Row];
    expect(a.artifact).toEqual(b.artifact);
    expect([a["state"], a["kept"], b["kept"]]).toEqual(["prepared", true, true]);
    expect(got.out).toContain(`prepared ${String(a["id"])}`);
    expect(left(staged)).toEqual([]);
    // Put in place, it is the bundle the other compile wrote.
    const { digest } = a.artifact;
    expect((await materializeBuild(staged, digest)).state).toBe("restored");
    expect(filesIn(join(staged, "dist"))).toEqual(filesIn(join(plain, "dist")));
    expect(keptSpecText(staged, a.artifact)).toBe(SPEC);
  }, 60_000);

  test("takes no option that writes somewhere else or prints instead", async () => {
    const dir = harness("options");
    for (const [option, value] of [
      ["-o", "dist"],
      ["--emit-ir", ""],
      ["--emit-loop", ""],
      ["--emit-as", "local"],
      ["--watch", ""],
      ["--with-eval-harness", ""],
    ] as const) {
      const got = await cli(dir, [
        "crewhaus.yaml",
        "--stage",
        option,
        ...(value !== "" ? [value] : []),
      ]);
      expect([option, got.code]).toEqual([option, 1]);
      expect(got.out).toContain(`--stage cannot combine with ${option}`);
    }
    expect(existsSync(join(dir, ".crewhaus"))).toBe(false);
  }, 60_000);

  test("leaves the bundle a harness runs byte for byte as it was", async () => {
    const dir = harness("beside");
    mkdirSync(join(dir, "dist"));
    writeFileSync(join(dir, "dist", "agent.ts"), "// the running one\n");
    writeFileSync(join(dir, "dist", "patched.ts"), "// a hook's\n");
    const before = filesIn(join(dir, "dist"));
    expect((await stage(dir)).exitCode).toBe(0);
    expect(filesIn(join(dir, "dist"))).toEqual(before);
    expect(rows(dir)[0]?.artifact.entry).toBe("dist/agent.ts");
  });

  test("a README and a package.json a person wrote are part of it, as of a compile there", async () => {
    const dir = harness("theirs");
    mkdirSync(join(dir, "dist"));
    writeFileSync(join(dir, "dist", "README.md"), "mine\n");
    writeFileSync(join(dir, "dist", "package.json"), '{ "name": "mine" }\n');
    expect((await stage(dir)).exitCode).toBe(0);
    const { digest } = (rows(dir)[0] as Row).artifact;
    expect((await materializeBuild(dir, digest)).state).toBe("restored");
    const now = filesIn(join(dir, "dist"));
    expect([now["README.md"], now["package.json"]]).toEqual(["mine\n", '{ "name": "mine" }\n']);
  });

  test("for a bundle at the harness root it names only its own files, and never the project's", async () => {
    const dir = harness("root");
    const own = '{ "name": "my-project", "scripts": {} }\n';
    writeFileSync(join(dir, "package.json"), own);
    expect((await cli(dir, ["crewhaus.yaml", "-o", ".", "--no-register"])).code).toBe(0);
    expect((await stage(dir)).exitCode).toBe(0);
    const [plain, staged] = rows(dir) as [Row, Row];
    expect(staged.artifact).toEqual(plain.artifact);
    expect(staged.artifact.files).not.toContain("package.json");
    writeFileSync(join(dir, "agent.ts"), "// changed\n");
    expect((await materializeBuild(dir, staged.artifact.digest)).state).toBe("restored");
    expect(readFileSync(join(dir, "package.json"), "utf8")).toBe(own);
  }, 60_000);

  test("--check starts that very build once, and a red one stays kept and says so", async () => {
    for (const [exit, word, code] of [
      [0, "passed", 0],
      [1, "failed", 1],
    ] as const) {
      const dir = harness(`check-${word}`);
      const seen: string[] = [];
      const answer = await stage(dir, {
        check: true,
        runner: async ({ cwd }) => {
          seen.push(...Object.keys(filesIn(cwd)));
          expect(cwd.startsWith(dir)).toBe(false);
          return { exitCode: exit, timedOut: false, stdout: "", stderr: "it broke" };
        },
      });
      expect([word, answer.exitCode]).toEqual([word, code]);
      const [row] = rows(dir) as [Row];
      expect([row["state"], row["kept"], row["startCheck"]]).toEqual(["prepared", true, word]);
      const kept = verifyKept(dir, row.artifact.digest);
      if (kept.state !== "kept") throw new Error("not kept");
      const files = kept.manifest.kept.map((f) => f.path.replace("dist/", "")).sort();
      expect([...new Set(seen)].sort()).toEqual(files);
      if (exit !== 0) expect(answer.errors.join("\n")).toContain("it broke");
    }
  });

  test("Home's job writes its receipt on the record, and nobody else's word does", async () => {
    const cmd = "cmd_01m9d71tf97bs89yc8be9e9zsg";
    for (const [env, says] of [
      [{ [HOME_JOB_COMMAND_ENV]: cmd }, cmd],
      [{ [HOME_JOB_COMMAND_ENV]: "" }, undefined],
      [{ [HOME_JOB_COMMAND_ENV]: "anything" }, undefined],
      [{}, undefined],
    ] as const) {
      const dir = harness("receipt");
      await stage(dir, { env });
      const [row] = rows(dir) as [Row];
      expect([row["preparedCmd"], row["cmd"]]).toEqual([says, undefined]);
    }
  });

  test.skipIf(process.platform === "win32")(
    "a build that cannot be kept is not recorded, and exits 1",
    async () => {
      const dir = harness("not-kept");
      const outside = temp("not-kept-outside");
      mkdirSync(join(dir, ".crewhaus", "run"), { recursive: true });
      symlinkSync(outside, join(dir, ".crewhaus", "run", "artifacts"));
      const answer = await stage(dir);
      expect(answer.exitCode).toBe(1);
      expect(answer.errors.join("\n")).toContain("this build was not kept");
      expect([rows(dir), readdirSync(outside), left(dir)]).toEqual([[], [], []]);
    },
  );

  test("what a stopped compile left goes with a later one; a running one's stays", async () => {
    const dir = harness("swept");
    const at = join(dir, ".crewhaus", "run", "stage");
    for (const name of ["build-old", "build-now"]) mkdirSync(join(at, name), { recursive: true });
    const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
    utimesSync(join(at, "build-old"), old, old);
    await stage(dir);
    expect(left(dir)).toEqual(["build-now"]);
  });
});
