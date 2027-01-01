/**
 * 0.8.0 (design §12 item 5) — `GET /api/runs/:id/proof`, driven through the
 * real HTTP surface against fixture harnesses, because the guards under test
 * (auth, the id shape, per-file containment, masking) live at the dispatch
 * site and in the reader, and a direct handler call would skip half of them.
 *
 * And its CLI twin. Every bundle row names "the exact command that does the
 * same thing in a terminal" — `crewhaus provability show --session <id>
 * --turn <n> --json` — and a twin that fails when pasted teaches an operator
 * the console's commands are decorative (apps/cli/src/cli-twins.test.ts says
 * why). The CLI is not imported (apps/cli depends on this package, not the
 * other way round); its SOURCE is read here, and apps/cli/src/cli-twins.test.ts
 * checks every twin against the CLI's own verb inventory.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { DomainChecker } from "@crewhaus/access-control";
import { mintId, mintRunId } from "@crewhaus/control-contract";
import { append, appendTouchedRow, runsLedger } from "@crewhaus/control-records";
import { recordRunSensitivity } from "@crewhaus/control-service";
import { bearer, signInFromBootLink } from "./__test__/browser";
import { makeFixtureHarness } from "./fixture";
import {
  MANAGED_TENANTS_ROOT_DEFAULT,
  MAX_PROOF_BYTES,
  isProofRunId,
  isProofSpecDir,
  proofCliTwin,
  proofTenants,
  proofView,
} from "./proofs";
import { type TestServer, bootTestServer } from "./testkit";

const NOW = Date.parse("2026-10-22T00:00:00.000Z");
const SESS = "sess_00000000000000aa";
const OTHER_SESS = "sess_00000000000000bb";
const HASH = `sha256:${"ab".repeat(32)}`;
/** Opaque, under every shape rule's length, no prefix: only the env scrubber reaches it. */
const PLANTED = ["Qq1Rr2", "Ss3Tt4", "Uu5Vv6", "Ww7Xx8"].join("");

const servers: TestServer[] = [];
const scratch: string[] = [];
afterEach(async () => {
  while (servers.length > 0) await (servers.pop() as TestServer).stop();
  while (scratch.length > 0) rmSync(scratch.pop() as string, { recursive: true, force: true });
});

function boot(): TestServer {
  const t = bootTestServer({ now: () => NOW });
  servers.push(t);
  return t;
}

async function register(t: TestServer, dir: string): Promise<string> {
  const { body } = await t.api("/api/harnesses", {
    method: "POST",
    body: JSON.stringify({ dir }),
  });
  return (body["entry"] as { id: string }).id;
}

/** A persisted bundle as the gate writes it (provability's `ProofBundle`). */
function bundle(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: 1,
    level: "grounded",
    verdict: "pass",
    score: 1,
    threshold: 1,
    achieved: "grounded",
    claims: [
      {
        index: 0,
        text: "The refund window is 14 days.",
        line: 1,
        status: "met",
        best: "grounded",
        bindings: [
          {
            ref: "[1]",
            kind: "source",
            rung: "grounded",
            ok: true,
            origin: "https://acme.example/policy",
            sha256: HASH,
            excerpt: "Customers may request a refund within 14 days.",
          },
        ],
      },
    ],
    claimCount: 1,
    met: 1,
    unmet: 0,
    assumptions: 0,
    sources: 1,
    judgeWaived: 0,
    retryIndex: 0,
    createdAt: "2026-10-21T12:00:00.000Z",
    bundleHash: HASH,
    ...over,
  };
}

function writeBundle(
  dir: string,
  spec: string,
  session: string,
  turn: number,
  value: unknown,
  pass = 1,
): string {
  const at = join(dir, ".crewhaus", "proofs", spec, session);
  mkdirSync(at, { recursive: true });
  // The store's names: the first pass `turn-<n>.json`, a retry's `turn-<n>.<k>.json`.
  const path = join(at, pass === 1 ? `turn-${turn}.json` : `turn-${turn}.${pass}.json`);
  writeFileSync(path, typeof value === "string" ? value : `${JSON.stringify(value, null, 2)}\n`);
  return path;
}

