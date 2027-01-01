/**
 * `crewhaus create` against a temp Home: a session is started, fed, answered, agreed and
 * generated in one process and picked up in another; every change writes a receipt; names a
 * file or a link supplies print escaped; only Home's owner names the model it asks, and no
 * change runs under an agent's tool.
 */
import { afterAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { hostname, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type LocalIdentity, ensureAccessSetUp, localActorOf } from "@crewhaus/access-control";
import { EXIT_FOR_ERROR, mintId } from "@crewhaus/control-contract";
import {
  appendConnection,
  connectionSubjectDigest,
  readAgreementApprovals,
  readSubjects,
  writeSubjects,
} from "@crewhaus/control-records";
import {
  AREA_RUNTIMES,
  type ControlService,
  fileAgreementApproval,
  wireControl,
} from "@crewhaus/control-service";
import { OUTCOMES, SHAPE_TEMPLATES, generateHarness } from "@crewhaus/creation-engine";
import {
  readFinishedCommands,
  readSession,
  readSources,
  sessionPaths,
} from "@crewhaus/creation-engine/session";
import { HOME_ACCESS_REL, openHangarRegistry, unbindCommand } from "@crewhaus/harness-registry";
import { createProcessOps, writeRunfile } from "@crewhaus/harness-supervisor";
import {
  HOME_JOB_ENV,
  homeSpawnEnv,
  workspaceJobEnv,
} from "@crewhaus/harness-supervisor/job-kinds";
import { CREATION_WORDS } from "./__fixtures__/creation-answers";
import { PLANTED_TEXT, noneRaw, rawMarks } from "./__fixtures__/display-controls";
import { templateRegistry } from "./__fixtures__/template-registry";
import { atDispatch } from "./__test__/at-dispatch";
import { runThisCli } from "./__test__/this-cli";
import { AGENT_TOOL_ENV, runApprovalsCommand } from "./approvals-cmd";
import { type NextOf, nextCommand, runCreateCommand } from "./create-cmd";
import { runCreateJob } from "./create-job";
import { directControl, harnessIdOf, liveHarnessDirs } from "./daemon-cmd";
import { startRefusal } from "./verb-starters";

const IDENTITY = { username: "sam", hostname: "laptop" } as const;
/** Whether a mode closes nothing here: it stops nobody who runs as root, and no folder on Windows. */
const NO_MODES = process.platform === "win32" || process.getuid?.() === 0;
const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});
const tmp = (prefix: string) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  dirs.push(dir);
  return dir;
};

function world() {
  const hangarRoot = tmp("create-cmd-home-");
  const work = tmp("create-cmd-work-");
  const env = {
    CREWHAUS_REGISTRY_ROOT: join(hangarRoot, "registry"),
    CREWHAUS_HANGAR_ROOT: hangarRoot,
    CREWHAUS_WATCHME_ROOT: join(hangarRoot, "watchme"),
    HOME: hangarRoot,
  };
  // A new control service for every command, as a new terminal has.
  const control = (identity: LocalIdentity = IDENTITY): ControlService =>
    wireControl(
      {
        hangarRoot,
        supervisorFor: () => undefined,
        drainRequest: () => async () => undefined,
        identity,
        probe: { isAlive: () => true, startTimeMs: () => Date.now() - 1000 },
      },
      { mode: "direct", areas: AREA_RUNTIMES },
    );
  return {
    hangarRoot,
    work,
    env,
    receipts: () => control().commands.list("workspace", { limit: 100 }).items,
    /** The receipts in a harness's own history. */
    receiptsOf: (harness: string) => control().commands.list({ harness }, { limit: 100 }).items,
    /** Another process's command holds the session: this test's own parent, which is alive. */
    hold: (crs: string, homeJob: boolean) =>
      writeFileSync(
        sessionPaths(join(hangarRoot, "creation"), crs).lease,
        JSON.stringify({
          pid: process.ppid,
          host: hostname(),
          what: "reading your sources",
          at: "",
          token: "t",
          ...(homeJob ? { homeJob } : {}),
        }),
      ),
    create: (argv: readonly string[], extra: Record<string, string> = {}) =>
      atDispatch(["create", ...argv], { ...env, ...extra }, () =>
        runCreateCommand(argv, {
          env: { ...env, ...extra },
          cwd: work,
          control,
          identity: IDENTITY,
          runSelf: runThisCli,
        }),
      ),
    /** The same command typed by someone else, or in another folder. */
    as: (
      argv: readonly string[],
      { identity = IDENTITY, cwd = work }: { identity?: LocalIdentity; cwd?: string },
    ) => runCreateCommand(argv, { env, cwd, control: () => control(identity), identity }),
    /** Generate in `dir` until the named moment, where the process stops. */
    stopAt: async (crs: string, moment: string, dir: string) => {
      const run = generateHarness(join(hangarRoot, "creation"), crs, {
        dir,
        owner: true,
        registry: openHangarRegistry({ env }),
        check: () => [],
        afterResource: (kind) => {
          if (kind === moment) throw new Error("crashed");
        },
      });
      await expect(run).rejects.toThrow("crashed");
    },
  };
}

/** Every file under a folder, in order. */
const filesUnder = (root: string): string[] =>
  readdirSync(root, { recursive: true })
    .map((name) => join(root, String(name)))
    .filter((path) => statSync(path).isFile())
    .sort();

const crsOf = (lines: readonly string[]) =>
  /\b(crs_[0-9a-z]{26})\b/.exec(lines.join("\n"))?.[1] ?? "";

async function ready(w: ReturnType<typeof world>): Promise<string> {
  const crs = crsOf((await w.create(["start", "--outcome", "something-else"])).lines);
  await w.create(["answer", crs, "name", "note", "helper"]);
  await w.create(["answer", crs, "purpose", "Keep", "my", "notes", "tidy."]);
  await w.create(["agree", crs, "--preset", "observe"]);
  return crs;
}

