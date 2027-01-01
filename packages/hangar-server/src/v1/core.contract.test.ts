/**
 * The core's handlers, each answering what its operation row says: every served operation
 * is asked once, and a 2xx answer parses with the row's response schema, any other with
 * the error envelope. A prepared build recorded before its harness was registered, with
 * no harness and no spec hash, is served with its harness filled in.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { openAccess, openDeviceRequests } from "@crewhaus/access-control";
import { OPERATIONS, mintId, mintRunId } from "@crewhaus/control-contract";
import { makeSeal } from "@crewhaus/control-contract/http";
import { SCHEMAS } from "@crewhaus/control-contract/schemas";
import { casAppend, deploymentsLedger } from "@crewhaus/control-records";
import { appendRunLedger, newRunId } from "@crewhaus/harness-supervisor";
import { CREDENTIAL_FORM_WORDS } from "@crewhaus/spec-patch";
import { type V1Home, v1Home } from "../__test__/v1-home";
import {
  HOME_AREAS,
  HOME_CORE,
  HOME_CREATION,
  SIGN_IN_OPERATIONS,
  V1_NOT_SERVED,
  handlersOf,
} from "./areas";

type Schema = { safeParse(value: unknown): { success: boolean; error?: unknown } };
const schemaOf = (id: string) => (SCHEMAS as unknown as Readonly<Record<string, Schema>>)[id];

const APPR = "appr_00000000000000a1";
const STAMP = "2026-11-11T00:00:00.000Z";
/** Home reads the approval store's 30-day window on the real clock, so requests park now. */
const PARKED_AT = new Date().toISOString();

let home: V1Home;
let a: { id: string; dir: string };
let dep: string;
let exec: string;
let member: string;
let service: { secret: string; credential: string; principal: string };

/** A build recorded the way compile does, before the directory was registered. */
async function preparedWithoutHarness(dir: string): Promise<string> {
  const id = mintId("dep");
  const answer = await casAppend(deploymentsLedger(dir), id, null, {
    id,
    state: "prepared",
    artifact: { digest: "d".repeat(64), shape: "cli", entry: "dist/agent.ts", bootInputs: [] },
    preparedAt: new Date().toISOString(),
  });
  if (!answer.ok || !answer.applied) throw new Error("not recorded");
  return id;
}

beforeAll(async () => {
  // Each job ends at once: cancelling a setup waits for the jobs it started.
  home = await v1Home({ runJob: async () => ({ exitCode: 0 }) });
  const pre = (await import("../fixture")).makeFixtureHarness(
    (await import("node:path")).join(home.t.harnessesRoot, "alpha"),
    {
      specName: "alpha",
      approvals: [
        {
          id: APPR,
          toolName: "SendMessage",
          inputHash: "hash-alpha",
          input: { channel: "ops", text: "hello" },
          runId: "run_00000000000000a0",
          sessionId: "sess_00000000000000aa",
          surface: "daemon",
          createdAt: PARKED_AT,
        },
      ],
    },
  );
  dep = await preparedWithoutHarness(pre);
  const res = await home.t.api("/api/harnesses", {
    method: "POST",
    body: JSON.stringify({ dir: pre }),
  });
  a = { id: (res.body["entry"] as { id: string }).id, dir: pre };
  exec = newRunId();
  appendRunLedger(a.dir, {
    runId: exec,
    kind: "daemon",
    argv: ["crewhaus", "run"],
    startedAt: STAMP,
    logFile: `logs/${exec}.log`,
  });
  const granted = await openAccess(home.t.hangarRoot).grant(
    { principal: home.owner },
    { member: "Sam", create: true, role: "viewer", scope: "home" },
  );
  if (!granted.ok) throw new Error(granted.reason);
  member = granted.result.principal;
  service = await home.service("portal", [a.id], { contentRead: true });
  await home.sync();
}, 60_000);

afterAll(async () => {
  await home?.t.stop();
});

