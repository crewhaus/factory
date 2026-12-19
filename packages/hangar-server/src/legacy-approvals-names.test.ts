/**
 * The legacy approvals inbox and its grant answer show who decided only as Home names people:
 * a person's display name while a live grant covering the harness is theirs, else "a person",
 * and nothing for a request no person decided. The words a surface stored for who decided
 * (a Slack name, a CLI user, a stored local actor) are never served, and no principal id is
 * served to a caller who may not look people up.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { loadAccessSnapshot } from "@crewhaus/access-control";
import { type V1Home, v1Home } from "./__test__/v1-home";

const STAMP = new Date(Date.now() - 60_000).toISOString();
const SLACK_SHOWN = "Sloane Slackname";
const CLI_SHOWN = "cli-user-quill";
const HOME_SHOWN = "Homer Displayed";
const LOCAL = `local:#${"9f".repeat(32)}`;
const PENDING = "appr_00000000000000d9";

let home: V1Home;
let a: { id: string; dir: string };
let rae: { principal: string; secret: string };
let viewer: { principal: string; secret: string };
let operator: { principal: string; secret: string };
let ownerName: string;

const request = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  toolName: "SendMessage",
  inputHash: `hash-${id}`,
  input: { channel: "ops", text: "hello" },
  runId: "run_00000000000000d0",
  sessionId: "sess_00000000000000dd",
  surface: "daemon",
  createdAt: STAMP,
  ...extra,
});

const decided = (id: string, extra: Record<string, unknown>) =>
  request(id, { decision: "grant", decidedAt: STAMP, ...extra });

/** How often `needle` occurs in `hay`. */
const hits = (hay: string, needle: string) => hay.split(needle).length - 1;

beforeAll(async () => {
  home = await v1Home();
  const other = await home.harness("names-other", { approvals: [] });
  rae = await home.member("Rae", "operator", { scope: `harness:${other.id}` });
  const read = loadAccessSnapshot(home.t.hangarRoot);
  if (read.state !== "present") throw new Error(read.state);
  ownerName = String(read.snapshot.subjects.principals[home.owner]?.displayName);
  a = await home.harness("names-legacy", {
    approvals: [
      decided("appr_00000000000000d1", {
        decidedVia: "slack",
        decidedBy: SLACK_SHOWN,
        decidedByPrincipal: rae.principal,
      }),
      decided("appr_00000000000000d2", {
        decidedVia: "cli",
        decidedBy: CLI_SHOWN,
        decidedByPrincipal: rae.principal,
      }),
      decided("appr_00000000000000d3", {
        decidedVia: "home",
        decidedBy: HOME_SHOWN,
        decidedByPrincipal: rae.principal,
      }),
      decided("appr_00000000000000d4", { decidedVia: "cli", decidedBy: LOCAL }),
      // The positive control: the owner's grant covers every harness, so the owner is named.
      decided("appr_00000000000000d5", {
        decidedVia: "home",
        decidedBy: "hangar",
        decidedByPrincipal: home.owner,
      }),
      // An agreement's fallback decided this one: no person did.
      decided("appr_00000000000000d6", { resolvedBy: "policy", decidedBy: "policy-text" }),
      request(PENDING),
    ],
  });
  viewer = await home.member("Vic", "viewer");
  operator = await home.member("Olly", "operator", { scope: `harness:${a.id}` });
  await home.sync();
}, 60_000); // a booted Home and three members' sign-ins

afterAll(async () => {
  await home?.t.stop();
});

describe("legacy approvals name who decided only by Home's scoped names", () => {
  test("the fixture carries every stored name, id and local actor the answers must leave out", () => {
    const planted = readFileSync(join(a.dir, ".crewhaus", "sessions", "approvals.jsonl"), "utf8");
    expect(hits(planted, SLACK_SHOWN)).toBe(1);
    expect(hits(planted, CLI_SHOWN)).toBe(1);
    expect(hits(planted, HOME_SHOWN)).toBe(1);
    expect(hits(planted, "local:#")).toBe(1);
    expect(hits(planted, rae.principal)).toBe(3);
  });

  test("a viewer's inbox reads 'a person' for each person's decision, and nothing else of theirs", async () => {
    const res = await home.call("GET", "/api/approvals?all=1", { secret: viewer.secret });
    expect(res.status).toBe(200);
    const rows = (res.body["approvals"] as Array<Record<string, unknown>>).filter(
      (r) => r["harnessId"] === a.id,
    );
    const by = Object.fromEntries(rows.map((r) => [r["id"], r["decidedBy"]]));
    expect(by).toEqual({
      appr_00000000000000d1: "a person",
      appr_00000000000000d2: "a person",
      appr_00000000000000d3: "a person",
      appr_00000000000000d4: "a person",
      appr_00000000000000d5: ownerName,
      appr_00000000000000d6: null,
      [PENDING]: null,
    });
    const whole = JSON.stringify(res.body);
    for (const shown of [SLACK_SHOWN, CLI_SHOWN, HOME_SHOWN, "policy-text"]) {
      expect([shown, whole.includes(shown)]).toEqual([shown, false]);
    }
    expect(whole).not.toContain("prn_");
    expect(whole).not.toContain("local:#");
  });

  test("granting answers the decision without a decidedBy, a principal id or a local actor", async () => {
    const res = await home.call("POST", `/api/h/${a.id}/approvals/${PENDING}/grant`, {
      secret: operator.secret,
      body: {},
    });
    expect(res.status).toBe(200);
    const approval = res.body["approval"] as Record<string, unknown>;
    expect(approval["id"]).toBe(PENDING);
    expect(approval["decision"]).toBe("grant");
    expect("decidedBy" in approval).toBe(false);
    const whole = JSON.stringify(res.body["approval"]);
    expect(whole).not.toContain("prn_");
    expect(whole).not.toContain("local:#");
    // Once decided, the inbox names the operator, whose grant covers this harness.
    const after = await home.call("GET", "/api/approvals?all=1", { secret: viewer.secret });
    const row = (after.body["approvals"] as Array<Record<string, unknown>>).find(
      (r) => r["id"] === PENDING,
    );
    expect(row?.["decidedBy"]).toBe("Olly");
  });
});
