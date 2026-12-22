/**
 * What an owner's approval writes: the settings frozen when the owner was asked, at the
 * revision they were chosen for, once; and nothing when any of that has changed.
 */
import { afterAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { openHangarRegistry } from "@crewhaus/harness-registry";
import { type ApprovalRef, approvalSettings } from "./approval";
import { agreementCommitPort } from "./approval-port";
import { type GenerateIssue, generateHarness } from "./generation";
import { cleanupPlan } from "./session/resume";
import { answerQuestion } from "./session/steps";
import {
  digestOf,
  moveSession,
  openSession,
  readResources,
  recordResource,
  sessionPaths,
  underLease,
  writeApprovalSnapshot,
} from "./session/store";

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

  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "a folder or a file that cannot be read or written now is not a spec that moved",
    async () => {
      const h = await asked("locked");
      const before = h.text();
      const port = portOf(h.hangarRoot);
      for (const path of [h.spec, sessionPaths(h.root, h.crs).approval]) {
        chmodSync(path, 0o000);
        expect((await port.read(h.dir, h.row)).state).toBe("unwritable");
        expect((await port.commit(h.dir, h.row)).state).toBe("unwritable");
        expect(approvalSettings(h.root, h.row.subject, h.dir).state).toBe("unavailable");
        chmodSync(path, 0o600);
      }
      mkdirSync(join(h.dir, ".crewhaus"), { recursive: true });
      chmodSync(h.dir, 0o500);
      try {
        expect(await port.read(h.dir, h.row)).toEqual({ state: "ready" });
        expect((await port.commit(h.dir, h.row)).state).toBe("unwritable");
        expect(h.text()).toBe(before);
      } finally {
        chmodSync(h.dir, 0o700);
      }
      expect(await port.commit(h.dir, h.row)).toEqual({ state: "applied" });
      expect(h.text()).not.toBe(before);
    },
    20_000,
  );
});

describe("whose file the spec is after a grant", () => {
  const ownRow = (h: Awaited<ReturnType<typeof asked>>) =>
    readResources(h.root, h.crs).find((r) => r.kind === "spec-file");
  const specGoes = (h: Awaited<ReturnType<typeof asked>>) =>
    cleanupPlan(h.root, h.crs).some((item) => item.kind === "spec-file");

  test("the setup's own, however far the commit got before it stopped", async () => {
    for (const seam of ["afterRecord", "afterCommit"] as const) {
      const h = await asked(`owned-${seam}`);
      const before = h.text();
      const stopped = agreementCommitPort({
        hangarRoot: h.hangarRoot,
        writer: "home.creation",
        check: () => [],
        [seam]: () => {
          throw new Error("crashed");
        },
      });
      await stopped.commit(h.dir, h.row).catch(() => undefined);
      expect(h.text() === before).toBe(seam === "afterRecord");
      expect([ownRow(h)?.state, specGoes(h)]).toEqual(["created", true]);
      // A link to the folder is the same folder.
      const alias = join(temp(`${seam}-alias`), "steward");
      symlinkSync(h.dir, alias);
      expect(await portOf(h.hangarRoot).commit(alias, h.row)).toEqual({ state: "applied" });
      expect(h.text()).not.toBe(before);
      expect(ownRow(h)).toMatchObject({ state: "finished", sha256: digestOf(h.text()) });
      expect(specGoes(h)).toBe(true);
      writeFileSync(h.spec, `${h.text()}# a person's own note\n`);
      expect(specGoes(h)).toBe(false);
    }
  }, 20_000);

  test("a person's, once a cleanup let the folder go: a grant writes it and changes no row", async () => {
    const h = await asked("let-go");
    const before = h.text();
    const written = readResources(h.root, h.crs).find((r) => r.kind === "spec-file");
    for (const row of readResources(h.root, h.crs)) {
      if (row.path === undefined) continue;
      const { kind, path } = row;
      recordResource(h.root, h.crs, {
        kind,
        path,
        ...(row.sha256 !== undefined ? { sha256: row.sha256 } : {}),
        state: "released",
      });
    }
    expect(ownRow(h)).toMatchObject({ state: "released", sha256: written?.sha256 as string });
    const rows = readResources(h.root, h.crs);
    expect(await portOf(h.hangarRoot).commit(h.dir, h.row)).toEqual({ state: "applied" });
    expect(h.text()).not.toBe(before);
    expect(readResources(h.root, h.crs)).toEqual(rows);
  }, 20_000);

  test("a setup that is busy keeps the approval for the next try, and a cancelled one still takes it", async () => {
    const h = await asked("busy");
    const before = h.text();
    const port = portOf(h.hangarRoot);
    await underLease(h.root, h.crs, { what: "cleaning up", state: "any" }, async () => {
      expect(await port.commit(h.dir, h.row)).toMatchObject({ state: "unwritable" });
    });
    expect(h.text()).toBe(before);
    moveSession(h.root, h.crs, "cancelled");
    expect(await port.commit(h.dir, h.row)).toEqual({ state: "applied" });
    expect(ownRow(h)).toMatchObject({ state: "finished", sha256: digestOf(h.text()) });
  }, 20_000);
});

describe("what an owner is asked to approve", () => {
  test("each setting as a grant would write it, beside what it is now", async () => {
    const h = await asked("shown");
    const port = portOf(h.hangarRoot);
    const subject = h.row.subject;
    const read = approvalSettings(h.root, subject, h.dir);
    if (read.state !== "ready") throw new Error(read.reason);
    expect(read.settings.map((s) => String(s.id))).toEqual([...subject.rows]);
    for (const s of read.settings) {
      expect(s.label).not.toBe("");
      expect([s.value, s.consequence, s.details]).not.toEqual([
        s.before,
        s.beforeConsequence,
        s.beforeDetails,
      ]);
    }
    expect(JSON.stringify(read.settings.map((s) => s.value))).toContain("acme/widgets");
    // Once written, what it is now is what was asked for.
    await port.commit(h.dir, h.row);
    const after = approvalSettings(h.root, subject, h.dir);
    if (after.state !== "ready") throw new Error(after.reason);
    expect(after.settings.map((s) => s.value)).toEqual(read.settings.map((s) => s.value));
    expect(after.settings.map((s) => s.before)).toEqual(read.settings.map((s) => s.value));
  }, 20_000);

  test("nothing but why, once the spec or the choices changed", async () => {
    const h = await asked("outdated");
    const spec = h.text();
    writeFileSync(h.spec, `${spec}\n# a note\n`);
    expect(approvalSettings(h.root, h.row.subject, h.dir)).toMatchObject({ state: "stale" });
    writeFileSync(h.spec, "name: [\n");
    expect(approvalSettings(h.root, h.row.subject, h.dir)).toMatchObject({ state: "stale" });
    writeFileSync(h.spec, spec);
    const frozen = sessionPaths(h.root, h.crs).approval;
    writeFileSync(frozen, readFileSync(frozen, "utf8").replace("acme/widgets", "other/place"));
    expect(approvalSettings(h.root, h.row.subject, h.dir)).toMatchObject({ state: "stale" });
  }, 20_000);
});