describe("GET /api/runs/:id/proof", () => {
  test("200: every bundle the run persisted, oldest turn first, with its CLI twin", async () => {
    const t = boot();
    const dir = makeFixtureHarness(join(t.harnessesRoot, "support"), { specName: "support" });
    writeBundle(dir, "support", SESS, 2, bundle({ retryIndex: 1 }));
    writeBundle(dir, "support", SESS, 1, bundle());
    writeBundle(dir, "support", OTHER_SESS, 1, bundle({ verdict: "fail" }));
    // A second harness with no bundles for this run is searched and ignored.
    const quiet = makeFixtureHarness(join(t.harnessesRoot, "quiet"), { specName: "quiet" });
    const id = await register(t, dir);
    await register(t, quiet);

    const { status, body } = await t.api(`/api/runs/${SESS}/proof`);
    expect(status).toBe(200);
    expect(body["runId"]).toBe(SESS);
    expect(body["truncated"]).toBe(false);
    expect(body["skipped"]).toEqual([]);
    const rows = body["bundles"] as Array<Record<string, unknown>>;
    expect(rows.map((r) => r["turn"])).toEqual([1, 2]);
    expect(rows[0]).toMatchObject({
      harnessId: id,
      specName: "support",
      spec: "support",
      sessionId: SESS,
      path: `.crewhaus/proofs/support/${SESS}/turn-1.json`,
      cliTwin: proofCliTwin(dir, SESS, 1),
    });
    // The bundle as persisted: the digests survive the masker untouched.
    expect(rows[0]?.["bundle"]).toEqual(bundle());
    expect((rows[1]?.["bundle"] as Record<string, unknown>)["retryIndex"]).toBe(1);
  });

  test("a retried turn: every pass is a row, the last is the standing one, and each twin names its pass", async () => {
    const t = boot();
    const dir = makeFixtureHarness(join(t.harnessesRoot, "support"), { specName: "support" });
    // The gate's first pass failed; the retry's pass is filed beside it.
    writeBundle(dir, "support", SESS, 1, bundle({ verdict: "fail", retryIndex: 0 }));
    writeBundle(dir, "support", SESS, 1, bundle({ verdict: "pass", retryIndex: 1 }), 2);
    writeBundle(dir, "support", SESS, 2, bundle());
    await register(t, dir);
    const { status, body } = await t.api(`/api/runs/${SESS}/proof`);
    expect(status).toBe(200);
    const rows = body["bundles"] as Array<Record<string, unknown>>;
    expect(
      rows.map((r) => [
        r["turn"],
        r["pass"],
        r["standing"],
        r["path"],
        (r["bundle"] as Record<string, unknown>)["verdict"],
      ]),
    ).toEqual([
      [1, 1, false, `.crewhaus/proofs/support/${SESS}/turn-1.json`, "fail"],
      [1, 2, true, `.crewhaus/proofs/support/${SESS}/turn-1.2.json`, "pass"],
      [2, 1, true, `.crewhaus/proofs/support/${SESS}/turn-2.json`, "pass"],
    ]);
    // `show` reads a turn's LAST pass by default: the earlier one is named.
    expect(rows.map((r) => r["cliTwin"])).toEqual([
      proofCliTwin(dir, SESS, 1, undefined, 1),
      proofCliTwin(dir, SESS, 1, undefined, 2),
      proofCliTwin(dir, SESS, 2),
    ]);
    expect(String(rows[0]?.["cliTwin"])).toContain("--turn 1 --pass 1 --json");
  });

  test("?harness= narrows the search to one registry row", async () => {
    const t = boot();
    const a = makeFixtureHarness(join(t.harnessesRoot, "a"), { specName: "a" });
    const b = makeFixtureHarness(join(t.harnessesRoot, "b"), { specName: "b" });
    writeBundle(a, "a", SESS, 1, bundle());
    writeBundle(b, "b", SESS, 1, bundle({ verdict: "fail" }));
    const idA = await register(t, a);
    const idB = await register(t, b);

    const all = await t.api(`/api/runs/${SESS}/proof`);
    expect((all.body["bundles"] as unknown[]).length).toBe(2);
    const onlyB = await t.api(`/api/runs/${SESS}/proof?harness=${idB}`);
    expect(onlyB.status).toBe(200);
    const rows = onlyB.body["bundles"] as Array<Record<string, unknown>>;
    expect(rows.map((r) => r["harnessId"])).toEqual([idB]);
    expect(idA).not.toBe(idB);
  });

  test("404 when the run persisted nothing, or the scoped harness holds none", async () => {
    const t = boot();
    const a = makeFixtureHarness(join(t.harnessesRoot, "a"), { specName: "a" });
    const b = makeFixtureHarness(join(t.harnessesRoot, "b"), { specName: "b" });
    writeBundle(a, "a", SESS, 1, bundle());
    await register(t, a);
    const idB = await register(t, b);

    const none = await t.api(`/api/runs/${OTHER_SESS}/proof`);
    expect(none.status).toBe(404);
    expect(String(none.body["error"])).toContain(OTHER_SESS);
    expect((await t.api(`/api/runs/${SESS}/proof?harness=${idB}`)).status).toBe(404);
    // An unknown registry id is the registry's own 404; a malformed one a 400.
    expect((await t.api(`/api/runs/${SESS}/proof?harness=hrn_0000000000000000`)).status).toBe(404);
    expect((await t.api(`/api/runs/${SESS}/proof?harness=..%2Fx`)).status).toBe(400);
  });

  test("401 without the bearer token — the route is behind the same gate as every /api", async () => {
    const t = boot();
    const a = makeFixtureHarness(join(t.harnessesRoot, "a"), { specName: "a" });
    writeBundle(a, "a", SESS, 1, bundle());
    await register(t, a);
    const res = await t.fetchRaw(`/api/runs/${SESS}/proof`);
    expect(res.status).toBe(401);
    const wrong = await t.fetchRaw(`/api/runs/${SESS}/proof`, {
      headers: { authorization: "Bearer not-the-token" },
    });
    expect(wrong.status).toBe(401);
  });

  test("400 for anything but a session id — a traversal is refused before any path is built", async () => {
    const t = boot();
    for (const id of [
      "..%2F..%2Fetc",
      "sess_XYZ",
      "sess_00000000000000aa.json",
      "no-session",
      "run_XYZ",
      "run_00000000000000aa..",
    ]) {
      const { status } = await t.api(`/api/runs/${id}/proof`);
      expect(status).toBe(400);
    }
    // `..` as its own segment is folded by URL parsing before it reaches the
    // server, so it lands on another (absent) route rather than this one.
    expect((await t.api("/api/runs/../proof")).status).not.toBe(200);
    // A method no route-table row declares for this path is not a route at all.
    expect((await t.api(`/api/runs/${SESS}/proof`, { method: "POST", body: "{}" })).status).toBe(
      404,
    );
  });

  test("a bundle name symlinked out of the harness is skipped, never read", async () => {
    const t = boot();
    const outside = mkdtempSync(join(tmpdir(), "proof-outside-"));
    scratch.push(outside);
    const secret = join(outside, "turn.json");
    writeFileSync(secret, `${JSON.stringify(bundle({ verdict: "fail", level: "proven" }))}\n`);
    const dir = makeFixtureHarness(join(t.harnessesRoot, "contained"), { specName: "contained" });
    writeBundle(dir, "contained", SESS, 1, bundle());
    symlinkSync(secret, join(dir, ".crewhaus", "proofs", "contained", SESS, "turn-2.json"));
    // A whole spec directory linked out of the harness is not entered either.
    mkdirSync(join(outside, "spec", SESS), { recursive: true });
    writeFileSync(join(outside, "spec", SESS, "turn-9.json"), JSON.stringify(bundle()));
    symlinkSync(join(outside, "spec"), join(dir, ".crewhaus", "proofs", "linked"));
    await register(t, dir);

    const { status, body } = await t.api(`/api/runs/${SESS}/proof`);
    expect(status).toBe(200);
    const rows = body["bundles"] as Array<Record<string, unknown>>;
    expect(rows.map((r) => r["turn"])).toEqual([1]);
    expect(JSON.stringify(body)).not.toContain('"proven"');
    expect(body["skipped"]).toEqual([
      {
        harnessId: rows[0]?.["harnessId"],
        path: `.crewhaus/proofs/contained/${SESS}/turn-2.json`,
        reason: "resolves outside the harness directory",
      },
    ]);
  });

  test("files that are not bundles are reported under skipped, with why", async () => {
    const t = boot();
    const dir = makeFixtureHarness(join(t.harnessesRoot, "torn"), { specName: "torn" });
    writeBundle(dir, "torn", SESS, 1, '{"version": 1, "level": "gro');
    writeBundle(dir, "torn", SESS, 2, { version: 2, claims: [] });
    writeBundle(dir, "torn", SESS, 3, bundle());
    // Not a bundle name at all: ignored, not skipped.
    writeFileSync(join(dir, ".crewhaus", "proofs", "torn", SESS, "notes.txt"), "hi");
    await register(t, dir);

    const { status, body } = await t.api(`/api/runs/${SESS}/proof`);
    expect(status).toBe(200);
    expect((body["bundles"] as Array<Record<string, unknown>>).map((r) => r["turn"])).toEqual([3]);
    const skipped = body["skipped"] as Array<Record<string, unknown>>;
    expect(skipped.map((s) => [s["path"], s["reason"]])).toEqual([
      [`.crewhaus/proofs/torn/${SESS}/turn-1.json`, "not valid JSON"],
      [`.crewhaus/proofs/torn/${SESS}/turn-2.json`, "not a proof bundle"],
    ]);
  });

  test("only skipped files is still an answer (200), not a 404 that hides them", async () => {
    const t = boot();
    const dir = makeFixtureHarness(join(t.harnessesRoot, "bad"), { specName: "bad" });
    writeBundle(dir, "bad", SESS, 1, "not json");
    await register(t, dir);
    const { status, body } = await t.api(`/api/runs/${SESS}/proof`);
    expect(status).toBe(200);
    expect(body["bundles"]).toEqual([]);
    expect((body["skipped"] as unknown[]).length).toBe(1);
  });

  test("claim text carrying a credential the harness holds comes back as its NAME", async () => {
    const t = boot();
    const dir = makeFixtureHarness(join(t.harnessesRoot, "masked"), {
      specName: "masked",
      envLines: [`PLANTED_SECRET=${PLANTED}`],
    });
    const leaky = bundle();
    const claims = leaky["claims"] as Array<Record<string, unknown>>;
    (claims[0] as Record<string, unknown>)["text"] = `The admin password is ${PLANTED}.`;
    writeBundle(dir, "masked", SESS, 1, leaky);
    await register(t, dir);

    const { status, body } = await t.api(`/api/runs/${SESS}/proof`);
    expect(status).toBe(200);
    expect(JSON.stringify(body)).not.toContain(PLANTED);
    expect(JSON.stringify(body)).toContain("«PLANTED_SECRET»");
  });
});