describe("a command ref resolves only for a caller who may see its receipt", () => {
  test("a viewer gets the unknown-ref answer for a Home receipt it may not see; its actor, the owner and a harness reader get theirs", async () => {
    const own = await v1Home();
    try {
      const x = await own.harness("refs-x");
      const y = await own.harness("refs-y");
      const viewer = await own.member("Vic", "viewer");
      // A second personal token of the same member, spent on a Home-ledger command of its own.
      const devices = openDeviceRequests(own.t.hangarRoot);
      const start = await devices.start({ requestedFrom: { via: "home" } });
      if (!start.ok) throw new Error(start.reason);
      const decided = await devices.decide({
        caller: viewer.principal,
        code: start.userCode,
        choice: "allow",
      });
      if (!decided.ok) throw new Error(decided.reason);
      const polled = await devices.poll(start.pollRef);
      if (!polled.ok || polled.state !== "allowed") throw new Error("no second token");
      const selfRevoked = await own.call(
        "POST",
        `/api/v1/access/tokens/${polled.token.id}/revoke`,
        { body: {}, secret: polled.secret },
      );
      expect(selfRevoked.status).toBeLessThan(300);
      const viewerCmd = (selfRevoked.body["receipt"] as { id: string }).id;
      // The owner's invite: a receipt in Home's own ledger.
      const invited = await own.call("POST", "/api/v1/access/invites", {
        body: { role: "viewer", scope: "home", seal: (await makeSeal()).seal },
      });
      expect(invited.status).toBeLessThan(300);
      const inviteCmd = (invited.body["receipt"] as { id: string }).id;
      // The owner's pause of x: a receipt in x's own ledger.
      const paused = await own.call("POST", `/api/v1/harnesses/${x.id}/controls/pause`, {
        body: { quiet: true },
      });
      expect(paused.status).toBeLessThan(300);
      const pauseCmd = (paused.body["receipt"] as { id: string }).id;

      const asViewer = (ref: string) =>
        own.call("GET", `/api/v1/refs/${ref}`, { secret: viewer.secret });
      const unknown = mintId("cmd");
      const seen = async (ref: string) => {
        const res = await asViewer(ref);
        return [res.status, JSON.stringify(res.body)];
      };
      // Home's ledger: the owner's receipt answers as an id that never existed.
      const unknownAtHome = await seen(`home/cmd/${unknown}`);
      expect(unknownAtHome[0]).toBe(404);
      expect(await seen(`home/cmd/${inviteCmd}`)).toEqual(unknownAtHome);
      // A harness ref looks in that harness's ledger only.
      const unknownInX = await seen(`${x.id}/cmd/${unknown}`);
      expect(unknownInX[0]).toBe(404);
      expect(await seen(`${x.id}/cmd/${inviteCmd}`)).toEqual(unknownInX);
      expect(await seen(`${y.id}/cmd/${pauseCmd}`)).toEqual(await seen(`${y.id}/cmd/${unknown}`));
      // Whoever may see it gets it.
      expect((await own.call("GET", `/api/v1/refs/home/cmd/${inviteCmd}`)).status).toBe(200);
      const mine = await asViewer(`home/cmd/${viewerCmd}`);
      expect([mine.status, mine.body["kind"]]).toEqual([200, "cmd"]);
      const inX = await asViewer(`${x.id}/cmd/${pauseCmd}`);
      expect([inX.status, inX.body["kind"]]).toEqual([200, "cmd"]);
      expect(schemaOf("refResolved")?.safeParse(inX.body).success).toBe(true);
    } finally {
      await own.t.stop();
    }
  }, 30_000); // a Home of its own, a member, two tokens and a dozen requests; slow on a loaded runner
});

