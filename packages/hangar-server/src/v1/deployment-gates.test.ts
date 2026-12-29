/**
 * Activating a build through Home: what a refusal lists, who is the owner, and how a record
 * says its gates stood.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { SCHEMAS } from "@crewhaus/control-contract/schemas";
import { readDeployments } from "@crewhaus/control-records";
import { READY_SPEC, plantRehearsal, readyBuild } from "../../../control-service/src/test-helpers";
import { type V1Home, v1Home } from "../__test__/v1-home";

let home: V1Home;
beforeAll(async () => {
  home = await v1Home();
}, 60_000);
afterAll(() => home?.t.stop());

type Line = { gate: string; result: string; code?: string };
const missing = (gates: unknown): [string, string | undefined][] =>
  (gates as Line[])
    .filter((l) => l.result !== "passed")
    .map((l): [string, string | undefined] => [l.gate, l.code]);
const v1 = (id: string) => `/api/v1/harnesses/${id}/deployments`;

describe("activating a build through Home", () => {
  test("a refusal lists every gate that is not passed; with them passed, the record says so", async () => {
    const h = await home.harness("gated");
    const build = await readyBuild(h.dir, { rehearsal: null });
    const refused = await home.call("POST", v1(h.id), { body: { deployment: build.dep } });
    expect(refused.status).toBe(409);
    const error = (refused.body["error"] ?? refused.body) as {
      message: string;
      verb?: string;
      details: { gates: Line[]; receipt: { state: string } };
    };
    expect(error.message).toBe("This build was not rehearsed.");
    expect(error.verb).toBe(`crewhaus rehearse run --deployment ${build.dep}`);
    expect(missing(error.details.gates)).toEqual([["rehearsal", "missing"]]);
    expect(error.details.receipt.state).toBe("rejected");
    // Home's own page asks through the older route, and is told the same.
    const page = await home.t.api(`/api/h/${h.id}/deployments/${build.dep}/activate`, {
      method: "POST",
      body: "{}",
    });
    expect([page.status, missing(page.body["gates"])]).toEqual([409, [["rehearsal", "missing"]]]);

    plantRehearsal(h.dir, { deployment: build.dep, digest: build.digest, state: "completed" });
    const answer = await home.call("POST", v1(h.id), { body: { deployment: build.dep } });
    const served = (await home.call("GET", `${v1(h.id)}/${build.dep}`)).body;
    expect([answer.status < 300, served["gates"], served["kept"]]).toEqual([true, "passed", true]);
    expect(SCHEMAS.deployment.safeParse(served).success).toBe(true);
    expect((served["gateResults"] as Line[]).map((l) => l.gate)).toContain("spend");
  }, 60_000);

  test("what only the owner may change needs the owner, whoever else may deploy", async () => {
    const h = await home.harness("owned");
    const first = await readyBuild(h.dir, { line: "first" });
    expect(
      (await home.call("POST", v1(h.id), { body: { deployment: first.dep } })).status,
    ).toBeLessThan(300);
    const raised = READY_SPEC.replace("5", "50");
    const build = await readyBuild(h.dir, { line: "raised", specText: raised });
    const mia = await home.member("Mia", "maintainer");
    const refused = await home.call("POST", v1(h.id), {
      body: { deployment: build.dep },
      secret: mia.secret,
    });
    expect(refused.status).toBe(409);
    expect(JSON.stringify(refused.body)).toContain("owner-settings");
    const read = readDeployments(h.dir);
    expect(read.state === "present" && read.active?.["id"]).toBe(first.dep);
    expect(
      (await home.call("POST", v1(h.id), { body: { deployment: build.dep } })).status,
    ).toBeLessThan(300);
  }, 60_000);

  test("a record from before the gates were one word is served as not run", async () => {
    const h = await home.harness("older");
    const build = await readyBuild(h.dir, { over: { gates: ["protected-environment"] } });
    const served = (await home.call("GET", `${v1(h.id)}/${build.dep}`)).body;
    expect(served["gates"]).toBe("not-run");
    expect(SCHEMAS.deployment.safeParse(served).success).toBe(true);
  }, 60_000);
});