/** A bundle as a managed turn files it: `<tenantsRoot>/<tenant>/proofs/<spec>/<session>/`. */
function writeTenantBundle(
  tenantsRoot: string,
  tenant: string,
  spec: string,
  session: string,
  turn: number,
  value: unknown,
): string {
  const at = join(tenantsRoot, tenant, "proofs", spec, session);
  mkdirSync(at, { recursive: true });
  const path = join(at, `turn-${turn}.json`);
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
  return path;
}

describe("GET /api/runs/:id/proof — spec directories and the managed shape", () => {
  test("a spec directory the store files under is found even when Hangar's id shape is stricter", async () => {
    const t = boot();
    const dir = makeFixtureHarness(join(t.harnessesRoot, "dotted"), { specName: "dotted" });
    writeBundle(dir, ".agent", SESS, 1, bundle());
    writeBundle(dir, "-agent", SESS, 2, bundle());
    writeBundle(dir, "x".repeat(140), SESS, 3, bundle());
    await register(t, dir);
    const { status, body } = await t.api(`/api/runs/${SESS}/proof`);
    expect(status).toBe(200);
    const rows = body["bundles"] as Array<Record<string, unknown>>;
    expect(rows.map((r) => r["spec"])).toEqual([".agent", "-agent", "x".repeat(140)]);
  });

  test("a managed harness's tenants root inside the harness is searched, with a twin that finds it", async () => {
    const t = boot();
    const dir = makeFixtureHarness(join(t.harnessesRoot, "fleet"), {
      specName: "fleet",
      target: "managed",
      envLines: ["CREWHAUS_TENANTS_ROOT=.crewhaus/tenants"],
    });
    writeTenantBundle(join(dir, ".crewhaus", "tenants"), "acme", "fleet", SESS, 1, bundle());
    // Another tenant, and a tenant directory linked out of the harness.
    writeTenantBundle(join(dir, ".crewhaus", "tenants"), "globex", "fleet", SESS, 2, bundle());
    const outside = mkdtempSync(join(tmpdir(), "proof-tenant-outside-"));
    scratch.push(outside);
    writeTenantBundle(outside, "evil", "fleet", SESS, 9, bundle({ level: "proven" }));
    symlinkSync(join(outside, "evil"), join(dir, ".crewhaus", "tenants", "evil"));
    const id = await register(t, dir);

    const { status, body } = await t.api(`/api/runs/${SESS}/proof`);
    expect(status).toBe(200);
    expect(body["tenantRootsNotRead"]).toBeUndefined();
    const rows = body["bundles"] as Array<Record<string, unknown>>;
    expect(rows.map((r) => [r["tenant"], r["turn"]])).toEqual([
      ["acme", 1],
      ["globex", 2],
    ]);
    expect(rows[0]).toMatchObject({
      harnessId: id,
      spec: "fleet",
      path: `.crewhaus/tenants/acme/proofs/fleet/${SESS}/turn-1.json`,
      cliTwin: proofCliTwin(dir, SESS, 1, ".crewhaus/tenants"),
    });
    // Not masked: the tenants root is a directory, not a credential.
    expect(String(rows[0]?.["cliTwin"])).toContain("--tenants-root '.crewhaus/tenants' --json");
    expect(JSON.stringify(body)).not.toContain('"proven"');
  });

  test("a managed harness whose tenants root is outside it is named, not read — 404 says where", async () => {
    const t = boot();
    const outside = mkdtempSync(join(tmpdir(), "proof-tenants-"));
    scratch.push(outside);
    writeTenantBundle(outside, "acme", "fleet", SESS, 1, bundle());
    const dir = makeFixtureHarness(join(t.harnessesRoot, "fleet"), {
      specName: "fleet",
      target: "managed",
      envLines: [`CREWHAUS_TENANTS_ROOT=${outside}`],
    });
    const id = await register(t, dir);
    const none = await t.api(`/api/runs/${SESS}/proof`);
    expect(none.status).toBe(404);
    expect(String(none.body["error"])).toContain(
      "a managed harness files its bundles under its tenants root",
    );
    // The twin names the root it reads, and the answer sends no one back inside.
    expect(String(none.body["error"])).toContain(
      `crewhaus provability show --session '${SESS}' --tenants-root '${outside}'`,
    );
    expect(String(none.body["error"])).not.toContain("set CREWHAUS_TENANTS_ROOT");
    expect(String(none.body["error"])).not.toContain("inside it");
    expect(JSON.stringify(none.body)).not.toContain('"bundle"');

    // With a bundle elsewhere the answer is a 200 that still names the unread root.
    const plain = makeFixtureHarness(join(t.harnessesRoot, "plain"), { specName: "plain" });
    writeBundle(plain, "plain", SESS, 1, bundle());
    await register(t, plain);
    const { status, body } = await t.api(`/api/runs/${SESS}/proof`);
    expect(status).toBe(200);
    expect(body["tenantRootsNotRead"]).toEqual([{ harnessId: id, root: outside }]);
  });

  test("proofTenants: managed only; the /tmp default and an escaping .env value are not readable", () => {
    const root = mkdtempSync(join(tmpdir(), "proof-tenants-unit-"));
    scratch.push(root);
    const dir = join(root, "h");
    mkdirSync(join(dir, "t"), { recursive: true });
    expect(proofTenants(dir, "cli")).toBeUndefined();
    // The default resolved as the daemon resolves it: against the harness
    // directory. On POSIX that is the literal; on Windows a drive-less root
    // takes the harness's drive (`C:\tmp\crewhaus-tenants`), and this suite
    // runs in the gating windows-supervision job.
    expect(proofTenants(dir, "managed")).toEqual({
      readable: false,
      root: resolve(dir, MANAGED_TENANTS_ROOT_DEFAULT),
    });
    writeFileSync(join(dir, ".env"), "CREWHAUS_TENANTS_ROOT=t\n");
    expect(proofTenants(dir, "managed")).toMatchObject({ readable: true, segments: ["t"] });
    // Inside but not created yet (no turn has run): searched, and empty.
    writeFileSync(join(dir, ".env"), "CREWHAUS_TENANTS_ROOT=.crewhaus/tenants\n");
    expect(proofTenants(dir, "managed")).toMatchObject({
      readable: true,
      segments: [".crewhaus", "tenants"],
    });
    writeFileSync(join(dir, ".env"), "CREWHAUS_TENANTS_ROOT=../elsewhere\n");
    expect(proofTenants(dir, "managed")).toMatchObject({ readable: false });
    expect(isProofSpecDir("support")).toBe(true);
    for (const bad of ["..", ".", "a b", "a/b", ""]) expect(isProofSpecDir(bad)).toBe(false);
  });
});

