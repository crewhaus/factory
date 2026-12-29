/**
 * `crewhaus create build | rehearse | gates | activate`: the last steps of a setup, each run as
 * the harness's own command in a process of its own, against a model on loopback. Each writes one
 * receipt in the harness's own history, and the session says how it went.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EXIT_FOR_ERROR, mintId } from "@crewhaus/control-contract";
import { readDeployments, readRehearsals } from "@crewhaus/control-records";
import { AREA_RUNTIMES, type LocalIdentity, wireControl } from "@crewhaus/control-service";
import { readSession } from "@crewhaus/creation-engine/session";
import { runThisCli, sayingModel } from "./__test__/this-cli";
import { runCreateCommand } from "./create-cmd";
import { deployInstall } from "./deploy-install-cmd";

const IDENTITY = { user: "sam", host: "laptop" } as unknown as LocalIdentity;
const SLOW = 120_000; // a build and a rehearsal each start this program

const roots: string[] = [];
const tmp = (name: string): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), name)));
  roots.push(dir);
  return dir;
};
let model: ReturnType<typeof sayingModel>;
beforeAll(() => {
  model = sayingModel("I can answer questions about your notes.");
});
afterAll(() => {
  model.stop();
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

function world() {
  const hangarRoot = tmp("create-made-home-");
  const work = tmp("create-made-work-");
  const env = {
    CREWHAUS_REGISTRY_ROOT: join(hangarRoot, "registry"),
    CREWHAUS_HANGAR_ROOT: hangarRoot,
    CREWHAUS_WATCHME_ROOT: join(hangarRoot, "watchme"),
    HOME: hangarRoot,
    ...model.env,
  };
  const control = () =>
    wireControl(
      {
        hangarRoot,
        supervisorFor: () => undefined,
        drainRequest: () => async () => undefined,
        identity: IDENTITY,
        probe: { isAlive: () => true, startTimeMs: () => Date.now() - 1000 },
      },
      { mode: "direct", areas: AREA_RUNTIMES },
    );
  const dir = join(work, "helper");
  return {
    env,
    dir,
    head: (crs: string) => readSession(join(hangarRoot, "creation"), crs).head,
    receipts: () => control().commands.list({ harness: dir }, { limit: 100 }).items,
    create: (argv: readonly string[], runSelf = runThisCli) =>
      runCreateCommand(argv, { env, cwd: work, control, identity: IDENTITY, runSelf }),
    /** The same, typed by a person at a terminal: what it said there first, and its answer. */
    typed: async (argv: readonly string[]) => {
      const told: string[] = [];
      const tell = (line: string) => void told.push(line);
      const out = await runCreateCommand(argv, {
        ...{ env, cwd: work, control, identity: IDENTITY, tell },
        runSelf: runThisCli,
      });
      return { ...out, told };
    },
  };
}

/** Set the harness's keys where a person sets them: its own environment file. */
const setKeys = ({ dir }: ReturnType<typeof world>): void =>
  writeFileSync(
    join(dir, ".env"),
    Object.entries(model.env)
      .map(([name, value]) => `${name}=${value}\n`)
      .join(""),
    { mode: 0o600 },
  );

/** A setup of a single agent, with its harness made. */
async function generated(w: ReturnType<typeof world>): Promise<string> {
  const { lines } = await w.create(["start", "--template", "cli"]);
  const crs = /\b(crs_[0-9a-z]{26})\b/.exec(lines.join("\n"))?.[1] ?? "";
  for (const [question, words] of [
    ["name", "helper"],
    ["purpose", "Answer questions about my notes."],
    ["budget", "5"],
  ] as const) {
    const said = await w.create(["answer", crs, question, words]);
    expect([question, said]).toEqual([question, expect.objectContaining({ exitCode: 0 })]);
  }
  for (const argv of [
    ["agree", crs, "--preset", "prepare"],
    ["generate", crs],
  ]) {
    const out = await w.create(argv);
    expect([argv, out.exitCode, out.lines]).toEqual([argv, 0, expect.any(Array)]);
  }
  return crs;
}

