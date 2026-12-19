/**
 * What an owner's approval writes: the settings frozen when the owner was asked, at the
 * revision they were chosen for, once; and nothing when any of that has changed.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { openHangarRegistry } from "@crewhaus/harness-registry";
import type { ApprovalRef } from "./approval";
import { agreementCommitPort } from "./approval-port";
import { type GenerateIssue, generateHarness } from "./generation";
import { answerQuestion } from "./session/steps";
import { openSession, writeApprovalSnapshot } from "./session/store";

const ROOTS: string[] = [];
const temp = (name: string): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), `creation-port-${name}-`)));
  ROOTS.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of ROOTS) rmSync(dir, { recursive: true, force: true });
});

/** A harness a non-owner made, with what they asked the owner for. */
async function asked(name: string) {
  const hangarRoot = temp(name);
  const root = join(hangarRoot, "creation");
  const { crs } = openSession({
    root,
    outcome: "maintain-project",
    createdBy: null,
    from: "cli",
  });
  for (const [question, text] of Object.entries({
    name: "steward",
    purpose: "Keep the dependencies fresh.",
    repo: "acme/widgets",
    checks: "bun test",
  })) {
    answerQuestion(root, crs, question, { text });
  }
  const dir = join(temp(`${name}-harness`), "steward");
  const refs: ApprovalRef[] = [];
  const made = await generateHarness(root, crs, {
    dir,
    owner: false,
    registry: openHangarRegistry({
      root: join(hangarRoot, "registry"),
      watchmeRoot: join(hangarRoot, "watchme"),
      env: {},
    }),
    check: () => [],
    fileApproval: async (ref) => {
      refs.push(ref);
      return "dec_01m9d71tf97bs89yc8be9e9zsg";
    },
  });
  expect(made.ok).toBe(true);
  const row = { subject: refs[0] as ApprovalRef };
  const spec = join(dir, "crewhaus.yaml");
  return { hangarRoot, root, crs, dir, row, spec, text: () => readFileSync(spec, "utf8") };
}

const portOf = (hangarRoot: string, check: () => GenerateIssue[] = () => []) =>
  agreementCommitPort({ hangarRoot, writer: "home.creation", check });

describe("what an approval writes", () => {
  test("the frozen settings, once", async () => {
    const h = await asked("once");
    const port = portOf(h.hangarRoot);
    const before = h.text();
    expect(await port.read(h.dir, h.row)).toEqual({ state: "ready" });
    expect(h.text()).toBe(before);
    expect(await port.commit(h.dir, h.row)).toEqual({ state: "applied" });
    const after = h.text();
    expect(after).not.toBe(before);
    expect(await port.read(h.dir, h.row)).toEqual({ state: "applied" });
    expect(await port.commit(h.dir, h.row)).toEqual({ state: "applied" });
    expect(h.text()).toBe(after);
  }, 20_000);

  test("nothing once the spec moved", async () => {
    const h = await asked("moved");
    const moved = `${h.text()}\n# a person's own note\n`;
    writeFileSync(h.spec, moved);
    expect((await portOf(h.hangarRoot).commit(h.dir, h.row)).state).toBe("stale");
    expect(h.text()).toBe(moved);
  }, 20_000);

  test("nothing once the frozen settings changed, or the session or the spec is gone", async () => {
    const h = await asked("changed");
    const before = h.text();
    const port = portOf(h.hangarRoot);
    writeApprovalSnapshot(h.root, h.crs, "{}");
    expect((await port.commit(h.dir, h.row)).state).toBe("stale");
    rmSync(join(h.root, h.crs), { recursive: true });
    expect((await port.commit(h.dir, h.row)).state).toBe("stale");
    expect(h.text()).toBe(before);
    expect((await port.read(join(dirname(h.dir), "nowhere"), h.row)).state).toBe("stale");
  }, 20_000);

  test("nothing that holds a hidden value's placeholder", async () => {
    const h = await asked("placeholder");
    const before = h.text();
    const port = portOf(h.hangarRoot, () => [
      { path: ["permissions"], message: "holds a hidden value's placeholder", code: "placeholder" },
    ]);
    expect(await port.commit(h.dir, h.row)).toEqual({
      state: "refused",
      reason: expect.stringContaining("placeholder"),
    });
    expect(h.text()).toBe(before);
  }, 20_000);
});