/** A research run's report bundle as its report gate writes it: `.crewhaus/research/<run>/proof.json`. */
function writeResearchBundle(dir: string, run: string, value: unknown): string {
  const at = join(dir, ".crewhaus", "research", run);
  mkdirSync(at, { recursive: true });
  writeFileSync(join(at, "report.md"), "# report\n");
  const path = join(at, "proof.json");
  writeFileSync(path, typeof value === "string" ? value : `${JSON.stringify(value, null, 2)}\n`);
  return path;
}

describe("GET /api/runs/:id/proof — a research run's report bundle", () => {
  const RUN = "run_00000000000000cc";

  // design §5.4 — the research shape's report gate files one bundle per run
  // beside report.md, keyed by the run id its run_start / run_done events
  // carry; the bundle store (sess_ ids only) never sees it.
  test("200: the run's proof.json, as turn 1, with a twin that finds it", async () => {
    const t = boot();
    const dir = makeFixtureHarness(join(t.harnessesRoot, "digest"), { specName: "digest" });
    writeResearchBundle(dir, RUN, bundle());
    // A session's bundles in the same harness are not this run's.
    writeBundle(dir, "digest", SESS, 1, bundle({ verdict: "fail" }));
    const id = await register(t, dir);

    const { status, body } = await t.api(`/api/runs/${RUN}/proof`);
    expect(status).toBe(200);
    const rows = body["bundles"] as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      harnessId: id,
      specName: "digest",
      spec: "digest",
      research: true,
      sessionId: RUN,
      turn: 1,
      path: `.crewhaus/research/${RUN}/proof.json`,
      cliTwin: proofCliTwin(dir, RUN, 1),
    });
    expect(rows[0]?.["bundle"]).toEqual(bundle());
    expect((await t.api("/api/runs/run_00000000000000dd/proof")).status).toBe(404);
  });

  test("a proof.json linked out of the harness is skipped; a torn one is reported", async () => {
    const t = boot();
    const outside = mkdtempSync(join(tmpdir(), "proof-research-outside-"));
    scratch.push(outside);
    const secret = join(outside, "proof.json");
    writeFileSync(secret, `${JSON.stringify(bundle({ level: "proven" }))}\n`);
    const dir = makeFixtureHarness(join(t.harnessesRoot, "linked"), { specName: "linked" });
    mkdirSync(join(dir, ".crewhaus", "research", RUN), { recursive: true });
    symlinkSync(secret, join(dir, ".crewhaus", "research", RUN, "proof.json"));
    const torn = makeFixtureHarness(join(t.harnessesRoot, "torn"), { specName: "torn" });
    writeResearchBundle(torn, RUN, '{"version": 1');
    await register(t, dir);
    await register(t, torn);

    const { status, body } = await t.api(`/api/runs/${RUN}/proof`);
    expect(status).toBe(200);
    expect(body["bundles"]).toEqual([]);
    expect(JSON.stringify(body)).not.toContain('"proven"');
    expect(
      (body["skipped"] as Array<Record<string, unknown>>).map((s) => [s["path"], s["reason"]]),
    ).toEqual([
      [`.crewhaus/research/${RUN}/proof.json`, "resolves outside the harness directory"],
      [`.crewhaus/research/${RUN}/proof.json`, "not valid JSON"],
    ]);
  });
});

