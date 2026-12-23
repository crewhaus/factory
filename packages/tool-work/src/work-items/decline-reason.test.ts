/** Why a declined pull request was declined: one question for each close, answered by a person. */
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DECLINE_REASONS, mintId } from "@crewhaus/control-contract";
import { OUTCOME_RULE, WORK_ACTOR_RULES } from "./actors";
import { DECLINE_REASON_SKIPPED, declineReasonOf } from "./decline-reason";
import { foldWork } from "./fold";
import type { WorkActor } from "./records";
import { type WorkRefusal, type WorkWrite, openWorkStore } from "./store";

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});
function harness(): string {
  const dir = mkdtempSync(join(tmpdir(), "tool-work-declined-"));
  dirs.push(dir);
  return dir;
}

const PERSON: WorkActor = { by: mintId("prn"), via: "home", role: "person" };
const TRACKER: WorkActor = { by: "sys:outcomes", via: "system", role: "system" };

function readWork(dir: string) {
  const fold = foldWork(dir);
  if ("ok" in fold && !fold.ok) throw new Error(fold.reason);
  return fold as Extract<typeof fold, { ok: true }>;
}

function ok(write: WorkWrite): Extract<WorkWrite, { ok: true }> {
  if (!write.ok) throw new Error(`${write.code}: ${write.message}`);
  return write;
}
function refused(write: WorkWrite): WorkRefusal {
  if (write.ok) throw new Error("expected a refusal");
  return write;
}

async function opened(dir: string): Promise<string> {
  const made = await openWorkStore(dir).create({ title: "Fix", kind: "fix" }, PERSON);
  return ok(made).item.id;
}
/** The tracker closes the item because its pull request was closed without merging. */
const prClosed = async (dir: string, wi: string) =>
  ok(
    await openWorkStore(dir).transition(
      wi,
      "closed",
      { outcome: "declined", reasonCode: "pr-closed" },
      TRACKER,
      OUTCOME_RULE,
    ),
  );
function item(dir: string, wi: string) {
  const found = readWork(dir).items.get(wi);
  if (found === undefined) throw new Error("no such item");
  return found;
}

test("every reason a decline takes, and a skip, is an answer, and only a person gives one", async () => {
  expect(WORK_ACTOR_RULES.answer).toEqual(["person"]);
  const dir = harness();
  for (const reason of [...DECLINE_REASONS, DECLINE_REASON_SKIPPED] as const) {
    const wi = await opened(dir);
    expect(declineReasonOf(item(dir, wi))).toBeNull();
    await prClosed(dir, wi);
    expect(declineReasonOf(item(dir, wi))).toEqual({ state: "ask" });
    for (const role of ["harness", "service", "system"] as const) {
      const by = role === "harness" ? "sys:runtime" : "sys:outcomes";
      expect(
        refused(
          await openWorkStore(dir).declineReason(wi, { reason }, {
            by,
            via: "tool",
            role,
          } as never),
        ).code,
      ).toBe("forbidden");
    }
    ok(await openWorkStore(dir).declineReason(wi, { reason }, PERSON));
    expect(declineReasonOf(item(dir, wi))).toEqual(
      reason === DECLINE_REASON_SKIPPED ? { state: "skipped" } : { state: "answered", reason },
    );
  }
});

test("the answer is one line after the close, and the item stays as the tracker left it", async () => {
  const dir = harness();
  const wi = await opened(dir);
  await prClosed(dir, wi);
  const before = item(dir, wi);
  ok(
    await openWorkStore(dir).declineReason(
      wi,
      { reason: "wont-fix", note: "We are replacing this importer." },
      PERSON,
    ),
  );
  const after = item(dir, wi);
  expect(after).toMatchObject({
    state: "closed",
    outcome: "declined",
    rev: before.rev + 1,
  });
  expect(after.reasonCode).toBe(before.reasonCode);
  expect(after.history).toHaveLength(before.history.length + 1);
  expect(after.history.at(-1)).toMatchObject({
    event: "updated",
    reasonCode: "wont-fix",
    by: PERSON.by,
  });
  // The note is the item's content; the line holds none of it.
  expect(JSON.stringify(after.history)).not.toContain("importer");
  expect(openWorkStore(dir).revision(wi, after.rev)?.notes?.at(-1)).toMatchObject({
    text: "We are replacing this importer.",
    by: PERSON.by,
  });
});

test("asked once: an answer is not replaced, and what was not asked is not answered", async () => {
  const dir = harness();
  const store = openWorkStore(dir);
  const wi = await opened(dir);
  const answer = { reason: "wont-fix" } as const;
  expect(refused(await store.declineReason(wi, answer, PERSON)).reason).toBe("nothing_to_answer");
  await prClosed(dir, wi);
  ok(await store.declineReason(wi, { reason: DECLINE_REASON_SKIPPED }, PERSON));
  const lines = item(dir, wi).history.length;
  expect(refused(await store.declineReason(wi, answer, PERSON))).toMatchObject({
    code: "conflict",
    reason: "already_answered",
  });
  expect(item(dir, wi).history).toHaveLength(lines);

  // A person who closed it themselves was the one who decided.
  const mine = await opened(dir);
  ok(await store.transition(mine, "closed", { outcome: "cancelled" }, PERSON));
  expect(declineReasonOf(item(dir, mine))).toBeNull();
  expect(refused(await store.declineReason(mine, answer, PERSON)).reason).toBe("nothing_to_answer");
});

test("a pull request reopened and closed again is asked about again", async () => {
  const dir = harness();
  const store = openWorkStore(dir);
  const wi = await opened(dir);
  await prClosed(dir, wi);
  ok(await store.declineReason(wi, { reason: "wont-fix" }, PERSON));
  ok(await store.transition(wi, "open", {}, TRACKER, OUTCOME_RULE));
  expect(declineReasonOf(item(dir, wi))).toBeNull();
  await prClosed(dir, wi);
  expect(declineReasonOf(item(dir, wi))).toEqual({ state: "ask" });
  ok(await store.declineReason(wi, { reason: "out-of-scope" }, PERSON));
  expect(declineReasonOf(item(dir, wi))).toEqual({ state: "answered", reason: "out-of-scope" });
});

test("another edit of the closed item is not an answer", async () => {
  const dir = harness();
  const wi = await opened(dir);
  await prClosed(dir, wi);
  ok(await openWorkStore(dir).update(wi, { expect: item(dir, wi).rev, title: "Fix it" }, PERSON));
  expect(declineReasonOf(item(dir, wi))).toEqual({ state: "ask" });
});

test("a reason outside the list, a note with a skip and a note too long are refused, and write nothing", async () => {
  const dir = harness();
  const store = openWorkStore(dir);
  const wi = await opened(dir);
  await prClosed(dir, wi);
  const before = item(dir, wi);
  for (const [answer, field] of [
    [{ reason: "pr-closed" }, "reason"],
    [{ reason: "constructor" }, "reason"],
    [{ reason: DECLINE_REASON_SKIPPED, note: "Later." }, "note"],
    [{ reason: "other", note: "x".repeat(100_000) }, "note"],
  ] as const) {
    expect(refused(await store.declineReason(wi, answer as never, PERSON))).toMatchObject({
      code: "invalid",
      field,
    });
  }
  expect(item(dir, wi)).toEqual(before);
});
