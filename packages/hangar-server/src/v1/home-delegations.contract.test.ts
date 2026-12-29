/**
 * An owner's rules for the assistant through the API: who may read them and what they are
 * shown, who turns one on and off, and what stays there whatever a release allows.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DELEGATION_MODULE, mintId } from "@crewhaus/control-contract";
import { SCHEMAS } from "@crewhaus/control-contract/schemas";
import { delegationLogLedger, segmentRel } from "@crewhaus/control-records";
import {
  type Asked,
  type AssistantHome,
  aboutHarness,
  assistantHome,
  errorOf,
  planIn,
} from "../assistant/__test__/assistant-home";
import type { V1Context, V1Handler } from "./context";
import type { V1Error } from "./errors";
import { HOME_DELEGATION_HANDLERS } from "./home-delegations";

type Schema = { safeParse(value: unknown): { success: boolean; error?: unknown } };
const fits = (id: string, body: unknown): void => {
  const op = DELEGATION_MODULE.operations.find((one) => one.id === id);
  const schema = (SCHEMAS as unknown as Record<string, Schema>)[String(op?.response)] as Schema;
  const parsed = schema.safeParse(body);
  expect([id, parsed.success, parsed.error]).toEqual([id, true, undefined]);
};

const AT = "/api/v1/home/delegations";
const PAUSE = "controls.pause";
let home: AssistantHome;
let a: { id: string; dir: string };
let b: { id: string; dir: string };
let olga: { principal: string; secret: string };

beforeAll(async () => {
  home = await assistantHome({ acts: true });
  a = await home.harness("alpha");
  b = await home.harness("bravo");
  olga = await home.member("Olga", "operator", { scope: `harness:${a.id}` });
}, 120_000);
afterAll(async () => {
  await home?.t.stop();
});

const rulesFile = () => join(home.t.hangarRoot, "control", "delegations.jsonl");
const list = (secret?: string): Promise<Asked> =>
  home.call("GET", AT, secret !== undefined ? { secret } : {});
const idsIn = (res: Asked): unknown[] => (res.body["items"] as { id: string }[]).map((r) => r.id);
const outcome = (res: Asked) => [res.status, errorOf(res)["reason"]];
const terms = (harnesses: readonly string[], more = {}) => ({
  scope: { operations: [PAUSE], harnesses, ...more },
});

test("before any rule, an empty list that says why, and no file is made for it", async () => {
  expect(existsSync(rulesFile())).toBe(false);
  const res = await list();
  expect(res.status).toBe(200);
  fits("home.delegations.list", res.body);
  expect(res.body).toMatchObject({
    items: [],
    empty: { reason: "no-data", remedy: "Whoever manages Home's settings can turn a rule on." },
    ceiling: { present: true, maxDays: 90 },
    proposals: [],
    you: { manage: true, propose: false, suspend: false },
    offers: [
      {
        action: "assistant",
        verb: "crewhaus api home.delegations.preview --body-file terms.json",
      },
    ],
  });
  expect(res.body["unreadable"]).toBeUndefined();
  expect(existsSync(rulesFile())).toBe(false);
  expect(outcome(await home.call("GET", `${AT}/${mintId("rule")}`))).toEqual([404, "not_found"]);
});

describe("turning a rule on", () => {
  test("from the page, by the owner, with a receipt on Home's own ledger", async () => {
    const page = await home.call("POST", `${AT}/preview`, { body: { terms: terms([a.id]) } });
    expect(page.status).toBe(200);
    fits("home.delegations.preview", page.body);
    expect(page.body["text"]).toContain("Only on these harnesses: alpha.");
    const send = (body: object, key?: string) =>
      home.call("POST", AT, {
        body: {
          terms: terms([a.id]),
          consequencesDigest: page.body["consequencesDigest"],
          confirm: "Home",
          ...body,
        },
        ...(key !== undefined ? { headers: { "idempotency-key": key } } : {}),
      });
    expect(outcome(await send({ confirm: "alpha" }))).toEqual([422, "invalid"]);
    // Terms that are not the ones on the page read: the page as it is now comes back.
    const stale = await send({ terms: terms([a.id], { daily: 3 }) });
    expect(outcome(stale)).toEqual([412, "precondition_failed"]);
    const details = errorOf(stale)["details"] as { page: { text: string } };
    expect(details.page.text).toContain("At most 3 actions a day");
    expect(idsIn(await list())).toEqual([]);

    const on = await send({}, "turn-on");
    expect(on.status).toBe(200);
    fits("home.delegations.enable", on.body);
    const rule = on.body["rule"] as { id: string; endsAt: string };
    const receipt = on.body["receipt"] as { id: string; target: string; actor: string };
    expect(receipt).toMatchObject({
      kind: "home.delegations.enable",
      target: `home/cmd/${receipt.id}`,
      actor: home.owner,
      state: "succeeded",
    });
    // The same request again is the same rule, not a second one.
    const again = await send({}, "turn-on");
    expect([again.status, (again.body["receipt"] as { id: string }).id]).toEqual([200, receipt.id]);
    const listed = await list();
    fits("home.delegations.list", listed.body);
    expect(listed.body["items"]).toEqual([
      {
        id: rule.id,
        action: "assistant",
        state: "active",
        revision: 1,
        label: "Carries out the actions you confirm",
        endsAt: rule.endsAt,
        uses: 0,
      },
    ]);
    expect(Date.parse(rule.endsAt)).toBeGreaterThan(Date.now() + 13 * 86_400_000);
    expect(outcome(await send({}))).toEqual([409, "conflict"]);
    // It is Home's: no harness lists it, and no harness's operation finds it.
    const own = await home.call("GET", `/api/v1/harnesses/${a.id}/delegations`);
    expect(own.body["items"]).toEqual([]);
    expect(
      (await home.call("GET", `/api/v1/harnesses/${a.id}/delegations/${rule.id}`)).status,
    ).toBe(404);
    await home.forbid(rule.id);
  });

  test("a harness's own rule is never among Home's", async () => {
    const before = idsIn(await list());
    // A rule of a harness is a line of that harness's own file.
    const file = join(a.dir, ".crewhaus", "run", "control", "delegations.jsonl");
    const [line = ""] = readFileSync(rulesFile(), "utf8").split("\n");
    const theirs = mintId("rule");
    const row = { ...JSON.parse(line), id: theirs, action: "merge", scope: { harness: a.id } };
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${JSON.stringify(row)}\n`);
    const own = await home.call("GET", `/api/v1/harnesses/${a.id}/delegations`);
    expect(idsIn(own)).toEqual([theirs]);
    expect(idsIn(await list())).toEqual(before);
  });

  test("nobody but who manages Home's settings, and never a service", async () => {
    const maud = await home.member("Maud", "maintainer");
    const service = await home.service("portal", [a.id], { permissions: ["home.read"] });
    for (const secret of [maud.secret, olga.secret, service.secret]) {
      for (const [path, body] of [
        [`${AT}/preview`, { terms: terms([b.id]) }],
        [AT, { terms: terms([b.id]), consequencesDigest: "0".repeat(64), confirm: "Home" }],
        [`${AT}/${mintId("rule")}/revoke`, {}],
      ] as const) {
        expect([path, (await home.call("POST", path, { body, secret })).status]).toEqual([
          path,
          403,
        ]);
      }
    }
    const read = await list(maud.secret);
    expect(read.body).toMatchObject({
      you: { manage: false, propose: false, suspend: false },
      offers: [],
    });
  });

  test("terms no rule can have, and a harness Home doesn't have", async () => {
    for (const wrong of [
      {},
      terms([]),
      terms(["hrn_00000000000000ff"]),
      { ...terms([b.id]), maxUses: 3 },
      { scope: { operations: ["controls.stop"], harnesses: [b.id] } },
      terms([b.id], { daily: 101 }),
    ]) {
      const page = await home.call("POST", `${AT}/preview`, { body: { terms: wrong } });
      expect([wrong, outcome(page)]).toEqual([wrong, [422, "invalid"]]);
    }
  });
});

describe("reading a rule", () => {
  test("a member of one harness is shown that one, and what was done there", async () => {
    const rule = await home.allow([a.id, b.id], { daily: 9 });
    for (const h of [a, b]) {
      home.model.script(
        { calls: [{ name: "act", input: { operations: [{ operation: PAUSE }] } }] },
        "Shall I?",
      );
      const answer = await home.ask("Please pause it.", aboutHarness(h.id));
      expect(planIn(answer)).toBeDefined();
      expect((await home.confirm(answer)).status).toBe(200);
    }
    const whole = await home.call("GET", `${AT}/${rule}`);
    fits("home.delegations.get", whole.body);
    expect(whole.body).toMatchObject({
      rule: { id: rule, uses: 2 },
      terms: { days: 14, scope: { harnesses: [a.id, b.id], daily: 9 } },
      revisions: [{ revision: 1, state: "enabled", days: 14 }],
    });
    expect((whole.body["log"] as { event: string }[]).map((line) => line.event)).toEqual([
      "planned",
      "acted",
      "planned",
      "acted",
    ]);
    expect([whole.body["truncated"], whole.body["hidesHarnesses"]]).toEqual([undefined, undefined]);
    expect(JSON.stringify(whole.body)).not.toContain(home.owner);

    // A member of one harness is told that there is more.
    const some = await home.call("GET", `${AT}/${rule}`, { secret: olga.secret });
    expect(some.status).toBe(200);
    fits("home.delegations.get", some.body);
    expect(some.body).toMatchObject({
      terms: { scope: { harnesses: [a.id] } },
      truncated: { reason: "It also covers harnesses you can't see." },
      hidesHarnesses: true,
    });
    expect(some.body["log"]).toHaveLength(2);
    expect(JSON.stringify(some.body)).not.toContain(b.id);
    await home.forbid(rule);
  });

  test("without home.read it is refused", async () => {
    const service = await home.service("no-home", [a.id], { permissions: ["h.read"] });
    expect(outcome(await list(service.secret))).toEqual([403, "permission"]);
    expect(
      (await home.call("GET", `${AT}/${mintId("rule")}`, { secret: service.secret })).status,
    ).toBe(403);
  });

  test("what can't be read is said, and nothing acts meanwhile", async () => {
    const rule = await home.allow([a.id]);
    const kept = readFileSync(rulesFile(), "utf8");
    writeFileSync(rulesFile(), `${kept}{"v":1,"id":\n`);
    try {
      const res = await list();
      fits("home.delegations.list", res.body);
      expect(idsIn(res)).toContain(rule);
      const [said] = res.body["unreadable"] as string[];
      expect(said).toContain("cannot be read");
      expect(res.body["truncated"]).toEqual({ reason: said });
      home.model.script("Hm.");
      await home.ask("Please pause it.", aboutHarness(a.id));
      expect(home.model.requests[0]?.tools.map((tool) => tool.name)).not.toContain("act");
    } finally {
      writeFileSync(rulesFile(), kept);
    }
    await home.forbid(rule);
  });

  test("uses that can't be read are said to be, and are no reason hidden behind another", async () => {
    const rule = await home.allow([a.id, b.id]);
    const { hangarRoot } = home.t;
    const { records } = delegationLogLedger(hangarRoot, "workspace");
    const segment = join(hangarRoot, segmentRel(records, 1));
    renameSync(segment, `${segment}.kept`);
    mkdirSync(segment);
    try {
      const res = await list();
      fits("home.delegations.list", res.body);
      const [said] = res.body["unreadable"] as string[];
      expect(said).toBe(
        "Part of what the assistant's rules did cannot be read, so it carries nothing out until it can.",
      );
      const some = await home.call("GET", `${AT}/${rule}`, { secret: olga.secret });
      expect(some.body["truncated"]).toEqual({
        reason: "It also covers harnesses you can't see. Part of what it did can't be read.",
      });
    } finally {
      rmSync(segment, { recursive: true });
      renameSync(`${segment}.kept`, segment);
    }
    await home.forbid(rule);
  });
});

test("from a chat no rule is turned on or off, whoever asks", async () => {
  for (const id of ["home.delegations.enable", "home.delegations.revoke"]) {
    const handler = HOME_DELEGATION_HANDLERS[id] as V1Handler;
    const ctx = { via: "slack", deps: { assistant: { actsReleased: true } } };
    const refused = await handler(ctx as unknown as V1Context).then(
      () => undefined,
      (err: V1Error) => err.input,
    );
    expect([id, refused?.status, refused?.reason]).toEqual([id, 403, "human_only"]);
    expect(refused?.message).toContain("not from a chat");
  }
});

test("a release that lets nothing act turns no rule on, and still shows and ends one", async () => {
  const off = await assistantHome();
  try {
    const h = await off.harness("alpha");
    for (const [path, body] of [
      [`${AT}/preview`, { terms: terms([h.id]) }],
      [AT, { terms: terms([h.id]), consequencesDigest: "0".repeat(64), confirm: "Home" }],
    ] as const) {
      expect(outcome(await off.call("POST", path, { body }))).toEqual([501, "not_released"]);
    }
    // A rule another release left on record.
    const rule = mintId("rule");
    const [line = ""] = readFileSync(rulesFile(), "utf8").split("\n");
    const row = { ...JSON.parse(line), id: rule, scope: { harnesses: [h.id] } };
    writeFileSync(
      join(off.t.hangarRoot, "control", "delegations.jsonl"),
      `${JSON.stringify(row)}\n`,
    );
    const listed = await off.call("GET", AT);
    expect([listed.status, listed.body["offers"]]).toEqual([200, []]);
    expect(idsIn(listed)).toEqual([rule]);
    expect((await off.call("GET", `${AT}/${rule}`)).status).toBe(200);
    await off.forbid(rule);
    expect((await off.call("GET", AT)).body["items"]).toMatchObject([{ state: "revoked" }]);
  } finally {
    await off.t.stop();
  }
}, 60_000); // a Home of its own