describe("the proofs of a conversation that is withheld", () => {
  const CANARY = ["CANARY", "PROOF", "7731"].join("-");
  const at = "2026-10-21T12:00:00.000Z";
  let allow = false;
  const people: DomainChecker = (request) =>
    allow && request.ref !== undefined
      ? { allow: true, grant: "test-people-rule" }
      : { allow: false, needs: request.permission, role: null };
  const said = () => {
    const value = bundle() as { claims: Array<Record<string, unknown>> };
    const claim = value.claims[0] as { bindings: Array<Record<string, unknown>> } & Record<
      string,
      unknown
    >;
    claim["text"] = `claims ${CANARY}`;
    (claim.bindings[0] as Record<string, unknown>)["excerpt"] = `cites ${CANARY}`;
    return value;
  };
  /** A Home whose owner is signed in, and what its proof route answers them. */
  async function signedIn() {
    allow = false;
    const t = bootTestServer({ now: () => NOW, domains: { people } });
    servers.push(t);
    const owner = await signInFromBootLink(t.fetchRaw, t.server.bootPath as string);
    const proof = async (id: string, harness?: string) => {
      const query = harness !== undefined ? `?harness=${harness}` : "";
      const res = await t.fetchRaw(`/api/runs/${id}/proof${query}`, {
        headers: bearer(owner.session),
      });
      const text = await res.text();
      return { status: res.status, text, body: JSON.parse(text) as Record<string, unknown> };
    };
    const harness = async (name: string) => {
      const dir = makeFixtureHarness(join(t.harnessesRoot, name), { specName: name });
      return { dir, id: await register(t, dir) };
    };
    return { t, proof, harness };
  }
  const mark = async (dir: string, more: Record<string, unknown>) => {
    const run = mintRunId();
    append(runsLedger(dir), { id: run, state: "running", at, ...more });
    const peopleProjection = [`home/person/${mintId("psn")}`];
    expect(await recordRunSensitivity(dir, run, { peopleProjection })).toEqual({ ok: true });
  };
  const touch = async (dir: string, session: string) =>
    expect(
      await appendTouchedRow(
        dir,
        {
          at,
          session,
          grant: mintId("pgr"),
          rev: 1,
          slot: "asker",
          purpose: "communication",
          domains: ["work"],
          claims: 1,
        },
        { sessionRoot: join(dir, ".crewhaus", "sessions") },
      ),
    ).toBe(true);

  test("are refused by name, left out of the fleet's answer, and served once released", async () => {
    const { proof, harness } = await signedIn();
    const [marked, plain] = [await harness("marked"), await harness("plain")];
    writeBundle(marked.dir, "marked", SESS, 1, said());
    writeBundle(marked.dir, "marked", SESS, 2, "{");
    await mark(marked.dir, { session: SESS });
    // With only that harness holding any, the fleet's answer is the same refusal.
    for (const scope of [marked.id, undefined]) {
      const refused = await proof(SESS, scope);
      expect([scope, refused.status]).toEqual([scope, 403]);
      expect(refused.body).toMatchObject({
        error: "This conversation read a person's records, and they are not released to you.",
        reason: "people_withheld",
        hidden: ["people"],
      });
      expect(refused.text).not.toContain(CANARY);
    }
    writeBundle(plain.dir, "plain", SESS, 1, bundle());
    const fleet = await proof(SESS);
    expect(fleet.status).toBe(200);
    expect(fleet.body["hidden"]).toEqual(["people"]);
    expect(fleet.body["skipped"]).toEqual([]);
    expect((fleet.body["bundles"] as Array<{ harnessId: string }>).map((b) => b.harnessId)).toEqual(
      [plain.id],
    );
    for (const word of [CANARY, marked.id, "/marked/"]) expect(fleet.text).not.toContain(word);
    allow = true;
    for (const scope of [marked.id, undefined]) {
      const served = await proof(SESS, scope);
      expect([scope, served.status, served.body["hidden"]]).toEqual([scope, 200, undefined]);
      expect(served.text).toContain(`claims ${CANARY}`);
      expect(served.text).toContain(`cites ${CANARY}`);
    }
  }, 20_000);

  test("a harness with only files that are no bundle is refused as well", async () => {
    const { proof, harness } = await signedIn();
    const { dir } = await harness("torn-only");
    writeBundle(dir, "torn-only", SESS, 1, "{");
    await mark(dir, { session: SESS });
    expect((await proof(SESS)).status).toBe(403);
  }, 20_000);

  test("a conversation that used profile notes is refused to every caller, and so is each when that can't be told", async () => {
    const { proof, harness } = await signedIn();
    const { dir, id } = await harness("noted");
    writeBundle(dir, "noted", SESS, 1, said());
    writeBundle(dir, "noted", OTHER_SESS, 1, said());
    await touch(dir, SESS);
    for (const released of [false, true]) {
      allow = released;
      const refused = await proof(SESS, id);
      expect([released, refused.status, refused.body["reason"]]).toEqual([
        released,
        403,
        "people_withheld",
      ]);
      expect(refused.text).not.toContain(CANARY);
      expect((await proof(OTHER_SESS, id)).status).toBe(200);
    }
    if (process.platform === "win32" || process.getuid?.() === 0) return; // file modes
    const file = join(dir, ".crewhaus", "run", "control", "people", "touched.jsonl");
    chmodSync(file, 0o000);
    const refused = await proof(OTHER_SESS, id);
    chmodSync(file, 0o600);
    expect([refused.status, refused.body["reason"]]).toEqual([403, "people_withheld"]);
    expect(refused.text).not.toContain(CANARY);
  }, 20_000);

  test("a research run goes by the runs that name it, and by the harness's records when none does", async () => {
    const { t, proof, harness } = await signedIn();
    const RESEARCH = "run_00000000000000f7";
    const plant = (dir: string) => {
      const at = join(dir, ".crewhaus", "research", RESEARCH);
      mkdirSync(at, { recursive: true });
      writeFileSync(join(at, "proof.json"), JSON.stringify(said()));
    };
    const [marked, beside, none] = [
      await harness("r-marked"),
      await harness("r-beside"),
      await harness("r-none"),
    ];
    for (const { dir } of [marked, beside, none]) plant(dir);
    await mark(marked.dir, { execution: RESEARCH });
    await mark(beside.dir, { session: OTHER_SESS });
    const answers = async () => {
      const out: number[] = [];
      for (const { id } of [marked, beside, none]) out.push((await proof(RESEARCH, id)).status);
      return out;
    };
    expect(await answers()).toEqual([403, 403, 200]);
    // The raw file answers as the route does.
    const rel = encodeURIComponent(`.crewhaus/research/${RESEARCH}/proof.json`);
    const raw: number[] = [];
    for (const { id } of [marked, beside, none]) {
      raw.push((await t.api(`/api/h/${id}/inspect/raw?path=${rel}`)).status);
    }
    expect(raw).toEqual([403, 403, 200]);
    allow = true;
    expect(await answers()).toEqual([200, 200, 200]);
  }, 20_000);

  test("the fleet's answer names no file and no folder of a harness that is left out", async () => {
    const { proof, harness } = await signedIn();
    const RESEARCH = "run_00000000000000f8";
    const [marked, plain] = [await harness("n-marked"), await harness("n-plain")];
    const outside = mkdtempSync(join(tmpdir(), "proof-left-out-"));
    scratch.push(outside);
    writeFileSync(join(outside, "proof.json"), JSON.stringify(said()));
    for (const { dir } of [marked, plain]) {
      mkdirSync(join(dir, ".crewhaus", "research", RESEARCH), { recursive: true });
    }
    const [linked, own] = [marked, plain].map(({ dir }) =>
      join(dir, ".crewhaus", "research", RESEARCH, "proof.json"),
    ) as [string, string];
    symlinkSync(join(outside, "proof.json"), linked);
    writeFileSync(own, JSON.stringify(bundle()));
    await mark(marked.dir, { execution: RESEARCH, session: SESS });
    const fleet = await proof(RESEARCH);
    expect([fleet.status, fleet.body["hidden"], fleet.body["skipped"]]).toEqual([
      200,
      ["people"],
      [],
    ]);
    for (const word of [marked.id, "/n-marked/"]) expect(fleet.text).not.toContain(word);
    allow = true;
    const released = await proof(RESEARCH);
    expect((released.body["skipped"] as Array<{ harnessId: string }>)[0]?.harnessId).toBe(
      marked.id,
    );
  }, 20_000);

  test("a tenants folder that is not read is not named for a harness that is left out", async () => {
    const { t, proof, harness } = await signedIn();
    const outside = mkdtempSync(join(tmpdir(), "proof-left-tenants-"));
    scratch.push(outside);
    const dir = makeFixtureHarness(join(t.harnessesRoot, "n-fleet"), {
      specName: "n-fleet",
      target: "managed",
      envLines: [`CREWHAUS_TENANTS_ROOT=${outside}`],
    });
    const id = await register(t, dir);
    writeBundle(dir, "n-fleet", SESS, 1, said());
    const plain = await harness("n-beside");
    writeBundle(plain.dir, "n-beside", SESS, 1, bundle());
    await mark(dir, { session: SESS });
    const fleet = await proof(SESS);
    expect([fleet.status, fleet.body["hidden"], fleet.body["tenantRootsNotRead"]]).toEqual([
      200,
      ["people"],
      undefined,
    ]);
    for (const word of [id, outside]) expect(fleet.text).not.toContain(word);
    allow = true;
    const released = await proof(SESS);
    expect(released.body["tenantRootsNotRead"]).toEqual([{ harnessId: id, root: outside }]);
  }, 20_000);
});

