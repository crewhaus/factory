import { afterAll, afterEach, describe, expect, test } from "bun:test";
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
import { agreementRevisionsFileOf } from "@crewhaus/control-records";
import { openHangarRegistry } from "@crewhaus/harness-registry";
import { clearPostCommitHooks, commitSpec, specRev } from "@crewhaus/spec-patch/commit";
import { agreementRowsOf, registerAgreementRevisionsHook } from "./agreement-revisions";
import { type GenerateIssue, dryRun, generateHarness, planGeneration } from "./generation";
import { answerQuestion } from "./session/steps";
import { openSession } from "./session/store";

const ROOTS: string[] = [];
const temp = (name: string): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), `creation-generate-${name}-`)));
  ROOTS.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of ROOTS) rmSync(dir, { recursive: true, force: true });
});
afterEach(() => clearPostCommitHooks());

const registryAt = (root: string) =>
  openHangarRegistry({ root: join(root, "registry"), watchmeRoot: join(root, "watchme"), env: {} });

function maintainSession(root: string) {
  const head = openSession({ root, outcome: "maintain-project", createdBy: null, from: "cli" });
  answerQuestion(root, head.crs, "name", { text: "steward" });
  answerQuestion(root, head.crs, "purpose", { text: "Keep the dependencies fresh." });
  answerQuestion(root, head.crs, "repo", { text: "acme/widgets" });
  answerQuestion(root, head.crs, "checks", { text: "bun test" });
  return head;
}

describe("generation", () => {
  test("plans a spec that passes its own dry run, with a rehearsal case and a deployment plan", () => {
    const root = temp("plan");
    const head = maintainSession(root);
    const plan = planGeneration(root, head.crs, { owner: true });
    expect(dryRun(plan.yaml)).toEqual([]);
    expect(plan.evals.rehearsal.tags).toEqual(["rehearsal"]);
    expect(plan.evals.examples.length).toBeGreaterThan(0);
    expect(plan.deployment.requiredConnections).toEqual(["project"]);
    expect(plan.yaml).toContain("github:acme/widgets");
    expect(plan.pending).toEqual([]);
  });

  test("a spec holding a hidden value's placeholder is refused before the dry run and nothing is written", async () => {
    const root = temp("placeholder");
    const head = openSession({ root, outcome: "something-else", createdBy: null, from: "cli" });
    const masked = ["[", "red", "acted", "]"].join("");
    const angled = ["«", "x-api", "-key", "»"].join("");
    answerQuestion(root, head.crs, "name", { text: "helper" });
    answerQuestion(root, head.crs, "purpose", { text: `Call it with ${masked} and ${angled}.` });
    const order: string[] = [];
    const check = (yaml: string): GenerateIssue[] => {
      order.push("check");
      return yaml.includes(masked) || yaml.includes(angled)
        ? [
            {
              path: ["agent", "instructions"],
              message: "holds a hidden value's placeholder",
              code: "placeholder",
            },
          ]
        : [];
    };
    const dir = join(root, "harnesses", "helper");
    const got = await generateHarness(root, head.crs, {
      dir,
      owner: true,
      registry: registryAt(root),
      check,
    });
    expect(got).toEqual({
      ok: false,
      code: "edit_rejected",
      issues: [
        {
          path: ["agent", "instructions"],
          message: "holds a hidden value's placeholder",
          code: "placeholder",
        },
      ],
    });
    expect(order).toEqual(["check"]);
    expect(existsSync(join(dir, "crewhaus.yaml"))).toBe(false);
    expect(registryAt(root).list()).toHaveLength(0);
  });

  test("a creator who is not an owner gets the owner's rows at their safest, and the choice goes to the owner", async () => {
    const root = temp("non-owner");
    const head = maintainSession(root);
    const filed: { rows: readonly string[]; dir: string }[] = [];
    const dir = join(root, "harnesses", "steward");
    const got = await generateHarness(root, head.crs, {
      dir,
      owner: false,
      registry: registryAt(root),
      fileApproval: async ({ rows, harnessDir }) => {
        filed.push({ rows, dir: harnessDir });
        return "dec_01m9d71tf97bs89yc8be9e9zsg";
      },
    });
    expect(got.ok).toBe(true);
    if (!got.ok) return;
    const written = readFileSync(join(dir, "crewhaus.yaml"), "utf8");
    expect(written).toContain("preset: observe");
    expect(written).not.toContain("policy: auto");
    expect(filed).toEqual([{ rows: got.plan.pending, dir }]);
    expect(got.plan.pending).toContain("publish");
    expect(got.decision).toBe("dec_01m9d71tf97bs89yc8be9e9zsg");
  });

  test("an existing spec is never replaced", async () => {
    const root = temp("exists");
    const head = maintainSession(root);
    const dir = temp("taken");
    writeFileSync(join(dir, "crewhaus.yaml"), "name: theirs\n");
    const got = await generateHarness(root, head.crs, {
      dir,
      owner: true,
      registry: registryAt(root),
    });
    expect(got.ok).toBe(true);
    expect(readFileSync(join(dir, "crewhaus.yaml"), "utf8")).toBe("name: theirs\n");
  });
});

describe("agreement revisions", () => {
  test("a commit that changes the agreement writes one row of names and revisions, and no setting's value", async () => {
    const root = temp("revisions");
    const head = maintainSession(root);
    const dir = join(root, "harnesses", "steward");
    const made = await generateHarness(root, head.crs, {
      dir,
      owner: true,
      registry: registryAt(root),
    });
    expect(made.ok).toBe(true);
    registerAgreementRevisionsHook();
    const specPath = join(dir, "crewhaus.yaml");
    const text = readFileSync(specPath, "utf8");
    const committed = await commitSpec(
      { specPath },
      {
        kind: "edits",
        edits: [{ path: ["permissions", "authority", "preset"], value: "observe" }],
      },
      { expectedRev: specRev(text), writer: "cli.spec", actor: { kind: "process" } },
    );
    expect(committed.ok).toBe(true);
    const file = join(dir, agreementRevisionsFileOf(dir));
    const rows = readFileSync(file, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toEqual(
      expect.objectContaining({
        v: 1,
        rev: 1,
        rows: ["authority"],
        actor: null,
        cmd: null,
        policyRevision: expect.stringMatching(/^sha256:[0-9a-f]{64}$/),
      }),
    );
    expect(readFileSync(file, "utf8")).not.toContain("observe");

    const after = readFileSync(specPath, "utf8");
    await commitSpec(
      { specPath },
      { kind: "edits", edits: [{ path: ["description"], value: "A steward." }] },
      { expectedRev: specRev(after), writer: "cli.spec", actor: { kind: "process" } },
    );
    expect(readFileSync(file, "utf8").trim().split("\n")).toHaveLength(1);
  });

  test("maps a changed setting to its agreement row", () => {
    expect(
      agreementRowsOf([
        "permissions.authority",
        "repositories",
        "agent.tools",
        "agent.instructions",
        "name",
      ]),
    ).toEqual(["authority", "checks", "tools"]);
  });
});