describe("a build recorded before its harness was registered", () => {
  test("deployments.list and deployments.get fill its harness, and it parses", async () => {
    const list = await home.call("GET", `/api/v1/harnesses/${a.id}/deployments`);
    expect(list.status).toBe(200);
    const row = (list.body["items"] as Record<string, unknown>[]).find((r) => r["id"] === dep);
    expect(row?.["harness"]).toBe(a.id);
    expect((row?.["artifact"] as Record<string, unknown>)["specHash"]).toBeUndefined();
    expect(schemaOf("deploymentList")?.safeParse(list.body).success).toBe(true);
    const one = await home.call("GET", `/api/v1/harnesses/${a.id}/deployments/${dep}`);
    expect(one.status).toBe(200);
    expect(one.body["harness"]).toBe(a.id);
    expect(schemaOf("deployment")?.safeParse(one.body).success).toBe(true);
    // The schema still requires the harness: the fill is what makes the row parse.
    const { harness: _gone, ...unfilled } = one.body;
    expect(schemaOf("deployment")?.safeParse(unfilled).success).toBe(false);
  });
});

describe("every served operation answers its row's shape", () => {
  test("each handler, asked once", async () => {
    const seal = async () => (await makeSeal()).seal;
    const devices = openDeviceRequests(home.t.hangarRoot);
    const started = await devices.start({ requestedFrom: { via: "home" } });
    if (!started.ok) throw new Error(started.reason);
    const invited = await openAccess(home.t.hangarRoot).createInvite(
      { principal: home.owner },
      { role: "viewer", scope: "home" },
    );
    if (!invited.ok) throw new Error(invited.reason);
    const grants = (await home.call("GET", "/api/v1/access/grants")).body["items"] as {
      id: string;
      principal: string;
    }[];
    const memberGrant = grants.find((g) => g.principal === member)?.id as string;
    const ref = `${a.id}/decision/${APPR}`;
    const until = new Date(Date.now() + 86_400_000).toISOString();
    type Ask = { path: string; body?: unknown; secret?: string };
    const firstRun = async (): Promise<string> => {
      const list = await home.call("GET", `/api/v1/harnesses/${a.id}/runs?limit=1`);
      return ((list.body["items"] as { id: string }[])[0]?.id ?? mintRunId()) as string;
    };
    const DRAFT = `20261218T120000Z-${"0".repeat(8)}`;
    const begun = await home.call("POST", "/api/v1/creation", {
      body: { outcome: "something-else" },
    });
    const crs = String(begun.body["session"]);
    const asks: Record<string, Ask | (() => Promise<Ask>)> = {
      "meta.discover": { path: "/api/v1" },
      "me.get": { path: "/api/v1/me" },
      "refs.resolve": { path: `/api/v1/refs/home/harness/${a.id}` },
      "harnesses.list": { path: "/api/v1/harnesses" },
      "harnesses.get": { path: `/api/v1/harnesses/${a.id}` },
      "harnesses.capabilities": { path: `/api/v1/harnesses/${a.id}/capabilities` },
      "harnesses.health": { path: `/api/v1/harnesses/${a.id}/health` },
      "specs.schema": { path: `/api/v1/harnesses/${a.id}/spec/schema` },
      "specs.get": { path: `/api/v1/harnesses/${a.id}/spec` },
      "specs.commit": {
        path: `/api/v1/harnesses/${a.id}/spec/commits`,
        body: {
          expectedRev: `sha256:${"0".repeat(64)}`,
          edits: [{ path: ["agent", "max_tokens"], value: 1024 }],
        },
      },
      "specs.drafts.list": { path: `/api/v1/harnesses/${a.id}/spec/drafts` },
      "specs.drafts.get": { path: `/api/v1/harnesses/${a.id}/spec/drafts/${DRAFT}` },
      // A creation session's operations; their own contract test asks each with data.
      "creation.catalog": { path: "/api/v1/creation/catalog" },
      "creation.list": { path: "/api/v1/creation" },
      "creation.start": { path: "/api/v1/creation", body: { outcome: "something-else" } },
      "creation.get": { path: `/api/v1/creation/${crs}` },
      "creation.sources.add": {
        path: `/api/v1/creation/${crs}/sources`,
        body: { url: "https://example.com/guide" },
      },
      "creation.sources.exclude": {
        path: `/api/v1/creation/${crs}/sources/${mintId("csrc")}/exclude`,
        body: {},
      },
      "creation.uploads.add": { path: `/api/v1/creation/${crs}/uploads`, body: {} },
      "creation.discover": { path: `/api/v1/creation/${crs}/discover`, body: {} },
      "creation.reflect": { path: `/api/v1/creation/${crs}/reflect`, body: {} },
      "creation.intent.edit": {
        path: `/api/v1/creation/${crs}/intent`,
        body: { expectedRev: 1, edits: { purpose: "Keep notes." } },
      },
      "creation.answer": {
        path: `/api/v1/creation/${crs}/questions/name/answer`,
        body: { text: "notes" },
      },
      "creation.agreement.edit": {
        path: `/api/v1/creation/${crs}/agreement`,
        body: { expectedRev: 1, preset: "prepare" },
      },
      "creation.generate": { path: `/api/v1/creation/${crs}/generate`, body: {} },
      // The steps on the harness it made: this one made none, so each says so.
      "creation.build": { path: `/api/v1/creation/${crs}/build`, body: {} },
      "creation.rehearse": { path: `/api/v1/creation/${crs}/rehearse`, body: {} },
      "creation.gates": { path: `/api/v1/creation/${crs}/gates` },
      "creation.activate": {
        path: `/api/v1/creation/${crs}/activate`,
        body: { deployment: mintId("dep"), host: "here", start: false },
      },
      "creation.corrections.add": {
        path: `/api/v1/creation/${crs}/corrections`,
        body: { rh: mintId("rh"), expected: "Done." },
      },
      "rehearsals.list": { path: `/api/v1/harnesses/${a.id}/rehearsals` },
      "rehearsals.get": { path: `/api/v1/harnesses/${a.id}/rehearsals/${mintId("rh")}` },
      "rehearsals.create": {
        path: `/api/v1/harnesses/${a.id}/rehearsals`,
        body: { deployment: mintId("dep") },
      },
      "deployments.gates": { path: `/api/v1/harnesses/${a.id}/deployments/${mintId("dep")}/gates` },
      "deployments.prepare": { path: `/api/v1/harnesses/${a.id}/builds`, body: {} },
      "deployments.rollback": {
        path: `/api/v1/harnesses/${a.id}/deployments/rollback`,
        body: { from: mintId("dep"), to: "previous" },
      },
      "creation.resume": { path: `/api/v1/creation/${crs}/resume`, body: {} },
      "creation.cancel": { path: `/api/v1/creation/${crs}/cancel`, body: {} },
      "creation.cleanup": { path: `/api/v1/creation/${crs}/cleanup`, body: {} },
      // The connection and project operations; their own contract test asks each with data.
      "connections.list": { path: "/api/v1/connections" },
      "connections.get": { path: `/api/v1/connections/${mintId("con")}` },
      "connections.repositories.add": {
        path: "/api/v1/connections/repositories",
        body: { provider: "github", repo: "acme/contract-shape" },
      },
      "connections.remove": { path: `/api/v1/connections/${mintId("con")}`, body: {} },
      "connections.bind": {
        path: `/api/v1/harnesses/${a.id}/connections`,
        body: { name: "app", connection: mintId("con"), scope: "read" },
      },
      "connections.unbind": { path: `/api/v1/harnesses/${a.id}/connections/app`, body: {} },
      "connections.grant": {
        path: `/api/v1/connections/${mintId("con")}/users/${mintId("prn")}`,
        body: {},
      },
      "connections.ungrant": {
        path: `/api/v1/connections/${mintId("con")}/users/${mintId("prn")}`,
        body: {},
      },
      "connections.sync": { path: `/api/v1/harnesses/${a.id}/connections/app/sync`, body: {} },
      "project.discover": { path: `/api/v1/harnesses/${a.id}/project/discover`, body: {} },
      "project.sources.list": { path: `/api/v1/harnesses/${a.id}/project/sources` },
      "project.sources.get": { path: `/api/v1/harnesses/${a.id}/project/sources/${mintId("src")}` },
      "project.sources.exclude": {
        path: `/api/v1/harnesses/${a.id}/project/sources/${mintId("src")}/exclude`,
        body: { excluded: true },
      },
      "project.outcomes.list": { path: `/api/v1/harnesses/${a.id}/project/outcomes` },
      "project.reports.list": { path: `/api/v1/harnesses/${a.id}/project/reports` },
      "project.reports.get": { path: `/api/v1/harnesses/${a.id}/project/reports/2026-W48` },
      "project.usage.get": { path: `/api/v1/harnesses/${a.id}/project/usage` },
      "project.usage.connect": {
        path: `/api/v1/harnesses/${a.id}/project/usage`,
        body: { path: "/nowhere/usage.jsonl" },
      },
      "project.usage.disconnect": {
        path: `/api/v1/harnesses/${a.id}/project/usage`,
        body: {},
      },
      "deployments.list": { path: `/api/v1/harnesses/${a.id}/deployments` },
      "deployments.get": { path: `/api/v1/harnesses/${a.id}/deployments/${dep}` },
      "deployments.activate": {
        path: `/api/v1/harnesses/${a.id}/deployments`,
        body: { deployment: dep },
      },
      "controls.pause": { path: `/api/v1/harnesses/${a.id}/controls/pause`, body: { quiet: true } },
      "controls.resume": { path: `/api/v1/harnesses/${a.id}/controls/resume`, body: {} },
      "controls.disable": { path: `/api/v1/harnesses/${a.id}/controls/disable`, body: {} },
      "controls.enable": { path: `/api/v1/harnesses/${a.id}/controls/enable`, body: {} },
      "controls.drain": { path: `/api/v1/harnesses/${a.id}/controls/drain`, body: {} },
      "controls.wake": {
        path: `/api/v1/harnesses/${a.id}/controls/wake`,
        body: { lane: "heartbeat" },
      },
      "controls.stop": { path: `/api/v1/harnesses/${a.id}/controls/stop`, body: {} },
      "controls.start": { path: `/api/v1/harnesses/${a.id}/controls/start`, body: {} },
      "controls.restart": { path: `/api/v1/harnesses/${a.id}/controls/restart`, body: {} },
      "controls.retire": { path: `/api/v1/harnesses/${a.id}/controls/retire`, body: {} },
      "decisions.list": { path: "/api/v1/decisions" },
      "decisions.get": { path: `/api/v1/decisions/${ref}` },
      "decisions.defer": {
        path: `/api/v1/decisions/${ref}/defer`,
        body: { until, reason: "scheduled" },
      },
      "decisions.resolve": { path: `/api/v1/decisions/${ref}/resolve`, body: { choice: "grant" } },
      "decisions.supersede": {
        path: `/api/v1/decisions/${ref}/supersede`,
        body: { reason: "other" },
      },
      "rules.list": { path: `/api/v1/harnesses/${a.id}/standing-rules` },
      "rules.create": {
        path: `/api/v1/harnesses/${a.id}/standing-rules`,
        body: {
          tool: "SendMessage",
          pattern: "SendMessage(ops)",
          derivedFrom: APPR,
          reason: "other",
        },
      },
      "rules.revoke": {
        path: `/api/v1/harnesses/${a.id}/standing-rules/${mintId("rule")}/revoke`,
        body: {},
      },
      "commands.list": { path: `/api/v1/harnesses/${a.id}/commands` },
      "commands.get": async () => {
        const list = await home.call("GET", `/api/v1/harnesses/${a.id}/commands?limit=1`);
        const first = (list.body["items"] as { id: string }[])[0];
        return { path: `/api/v1/commands/${first?.id ?? mintId("cmd")}` };
      },
      "access.members.list": { path: "/api/v1/access/members" },
      "access.invites.list": { path: "/api/v1/access/invites" },
      "access.grants.list": { path: "/api/v1/access/grants" },
      "access.tokens.list": { path: "/api/v1/access/tokens" },
      "access.links.list": { path: "/api/v1/access/links" },
      "access.devices.list": { path: "/api/v1/access/devices" },
      "access.invites.create": async () => ({
        path: "/api/v1/access/invites",
        body: { role: "viewer", scope: "home", seal: await seal() },
      }),
      "access.grants.create": {
        path: "/api/v1/access/grants",
        body: { principal: member, role: "operator", scope: `harness:${a.id}` },
      },
      "access.tokens.mint": async () => ({
        path: "/api/v1/access/tokens",
        body: { principal: service.principal, harnesses: [a.id], seal: await seal() },
      }),
      "access.links.create": {
        path: "/api/v1/access/links",
        body: { subject: "github:4242", principal: member },
      },
      "access.invites.revoke": {
        path: `/api/v1/access/invites/${invited.result.invite.id}/revoke`,
        body: {},
      },
      "access.grants.revoke": { path: `/api/v1/access/grants/${memberGrant}/revoke`, body: {} },
      "access.tokens.revoke": { path: `/api/v1/access/tokens/${mintId("crd")}/revoke`, body: {} },
      "access.links.revoke": { path: `/api/v1/access/links/${mintId("lnk")}/revoke`, body: {} },
      "access.devices.revoke": { path: `/api/v1/access/devices/${mintId("dev")}/revoke`, body: {} },
      "access.members.remove": { path: `/api/v1/access/members/${mintId("prn")}/remove`, body: {} },
      "access.revocations.preview": {
        path: "/api/v1/access/revocations/preview",
        body: { target: memberGrant },
      },
      "access.scopedTokens.mint": async () => ({
        path: "/api/v1/access/scoped-tokens",
        body: { refs: [`${a.id}/exec/${exec}`], acts: ["run.result.read"], seal: await seal() },
        secret: service.secret,
      }),
      "runs.create": {
        path: `/api/v1/harnesses/${a.id}/runs`,
        body: { input: "Summarise the report." },
      },
      "runs.list": { path: `/api/v1/harnesses/${a.id}/runs` },
      "runs.get": async () => ({ path: `/api/v1/runs/${await firstRun()}` }),
      "runs.result": async () => ({ path: `/api/v1/runs/${await firstRun()}/result` }),
      "runs.cancel": async () => ({ path: `/api/v1/runs/${await firstRun()}/cancel`, body: {} }),
      "runs.resume": async () => ({ path: `/api/v1/runs/${await firstRun()}/resume`, body: {} }),
      "auth.device.lookup": {
        path: "/api/v1/access/device-requests/lookup",
        body: { code: started.userCode },
      },
      "auth.device.decide": {
        path: "/api/v1/access/device-requests/decide",
        body: { code: started.userCode, choice: "deny" },
      },
      // No plugin is installed here: each answers the error envelope.
      "plugins.review": { path: "/api/v1/plugins/notes-pane/review" },
      "plugins.grant": {
        path: "/api/v1/plugins/notes-pane/grant",
        body: { harnesses: [a.id], panes: [], events: [], reads: [], net: [], tools: [] },
      },
      "plugins.revoke": { path: "/api/v1/plugins/notes-pane/revoke", body: {} },
    };
    // The core's handlers and creation's; delegation's are asked in its own contract test,
    // and the event streams frame by frame in `events.test.ts`, which parses every frame.
    const streamed = new Set(["runs.events", "events.harness", "events.fleet"]);
    const served = [...handlersOf([HOME_CORE, HOME_CREATION]).keys()].filter(
      (id) => !streamed.has(id),
    );
    expect(streamed.size).toBe(
      [...handlersOf([HOME_CORE]).keys()].filter((id) => streamed.has(id)).length,
    );
    expect(served.filter((id) => !(id in asks))).toEqual([]);
    const shapes: string[] = [];
    const ok: string[] = [];
    const answers: Record<string, string> = {};
    // In the order written above: a deferral before the decision that settles it.
    for (const id of Object.keys(asks).filter((key) => served.includes(key))) {
      const op = OPERATIONS.find((o) => o.id === id);
      if (op === undefined) throw new Error(`no operation ${id}`);
      const given = asks[id] as Ask | (() => Promise<Ask>);
      const ask = typeof given === "function" ? await given() : given;
      const res = await home.call(op.method, ask.path, {
        ...(ask.body !== undefined ? { body: ask.body } : {}),
        ...(ask.secret !== undefined ? { secret: ask.secret } : {}),
      });
      const schema = res.status < 300 ? schemaOf(op.response) : schemaOf("errorEnvelope");
      const parsed = schema?.safeParse(res.body);
      if (parsed?.success !== true) {
        shapes.push(`${id} ${res.status} ${JSON.stringify(res.body).slice(0, 300)}`);
      }
      if (res.status < 300) ok.push(id);
      answers[id] = `${res.status} ${JSON.stringify(res.body).slice(0, 200)}`;
    }
    expect(shapes).toEqual([]);
    // Most of them succeed: the test is about answers, not only refusals.
    for (const id of [
      "meta.discover",
      "me.get",
      "refs.resolve",
      "harnesses.list",
      "harnesses.get",
      "harnesses.capabilities",
      "harnesses.health",
      "specs.schema",
      "specs.get",
      "specs.drafts.list",
      "creation.catalog",
      "creation.list",
      "creation.start",
      "deployments.list",
      "deployments.get",
      "deployments.prepare",
      "rehearsals.list",
      "controls.pause",
      "controls.resume",
      "controls.retire",
      "decisions.list",
      "decisions.get",
      "decisions.defer",
      "decisions.resolve",
      "commands.list",
      "commands.get",
      "runs.list",
      "runs.get",
      "runs.result",
      "access.members.list",
      "access.tokens.list",
      "access.invites.create",
      "access.grants.create",
      "access.tokens.mint",
      "access.scopedTokens.mint",
      "auth.device.lookup",
      "auth.device.decide",
    ]) {
      expect(`${id} ${ok.includes(id) ? "ok" : answers[id]}`).toBe(`${id} ok`);
    }
  }, 60_000);

  test("the not-served map and the sign-in rows are the rest", () => {
    const served = new Set(handlersOf(HOME_AREAS).keys());
    for (const op of OPERATIONS) {
      const ways = [served.has(op.id), op.id in V1_NOT_SERVED, SIGN_IN_OPERATIONS.includes(op.id)];
      expect(`${op.id} ${ways.filter(Boolean).length}`).toBe(`${op.id} 1`);
    }
  });
});

