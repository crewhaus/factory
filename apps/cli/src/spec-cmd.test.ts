/**
 * `crewhaus spec rev|set|unset|replace|drafts` against a temp harness: a change names the
 * revision it was made from, a stale one is kept as a draft and nothing is written, what a
 * harness may do is its owner's to change, and no change runs under an agent's tool.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { LocalIdentity } from "@crewhaus/access-control";
import { EXIT_FOR_ERROR } from "@crewhaus/control-contract";
import { writeHarnessIdentity } from "@crewhaus/control-records";
import { AREA_RUNTIMES, type ControlService, wireControl } from "@crewhaus/control-service";
import {
  governedHome,
  governedTmp,
  linkMember,
  project,
  removeGovernedDirs,
} from "./__test__/governed";
import { AGENT_TOOL_ENV } from "./approvals-cmd";
import { runSpecEdit } from "./spec-cmd";

afterAll(removeGovernedDirs);

const SPEC = [
  "name: helper",
  "target: cli",
  "agent:",
  "  model: claude-sonnet-5",
  "  instructions: Help me.",
  "tools: [read]",
  "",
].join("\n");
const ME: LocalIdentity = { username: "sam", hostname: "laptop" };

function world(hangarRoot = join(governedTmp("spec-cmd-home-"), "hangar")) {
  const harness = governedTmp("spec-cmd-harness-");
  const path = join(harness, "crewhaus.yaml");
  writeFileSync(path, SPEC);
  const made = writeHarnessIdentity(harness, { id: "hrn_00000000000000e4", slug: "helper" });
  if (!made.ok) throw new Error(made.reason);
  mkdirSync(hangarRoot, { recursive: true });
  const env = {
    CREWHAUS_HANGAR_ROOT: hangarRoot,
    CREWHAUS_REGISTRY_ROOT: join(hangarRoot, "registry"),
    HOME: hangarRoot,
  };
  const control = (identity: LocalIdentity): ControlService =>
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
  const run = (
    argv: readonly string[],
    opts: { readonly as?: LocalIdentity; readonly env?: Record<string, string> } = {},
  ) =>
    runSpecEdit(argv[0] as string, argv.slice(1), {
      env: { ...env, ...opts.env },
      cwd: harness,
      identity: opts.as ?? ME,
      control: () => control(opts.as ?? ME),
    });
  return { harness, hangarRoot, run, text: () => readFileSync(path, "utf8"), path };
}

const revOf = async (w: ReturnType<typeof world>) => (await w.run(["rev"])).lines[0] as string;

describe("crewhaus spec", () => {
  test("set and unset change one setting, from the revision they name", async () => {
    const w = world();
    const rev = await revOf(w);
    expect(rev).toMatch(/^sha256:[0-9a-f]{64}$/);
    const set = await w.run(["set", "agent.instructions", '"Help me plan."', "--expect", rev]);
    expect([set.exitCode, set.lines[0]]).toEqual([0, "Saved."]);
    expect(w.text()).toContain("Help me plan.");
    const now = await revOf(w);
    expect(set.lines.join("\n")).toContain(now);
    const same = await w.run(["set", "agent.instructions", '"Help me plan."', "--expect", now]);
    expect(same.lines[0]).toContain("nothing was written");
  }, 30_000);

  test("a change from an older revision writes nothing, and is kept as a draft", async () => {
    const w = world();
    const rev = await revOf(w);
    await w.run(["set", "agent.instructions", '"First."', "--expect", rev]);
    const before = w.text();
    const stale = await w.run(["set", "agent.instructions", '"Second."', "--expect", rev]);
    expect(stale.exitCode).toBe(EXIT_FOR_ERROR.precondition_failed);
    expect(w.text()).toBe(before);
    const id = /\b(\d{8}T\d{6}Z-[0-9a-f]{8})\b/.exec(stale.lines.join("\n"))?.[1] ?? "";
    expect((await w.run(["drafts"])).lines.join("\n")).toContain(id);
    const draft = (await w.run(["drafts", id])).lines.join("\n");
    expect(draft).toContain("Second.");
    expect((await w.run(["drafts", "../../x"])).exitCode).toBe(EXIT_FOR_ERROR.not_found);
  }, 30_000);

  test("a missing revision, a value that is not JSON and a spec the schema refuses are said", async () => {
    const w = world();
    const rev = await revOf(w);
    expect((await w.run(["set", "agent.instructions", '"x"'])).lines.join("\n")).toContain(
      "crewhaus spec rev",
    );
    const words = await w.run(["set", "agent.instructions", "Help", "--expect", rev]);
    expect(words.lines.join("\n")).toContain("'\"Help\"'");
    const bad = await w.run(["set", "agent.instructions", "42", "--expect", rev]);
    expect(bad.exitCode).not.toBe(0);
    expect(w.text()).toBe(SPEC);
  }, 30_000);

  test("replacing the whole file asks for the spec's name, typed", async () => {
    const w = world();
    const rev = await revOf(w);
    const next = join(w.harness, "next.yaml");
    writeFileSync(next, SPEC.replace("Help me.", "Help us."));
    const asked = await w.run(["replace", "next.yaml", "--expect", rev]);
    expect(asked.exitCode).toBe(EXIT_FOR_ERROR.conflict);
    expect(asked.lines.join("\n")).toContain("--confirm-name");
    const done = await w.run(["replace", "next.yaml", "--expect", rev, "--confirm-name", "helper"]);
    expect(done.exitCode).toBe(0);
    expect(w.text()).toContain("Help us.");
  }, 30_000);

  test("what a harness may do is changed by its owner, and by no other member", async () => {
    const home = await governedHome(ME);
    const rae: LocalIdentity = { username: "rae", hostname: "laptop" };
    const member = linkMember(home.hangarRoot, rae, home.owner);
    const w = world(home.hangarRoot);
    project(w.harness, home.owner, [{ principal: member, decide: "maintainer" }], home.hangarRoot);
    const rev = await revOf(w);
    const wider = ["set", "permissions.mode", '"bypassPermissions"', "--expect", rev];
    const refused = await w.run([...wider, "--confirm-name", "helper"], { as: rae });
    expect(refused.exitCode).toBe(EXIT_FOR_ERROR.forbidden);
    expect(w.text()).toBe(SPEC);
    const words = await w.run(["set", "agent.instructions", '"Hi."', "--expect", rev], { as: rae });
    expect(words.exitCode).toBe(0);
    const now = await revOf(w);
    const owner = await w.run([
      "set",
      "permissions.mode",
      '"default"',
      "--expect",
      now,
      "--confirm-name",
      "helper",
    ]);
    expect(owner.lines[0]).toBe("Saved.");
  }, 30_000);

  test("a change the spec does not accept says each thing that is wrong once", async () => {
    const w = world();
    const refused = await w.run(["set", "agent.instructions", "5", "--expect", await revOf(w)]);
    expect([refused.exitCode, refused.lines]).toEqual([
      EXIT_FOR_ERROR.invalid,
      [
        "spec set: the spec does not accept that change",
        "  agent.instructions: Expected string, received number",
      ],
    ]);
    expect(w.text()).toBe(SPEC);
  }, 30_000);

  const MODE = ["permissions.mode", '"auto"'] as const;
  const RAE: LocalIdentity = { username: "rae", hostname: "laptop" };
  const ALLOWED = `${SPEC}permissions:\n  mode: default\n`;
  /** The one change through each of the three commands: what the harness may do, widened. */
  const widening = (rev: string): readonly (readonly string[])[] =>
    [
      ["set", ...MODE],
      ["unset", "permissions.mode"],
      ["replace", "wider.yaml"],
    ].map((argv) => [...argv, "--expect", rev, "--confirm-name", "helper"]);

  test("with no list of who may approve, what a harness may do is the Home owner's", async () => {
    const home = await governedHome(ME);
    const rae = linkMember(home.hangarRoot, RAE, home.owner);
    expect(rae).toStartWith("prn_");
    const w = world(home.hangarRoot);
    writeFileSync(w.path, ALLOWED);
    writeFileSync(join(w.harness, "wider.yaml"), ALLOWED.replace("default", "auto"));
    const rev = await revOf(w);
    for (const as of [RAE, { username: "zed", hostname: "laptop" }]) {
      for (const argv of widening(rev)) {
        const refused = await w.run(argv, { as });
        expect([argv[0], refused.exitCode, refused.lines]).toEqual([
          argv[0],
          EXIT_FOR_ERROR.forbidden,
          [`spec ${argv[0]}: Only this harness's owner can change that.`],
        ]);
        expect(w.text()).toBe(ALLOWED);
      }
    }
    for (const index of [0, 1, 2]) {
      writeFileSync(w.path, ALLOWED);
      const done = await w.run(widening(rev)[index] as readonly string[]);
      expect(done).toMatchObject({ exitCode: 0 });
      expect(w.text()).not.toBe(ALLOWED);
    }
    // Words are anyone's to change who may change the file.
    writeFileSync(w.path, ALLOWED);
    const words = ["set", "agent.instructions", '"Hi."', "--expect", rev];
    expect((await w.run(words, { as: RAE })).exitCode).toBe(0);
  }, 60_000);

  test("a Home nobody is recorded in is its local user's; records that cannot be read refuse", async () => {
    const w = world();
    const rev = await revOf(w);
    const argv = ["set", ...MODE, "--expect", rev, "--confirm-name", "helper"];
    mkdirSync(join(w.hangarRoot, "access"), { recursive: true, mode: 0o700 });
    writeFileSync(join(w.hangarRoot, "access", "principals.jsonl"), "{ not a record\n");
    const refused = await w.run(argv);
    expect(refused.exitCode).toBe(EXIT_FOR_ERROR.forbidden);
    expect(refused.lines.join("\n")).toContain("cannot be read");
    expect(w.text()).toBe(SPEC);
    const alone = world();
    expect((await alone.run(argv)).exitCode).toBe(0);
  }, 60_000);

  test("a spec that cannot be read is replaced by its owner only, and never by unreadable text", async () => {
    const home = await governedHome(ME);
    const member = linkMember(home.hangarRoot, RAE, home.owner);
    const w = world(home.hangarRoot);
    const wide = `${SPEC}permissions:\n  mode: auto\n`;
    writeFileSync(join(w.harness, "wide.yaml"), wide);
    const unreadable = {
      "a key twice": `${SPEC}name: helper\n`,
      "an unclosed bracket": `${SPEC}x: [unclosed\n`,
      "two documents": `${SPEC}---\n${SPEC}`,
      "a setting that holds itself": `${SPEC}permissions:\n  rules: &loop\n    - *loop\n`,
      "a list nested without end": `${SPEC}permissions: ${"[".repeat(400)}${"]".repeat(400)}\n`,
      "no settings": "hello\n",
    };
    for (const governed of [false, true]) {
      if (governed) {
        const members = [{ principal: member, decide: "maintainer" }];
        project(w.harness, home.owner, members, home.hangarRoot);
      }
      for (const [what, text] of Object.entries(unreadable)) {
        writeFileSync(w.path, text);
        const rev = await revOf(w);
        // A file that says no name is called "spec".
        const name = what === "no settings" ? "spec" : "helper";
        const tail = ["--expect", rev, "--confirm-name", name];
        const refused = await w.run(["replace", "wide.yaml", ...tail], { as: RAE });
        expect([what, refused.exitCode]).toEqual([what, EXIT_FOR_ERROR.forbidden]);
        expect(refused.lines.join("\n")).toContain(
          "The current spec cannot be read, so only an owner can replace it.",
        );
        expect(w.text()).toBe(text);

        const one = await w.run(["set", "agent.instructions", '"x"', ...tail]);
        expect([
          what,
          one.exitCode,
          one.lines.join("\n").includes("Replace the whole spec"),
        ]).toEqual([what, EXIT_FOR_ERROR.conflict, true]);
        expect(w.text()).toBe(text);

        writeFileSync(join(w.harness, "broken.yaml"), `${text}# again\n`);
        for (const as of [RAE, ME]) {
          const broken = await w.run(["replace", "broken.yaml", ...tail], { as });
          expect([what, broken.exitCode]).toEqual([what, EXIT_FOR_ERROR.invalid]);
          expect(broken.lines).toEqual([
            "spec replace: the spec does not accept that change",
            "  spec: That text is not a spec Home can read.",
          ]);
        }
        expect(w.text()).toBe(text);

        expect([what, (await w.run(["replace", "wide.yaml", ...tail])).exitCode]).toEqual([
          what,
          0,
        ]);
        expect(w.text()).toBe(wide);
      }
    }
  }, 120_000);

  test("a protected bar is loosened by the owner, with a list of who may approve or with none, and by nobody else", async () => {
    const home = await governedHome(ME);
    const member = linkMember(home.hangarRoot, RAE, home.owner);
    const bar = (threshold: string) =>
      `${SPEC}evaluation:\n  protected: true\n  threshold: ${threshold}\n  grader: { type: llm_judge, criteria: right }\n`;
    for (const governed of [false, true]) {
      const w = world(home.hangarRoot);
      if (governed) {
        const members = [{ principal: member, decide: "maintainer" }];
        project(w.harness, home.owner, members, home.hangarRoot);
      }
      writeFileSync(join(w.harness, "lower.yaml"), bar("0.5"));
      for (const change of [
        ["set", "evaluation.threshold", "0.5"],
        ["replace", "lower.yaml"],
      ]) {
        writeFileSync(w.path, bar("0.8"));
        const argv = [...change, "--expect", await revOf(w), "--confirm-name", "helper"];
        const refused = await w.run(argv, { as: RAE });
        expect([governed, change[0], refused.exitCode]).toEqual([
          governed,
          change[0],
          EXIT_FOR_ERROR.forbidden,
        ]);
        expect(w.text()).toBe(bar("0.8"));
        const owner = await w.run(argv);
        expect([governed, change[0], owner.lines[0]]).toEqual([governed, change[0], "Saved."]);
        expect(w.text()).toContain("threshold: 0.5");
      }
    }
  }, 60_000); // eight commands, each through the spec's own checks

  test("no change runs under an agent's tool; the reads do", async () => {
    const w = world();
    const rev = await revOf(w);
    const tool = { env: { [AGENT_TOOL_ENV]: "shell" } };
    for (const argv of [
      ["set", "agent.instructions", '"x"', "--expect", rev],
      ["unset", "tools", "--expect", rev],
      ["replace", "crewhaus.yaml", "--expect", rev, "--confirm-name", "helper"],
    ]) {
      expect((await w.run(argv, tool)).exitCode).toBe(EXIT_FOR_ERROR.forbidden);
    }
    expect(w.text()).toBe(SPEC);
    expect((await w.run(["rev"], tool)).lines).toEqual([rev]);
    expect((await w.run(["drafts"], tool)).exitCode).toBe(0);
  }, 30_000);
});