const built = (dir: string) => {
  const read = readDeployments(dir);
  return read.state === "present" ? read.records : [];
};

describe("from a made harness to an activated one", () => {
  test(
    "build, rehearse, look at what is missing, activate",
    async () => {
      const w = world();
      const crs = await generated(w);
      setKeys(w);

      const early = await w.create(["rehearse", crs]);
      expect(early.exitCode).toBe(EXIT_FOR_ERROR.conflict);
      expect(early.lines.join("\n")).toContain(`try: crewhaus create build ${crs}`);

      const build = await w.create(["build", crs]);
      expect(build.lines.join("\n")).toContain("Not checked");
      expect([build.exitCode, build.lines.at(-2)]).toEqual([
        0,
        `  next: crewhaus create rehearse ${crs}`,
      ]);
      expect(built(w.dir)).toHaveLength(1);
      expect(existsSync(join(w.dir, "dist"))).toBe(false);

      const missing = await w.create(["gates", crs]);
      expect(missing.exitCode).toBe(1);
      expect(missing.lines.join("\n")).toMatch(/rehearsal +not done yet/);
      // With nobody at a terminal the build has to be named, and the answer names it.
      const dep = String(built(w.dir)[0]?.["id"]);
      for (const argv of [
        ["activate", crs],
        ["activate", crs, "--json"],
      ]) {
        const blind = await (argv.includes("--json") ? w.typed(argv) : w.create(argv));
        expect([blind.exitCode, blind.lines]).toEqual([
          EXIT_FOR_ERROR.invalid,
          [
            "create activate: say which build to activate",
            `  try: crewhaus create activate ${crs} --deployment ${dep}`,
          ],
        ]);
      }
      const refused = await w.create(["activate", crs, "--deployment", dep]);
      expect(refused.exitCode).toBe(EXIT_FOR_ERROR.conflict);
      expect(refused.lines.join("\n")).toContain("This build was not rehearsed.");
      expect([w.head(crs).state, w.head(crs).steps["activate"]]).toEqual(["generated", "pending"]);

      const rehearsed = await w.create(["rehearse", crs, "--jobs-per-week", "3"]);
      expect([rehearsed.exitCode, rehearsed.lines.join("\n")]).toEqual([
        0,
        expect.stringContaining("I can answer questions about your notes."),
      ]);
      expect(w.head(crs).state).toBe("ready");
      expect(model.asked.length).toBeGreaterThan(0);

      expect(rehearsed.lines).toContain(
        `  next: crewhaus create activate ${crs} --deployment ${dep}`,
      );
      // At a terminal it says which build it takes, and takes that one.
      const active = await w.typed(["activate", crs]);
      expect([active.exitCode, active.told, active.lines[0]]).toEqual([
        0,
        [`activating ${dep}`],
        expect.stringMatching(new RegExp(`^activated ${dep}`)),
      ]);
      expect([w.head(crs).state, w.head(crs).steps["activate"]]).toEqual([
        "activated",
        "succeeded",
      ]);
      expect(built(w.dir)[0]).toMatchObject({ state: "active", gates: "passed", host: "here" });

      // One receipt for each, in the harness's own history, and the refused one says so.
      const kinds = w.receipts().map(({ kind, state }) => `${kind} ${state}`);
      expect(kinds.sort()).toEqual([
        "creation.activate rejected",
        "creation.activate succeeded",
        "creation.build succeeded",
        "creation.generate succeeded",
        "creation.rehearse succeeded",
      ]);
      const [row] = built(w.dir);
      const { id } = w.receipts().find((r) => r.kind === "creation.build") ?? {};
      expect(row?.["preparedCmd"]).toBe(id as never);

      const shown = await w.create(["show", crs]);
      expect(shown.lines.at(-1)).toBe(`next: crewhaus run ${join(w.dir, "crewhaus.yaml")}`);
      const cleaned = await w.create(["cleanup", crs, "--yes", "--confirm-name", "helper"]);
      expect(cleaned.lines.join("\n")).toContain("Retire it instead");
      expect(existsSync(join(w.dir, "crewhaus.yaml"))).toBe(true);
    },
    SLOW,
  );

  test(
    "a harness that was only rehearsed cleans up whole",
    async () => {
      const w = world();
      const crs = await generated(w);
      for (const argv of [
        ["build", crs],
        ["rehearse", crs],
      ]) {
        const out = await w.create(argv);
        expect([argv[0], out.exitCode, out.lines]).toEqual([argv[0], 0, expect.any(Array)]);
      }
      const cleaned = await w.create(["cleanup", crs, "--yes", "--confirm-name", "helper"]);
      expect([cleaned.exitCode, cleaned.lines.filter((l) => l.includes("kept:"))]).toEqual([0, []]);
      expect(existsSync(w.dir)).toBe(false);
    },
    SLOW,
  );

  test(
    "what its owner has to accept is accepted by name, for this setup",
    async () => {
      const w = world();
      const crs = await generated(w);
      setKeys(w);
      const spec = join(w.dir, "crewhaus.yaml");
      const unbounded = readFileSync(spec, "utf8").replace(/^budget:\n(?: .*\n)+/m, "");
      writeFileSync(spec, unbounded);
      await w.create(["build", crs]);
      await w.create(["rehearse", crs]);
      const first = String(built(w.dir)[0]?.["id"]);
      const asked = await w.create(["activate", crs, "--deployment", first]);
      expect(asked.lines.join("\n")).toContain(
        `crewhaus create activate ${crs} --deployment ${first} --ack unbounded-spend --host here`,
      );
      // Another build is made meanwhile: what was said for the first counts for nothing there.
      await w.create(["build", crs]);
      const newer = String(built(w.dir).at(-1)?.["id"]);
      expect(newer).not.toBe(first);
      const said = ["activate", crs, "--deployment", first, "--ack", "unbounded-spend"];
      const receipts = w.receipts().length;
      const changed = await w.create(said);
      expect([changed.exitCode, changed.lines[0], changed.lines[1]]).toEqual([
        EXIT_FOR_ERROR.conflict,
        `create activate: A newer build is there now, ${newer}. You named ${first}, so nothing was activated.`,
        `${newer}:`,
      ]);
      const asJson = await w.create([...said, "--json"]);
      expect(JSON.parse(asJson.lines.join("\n"))).toMatchObject({
        ok: false,
        reason: "build_changed",
        deployment: newer,
        gates: expect.arrayContaining([expect.objectContaining({ gate: "rehearsal" })]),
      });
      expect(w.receipts()).toHaveLength(receipts);
      expect(built(w.dir).some((row) => row["state"] === "active")).toBe(false);
      await w.create(["rehearse", crs]);
      const done = await w.create([
        "activate",
        crs,
        "--deployment",
        newer,
        "--ack",
        "unbounded-spend",
      ]);
      expect(done.exitCode).toBe(0);
      expect(built(w.dir).at(-1)).toMatchObject({ gates: "acknowledged" });
    },
    SLOW,
  );
});