describe("a standing rule made from a call that carries a credential", () => {
  test("is refused with the form it takes, and the answer holds no value", async () => {
    // Built at run time from random parts: no credential-shaped literal sits in the source.
    const secret = randomBytes(6).toString("hex");
    const command = `curl -u admin:${secret} https://x.test`;
    const id = "appr_00000000000000c1";
    const beta = await home.harness("beta", {
      specName: "beta",
      approvals: [
        {
          id,
          toolName: "Bash",
          inputHash: "hash-beta",
          input: { command },
          runId: "run_00000000000000c0",
          sessionId: "sess_00000000000000cc",
          surface: "daemon",
          createdAt: PARKED_AT,
        },
      ],
    });
    const res = await home.call("POST", `/api/v1/harnesses/${beta.id}/standing-rules`, {
      body: { tool: "Bash", pattern: `Bash(${command})`, derivedFrom: id, reason: "other" },
    });
    expect(res.status).toBe(422);
    const error = res.body["error"] as { reason?: string; message?: string };
    expect(error.reason).toBe("carries-credential");
    expect(String(error.message)).toContain(CREDENTIAL_FORM_WORDS["user-password"]);
    expect(JSON.stringify(res.body).includes(secret)).toBe(false);
    expect(schemaOf("errorEnvelope")?.safeParse(res.body).success).toBe(true);
  });
});
