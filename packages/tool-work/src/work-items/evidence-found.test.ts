/**
 * The owner's policy says which evidence entry it checked when it accepts a proposal, and a
 * reader says "found" of that entry alone, while it is still the entry that was checked.
 */
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mintId, mintRunId } from "@crewhaus/control-contract";
import { ACCEPT_RULE } from "./actors";
import { foldWork } from "./fold";
import type { WorkActor } from "./records";
import { type WorkWrite, openWorkStore } from "./store";
import { personSaid, quoted, recordRow, sessionId, sessionsDir } from "./test-helpers";
import { itemDetail, viewContext } from "./view";

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});
function harness(): string {
  const dir = mkdtempSync(join(tmpdir(), "tool-work-found-"));
  dirs.push(dir);
  return dir;
}

const PERSON: WorkActor = { by: mintId("prn"), via: "home", role: "person" };
const POLICY = { policy: { accept: ["feature" as const, "fix" as const] } };

function readWork(dir: string) {
  const fold = foldWork(dir);
  if ("ok" in fold && !fold.ok) throw new Error(fold.reason);
  return fold as Extract<typeof fold, { ok: true }>;
}

function ok(write: WorkWrite): Extract<WorkWrite, { ok: true }> {
  if (!write.ok) throw new Error(`${write.code}: ${write.message}`);
  return write;
}

async function proposed(
  dir: string,
  kind: "feature" | "fix",
  evidence: readonly Record<string, unknown>[],
): Promise<string> {
  const run = mintRunId();
  const session = sessionId();
  recordRow(dir, run, { session });
  const written = await openWorkStore(dir).propose(
    {
      title: "Export the ledger",
      kind,
      basis: "user-pain",
      assessment: {
        problem: "Exports fail.",
        evidence,
        counterEvidence: [],
        doNothing: "People copy rows by hand.",
      } as never,
    },
    { by: "sys:runtime", via: "tool", role: "harness", run },
    { ...POLICY, proposer: { run, session, sessionRoot: sessionsDir(dir) } },
  );
  return ok(written).item.id;
}

function detail(dir: string, wi: string) {
  const fold = readWork(dir);
  const item = fold.items.get(wi);
  if (item === undefined) throw new Error("no such item");
  return itemDetail(openWorkStore(dir), item, fold, viewContext(dir, fold), { content: true });
}
const foundAt = (dir: string, wi: string) =>
  (detail(dir, wi).content?.assessment?.evidence ?? []).map((e) => e.found === true);
const opening = (dir: string, wi: string) =>
  readWork(dir)
    .items.get(wi)
    ?.history.find((line) => line.event === "accepted");

test("an accepted feature names the entry whose quote was found, and only that one reads found", async () => {
  const dir = harness();
  const said = await personSaid(dir);
  const wi = await proposed(dir, "feature", [
    quoted(`session:${said.session}#1`, "words nobody wrote in that message"),
    quoted(said.ref, said.quote),
    quoted(said.ref, said.quote),
  ]);
  expect(opening(dir, wi)).toMatchObject({ rule: ACCEPT_RULE, by: "sys:runtime", evidence: 1 });
  expect(opening(dir, wi)?.rev).toBe(1);
  expect(foundAt(dir, wi)).toEqual([false, true, false]);
  expect(detail(dir, wi).history.find((h) => h.event === "accepted")?.rule).toBe(ACCEPT_RULE);
});

test("a proposal cannot say for itself that a quote was found", async () => {
  const dir = harness();
  const said = await personSaid(dir);
  await expect(
    proposed(dir, "feature", [{ ...quoted(said.ref, said.quote), found: true }]),
  ).rejects.toThrow('evidence has no field "found"');
});

test("a fix the policy accepts unread has no entry that reads found", async () => {
  const dir = harness();
  const said = await personSaid(dir);
  const wi = await proposed(dir, "fix", [quoted(said.ref, said.quote)]);
  const line = opening(dir, wi);
  expect(line).toMatchObject({ rule: ACCEPT_RULE });
  expect(line).not.toHaveProperty("evidence");
  expect(foundAt(dir, wi)).toEqual([false]);
});

test("a person's accept checks nothing, so nothing reads found", async () => {
  const dir = harness();
  const wi = await proposed(dir, "feature", [quoted(`session:${sessionId()}#1`)]);
  const opened = await openWorkStore(dir).transition(wi, "open", { evidence: 0 }, PERSON);
  expect(ok(opened).item.state).toBe("open");
  expect(opening(dir, wi)).not.toHaveProperty("evidence");
  expect(foundAt(dir, wi)).toEqual([false]);
});

test("an edit that leaves the entry alone keeps it; one that changes its quote, its ref or its place does not", async () => {
  const dir = harness();
  const said = await personSaid(dir);
  const other = { label: "reported", kind: "user-report", ref: "acme/app#1", note: "Filed." };
  const edits: [string, readonly Record<string, unknown>[], readonly boolean[]][] = [
    ["note", [{ ...quoted(said.ref, said.quote), note: "Asked again." }, other], [true, false]],
    ["quote", [quoted(said.ref, "export the quarterly ledger"), other], [false, false]],
    ["ref", [quoted(`session:${said.session}#2`, said.quote), other], [false, false]],
    ["place", [other, quoted(said.ref, said.quote)], [false, false]],
  ];
  for (const [what, evidence, expected] of edits) {
    const wi = await proposed(dir, "feature", [quoted(said.ref, said.quote), other]);
    expect(foundAt(dir, wi)).toEqual([true, false]);
    const store = openWorkStore(dir);
    const before = readWork(dir).items.get(wi);
    ok(
      await store.update(
        wi,
        {
          expect: before?.rev as number,
          assessment: {
            problem: "Exports fail.",
            evidence,
            counterEvidence: [],
            doNothing: "People copy rows by hand.",
          },
        } as never,
        PERSON,
      ),
    );
    expect({ what, found: foundAt(dir, wi) }).toEqual({ what, found: [...expected] });
  }
});

test("an item a person opened again was not checked again", async () => {
  const dir = harness();
  const said = await personSaid(dir);
  const wi = await proposed(dir, "feature", [quoted(said.ref, said.quote)]);
  const store = openWorkStore(dir);
  ok(await store.transition(wi, "closed", { outcome: "cancelled" }, PERSON));
  // Closed, it still reads as it did when the policy opened it.
  expect(foundAt(dir, wi)).toEqual([true]);
  ok(await store.transition(wi, "open", {}, PERSON));
  expect(foundAt(dir, wi)).toEqual([false]);
});