describe("crewhaus create", () => {
  test("a session is started, answered, agreed and generated, each step in a new terminal", async () => {
    const w = world();
    const catalog = (await w.create(["catalog"])).lines.join("\n");
    expect(catalog).toContain("maintain-project");
    expect((await w.create(["list"])).lines[0]).toContain("Nothing is being set up");
    const started = await w.create(["start", "--outcome", "something-else"]);
    expect(started.exitCode).toBe(0);
    const crs = crsOf(started.lines);
    expect((await w.create(["list"])).lines.join("\n")).toContain(crs);
    const asked = (await w.create(["show", crs])).lines.join("\n");
    expect(asked).toContain("no answer yet");
    expect((await w.create(["answer", crs, "name", "helper"])).exitCode).toBe(0);
    const purpose = await w.create(["answer", crs, "purpose", "Keep", "my", "notes", "tidy."]);
    expect(purpose.lines[0]).toBe("Saved.");
    const agreed = await w.create(["agree", crs, "--preset", "prepare"]);
    expect(agreed.lines.join("\n")).toContain("Nothing runs yet");
    const made = await w.create(["generate", crs]);
    expect(made.lines.join("\n")).toContain("Nothing runs yet");
    expect(made.exitCode).toBe(0);
    const dir = join(w.work, "helper");
    expect(readFileSync(join(dir, "crewhaus.yaml"), "utf8")).toContain("Keep my notes tidy.");
    const registry = openHangarRegistry({ env: w.env });
    expect(registry.list().map((entry) => entry.dir)).toEqual([dir]);
    const shown = (await w.create(["show", crs])).lines.join("\n");
    expect(shown).toContain("generated");
    expect(shown).toContain(dir);
  }, 60_000);

  test("every question of every outcome keeps a person's words in the form the spec takes", async () => {
    const w = world();
    for (const { id, questionnaire } of OUTCOMES) {
      const crs = crsOf((await w.create(["start", "--outcome", id])).lines);
      for (const q of questionnaire) {
        const said = CREATION_WORDS[q.id];
        if (said === undefined) throw new Error(`no words for ${q.id}`);
        const out = await w.create(["answer", crs, q.id, ...said.words]);
        expect([id, q.id, out.exitCode, out.lines[0]]).toEqual([id, q.id, 0, "Saved."]);
      }
      const { session } = JSON.parse((await w.create(["show", crs, "--json"])).lines.join("\n"));
      for (const q of session.questions as { id: string; answer?: string }[]) {
        expect([id, q.id, q.answer]).toEqual([id, q.id, CREATION_WORDS[q.id]?.kept]);
      }
    }
  }, 60_000);

  test("an answer that cannot be used exits as invalid and says what would do", async () => {
    const w = world();
    const crs = await ready(w);
    const refused = await w.create(["answer", crs, "budget", "lots"]);
    expect(refused.exitCode).toBe(EXIT_FOR_ERROR.invalid);
    expect(refused.lines.join("\n")).toContain("Give an amount in dollars, like 20.");
    const check = await w.create(["agree", crs, "--check", "npm test && x"]);
    expect(check.exitCode).toBe(EXIT_FOR_ERROR.invalid);
    expect(check.lines.join("\n")).toContain("Give one plain command, like npm test.");
    const shown = (await w.create(["show", crs])).lines.join("\n");
    expect(shown).not.toContain("lots");
  }, 60_000);

  test("generating with a question unanswered exits as invalid and prints the question", async () => {
    const w = world();
    const crs = crsOf((await w.create(["start", "--outcome", "maintain-project"])).lines);
    await w.create(["agree", crs, "--preset", "prepare"]);
    const refused = await w.create(["generate", crs]);
    expect(refused.exitCode).toBe(EXIT_FOR_ERROR.invalid);
    const said = refused.lines.join("\n");
    expect(said).toContain("Some questions still need an answer:");
    for (const q of OUTCOMES.find((o) => o.id === "maintain-project")?.questionnaire ?? []) {
      expect([q.id, said.includes(q.text)]).toEqual([q.id, q.default === undefined]);
    }
    expect(readdirSync(w.work)).toEqual([]);
  }, 60_000);

  test("a harness goes in a folder named for it, in lower case with dashes", async () => {
    const w = world();
    const crs = await ready(w);
    await w.create(["answer", crs, "name", "My", "Harness"]);
    expect((await w.create(["generate", crs])).exitCode).toBe(0);
    expect(readFileSync(join(w.work, "my-harness", "crewhaus.yaml"), "utf8")).toContain(
      "name: My Harness",
    );
  }, 60_000);

  test("what it may do is printed in words, and as settings only under --json", async () => {
    const w = world();
    const crs = crsOf((await w.create(["start", "--outcome", "maintain-project"])).lines);
    for (const [question, answer] of [
      ["purpose", "Keep the dependencies fresh."],
      ["repo", "acme/widgets"],
      ["checks", "bun test"],
    ] as const) {
      await w.create(["answer", crs, question, answer]);
    }
    const said = [
      "  Open pull requests and post updates: Publishes on its own only to acme/widgets on GitHub; anything else asks first",
      "  Checks before a pull request: Opens a pull request on acme/widgets only after bun test and the acceptance check pass",
      "  Where the checks run: Runs your project's checks in a sandbox",
      "  Spending limit: Stops when it has spent $20.00 in model costs",
      "  When it runs on its own: Reads the project every day at 08:00 UTC and writes a report every Monday at 09:00 UTC",
      "  Tools: Can read and change files, run commands, open pull requests, open a copy of the project, run the project's checks, and read and suggest work items",
    ];
    for (const args of [
      ["agree", crs, "--preset", "prepare"],
      ["show", crs],
    ]) {
      const { lines } = await w.create(args);
      for (const line of said) expect(lines).toContain(line);
      expect(lines.join("\n")).not.toMatch(/[{}[\]]|0 8 \* \* \*|prCreate|github:/);
    }
    const raw = (await w.create(["show", crs, "--json"])).lines.join("\n");
    expect(raw).toContain("github:acme/widgets");
    expect(raw).toContain("0 8 * * *");
  }, 60_000);

  test("someone who is not Home's owner gets the safer settings, and only the owner approves the rest", async () => {
    const w = world();
    const owner = { username: "ana", hostname: "laptop" } as const;
    const set = await ensureAccessSetUp(w.hangarRoot, { localActor: localActorOf(owner) });
    if (!set.ok) throw new Error(set.reason);
    const crs = crsOf((await w.create(["start", "--outcome", "maintain-project"])).lines);
    for (const [question, answer] of [
      ["name", "steward"],
      ["purpose", "Keep the dependencies fresh."],
      ["repo", "acme/widgets"],
      ["checks", "bun test"],
    ] as const) {
      await w.create(["answer", crs, question, answer]);
    }
    await w.create(["agree", crs, "--preset", "prepare"]);
    const made = await w.create(["generate", crs]);
    expect({ code: made.exitCode, lines: made.lines }).toMatchObject({ code: 0 });
    const dir = join(w.work, "steward");
    const asked = readAgreementApprovals(dir);
    const [row] = asked.state === "present" ? asked.rows : [];
    if (row === undefined) throw new Error("the owner was never asked");
    const SOMEONE_ELSES = "An owner has to approve some of these settings.";
    const GRANT = `  crewhaus approvals grant ${row.id} --dir ${dir}`;
    const said = async (identity: LocalIdentity) =>
      (await w.as(["show", crs], { identity, cwd: tmp("create-cmd-away-") })).lines;
    expect(made.lines.join("\n")).toContain(SOMEONE_ELSES);
    const theirView = await said(IDENTITY);
    expect(theirView).toContain(SOMEONE_ELSES);
    for (const lines of [made.lines, theirView]) {
      expect(lines.join("\n")).not.toContain("approvals grant");
    }
    const ownersView = await said(owner);
    expect(ownersView).toContain(GRANT);
    expect(ownersView).toContain(`  crewhaus approvals deny ${row.id} --dir ${dir}`);
    const spec = join(dir, "crewhaus.yaml");
    const before = readFileSync(spec, "utf8");

    type Person = { readonly username: string; readonly hostname: string };
    const approvals = async (
      action: string,
      identity: Person,
      flags: Record<string, string | boolean> = {},
      answer?: string,
      { cwd = w.work, ...job }: Record<string, string> = {},
    ) => {
      const out: string[] = [];
      const positional = action === "list" ? [] : [row.id];
      const at = cwd === w.work ? { dir } : {};
      const typed = [
        ...positional,
        ...(cwd === w.work ? ["--dir", dir] : []),
        ...Object.entries(flags).flatMap(([name, value]) =>
          value === true ? [`--${name}`] : [`--${name}`, String(value)],
        ),
      ];
      const refused = await startRefusal(["approvals", action, ...typed], { ...w.env, ...job });
      if (refused !== undefined) return { code: refused.exitCode, text: refused.line };
      const code = await runApprovalsCommand({ positional, flags: { ...at, ...flags } }, action, {
        env: { ...w.env, ...job },
        cwd,
        identity,
        stdout: (text) => void out.push(text),
        stderr: (text) => void out.push(text),
        scopedSessionRoot: () => undefined,
        isTTY: () => answer !== undefined,
        ask: async (question) => {
          out.push(`${readFileSync(spec, "utf8") === before ? "" : "WRITTEN "}${question}`);
          return answer ?? "";
        },
        control: directControl({ env: w.env, identity }),
        registryDirs: () => liveHarnessDirs({ env: w.env }),
        harnessIdOf: (at) => harnessIdOf(at, { env: w.env }),
      });
      return { code, text: out.join("") };
    };
    // A job of Home's runs as this user, whoever asked Home for it.
    for (const action of ["grant", "deny"]) {
      const job = await approvals(action, owner, { yes: true }, undefined, { [HOME_JOB_ENV]: "1" });
      expect(job.code).toBe(EXIT_FOR_ERROR.forbidden);
      expect(job.text).toContain("run by Home for someone it did not decide is the owner");
    }
    const setting = /Open pull requests and post updates: .*acme\/widgets.* \(now: .+\)/;
    const theirs = await approvals("grant", IDENTITY, { yes: true });
    expect(theirs.code).not.toBe(0);
    const unshown = await approvals("show", IDENTITY);
    expect(unshown.text).toContain(row.id);
    expect(unshown.text).not.toContain("acme/widgets");
    for (const action of ["list", "show"]) {
      const shown = await approvals(action, owner);
      expect(shown).toMatchObject({ code: 0 });
      expect(shown.text).toContain(row.id);
      expect(shown.text).toMatch(setting);
      const json = JSON.parse((await approvals(action, owner, { json: true })).text);
      // One line to approve and one to refuse, each typed from anywhere.
      for (const answer of ["grant", "deny"] as const) {
        const lines = shown.text.split("\n").filter((l) => l.includes(`approvals ${answer} `));
        expect(lines).toHaveLength(1);
        expect(lines[0]).toEndWith(`crewhaus approvals ${answer} ${row.id} --dir ${dir}`);
      }
      const inside = await approvals(action, owner, {}, undefined, { cwd: dir });
      expect(inside.text).toContain(`crewhaus approvals grant ${row.id}\n`);
      const one = Array.isArray(json) ? json.find((r: { id: string }) => r.id === row.id) : json;
      expect(one.subject.settings.map((s: { id: string }) => s.id)).toEqual(one.subject.rows);
    }
    // With nobody to ask, and for a script, it takes --yes.
    for (const flags of [{}, { json: true }]) {
      const silent = await approvals("grant", owner, flags);
      expect([silent.code, silent.text.includes("--yes")]).toEqual([EXIT_FOR_ERROR.invalid, true]);
      expect(silent.text).toContain(`crewhaus approvals show ${row.id} --dir ${dir}`);
    }
    const no = await approvals("grant", owner, {}, "n");
    expect(no.code).toBe(1);
    expect(no.text).toMatch(setting);
    expect(no.text).toContain("Approve these settings? [y/N]");
    expect(readFileSync(spec, "utf8")).toBe(before);
    const open = () => {
      const now = readAgreementApprovals(dir);
      return now.state === "present" ? now.rows[0]?.state : now.state;
    };
    expect(open()).toBe("pending");

    // One that is out of date is offered no grant.
    const { approval } = sessionPaths(join(w.hangarRoot, "creation"), crs);
    const frozen = readFileSync(approval, "utf8");
    writeFileSync(approval, "{}");
    expect((await approvals("show", owner)).text).toContain("Out of date");
    const stale = await approvals("grant", owner, { yes: true });
    expect([stale.code === 0, stale.text.includes("out of date")]).toEqual([false, true]);
    expect(stale.text).toContain(`crewhaus approvals deny ${row.id} --dir ${dir}`);
    expect([open(), readFileSync(spec, "utf8") === before]).toEqual(["pending", true]);
    writeFileSync(approval, frozen);

    // A folder that cannot be written keeps the approval; granting again writes it.
    if (!NO_MODES) {
      chmodSync(dir, 0o500);
      try {
        const kept = await approvals("grant", owner, { yes: true });
        expect(kept.code).toBe(EXIT_FOR_ERROR.unavailable);
        expect(kept.text).toContain("Your approval is kept");
        expect([open(), readFileSync(spec, "utf8") === before]).toEqual(["granted", true]);
        expect((await approvals("list", owner)).text).toContain("granted, not written yet");
        // Granted already, it can be granted again and no longer refused.
        const waiting = (await said(owner)).join("\n");
        expect([waiting.includes("approvals grant"), waiting.includes("approvals deny")]).toEqual([
          true,
          false,
        ]);
      } finally {
        chmodSync(dir, 0o700);
      }
    }
    // The line `create show` prints names the folder, so it is typed from anywhere.
    const line = (await said(owner)).find((l) => l.includes("approvals grant")) ?? "";
    const [, named, at] = / grant (dec_\S+) --dir (.+)$/.exec(line) ?? [];
    expect([named, at]).toEqual([row.id, dir]);
    const owners = await approvals("grant", owner, {}, "y");
    expect(owners).toMatchObject({ code: 0 });
    expect(owners.text).not.toContain("WRITTEN");
    expect(readFileSync(spec, "utf8")).not.toBe(before);
    expect(open()).toBe("consumed");
    // Settled, it waits for nobody.
    const after = (await said(owner)).join("\n");
    expect(after).not.toContain("approvals grant");
    expect(after).not.toContain(SOMEONE_ELSES);
  }, 60_000);

  test("what the owner did not approve is named, and what the harness does is what it was made with", async () => {
    const w = world();
    const owner = { username: "ana", hostname: "laptop" } as const;
    const set = await ensureAccessSetUp(w.hangarRoot, { localActor: localActorOf(owner) });
    if (!set.ok) throw new Error(set.reason);
    const crs = crsOf((await w.create(["start", "--outcome", "maintain-project"])).lines);
    for (const [question, answer] of [
      ["name", "steward"],
      ["purpose", "Keep the dependencies fresh."],
      ["repo", "acme/widgets"],
      ["checks", "bun test"],
    ] as const) {
      await w.create(["answer", crs, question, answer]);
    }
    await w.create(["generate", crs]);
    const dir = join(w.work, "steward");
    const asked = readAgreementApprovals(dir);
    const ref = asked.state === "present" ? (asked.rows[0]?.id as string) : "";
    const actor = { kind: "local" as const, identity: owner };
    const denied = await directControl({ env: w.env, identity: owner }).decisions.resolve({
      harnessDir: dir,
      ref,
      choice: "deny",
      actor,
      via: "cli",
    });
    expect(denied.outcome).toBe("decided");
    const { lines } = await w.create(["show", crs]);
    const refused = lines.filter((line) => line.startsWith("  The owner did not approve: "));
    expect(refused).toHaveLength(1);
    expect(refused[0]).toContain("Open pull requests and post updates");
    expect(lines.join("\n")).not.toContain("Publishes on its own only to acme/widgets");
  }, 60_000);

  test("every change writes a receipt, and a refused one says so there", async () => {
    const w = world();
    const crs = await ready(w);
    const refused = await w.create(["answer", crs, "nothing-asks-this", "x"]);
    expect(refused.exitCode).toBe(EXIT_FOR_ERROR.not_found);
    const rows = w.receipts().map((r) => `${r.kind} ${r.state}`);
    expect(rows.filter((row) => row === "creation.answer succeeded")).toHaveLength(2);
    expect(rows).toContain("creation.start succeeded");
    expect(rows).toContain("creation.answer rejected");
  }, 60_000);

  test("a busy session is a conflict that writes no receipt, and a cancel says who can stop it", async () => {
    const w = world();
    const crs = await ready(w);
    const before = w.receipts().length;
    const said = async (argv: readonly string[]) => {
      const out = await w.create(argv);
      expect([argv[0], out.exitCode]).toEqual([argv[0], EXIT_FOR_ERROR.conflict]);
      return out.lines.join("\n");
    };
    w.hold(crs, false);
    for (const argv of [
      ["generate", crs],
      ["answer", crs, "name", "other"],
      ["discover", crs],
    ]) {
      expect(await said(argv)).toBe(
        `create ${argv[0]}: This setup is busy: reading your sources. Try again when it is done.`,
      );
    }
    expect(await said(["cancel", crs])).toBe(
      "create cancel: This setup is busy: reading your sources. Wait for it, or stop it there, then cancel.",
    );
    w.hold(crs, true);
    expect(await said(["cancel", crs])).toBe(
      `create cancel: Home is reading this setup's sources. Cancel it there, or run: crewhaus api creation.cancel --param crs=${crs}`,
    );
    expect(w.receipts()).toHaveLength(before);
    expect(readSession(join(w.hangarRoot, "creation"), crs).head.state).toBe("open");
  }, 60_000);

  test("every change the session made names its receipt there, and what made a harness is in its history too", async () => {
    const w = world();
    const crs = await ready(w);
    writeFileSync(join(w.work, "notes.txt"), "Notes.");
    const csrc =
      /csrc_[0-9a-z]+/.exec((await w.create(["add", crs, "notes.txt"])).lines[0] ?? "")?.[0] ?? "";
    await w.create(["add", crs, "https://docs.example.com/a"]);
    for (const argv of [
      ["exclude", crs, csrc],
      ["reflect", crs],
      ["resume", crs],
      ["generate", crs],
      ["cleanup", crs],
      ["cancel", crs],
    ]) {
      const out = await w.create(argv);
      expect([argv[0], out.exitCode]).toEqual([argv[0], 0]);
    }
    const root = join(w.hangarRoot, "creation");
    const finished = readFinishedCommands(root, crs).map((row) => `${row.cmd} ${row.kind}`);
    const done = w.receipts().filter((r) => r.state === "succeeded");
    expect(finished.sort()).toEqual(done.map((r) => `${r.id} ${r.kind}`).sort());
    expect(new Set(done.map((r) => r.kind)).size).toBe(11);
    const dir = readSession(root, crs).head.harness?.dir ?? "";
    expect(w.receiptsOf(dir).map((r) => [r.kind, r.state, r.target])).toEqual([
      ["creation.generate", "succeeded", `home/harness/${harnessIdOf(dir, { env: w.env })}`],
    ]);
  }, 60_000);

  test("a session whose maker stopped is resumed, cancelled, and cleaned up only when told", async () => {
    const w = world();
    const crs = await ready(w);
    const resumed = await w.create(["resume", crs]);
    expect(resumed.lines.join("\n")).toContain("crewhaus create generate");
    await w.create(["generate", crs, "--dir", "made"]);
    const dir = join(w.work, "made");
    expect(existsSync(dir)).toBe(true);
    const plan = await w.create(["cleanup", crs]);
    expect(plan.lines.join("\n")).toContain("This would remove");
    expect(plan.lines.join("\n")).toContain("--yes --confirm-name made");
    expect(existsSync(join(dir, "crewhaus.yaml"))).toBe(true);
    expect((await w.create(["cleanup", crs, "--yes"])).exitCode).not.toBe(0);
    expect(existsSync(join(dir, "crewhaus.yaml"))).toBe(true);
    // Removing a harness is its owner's, also in a run started for the API.
    const inRun = await runCreateCommand(["cleanup", crs, "--yes", "--confirm-name", "made"], {
      env: { ...w.env, ...homeSpawnEnv({}, undefined, {}) },
      cwd: w.work,
      identity: IDENTITY,
    });
    expect(inRun.exitCode).toBe(EXIT_FOR_ERROR.forbidden);
    expect(existsSync(join(dir, "crewhaus.yaml"))).toBe(true);
    // A folder a person has written in since is kept, whole.
    writeFileSync(join(dir, "mine.txt"), "mine");
    const cleaned = await w.create(["cleanup", crs, "--yes", "--confirm-name", "made"]);
    expect(cleaned.exitCode).toBe(0);
    expect(existsSync(join(dir, "crewhaus.yaml"))).toBe(false);
    expect(readFileSync(join(dir, "mine.txt"), "utf8")).toBe("mine");
  }, 60_000);

  test("a setup goes on in the folder it started in, from wherever it is run", async () => {
    const w = world();
    const crs = await ready(w);
    const dir = join(w.work, "chosen");
    await w.stopAt(crs, "spec-file:finished", dir);
    const shown = async () => (await w.create(["show", crs])).lines;
    expect(await shown()).toContain(`  Folder: ${dir}`);
    const other = await w.create(["generate", crs, "--dir", "elsewhere"]);
    expect([other.exitCode, other.lines]).toEqual([
      EXIT_FOR_ERROR.conflict,
      [
        `create generate: This setup already started in ${dir}. Leave the folder out to go on there.`,
      ],
    ]);
    const elsewhere = tmp("create-cmd-elsewhere-");
    expect(await w.as(["generate", crs], { cwd: elsewhere })).toMatchObject({ exitCode: 0 });
    expect([readdirSync(elsewhere), readdirSync(w.work)]).toEqual([[], ["chosen"]]);
    expect(await shown()).toContain(`  Folder: ${dir}`);
    expect(
      openHangarRegistry({ env: w.env })
        .list()
        .map((e) => e.dir),
    ).toEqual([dir]);
  }, 60_000);

  test("a file changed since a stop is kept, and what to do next is said once", async () => {
    const w = world();
    const crs = await ready(w);
    const dir = join(w.work, "helper");
    await w.stopAt(crs, "registry-entry:created", dir);
    writeFileSync(join(dir, "eval", "graders.yaml"), "# mine\n");
    const got = await w.create(["generate", crs]);
    expect([got.exitCode, got.lines]).toEqual([
      EXIT_FOR_ERROR.conflict,
      [
        `create generate: eval/graders.yaml was changed after this setup wrote it. A cleanup keeps your change. Clean up with crewhaus create cleanup ${crs}, then pick another folder.`,
      ],
    ]);
    const cleaned = await w.create(["cleanup", crs, "--yes", "--confirm-name", "helper"]);
    expect(cleaned.exitCode).toBe(0);
    expect(readFileSync(join(dir, "eval", "graders.yaml"), "utf8")).toBe("# mine\n");
    expect(existsSync(join(dir, "crewhaus.yaml"))).toBe(false);
    // The folder is the person's now, so the harness is made in another one.
    const here = await w.create(["generate", crs, "--dir", "helper"]);
    expect([here.exitCode, here.lines.at(-1)]).toEqual([
      EXIT_FOR_ERROR.conflict,
      `  crewhaus create generate ${crs} --dir <an empty folder>`,
    ]);
    expect((await w.create(["generate", crs, "--dir", "another"])).exitCode).toBe(0);
    expect(existsSync(join(w.work, "another", "crewhaus.yaml"))).toBe(true);
    expect(readFileSync(join(dir, "eval", "graders.yaml"), "utf8")).toBe("# mine\n");
  }, 60_000);

  test("a folder with nothing to remove in it is let go by the command the plan prints", async () => {
    const w = world();
    const crs = await ready(w);
    const dir = join(w.work, "helper");
    await w.stopAt(crs, "harness-dir:finished", dir);
    // Moved, and a link put in its place: nothing there is this setup's to remove.
    const moved = join(w.work, "moved");
    renameSync(dir, moved);
    symlinkSync(moved, dir);
    const refused = await w.create(["generate", crs]);
    expect(refused.lines.join("\n")).toContain(`crewhaus create cleanup ${crs}`);
    const plan = await w.create(["cleanup", crs]);
    const letGo = `crewhaus create cleanup ${crs} --yes`;
    expect(plan.lines[0]).toBe("This session has nothing to remove.");
    const offersAnother = (lines: readonly string[]) =>
      lines.some((line) => line.endsWith(`with: ${letGo}`));
    expect(offersAnother(plan.lines)).toBe(true);
    // Not for one thing picked out of it: that lets no folder go.
    const folder = plan.lines.find((line) => line.includes(dir) && line.includes("kept:")) ?? "";
    const only = await w.create(["cleanup", crs, "--only", folder.trim().split(" ")[0] ?? ""]);
    expect([only.exitCode, offersAnother(only.lines)]).toEqual([0, false]);
    expect((await w.create(letGo.split(" ").slice(2))).exitCode).toBe(0);
    expect((await w.create(["generate", crs, "--dir", "another"])).exitCode).toBe(0);
    expect([readdirSync(moved), readdirSync(w.work).sort()]).toEqual([
      [],
      ["another", "helper", "moved"],
    ]);
    // With nothing kept there is nothing to let go.
    const none = await w.create(["cleanup", await ready(w)]);
    expect(none.lines.join("\n")).not.toContain("--yes");
  }, 60_000);

  test("a closed setup offers no other folder for what it leaves", async () => {
    const w = world();
    const crs = await ready(w);
    const dir = join(w.work, "helper");
    await w.stopAt(crs, "harness-dir:finished", dir);
    const moved = join(w.work, "moved");
    renameSync(dir, moved);
    symlinkSync(moved, dir);
    expect((await w.create(["cancel", crs])).exitCode).toBe(0);
    const plan = await w.create(["cleanup", crs]);
    expect(plan.lines[0]).toBe("This session has nothing to remove.");
    expect(plan.lines.join("\n")).toContain("kept:");
    expect(plan.lines.join("\n")).not.toContain("use another folder");
  }, 60_000);

  test("when the owner makes what someone else's request waits for, nothing waits any more", async () => {
    const w = world();
    const owner = { username: "ana", hostname: "laptop" } as const;
    const set = await ensureAccessSetUp(w.hangarRoot, { localActor: localActorOf(owner) });
    if (!set.ok) throw new Error(set.reason);
    const crs = crsOf((await w.create(["start", "--outcome", "maintain-project"])).lines);
    for (const [question, answer] of [
      ["name", "steward"],
      ["purpose", "Keep the dependencies fresh."],
      ["repo", "acme/widgets"],
      ["checks", "bun test"],
    ] as const) {
      await w.create(["answer", crs, question, answer]);
    }
    const dir = join(w.work, "steward");
    const asked = generateHarness(join(w.hangarRoot, "creation"), crs, {
      dir,
      owner: false,
      registry: openHangarRegistry({ env: w.env }),
      check: () => [],
      fileApproval: ({ harnessDir, bindingDigest, applied, ...subject }) =>
        fileAgreementApproval(harnessDir, {
          subject,
          applied,
          bindingDigest,
          proposedBy: mintId("prn"),
          now: Date.now(),
        }),
      afterResource: (kind) => {
        if (kind === "approval:filed") throw new Error("crashed");
      },
    });
    await expect(asked).rejects.toThrow("crashed");
    const states = () => {
      const read = readAgreementApprovals(dir);
      return read.state === "present" ? read.rows.map((row) => row.state) : read.state;
    };
    expect(states()).toEqual(["pending"]);
    const made = await w.as(["generate", crs], { identity: owner });
    expect({ code: made.exitCode, lines: made.lines }).toMatchObject({ code: 0 });
    expect(states()).toEqual(["superseded"]);
    expect(made.lines.join("\n")).not.toContain("approvals grant");
    expect((await w.as(["show", crs], { identity: owner })).lines.join("\n")).not.toContain(
      "approvals grant",
    );
  }, 60_000);

  test.skipIf(NO_MODES)(
    "a file of the person's that cannot be read is named as that, and nothing is recorded",
    async () => {
      const w = world();
      const started = await w.create(["start", "--outcome", OUTCOMES[0]?.id ?? "", "--json"]);
      const { session } = JSON.parse(started.lines.join("\n")) as { session: string };
      const before = w.receipts().length;
      writeFileSync(join(w.work, "notes.md"), "Notes.", { mode: 0o000 });
      expect(await w.create(["add", session, "notes.md"])).toEqual({
        lines: ["create add: that file cannot be read"],
        exitCode: EXIT_FOR_ERROR.invalid,
      });
      expect(w.receipts()).toHaveLength(before);
      chmodSync(join(w.work, "notes.md"), 0o600);
      expect((await w.create(["add", session, "notes.md"])).exitCode).toBe(0);
    },
    20_000,
  );

  test.skipIf(NO_MODES)(
    "a setup whose folder cannot be written says so, and its receipt says it failed",
    async () => {
      const w = world();
      const crs = await ready(w);
      const folder = join(w.hangarRoot, "creation", crs);
      const closed = [folder, join(folder, "drafts")];
      for (const dir of closed) chmodSync(dir, 0o500);
      try {
        const got = await w.create(["answer", crs, "name", "other"]);
        expect(got.exitCode).toBe(EXIT_FOR_ERROR.unavailable);
        expect(got.lines[0]).toStartWith("create answer: The files of this setup could not be");
        expect(w.receipts()[0]).toMatchObject({ kind: "creation.answer", state: "failed" });
      } finally {
        for (const dir of closed) chmodSync(dir, 0o700);
      }
      expect((await w.create(["answer", crs, "name", "other"])).exitCode).toBe(0);
    },
    60_000,
  );

  test("a folder no harness goes in is refused in words, with the command that names another", async () => {
    const w = world();
    const crs = await ready(w);
    const locked = join(w.work, "locked");
    mkdirSync(locked, { mode: 0o500 });
    const inUse = join(w.work, "in-use");
    mkdirSync(inUse);
    writeFileSync(join(inUse, "notes.txt"), "mine");
    const noFolder = "A folder cannot be made there. Pick another one.";
    try {
      for (const [dir, words] of [
        [inUse, "That folder already has files in it. Pick an empty one."],
        ["x".repeat(300), noFolder],
        [w.env.HOME, undefined],
        ...(NO_MODES ? [] : ([[join(locked, "in"), noFolder]] as const)),
      ] as const) {
        const got = await w.create(["generate", crs, "--dir", dir]);
        expect(got.exitCode).not.toBe(0);
        if (words !== undefined) expect(got.lines[0]).toBe(`create generate: ${words}`);
        expect(got.lines).toHaveLength(2);
        expect(got.lines[1]).toBe(`  crewhaus create generate ${crs} --dir <an empty folder>`);
      }
    } finally {
      chmodSync(locked, 0o700);
    }
    expect((await w.create(["generate", crs])).exitCode).toBe(0);
  }, 60_000);

  test("a person's own empty folder stays after a cleanup, empty, and the next setup may use it", async () => {
    const w = world();
    const dir = join(w.work, "mine");
    mkdirSync(dir);
    const crs = await ready(w);
    expect((await w.create(["generate", crs, "--dir", "mine"])).exitCode).toBe(0);
    const done = await w.create(["cleanup", crs, "--yes", "--confirm-name", "mine"]);
    expect([done.exitCode, done.lines.filter((line) => line.includes("kept:"))]).toEqual([0, []]);
    expect(filesUnder(dir)).toEqual([]);
    expect(existsSync(dir)).toBe(true);
    expect((await w.create(["generate", await ready(w), "--dir", "mine"])).exitCode).toBe(0);
  }, 60_000);

  test("a closed setup says what is kept only when it made something, and shows no draft", async () => {
    const w = world();
    const empty = await ready(w);
    const draft = "  Saved as a draft. Nothing runs yet.";
    expect((await w.create(["show", empty])).lines).toContain(draft);
    expect((await w.create(["cancel", empty])).lines[0]).toBe(`Closed ${empty}.`);
    expect((await w.create(["show", empty])).lines).not.toContain(draft);
    const made = await ready(w);
    await w.stopAt(made, "spec-file:finished", join(w.work, "made"));
    expect((await w.create(["cancel", made])).lines[0]).toBe(
      `Closed ${made}. What it made is kept: crewhaus create cleanup ${made}`,
    );
    // A harness that is gone may do nothing.
    const gone = await ready(w);
    await w.create(["generate", gone]);
    expect((await w.create(["show", gone])).lines).toContain("What it may do");
    await w.create(["cleanup", gone, "--yes", "--confirm-name", "note-helper"]);
    const after = (await w.create(["show", gone])).lines;
    expect(after).toContain("  This harness was removed.");
    expect(after).not.toContain("What it may do");
  }, 60_000);

  test("what was agreed to in place of an answer is said under the question", async () => {
    const w = world();
    const crs = crsOf((await w.create(["start", "--outcome", "maintain-project"])).lines);
    await w.create(["answer", crs, "repo", "acme/widgets"]);
    await w.create(["answer", crs, "checks", "bun test"]);
    const said = async () =>
      (await w.create(["show", crs])).lines.filter((line) =>
        line.includes("now set in the agreement:"),
      );
    expect(await said()).toEqual([]);
    await w.create(["agree", crs, "--check", "bun run lint"]);
    const [line, ...more] = await said();
    expect(more).toEqual([]);
    expect(line).toContain("bun run lint");
  }, 60_000);

  const filesIn = (dir: string) =>
    (readdirSync(dir, { recursive: true }) as string[])
      .filter((path) => statSync(join(dir, path)).isFile())
      .sort();

  test("only a harness's owner cleans one up, by name, not while it runs, and then it goes whole", async () => {
    const w = world();
    const owner = { username: "ana", hostname: "laptop" } as const;
    const set = await ensureAccessSetUp(w.hangarRoot, { localActor: localActorOf(owner) });
    if (!set.ok) throw new Error(set.reason);
    const crs = crsOf((await w.create(["start", "--outcome", "maintain-project"])).lines);
    for (const [question, answer] of Object.entries({
      name: "steward",
      purpose: "Keep the dependencies fresh.",
      repo: "acme/widgets",
      checks: "bun test",
    })) {
      await w.create(["answer", crs, question, answer]);
    }
    expect((await w.create(["generate", crs])).exitCode).toBe(0);
    const dir = join(w.work, "steward");
    const asked = readAgreementApprovals(dir);
    expect(asked.state === "present" && asked.rows.map((r) => r.state)).toEqual(["pending"]);
    const files = filesIn(dir);
    const clean = ["cleanup", crs, "--yes", "--confirm-name", "steward"];
    const refused = await w.create(clean);
    expect([refused.exitCode, refused.lines]).toEqual([
      EXIT_FOR_ERROR.forbidden,
      ["create cleanup: Only this harness's owner can remove it."],
    ]);
    const unnamed = await w.as(clean.slice(0, 3), { identity: owner });
    expect(unnamed.lines).toEqual([
      "create cleanup: Type the folder's name (steward) to remove it.",
    ]);
    writeRunfile(dir, {
      v: 1,
      pid: process.pid,
      pidStartTimeMs: createProcessOps().startTimeMs(process.pid) ?? Date.now(),
      argvFingerprint: "held",
      controlPort: 41_802,
      entry: "daemon.ts",
      bundleDir: join(dir, "dist"),
      runId: "run_00000000000000a1",
      startedAt: new Date().toISOString(),
      managerVersion: "0.0.0",
    });
    const running = await w.as(clean, { identity: owner });
    expect([running.exitCode, running.lines]).toEqual([
      EXIT_FOR_ERROR.conflict,
      ["create cleanup: It is running. Stop it first."],
    ]);
    rmSync(join(dir, ".crewhaus", "run", "daemon.json"));
    expect(filesIn(dir)).toEqual(files);

    const done = await w.as(clean, { identity: owner });
    expect(done).toMatchObject({ exitCode: 0 });
    expect(done.lines.join("\n")).not.toContain("kept:");
    expect([existsSync(dir), openHangarRegistry({ env: w.env }).list()]).toEqual([false, []]);
    const shown = (await w.create(["show", crs])).lines;
    expect(shown).toContain("  This harness was removed.");
    expect(shown.join("\n")).not.toContain("Folder:");
    const again = JSON.parse((await w.create(["show", crs, "--json"])).lines.join("\n"));
    expect(again.session).toMatchObject({ harness: null, made: 0, removed: true });
  }, 60_000);

  test("a harness nobody used goes whole; one with a file or a history keeps its folder and says why", async () => {
    for (const [plant, why] of [
      [undefined, undefined],
      ["notes.txt", "it holds files this setup did not make"],
      [".crewhaus/sessions/one.jsonl", "it holds this harness's history"],
    ] as const) {
      const w = world();
      const crs = await ready(w);
      await w.create(["generate", crs]);
      const dir = join(w.work, "note-helper");
      if (plant !== undefined) {
        mkdirSync(join(dir, plant, ".."), { recursive: true });
        writeFileSync(join(dir, plant), "{}\n");
      }
      const plan = (await w.create(["cleanup", crs])).lines.join("\n");
      expect(plan.includes("This would stay:")).toBe(why !== undefined);
      if (why !== undefined) expect(plan).toContain(`${dir}  kept: ${why}`);
      const done = await w.create(["cleanup", crs, "--yes", "--confirm-name", "note-helper"]);
      expect(done.exitCode).toBe(0);
      expect(existsSync(dir)).toBe(why !== undefined);
      const shown = (await w.create(["show", crs])).lines;
      expect(shown.filter((line) => line.includes("kept:"))).toEqual(
        why !== undefined ? [`  ${dir}  kept: ${why}`] : [],
      );
      if (plant !== undefined) expect(existsSync(join(dir, plant))).toBe(true);
      else {
        const next = await ready(w);
        expect((await w.create(["generate", next])).exitCode).toBe(0);
      }
    }
  }, 60_000);

  test("a harness with GitHub access is kept whole, the plan says why, and it goes once that ends", async () => {
    const w = world();
    const crs = await ready(w);
    await w.create(["generate", crs]);
    const dir = join(w.work, "note-helper");
    const [row] = openHangarRegistry({ env: w.env }).list();
    const file = join(w.hangarRoot, HOME_ACCESS_REL);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ v: 1, bindings: { [row?.id ?? ""]: { app: {} } } }));
    const files = filesIn(dir);
    const plan = (await w.create(["cleanup", crs])).lines;
    expect(plan[0]).toBe("Nothing can be removed now. This would stay:");
    const ends = `crewhaus repo unbind app --harness ${row?.id}`;
    expect(plan.filter((line) => line.includes(ends))).toEqual([
      expect.stringContaining("registry-entry."),
    ]);
    expect(plan.find((line) => line.includes("crewhaus.yaml"))).toContain("kept: it stays");
    expect(plan.join("\n")).not.toContain("--yes");
    const json = JSON.parse((await w.create(["cleanup", crs, "--json"])).lines.join("\n"));
    expect(json).toMatchObject({ dryRun: true, blocked: true, removed: [] });

    const clean = ["cleanup", crs, "--yes", "--confirm-name", "note-helper"];
    const refused = await w.create(clean);
    expect(refused.exitCode).toBe(EXIT_FOR_ERROR.conflict);
    expect(refused.lines).toEqual([expect.stringContaining(ends)]);
    expect(filesIn(dir)).toEqual(files);
    expect((await w.create(["show", crs])).lines.join("\n")).not.toContain("was removed");

    // Another Home of this computer recorded it: the command that ends it names that Home.
    const other = join(w.env.CREWHAUS_REGISTRY_ROOT, "hangar");
    mkdirSync(dirname(join(other, HOME_ACCESS_REL)), { recursive: true });
    renameSync(file, join(other, HOME_ACCESS_REL));
    const there = expect.stringContaining(unbindCommand("app", row?.id ?? "", other));
    expect((await w.create(["cleanup", crs])).lines).toContainEqual(there);
    expect(await w.create(clean)).toMatchObject({
      exitCode: EXIT_FOR_ERROR.conflict,
      lines: [there],
    });
    expect(filesIn(dir)).toEqual(files);

    rmSync(join(other, HOME_ACCESS_REL));
    expect((await w.create(clean)).exitCode).toBe(0);
    expect([existsSync(dir), openHangarRegistry({ env: w.env }).list()]).toEqual([false, []]);
  }, 60_000);

  test("a repository a setup cannot use is refused by id and by name, and one on GitHub's own server is added", async () => {
    const REPO = "acme/widgets";
    const onServer =
      "create add: acme/widgets is on https://ghe.example.com. For now, a setup makes harnesses for GitHub's own server only. The repository stays connected for the harnesses that use it.";
    const onlyThere = `${onServer} If you mean the one on GitHub, connect it first, with: crewhaus repo add acme/widgets`;
    const throughApp =
      "create add: A setup cannot read a repository connected through the GitHub App yet. You can still name it as the repository to work on.";
    for (const order of [
      ["other", "own"],
      ["own", "other"],
      ["app", "other"],
    ]) {
      const w = world();
      const crs = crsOf((await w.create(["start", "--outcome", "maintain-project"])).lines);
      const sources = () => readSources(join(w.hangarRoot, "creation"), crs);
      const cons: Record<string, string> = {};
      const connect = async (which: string, at: number) => {
        const con = mintId("con", { now: Date.parse("2026-12-01T00:00:00.000Z") + at });
        const installation = mintId("con");
        const wrote = await appendConnection(w.hangarRoot, {
          v: 1,
          id: con,
          event: "added",
          kind: "repository",
          state: "pending",
          owner: mintId("prn"),
          at: "2026-12-01T00:00:00.000Z",
          provider: "github",
          subjectDigest: await connectionSubjectDigest(w.hangarRoot, "github", which),
          ...(which === "app"
            ? {
                credentialRef: { kind: "installation", connection: installation, repoId: 7 },
                installation,
                repoId: 7,
              }
            : { credentialRef: { kind: "env", name: "WIDGETS_HOST" } }),
        });
        expect(wrote).toMatchObject({ ok: true });
        const read = readSubjects(w.hangarRoot);
        const subject = {
          label: REPO,
          repo: REPO,
          ...(which === "other" ? { apiOrigin: "https://ghe.example.com" } : {}),
          ...(which === "app" ? { host: "github.com" } : {}),
        };
        const rev = read.state === "present" ? read.rev : 0;
        await writeSubjects(w.hangarRoot, { con, subject }, rev);
        cons[which] = con;
      };
      const add = (word: string) => w.create(["add", crs, word]);
      const invalid = (lines: readonly string[]) => ({
        exitCode: EXIT_FOR_ERROR.invalid,
        lines,
      });
      for (const [at, which] of order.entries()) {
        await connect(which, at);
        // The only one of that name is on another server: its own refusal, with the way to
        // the one on GitHub, not "not connected".
        if (which === "other" && at === 0) {
          for (const word of [REPO, cons["other"] ?? ""])
            expect(await add(word)).toMatchObject(invalid([onlyThere]));
        }
      }
      expect(await add(cons["other"] ?? "")).toMatchObject(invalid([onServer]));
      if (order.includes("app")) {
        for (const word of [REPO, cons["app"] ?? ""]) {
          expect(await add(word)).toMatchObject(invalid([throughApp]));
        }
        expect(sources()).toEqual([]);
        continue;
      }
      expect(sources()).toEqual([]);
      expect((await add(REPO)).exitCode).toBe(0);
      expect(sources().map((s) => s.connection)).toEqual([cons["own"]]);
    }
  }, 60_000);

  test("a folder, a link and a file are told apart, and their names print escaped", async () => {
    const w = world();
    const crs = crsOf((await w.create(["start", "--template", "cli"])).lines);
    mkdirSync(join(w.work, "notes"));
    writeFileSync(join(w.work, `${PLANTED_TEXT.replaceAll("/", "")}.md`), "# Notes\n");
    const added = [
      await w.create(["add", crs, "notes"]),
      await w.create(["add", crs, "https://example.com/docs"]),
      await w.create(["add", crs, `${PLANTED_TEXT.replaceAll("/", "")}.md`]),
    ];
    expect(added.map((a) => a.exitCode)).toEqual([0, 0, 0]);
    const shown = (await w.create(["show", crs])).lines;
    expect(shown.join("\n")).toContain("https://example.com/docs");
    expect(rawMarks(shown.join("\n"))).toEqual([...noneRaw]);
    const unknown = await w.create(["add", crs, "acme/widgets"]);
    expect(unknown.exitCode).toBe(EXIT_FOR_ERROR.not_found);
    expect(unknown.lines.join("\n")).toContain("crewhaus repo add acme/widgets");
    const csrc = /(csrc_[0-9a-z]{26})/.exec(added[1]?.lines.join(" ") ?? "")?.[1] ?? "";
    expect((await w.create(["exclude", crs, csrc])).lines[0]).toContain("Left out");
    expect((await w.create(["show", crs])).lines.join("\n")).toContain("left out");
  }, 60_000);

  test("nothing changes under an agent's tool, and reading still works there", async () => {
    const w = world();
    const crs = crsOf((await w.create(["start", "--outcome", "something-else"])).lines);
    const tool = { [AGENT_TOOL_ENV]: "shell" };
    for (const argv of [
      ["start", "--outcome", "something-else"],
      ["add", crs, "."],
      ["answer", crs, "name", "helper"],
      ["agree", crs, "--preset", "operate"],
      ["generate", crs],
      ["resume", crs],
      ["cancel", crs],
      ["cleanup", crs, "--yes"],
      ["discover", crs],
      ["model", "set", "anthropic/claude-sonnet-5"],
      ["model", "--clear"],
    ]) {
      const out = await w.create(argv, tool);
      expect([argv[0], out.exitCode]).toEqual([argv[0], EXIT_FOR_ERROR.forbidden]);
    }
    // A tool that also says it is Home's job is still a tool.
    const root = join(w.hangarRoot, "creation");
    const bytes = () => filesUnder(root).map((path) => [path, readFileSync(path, "utf8")]);
    const before = bytes();
    for (const step of ["discover", "fetch", "reflect"]) {
      const env = { ...w.env, ...tool, CREWHAUS_HOME_JOB: "1" };
      expect(await runCreateJob([step, crs], { env })).toEqual({
        lines: ["create _job: this command was started by an agent's tool; a person does this"],
        exitCode: EXIT_FOR_ERROR.forbidden,
      });
    }
    expect(bytes()).toEqual(before);
    expect((await w.create(["show", crs], tool)).exitCode).toBe(0);
    expect((await w.create(["list"], tool)).lines).toHaveLength(1);
    expect((await w.create(["model"])).lines[0]).toContain("no model connection");
  }, 60_000);

  test("the model Home asks names where its key is, never the key", async () => {
    const w = world();
    expect((await w.create(["model"])).lines[0]).toContain("no model connection");
    const pasted = ["sk", "ant", "0".repeat(24)].join("-");
    const refused = await w.create([
      "model",
      "set",
      "anthropic/claude-sonnet-5",
      "--key-variable",
      pasted,
    ]);
    expect(refused.exitCode).not.toBe(0);
    expect(refused.lines.join("\n")).not.toContain(pasted);
    const reserved = await w.create([
      "model",
      "set",
      "anthropic/claude-sonnet-5",
      "--key-variable",
      "CREWHAUS_HANGAR_ROOT",
    ]);
    expect(reserved.exitCode).not.toBe(0);
    const set = await w.create(["model", "set", "anthropic/claude-sonnet-5"]);
    expect(set.lines.join("\n")).toContain("ANTHROPIC_API_KEY");
    expect((await w.create(["model"])).lines[0]).toContain("anthropic/claude-sonnet-5");
    await w.create(["model", "--clear"]);
    expect((await w.create(["model"])).lines[0]).toContain("no model connection");
  }, 60_000);

  test("setting or clearing Home's model leaves one receipt with three names and no value, and only its owner may", async () => {
    const w = world();
    await ensureAccessSetUp(w.hangarRoot, { localActor: localActorOf(IDENTITY) });
    const value = ["not", "a", "real", "value", "0".repeat(12)].join("-");
    const set = await w.create(["model", "set", "openai/gpt-5", "--key-variable", "HOME_MODEL"], {
      HOME_MODEL: value,
    });
    expect(set.exitCode).toBe(0);
    const [first, ...none] = w.receipts();
    expect(none).toEqual([]);
    expect(first).toMatchObject({
      kind: "creation.model.set",
      state: "succeeded",
      target: "home/settings/model",
    });
    expect(set.lines.join("\n")).toContain(`receipt ${first?.id}`);
    const said = JSON.stringify(first?.effects);
    for (const name of ["openai", "gpt-5", "HOME_MODEL"]) expect(said).toContain(name);
    const settings = () => readFileSync(join(w.hangarRoot, "settings.json"), "utf8");
    const before = settings();
    for (const argv of [
      ["model", "set", "anthropic/claude-sonnet-5"],
      ["model", "--clear"],
    ]) {
      const out = await w.as(argv, { identity: { username: "kim", hostname: "laptop" } });
      expect(out.exitCode).toBe(EXIT_FOR_ERROR.forbidden);
    }
    expect(settings()).toBe(before);
    expect(w.receipts()).toHaveLength(1);
    expect((await w.create(["model", "--clear"])).exitCode).toBe(0);
    expect(w.receipts().map((r) => `${r.kind} ${r.state}`)).toEqual([
      "creation.model.set succeeded",
      "creation.model.set succeeded",
    ]);
    expect((await w.create(["model"])).lines[0]).toContain("no model connection");
    for (const path of filesUnder(w.hangarRoot)) {
      expect([path, readFileSync(path, "utf8").includes(value)]).toEqual([path, false]);
    }
  }, 60_000);

  test("a session that is not here, and a verb that is not one, are refused", async () => {
    const w = world();
    const out = await w.create(["show", mintId("crs")]);
    expect(out.exitCode).toBe(EXIT_FOR_ERROR.not_found);
    expect((await w.create(["show", "../../etc"])).exitCode).toBe(EXIT_FOR_ERROR.not_found);
    await expect(w.create(["launch"])).rejects.toThrow('unknown create verb "launch"');
  });
});