describe("what each refuses", () => {
  test("a rehearsal that ends badly, and a build that says nothing, are failures", async () => {
    const w = world();
    const crs = await generated(w);
    const nothing = async () => ({ exitCode: 1, lines: ["it stopped"] });
    const out = await w.create(["build", crs], nothing);
    expect([out.exitCode, out.lines[0], w.head(crs).steps["build"]]).toEqual([
      EXIT_FOR_ERROR.precondition_failed,
      "it stopped",
      "failed",
    ]);
    expect(w.receipts().find((r) => r.kind === "creation.build")?.state).toBe("failed");
    expect(readRehearsals(w.dir)).toEqual({ state: "absent" });
  }, 30_000); // a generate compiles its spec

  test("words that name nothing, and a server that is not here", async () => {
    const w = world();
    const crs = await generated(w);
    const never = async () => {
      throw new Error("nothing was to run");
    };
    for (const [argv, says] of [
      [["rehearse", crs, "--case", "a", "--input-file", "b"], "not both"],
      [["rehearse", crs, "--case", "../../etc"], "the id of one"],
    ] as const) {
      const out = await w.create(argv, never);
      expect([argv, out.exitCode, out.lines[0]]).toEqual([
        argv,
        EXIT_FOR_ERROR.invalid,
        expect.stringContaining(says),
      ]);
    }
    const server = await w.create(["activate", crs, "--host", "server"], never);
    expect([server.exitCode, server.lines[0]]).toEqual([
      EXIT_FOR_ERROR.unsupported,
      expect.stringContaining("always-on Linux or macOS computer"),
    ]);
    await expect(w.create(["activate", crs, "--ack", "all"], never)).rejects.toThrow(
      "--ack is one of",
    );
    expect(w.receipts().map((r) => r.kind)).toEqual(["creation.generate"]);
  }, 30_000); // a generate compiles its spec
});