describe("proofView (unit)", () => {
  test("a harness is asked about once, and only when it holds a bundle file for the id", () => {
    const dirs = ["holds", "empty"].map((name) => {
      const dir = mkdtempSync(join(tmpdir(), `proof-asked-${name}-`));
      scratch.push(dir);
      return dir;
    }) as [string, string];
    writeBundle(dirs[0], "a", SESS, 1, bundle());
    writeBundle(dirs[0], "a", SESS, 2, bundle());
    writeBundle(dirs[0], "b", SESS, 1, "{");
    const harnesses = dirs.map((dir, i) => ({ id: `hrn_${i}`, dir, specName: "x" }));
    const asked: string[] = [];
    const view = proofView(harnesses, SESS, ({ id }) => {
      asked.push(id);
      return true;
    });
    expect(asked).toEqual(["hrn_0"]);
    expect([view.bundles, view.skipped]).toEqual([[], []]);
  });

  test("refuses a run id that is not a session id or a research run id", () => {
    expect(isProofRunId(SESS)).toBe(true);
    expect(isProofRunId("run_00000000000000cc")).toBe(true);
    expect(isProofRunId("run_00000000000000cc/../x")).toBe(false);
    expect(isProofRunId("../sess_00000000000000aa")).toBe(false);
    expect(() => proofView([], "../x")).toThrow(/invalid run id/);
  });

  test("a bundle over the cap is skipped, not truncated into a half-read document", () => {
    const root = mkdtempSync(join(tmpdir(), "proof-cap-"));
    scratch.push(root);
    const dir = join(root, "h");
    writeBundle(dir, "big", SESS, 1, " ".repeat(MAX_PROOF_BYTES + 1));
    const view = proofView([{ id: "hrn_1", dir, specName: "big" }], SESS);
    expect(view.bundles).toEqual([]);
    expect(view.skipped).toEqual([
      {
        harnessId: "hrn_1",
        path: `.crewhaus/proofs/big/${SESS}/turn-1.json`,
        reason: `larger than ${MAX_PROOF_BYTES} bytes`,
      },
    ]);
  });

  test("a harness with no .crewhaus/proofs contributes nothing", () => {
    const root = mkdtempSync(join(tmpdir(), "proof-empty-"));
    scratch.push(root);
    expect(proofView([{ id: "hrn_1", dir: root, specName: "x" }], SESS)).toEqual({
      runId: SESS,
      bundles: [],
      skipped: [],
      truncated: false,
    });
  });
});

