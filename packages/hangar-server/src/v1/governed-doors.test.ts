/**
 * Every Home door that settles a decision, on a harness Home governs, decides who may decide
 * from Home's own access records: the inbox's verdicts and deferrals, the approvals routes and
 * standing rules as well as the decisions API. A list rewritten or removed in the harness never
 * raises who may decide, and while the harness's own list is not in place nothing is decided
 * there: the door answers 409 with `crewhaus access sync`, its receipt settles rejected and the
 * request keeps waiting.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openActionDecision } from "@crewhaus/control-records";
import { foldReadOnly } from "@crewhaus/session-store";
import { type V1Home, v1Home } from "../__test__/v1-home";

const STAMP = new Date(Date.now() - 60_000).toISOString();
const MERGE = "dec_01jc0000000000000000000f02";
const ASK = "appr_00000000000000f1";
const OPERATOR_ASK = "appr_00000000000000f2";

function approval(id: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    toolName: "Write",
    inputHash: `hash-${id}`,
    input: { path: `notes/${id}.md` },
    runId: "run_00000000000000f0",
    sessionId: "sess_00000000000000ff",
    surface: "daemon",
    createdAt: STAMP,
    ...extra,
  };
}

/** Every receipt line in a harness's command ledger. */
function receiptLines(dir: string): Record<string, unknown>[] {
  const at = join(dir, ".crewhaus", "run", "control", "commands");
  if (!existsSync(at)) return [];
  return readdirSync(at)
    .filter((name) => name.endsWith(".jsonl"))
    .sort()
    .flatMap((name) => readFileSync(join(at, name), "utf8").split("\n"))
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

/** The final state of each receipt written after `before` lines, by id. */
function settledSince(dir: string, before: number): Map<string, Record<string, unknown>> {
  const out = new Map<string, Record<string, unknown>>();
  for (const row of receiptLines(dir).slice(before)) out.set(String(row["id"]), row);
  return out;
}

const reasonOf = (body: Record<string, unknown>) => {
  const error = body["error"];
  return typeof error === "object" && error !== null
    ? (error as Record<string, unknown>)["reason"]
    : body["reason"];
};

let home: V1Home;
let sam: { principal: string; secret: string };
let n = 0;

beforeAll(async () => {
  home = await v1Home();
  sam = await home.member("Sam", "operator");
}, 60_000); // a booted Home and a member's sign-in

afterAll(async () => {
  await home?.t.stop();
});

/** A harness of its own, governed, with a maintainer-class merge and requests waiting. */
async function governed() {
  n += 1;
  const h = await home.harness(`doors-${n}`, {
    approvals: [approval(ASK, { requiredClass: "maintainer" }), approval(OPERATOR_ASK)],
  });
  const opened = await openActionDecision(h.dir, {
    id: MERGE,
    kind: "merge",
    subject: { ref: `${h.id}/work/wi_01jc0000000000000000000f03`, revision: "rev-1" },
    requiredClass: "maintainer",
    proposedBy: "sys:scheduler",
    now: Date.now() - 60_000,
  });
  if (!opened.ok) throw new Error(opened.reason);
  await home.sync();
  const listFile = join(h.dir, ".crewhaus", "run", "control", "approvers.json");
  expect(existsSync(listFile)).toBe(true);
  /** Rewrite the list so Sam reads as an owner. */
  const rewrite = () => {
    const body = JSON.parse(readFileSync(listFile, "utf8")) as Record<string, unknown>;
    const members = (body["members"] as Record<string, unknown>[]).map((m) =>
      m["principal"] === sam.principal ? { ...m, decide: "owner" } : m,
    );
    expect(members.some((m) => m["decide"] === "owner")).toBe(true);
    writeFileSync(listFile, JSON.stringify({ ...body, members }));
  };
  const remove = () => rmSync(listFile);
  const items = async (secret?: string) =>
    (
      await home.call("GET", `/api/v1/attention?harness=${h.id}&state=all`, {
        ...(secret !== undefined ? { secret } : {}),
      })
    ).body;
  const itemFor = async (match: (item: Record<string, unknown>) => boolean) => {
    const found = (
      (await items(sam.secret))["items"] as Record<string, unknown>[] | undefined
    )?.find(match);
    if (found === undefined) throw new Error("no such item");
    return String(found["ref"]);
  };
  const mergeItem = () =>
    itemFor(
      (i) =>
        i["kind"] === "merge-ready" && (i["source"] as Record<string, unknown>)?.["id"] === MERGE,
    );
  const askItem = () =>
    itemFor(
      (i) =>
        i["kind"] === "permission" &&
        JSON.stringify(i["evidence"] ?? []).includes(ASK) &&
        !JSON.stringify(i["evidence"] ?? []).includes(OPERATOR_ASK),
    );
  const act = (ref: string, verb: string, body: unknown, secret?: string) =>
    home.call("POST", `/api/v1/harnesses/${h.id}/attention/${ref}/${verb}`, {
      body,
      ...(secret !== undefined ? { secret } : {}),
    });
  const legacy = (id: string, verb: "grant" | "deny", secret?: string) =>
    home.call("POST", `/api/h/${h.id}/approvals/${id}/${verb}`, {
      body: {},
      ...(secret !== undefined ? { secret } : {}),
    });
  const mergeState = async () =>
    (await home.call("GET", `/api/v1/decisions/${h.id}/decision/${MERGE}`)).body["state"];
  const askDecision = (id: string) =>
    foldReadOnly(join(h.dir, ".crewhaus", "sessions")).records.find((r) => r.id === id)?.decision;
  return {
    h,
    rewrite,
    remove,
    items,
    mergeItem,
    askItem,
    act,
    legacy,
    mergeState,
    askDecision,
  };
}

describe("the inbox decides a merge by Home's records", () => {
  for (const [what, change] of [
    ["rewritten", "rewrite"],
    ["removed", "remove"],
  ] as const) {
    test(`with the harness's list ${what}, an operator's grant of a maintainer-class merge is refused by class, and nothing is granted`, async () => {
      const g = await governed();
      const ref = await g.mergeItem();
      g[change]();
      const before = receiptLines(g.h.dir).length;
      const res = await g.act(ref, "resolve", { choice: "merge" }, sam.secret);
      expect(res.status).toBe(403);
      expect(reasonOf(res.body)).toBe("class");
      expect(await g.mergeState()).toBe("pending");
      // Refused while planning: no receipt at all, so none that succeeded.
      const written = [...settledSince(g.h.dir, before).values()];
      expect(written.filter((r) => r["state"] === "succeeded")).toEqual([]);
      expect(written).toEqual([]);
    }, 20_000); // a harness registered and its list written through a live server
  }

  test("the inbox list says what an operator reaches, whatever the harness's list says", async () => {
    const g = await governed();
    g.rewrite();
    const body = await g.items(sam.secret);
    const you = (body["you"] as Record<string, unknown>[]).find((r) => r["harness"] === g.h.id);
    expect(you?.["class"]).toBe("operator");
  }, 20_000); // a harness registered and its list written through a live server

  test("the inbox holds while the list is not in place: the owner's grant is 409, its receipt rejected", async () => {
    const g = await governed();
    const ref = await g.mergeItem();
    g.remove();
    const before = receiptLines(g.h.dir).length;
    const res = await g.act(ref, "resolve", { choice: "merge" });
    expect(res.status).toBe(409);
    expect(reasonOf(res.body)).toBe("approvers_unsynced");
    expect(JSON.stringify(res.body)).toContain("crewhaus access sync");
    const written = [...settledSince(g.h.dir, before).values()];
    expect(written.map((r) => [r["kind"], r["state"]])).toEqual([
      ["attention.resolve", "rejected"],
    ]);
    expect(await g.mergeState()).toBe("pending");
  }, 20_000); // a harness registered and its list written through a live server

  test("putting off a request from the inbox holds too while the list is not in place", async () => {
    const g = await governed();
    const ref = await g.askItem();
    g.remove();
    const res = await g.act(ref, "defer", {
      until: new Date(Date.now() + 86_400_000).toISOString(),
      reason: "scheduled",
    });
    expect(res.status).toBe(409);
    expect(reasonOf(res.body)).toBe("approvers_unsynced");
    const record = foldReadOnly(join(g.h.dir, ".crewhaus", "sessions")).records.find(
      (r) => r.id === ASK,
    );
    expect(record?.deferredUntil).toBeUndefined();
  }, 20_000); // a harness registered and its list written through a live server
});

describe("the approvals routes decide by Home's records", () => {
  const decisionReceipt = (dir: string, before: number, id: string) =>
    [...settledSince(dir, before).values()].filter(
      (r) => r["kind"] === "decisions.resolve" && String(r["target"]).endsWith(`/decision/${id}`),
    );

  test("a list rewritten in the harness never lets an operator grant a maintainer-class request", async () => {
    const g = await governed();
    g.rewrite();
    const before = receiptLines(g.h.dir).length;
    const res = await g.legacy(ASK, "grant", sam.secret);
    expect(res.status).toBe(403);
    expect(g.askDecision(ASK)).toBeUndefined();
    expect(decisionReceipt(g.h.dir, before, ASK).map((r) => r["state"])).toEqual(["rejected"]);
  }, 20_000); // a harness registered and its list written through a live server

  test("with the list removed nothing is granted: an operator is refused, the owner hears it is not in place", async () => {
    const g = await governed();
    g.remove();
    let before = receiptLines(g.h.dir).length;
    const mine = await g.legacy(ASK, "grant", sam.secret);
    expect([403, 409]).toContain(mine.status);
    expect(g.askDecision(ASK)).toBeUndefined();
    expect(decisionReceipt(g.h.dir, before, ASK).map((r) => r["state"])).toEqual(["rejected"]);
    for (const verb of ["grant", "deny"] as const) {
      before = receiptLines(g.h.dir).length;
      const owner = await g.legacy(OPERATOR_ASK, verb);
      expect(owner.status).toBe(409);
      expect(reasonOf(owner.body)).toBe("approvers_unsynced");
      expect(String(owner.body["error"])).toContain("is not in place");
      expect(JSON.stringify(owner.body)).toContain("crewhaus access sync");
      expect(g.askDecision(OPERATOR_ASK)).toBeUndefined();
      expect(decisionReceipt(g.h.dir, before, OPERATOR_ASK).map((r) => r["state"])).toEqual([
        "rejected",
      ]);
    }
  }, 20_000); // a harness registered and its list written through a live server
});

describe("standing rules hold while the list is not in place", () => {
  test("rules.create and rules.revoke answer 409, and no rule is made", async () => {
    const g = await governed();
    // A request the owner granted while the list was in place.
    const granted = await home.call(
      "POST",
      `/api/v1/decisions/${g.h.id}/decision/${OPERATOR_ASK}/resolve`,
      { body: { choice: "grant" } },
    );
    expect(granted.status).toBe(200);
    g.remove();
    const made = await home.call("POST", `/api/v1/harnesses/${g.h.id}/standing-rules`, {
      body: {
        tool: "Write",
        pattern: `Write(notes/${OPERATOR_ASK}.md)`,
        derivedFrom: OPERATOR_ASK,
        reason: "other",
      },
    });
    expect(made.status).toBe(409);
    expect(reasonOf(made.body)).toBe("approvers_unsynced");
    expect(
      (
        ((made.body["error"] as Record<string, unknown>)["details"] as Record<string, unknown>)[
          "receipt"
        ] as Record<string, unknown>
      )["state"],
    ).toBe("rejected");
    const rules = await home.call("GET", `/api/v1/harnesses/${g.h.id}/standing-rules`);
    expect(rules.body["items"]).toEqual([]);
    const ended = await home.call(
      "POST",
      `/api/v1/harnesses/${g.h.id}/standing-rules/rule_01jc0000000000000000000f09/revoke`,
      { body: {} },
    );
    expect(ended.status).toBe(409);
    expect(reasonOf(ended.body)).toBe("approvers_unsynced");
  }, 20_000); // a harness registered and its list written through a live server
});