describe("deploy _install", () => {
  const JOB = { CREWHAUS_HOME_JOB: "1" };

  test("only Home runs it, and only where a build is active", async () => {
    const dir = tmp("install-none-");
    const run = (env: Record<string, string>, argv: string[] = []) =>
      deployInstall(argv, { env, cwd: dir });
    expect((await run({})).exitCode).toBe(1);
    expect((await run(JOB, ["dist"])).exitCode).toBe(1);
    expect((await run({ ...JOB, CREWHAUS_AGENT_TOOL: "Bash" })).exitCode).toBe(
      EXIT_FOR_ERROR.forbidden,
    );
    expect(await run(JOB)).toEqual({
      lines: ["No build is active here."],
      exitCode: EXIT_FOR_ERROR.conflict,
    });
  });

  test(
    "installs the packages of the active build once, and says why it could not",
    async () => {
      const w = world();
      const crs = await generated(w);
      setKeys(w);
      for (const verb of ["build", "rehearse", "activate"]) await w.typed([verb, crs]);
      expect(w.head(crs).state).toBe("activated");
      // Stands in for `bun`: it notes what it was asked, and installs or fails as it is told.
      const bun = (code: number) => {
        const at = join(tmp("bun-"), "bun");
        const log = `${at}.log`;
        writeFileSync(at, `#!/bin/sh\necho "$@" >> ${log}\necho "no network" >&2\nexit ${code}\n`, {
          mode: 0o755,
        });
        return { bunBin: at, log };
      };
      const env = { ...w.env, ...JOB };
      const bad = bun(1);
      const failed = await deployInstall([], { env, cwd: w.dir, bunBin: bad.bunBin });
      expect([failed.exitCode, failed.lines.join("\n")]).toEqual([
        1,
        expect.stringContaining("no network"),
      ]);
      // Home shows the last line of a job that failed: it says what to run.
      expect(failed.lines.at(-1)).toMatch(/^\S.* In its folder, run: bun install .*--cwd dist$/);
      const good = bun(0);
      const done = await deployInstall([], { env, cwd: w.dir, bunBin: good.bunBin });
      expect(done).toEqual({ lines: ["Its packages are installed."], exitCode: 0 });
      expect(existsSync(good.log)).toBe(true);
    },
    SLOW,
  );
});

test("a session that is not here is refused before anything runs", async () => {
  const w = world();
  for (const verb of ["build", "rehearse", "gates", "activate"]) {
    const out = await w.create([verb, mintId("crs")]);
    expect([verb, out.exitCode]).toEqual([verb, EXIT_FOR_ERROR.not_found]);
  }
});