describe("crewhaus create _job", () => {
  test("runs only as a job of Home's, and only the jobs Home has", async () => {
    const w = world();
    const crs = crsOf((await w.create(["start", "--outcome", "something-else"])).lines);
    // No command Home queued: none at all, one that names no receipt or a value that is none,
    // and an API run.
    const kind = { kind: "creation-discover" } as const;
    for (const env of [
      w.env,
      { ...w.env, CREWHAUS_HOME_JOB: "1" },
      workspaceJobEnv(kind, w.env),
      { ...workspaceJobEnv(kind, w.env), CREWHAUS_HOME_JOB_COMMAND: "someone" },
      { ...w.env, ...homeSpawnEnv({}, undefined, {}) },
    ]) {
      const out = await runCreateJob(["discover", crs], { env });
      expect(out.lines.join("\n")).toContain("Home runs this for you");
      expect(out.exitCode).toBe(1);
    }
    const job = workspaceJobEnv({ ...kind, commandId: mintId("cmd") }, w.env);
    expect((await runCreateJob(["generate", crs], { env: job })).exitCode).toBe(1);
    expect((await runCreateJob(["discover", "../x"], { env: job })).exitCode).toBe(1);
    expect((await runCreateJob(["discover", crs, "extra"], { env: job })).exitCode).toBe(1);
    const ran = await runCreateJob(["discover", crs], { env: job });
    expect(ran.exitCode).toBe(0);
    expect(ran.lines).toHaveLength(1);
  }, 60_000);

  test("leaves its receipt in the session, under the name Home tells it", async () => {
    const w = world();
    const crs = crsOf((await w.create(["start", "--outcome", "something-else"])).lines);
    writeFileSync(join(w.work, "notes.txt"), "Notes.");
    await w.create(["add", crs, "notes.txt"]);
    const root = join(w.hangarRoot, "creation");
    const finished = () =>
      readFinishedCommands(root, crs)
        .filter((row) => row.kind === "creation.discover")
        .map((row) => row.cmd);
    const job = { kind: "creation-discover" } as const;
    const commandId = mintId("cmd");
    const env = workspaceJobEnv({ ...job, commandId }, w.env);
    expect([(await runCreateJob(["discover", crs], { env })).exitCode, finished()]).toEqual([
      0,
      [commandId],
    ]);
  }, 60_000);

  test("the job's command loads no agent loop, model, compiler, memory or skill", () => {
    const root = join(import.meta.dir, "..", "..", "..", "packages");
    const names = new Map<string, string>();
    for (const name of readdirSync(root)) {
      const file = join(root, name, "package.json");
      if (existsSync(file)) {
        names.set(JSON.parse(readFileSync(file, "utf8")).name as string, join(root, name));
      }
    }
    const entryOf = (spec: string): string | undefined => {
      const at = spec.indexOf("/", spec.indexOf("/") + 1);
      const pkg = at === -1 ? spec : spec.slice(0, at);
      const dir = names.get(pkg);
      if (dir === undefined) return undefined;
      const { exports, main } = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
      const key = at === -1 ? "." : `.${spec.slice(at)}`;
      const found = exports?.[key] ?? (key === "." ? main : undefined);
      return found === undefined
        ? undefined
        : join(dir, typeof found === "string" ? found : found.default);
    };
    const seen = new Set<string>();
    const reached = new Set<string>();
    const walk = (file: string): void => {
      const path = [file, `${file}.ts`, join(file, "index.ts")].find(
        (p) => existsSync(p) && p.endsWith(".ts"),
      );
      if (path === undefined || seen.has(path)) return;
      seen.add(path);
      const source = readFileSync(path, "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
      // Static imports only; a type import loads nothing.
      for (const m of source.matchAll(
        /^(?:import|export)\s+(?!type\b)(?:[^"';]*?\sfrom\s+)?"([^"]+)"/gm,
      )) {
        const spec = m[1] as string;
        if (spec.startsWith(".")) walk(join(path, "..", spec));
        else if (spec.startsWith("@crewhaus/")) {
          reached.add(spec.split("/").slice(0, 2).join("/"));
          const entry = entryOf(spec);
          if (entry !== undefined) walk(entry);
        }
      }
    };
    walk(join(import.meta.dir, "create-job.ts"));
    expect(seen.size).toBeGreaterThan(200);
    for (const heavy of [
      "@crewhaus/runtime-core",
      "@crewhaus/memory-service",
      "@crewhaus/skills-registry",
      "@crewhaus/model-service",
      "@crewhaus/compiler",
      "@crewhaus/hangar-server",
    ]) {
      expect([heavy, reached.has(heavy)]).toEqual([heavy, false]);
    }
    expect([...seen].filter((path) => path.endsWith("creation-engine/src/interview.ts"))).toEqual(
      [],
    );
  });
});

/** The command an answer says to type next. */
const nextOf = (lines: readonly string[]) =>
  lines.map((line) => /next: (.+)$/.exec(line)?.[1]).find((found) => found !== undefined) ?? "";

describe("the next command", () => {
  test.each([
    ["--outcome", "maintain-project"],
    ["--outcome", "recurring-work"],
    ["--template", "cli"],
  ])(
    "typed each time as printed, takes a setup from start to a build to rehearse (%s %s)",
    async (flag, value) => {
      const w = world();
      let out = await w.create(["start", flag, value]);
      const crs = crsOf(out.lines);
      const typed: string[] = [];
      for (;;) {
        const next = nextOf(out.lines);
        expect(next).not.toBe("");
        // Every command that reads the session says the same one.
        const shown = nextOf((await w.create(["show", crs])).lines);
        const resumed = nextOf((await w.create(["resume", crs])).lines);
        const listed = nextOf((await w.create(["list"])).lines);
        expect([shown, resumed, listed]).toEqual([next, next, next]);
        expect(typed).not.toContain(next);
        typed.push(next);
        // A rehearsal asks the harness's own model: `create-made.test.ts` goes on from here.
        if (next === `crewhaus create rehearse ${crs}`) break;
        const argv = next.slice("crewhaus create ".length).split(" ");
        if (argv[0] === "answer") {
          const said = CREATION_WORDS[argv[2] ?? ""];
          if (said === undefined) throw new Error(`no words for ${argv[2]}`);
          argv.splice(3, argv.length, ...said.words);
        }
        out = await w.create(argv);
        expect([next, out.exitCode]).toEqual([next, 0]);
      }
      const dir = join(w.work, "my-harness");
      expect(existsSync(join(dir, "crewhaus.yaml"))).toBe(true);
      expect(typed.slice(-2)).toEqual([
        `crewhaus create build ${crs}`,
        `crewhaus create rehearse ${crs}`,
      ]);
      // It is built beside what would run: nothing runs from the folder yet.
      expect(existsSync(join(dir, "dist"))).toBe(false);
      const { questions } = JSON.parse((await w.create(["show", crs, "--json"])).lines.join("\n"))
        .session as { questions: { id: string }[] };
      expect(typed.filter((t) => t.includes(" answer "))).toHaveLength(questions.length);
    },
    120_000,
  );

  test("for each step, each state, and a question that stops the rest", () => {
    const crs = "crs_01m9d71tf97bs89yc8be9e9zsg";
    const ask = (id: string, rest: object = {}) =>
      ({ id, text: "?", kind: "text", class: "style", ...rest }) as NextOf["questions"][number];
    const view = (over: Partial<NextOf> = {}): NextOf => ({
      id: crs as NextOf["id"],
      outcome: "maintain-project",
      template: null,
      state: "open",
      questions: [],
      missing: [],
      problem: null,
      folder: null,
      removed: false,
      harness: null,
      built: null,
      ...over,
    });
    const answerTo = (question: string) =>
      `crewhaus create answer ${crs} ${question} "<your answer>"`;
    const agree = `crewhaus create agree ${crs} --preset prepare`;
    for (const step of ["context", "agreement"] as const) {
      expect(nextCommand(view(), step)).toBe(agree);
      const questions = [
        ask("name", { answer: "a" }),
        ask("repo"),
        ask("budget", { default: "20" }),
      ];
      // A repository read from a source needs no answer; one that is missing does.
      expect(nextCommand(view({ questions }), step)).toBe(answerTo("budget"));
      expect(nextCommand(view({ questions, missing: ["repo"] }), step)).toBe(answerTo("repo"));
    }
    for (const step of [
      "discover",
      "reflect",
      "generate",
      "build",
      "rehearse",
      "activate",
    ] as const) {
      expect(nextCommand(view(), step)).toBe(`crewhaus create ${step} ${crs}`);
    }
    expect(nextCommand(view({ missing: ["purpose"] }), "generate")).toBe(answerTo("purpose"));
    for (const step of ["context", "discover", "reflect", "agreement", "generate"] as const) {
      const problem = { question: "checks", message: "Give one plain command." };
      expect(nextCommand(view({ problem }), step)).toBe(answerTo("checks"));
    }
    const unasked = { question: null, message: "Cannot be read." };
    expect(nextCommand(view({ problem: unasked }), "generate")).toBe(
      `crewhaus create generate ${crs}`,
    );
    const folder = "/work/my harness";
    const harness = "hrn_0123456789abcdef";
    const built = (runsContinuously: boolean) => ({ runsContinuously }) as NextOf["built"];
    const run = (runsContinuously: boolean) =>
      nextCommand(
        view({ state: "activated", folder, harness, built: built(runsContinuously) }),
        null,
      );
    expect(run(true)).toBe(`crewhaus daemon start ${harness}`);
    expect(run(false)).toBe("crewhaus run '/work/my harness/crewhaus.yaml'");
    const again = "crewhaus create start --outcome maintain-project";
    expect(nextCommand(view({ state: "cancelled", folder }), null)).toBe(again);
    expect(nextCommand(view({ state: "generated", removed: true }), null)).toBe(again);
    expect(nextCommand(view({ state: "cancelled", template: "cli" }), null)).toBe(
      "crewhaus create start --template cli",
    );
    expect(nextCommand(view({ state: "cancelled", outcome: null }), null)).toBe(
      "crewhaus create catalog",
    );
  });
});

describe("what can be started, and what was", () => {
  test("each shape asks for a name, a purpose and a spending limit, and is listed by its title", async () => {
    const w = world();
    for (const { id, title } of SHAPE_TEMPLATES) {
      const crs = crsOf((await w.create(["start", "--template", id])).lines);
      const { session } = JSON.parse((await w.create(["show", crs, "--json"])).lines.join("\n"));
      const asked = (session.questions as { id: string }[]).map((q) => q.id);
      expect([id, asked.sort()]).toEqual([id, ["budget", "name", "purpose"]]);
      await w.create(["answer", crs, "name", `my-${id}`]);
      await w.create(["answer", crs, "purpose", "Keep", "my", "notes", "tidy."]);
      const made = await w.create(["generate", crs]);
      expect({ id, ...made }).toMatchObject({ id, exitCode: 0 });
      const spec = readFileSync(join(w.work, `my-${id}`, "crewhaus.yaml"), "utf8");
      expect(spec).toContain(`name: my-${id}`);
      expect(spec).toContain("Keep my notes tidy.");
      const row = (await w.create(["list"])).lines.find((line) => line.startsWith(crs));
      expect(row).toContain(title);
      expect(row).not.toContain("Start from something else");
    }
  }, 120_000);

  test("the list gives each setup's time with its zone", async () => {
    const w = world();
    await w.create(["start", "--outcome", "something-else"]);
    const [row] = (await w.create(["list"])).lines;
    expect(row?.split(/ {2,}/)[4]).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC$/);
  }, 60_000);

  test("the list has a column for the name: none yet, then the repository, then the name given", async () => {
    const w = world();
    const crs = crsOf((await w.create(["start", "--outcome", "maintain-project"])).lines);
    const name = async () => (await w.create(["list"])).lines[0]?.split(/ {2,}/)[2];
    expect(await name()).toBe("(no name yet)");
    await w.create(["answer", crs, "repo", "acme/widgets"]);
    expect(await name()).toBe("acme/widgets");
    await w.create(["answer", crs, "name", "steward"]);
    expect(await name()).toBe("steward");
  }, 60_000);

  test("the catalog lists a registry's signed templates, each with its command", async () => {
    const w = world();
    const { lines } = await w.create(["catalog"], templateRegistry(w.work).env);
    const at = lines.indexOf("Templates from your registry:");
    expect(lines.slice(at + 1, at + 4)).toEqual([
      "  greeter              v1.2.0: Says hello",
      "                       crewhaus templates use greeter",
      "",
    ]);
    const { registry } = JSON.parse(
      (await w.create(["catalog", "--json"], templateRegistry(w.work).env)).lines.join("\n"),
    );
    expect(registry).toEqual([{ name: "greeter", version: "1.2.0", description: "Says hello" }]);
    expect((await w.create(["catalog"])).lines.join("\n")).not.toContain("from your registry");
    // A registry that is named and offers nothing says why, in the same place.
    const none = { CREWHAUS_TEMPLATE_REGISTRY: join(w.work, "not-there") };
    const said = (await w.create(["catalog"], { ...templateRegistry(w.work).env, ...none })).lines;
    expect(said[said.indexOf("Templates from your registry:") + 1]).toBe(
      "  The registry could not be read. Try again in a moment.",
    );
  }, 60_000);

  test("the catalog lists the example harnesses with what installs one, or why there are none", async () => {
    const w = world();
    const none = (await w.create(["catalog"])).lines.join("\n");
    expect(none).toContain("no demos checkout configured (CREWHAUS_DEMOS_DIR is unset)");
    expect(none).toContain("https://github.com/crewhaus/demos");
    const demos = join(w.work, "my demos");
    mkdirSync(join(demos, "starters", "hello-cli"), { recursive: true });
    writeFileSync(join(demos, "starters", "hello-cli", "crewhaus.yaml"), "name: hello\n");
    const { lines } = await w.create(["catalog"], { CREWHAUS_DEMOS_DIR: demos });
    expect(lines).toContain("  hello-cli");
    expect(lines).toContain(
      `  cp -R '${join(demos, "starters")}'/<name> <folder> && crewhaus harness add <folder>`,
    );
  }, 60_000);
});