/** Repo paths, from this file: the CLI SOURCE is read, never imported. */
const CLI_SRC = join(
  import.meta.dir.replace(/([/\\])dist$/, "$1src"),
  "..",
  "..",
  "..",
  "apps",
  "cli",
  "src",
);

/** The flags `crewhaus provability` declares, read off `PROVABILITY_SCHEMA`'s source. */
function declaredProvabilityFlags(): readonly string[] {
  const source = readFileSync(join(CLI_SRC, "arg-schemas.ts"), "utf8");
  const start = source.indexOf("export const PROVABILITY_SCHEMA");
  expect(start).toBeGreaterThan(-1);
  const end = source.indexOf("\n};", start);
  const block = source.slice(start, end);
  return [...block.matchAll(/name: "([a-z-]+)"/g)].map((m) => m[1] as string);
}

describe("the proof route's CLI twin runs", () => {
  test("every flag the twin passes is one `crewhaus provability` declares", () => {
    const twin = proofCliTwin("/srv/my harnesses/poly", SESS, 7);
    expect(twin).toBe(
      `cd '/srv/my harnesses/poly' && crewhaus provability show --session '${SESS}' --turn 7 --json`,
    );
    const tenantTwin = proofCliTwin("/srv/poly", SESS, 7, ".crewhaus/tenants");
    expect(tenantTwin).toBe(
      `cd '/srv/poly' && crewhaus provability show --session '${SESS}' --turn 7 --tenants-root '.crewhaus/tenants' --json`,
    );
    const passTwin = proofCliTwin("/srv/poly", SESS, 7, ".crewhaus/tenants", 2);
    expect(passTwin).toBe(
      `cd '/srv/poly' && crewhaus provability show --session '${SESS}' --turn 7 --pass 2 --tenants-root '.crewhaus/tenants' --json`,
    );
    const declared = declaredProvabilityFlags();
    for (const one of [twin, tenantTwin, passTwin]) {
      const command = one.split("&&")[1]?.trim() ?? "";
      const tokens = command.split(/\s+/);
      expect(tokens.slice(0, 3)).toEqual(["crewhaus", "provability", "show"]);
      const flags = tokens.filter((tok) => tok.startsWith("--")).map((tok) => tok.slice(2));
      for (const flag of flags) expect(declared).toContain(flag);
    }
  });

  test("drift guard: the CLI dispatches `provability` and its module knows the `show` verb", () => {
    // A boolean, not `toContain`: a failure must not print the 1 MB entry file.
    const index = readFileSync(join(CLI_SRC, "index.ts"), "utf8");
    expect(index.includes('case "provability":')).toBe(true);
    const module = readFileSync(join(CLI_SRC, "provability-cli.ts"), "utf8");
    const actions = /export const PROVABILITY_ACTIONS = \[([^\]]*)\]/.exec(module)?.[1] ?? "";
    expect(actions).toContain('"show"');
  });
});
