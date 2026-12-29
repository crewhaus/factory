/**
 * Setup › Authority over the versioned API (#517): `authority.get` answers the ACTIVE
 * agreement with every field the view reads; `authority.preview` computes the saved spec's
 * rules and writes nothing. Home's two sweeps beside them: the agreement's fallbacks applied
 * at the deadline, and the agreement facts the inbox reads gathered off the request path.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { readAuthoritySnapshot } from "@crewhaus/attention";
import { ATTENTION_MODULE, OPERATIONS, mintId } from "@crewhaus/control-contract";
import { SCHEMAS } from "@crewhaus/control-contract/schemas";
import { casAppend, deploymentsLedger, refreshOperatorRecord } from "@crewhaus/control-records";
import { hasDueFallback } from "@crewhaus/control-service";
import { SHIP_ROW } from "@crewhaus/permission-engine/authority";
import {
  createPendingApprovalStore,
  foldReadOnly,
  generateApprovalId,
} from "@crewhaus/session-store";
import { landingFs } from "../../../compiler/src/lower/landing";
import { type V1Home, v1Home } from "../__test__/v1-home";
import type { HomePorts } from "../sweeps";
import { authoritySnapshotSweep } from "./attention";
import { DECISION_FALLBACKS_SWEEP } from "./fallbacks";

type Schema = { safeParse(value: unknown): { success: boolean; error?: unknown } };
const schemaOf = (id: string) => (SCHEMAS as unknown as Readonly<Record<string, Schema>>)[id];
const responseOf = (id: string) => OPERATIONS.find((o) => o.id === id)?.response as string;

const POLICY = `sha256:${"2".repeat(64)}`;
const DECISION_POLICY = {
  preset: "prepare",
  classOf: { DeployRollback: "ship" },
  raises: { ship: "owner", govern: "owner" },
  classPolicy: { research: "auto", draft: "auto", publish: "ask", ship: "ask", govern: "owner" },
  allow: ["Read(**)", "Bash(bun test)", "Bash(bun test *)"],
  ask: ["Bash(**gh** merge**)", "Bash", "DeployRollback"],
  limits: { commands: ["bun test"] },
  deadlineMs: 86_400_000,
  ifUnanswered: "continue-independent",
  localChecks: true,
};

let home: V1Home;
let a: { id: string; dir: string };
let bare: { id: string; dir: string };

async function activate(dir: string, harness: string, decisionPolicy: unknown) {
  const id = mintId("dep");
  const row = {
    id,
    harness,
    artifact: { digest: "d".repeat(64), shape: "cli", entry: "dist/agent.ts", bootInputs: [] },
    policyRevision: POLICY,
    ...(decisionPolicy !== null ? { decisionPolicy } : {}),
  };
  await casAppend(deploymentsLedger(dir), id, null, { ...row, state: "prepared" });
  await casAppend(deploymentsLedger(dir), id, "prepared", {
    ...row,
    state: "active",
    activatedAt: new Date().toISOString(),
  });
}

function tree(dir: string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (at: string) => {
    for (const name of readdirSync(at)) {
      const path = join(at, name);
      if (statSync(path).isDirectory()) walk(path);
      else out.set(path, readFileSync(path, "latin1"));
    }
  };
  walk(dir);
  return out;
}

const SPEC = `name: alpha
target: cli
agent:
  model: claude-opus-4-7
  instructions: Help.
tools: [read, bash, deployRollback]
permissions:
  authority:
    preset: prepare
    classes:
      draft: {commands: [bun test], checks_on: this-computer}
`;

beforeAll(async () => {
  home = await v1Home();
  a = await home.harness("alpha");
  bare = await home.harness("bravo");
  await activate(a.dir, a.id, DECISION_POLICY);
  await activate(bare.dir, bare.id, null);
  writeFileSync(join(a.dir, "crewhaus.yaml"), SPEC);
}, 60_000);

afterAll(async () => {
  await home?.t.stop();
});

describe("authority.get", () => {
  test("the active agreement, with every field the view reads", async () => {
    const res = await home.call("GET", `/api/v1/harnesses/${a.id}/authority`);
    expect(res.status).toBe(200);
    expect(schemaOf(responseOf("authority.get"))?.safeParse(res.body).success).toBe(true);
    expect(res.body).toMatchObject({
      present: true,
      verb: `crewhaus permissions classes --harness ${a.id}`,
      policyRevision: POLICY,
      preset: { id: "prepare", label: "Prepare" },
      checksOnThisComputer: true,
      you: { edit: true },
    });
    const rows = res.body["rows"] as Array<Record<string, unknown>>;
    expect(rows.map((r) => r["class"])).toEqual(["research", "draft", "publish", "ship", "govern"]);
    for (const row of rows) {
      for (const field of ["label", "policyText", "limits", "otherwise"]) {
        expect(row).toHaveProperty(field);
      }
    }
    const ship = rows.find((r) => r["class"] === "ship");
    expect(ship?.["limits"]).toContain(SHIP_ROW.merge);
    expect(ship?.["limits"]).toContain(SHIP_ROW.spend);
    const decisions = res.body["decisions"] as Array<{ class: string; text: string }>;
    expect(decisions.find((d) => d.class === "draft")?.text).toBe(
      "Decide within 1 day. If no one does: skip it and keep working.",
    );
    expect(String(res.body["fallbackNote"])).toContain("while Home is running");
  });

  test("no active agreement says so, and what fills it", async () => {
    const res = await home.call("GET", `/api/v1/harnesses/${bare.id}/authority`);
    expect(res.status).toBe(200);
    expect(schemaOf(responseOf("authority.get"))?.safeParse(res.body).success).toBe(true);
    expect(res.body["present"]).toBe(false);
    expect(String(res.body["note"])).toContain("permissions.authority");
  });

  test("a reader without the security edit right is told it may not change it", async () => {
    const viewer = await home.member("vera", "viewer");
    const res = await home.call("GET", `/api/v1/harnesses/${a.id}/authority`, {
      secret: viewer.secret,
    });
    expect(res.status).toBe(200);
    expect(res.body["you"]).toEqual({ edit: false });
  });
});

describe("authority.preview", () => {
  test("every permission the saved agreement creates, and nothing is written", async () => {
    const before = tree(a.dir);
    const res = await home.call("POST", `/api/v1/harnesses/${a.id}/authority/preview`, {
      body: {},
    });
    expect(res.status).toBe(200);
    expect(schemaOf(responseOf("authority.preview"))?.safeParse(res.body).success).toBe(true);
    const patterns = (res.body["rows"] as Array<{ rule: { pattern: string } }>).map(
      (r) => r.rule.pattern,
    );
    expect(patterns).toContain("Bash(bun test *)");
    expect(patterns).toContain("DeployRollback");
    const other = await home.call("POST", `/api/v1/harnesses/${a.id}/authority/preview`, {
      body: { preset: "observe" },
    });
    expect(other.body["preset"]).toBe("observe");
    expect(other.body["verb"]).toBe(
      `crewhaus permissions preview --harness ${a.id} --preset observe`,
    );
    expect(tree(a.dir)).toEqual(before);
  });

  test("the rules are worked out for the spec where it is", async () => {
    // A link may be refused on Windows, so this asks which directory was looked at; the
    // landings themselves are compile-service's tests.
    const realpath = spyOn(landingFs, "realpath");
    try {
      const res = await home.call("POST", `/api/v1/harnesses/${a.id}/authority/preview`, {
        body: {},
      });
      expect(res.status).toBe(200);
      const asked = realpath.mock.calls.map(([at]) => realpathSync(at));
      expect(asked).toContain(realpathSync(a.dir));
    } finally {
      realpath.mockRestore();
    }
  });

  test("a preset outside the three is refused", async () => {
    const res = await home.call("POST", `/api/v1/harnesses/${a.id}/authority/preview`, {
      body: { preset: "everything" },
    });
    expect(res.status).toBe(400);
  });

  test("both are reads in the attention module, each with its CLI twin", () => {
    for (const id of ["authority.get", "authority.preview"]) {
      const op = ATTENTION_MODULE.operations.find((o) => o.id === id);
      expect(op).toMatchObject({ permission: "h.read", receipt: "none" });
      expect(op?.cliTwin?.argv.slice(0, 2)).toEqual([
        "permissions",
        id === "authority.get" ? "classes" : "preview",
      ]);
    }
  });
});

describe("Home's sweeps", () => {
  const portsFor = (
    harnesses: ReadonlyArray<{ id: string; dir: string }>,
    paused: string[],
  ): HomePorts =>
    ({
      hangarRoot: home.t.hangarRoot,
      liveHarnesses: () => harnesses,
      pauseForDeadline: async (h: { id: string }) => {
        paused.push(h.id);
        return true;
      },
    }) as unknown as HomePorts;

  /** A parked call past its deadline whose agreement pauses new work, in `dir`'s root. */
  const parkPauseLane = async (dir: string): Promise<{ root: string; id: string }> => {
    const root = join(dir, ".crewhaus", "sessions");
    mkdirSync(root, { recursive: true });
    const created = Date.now() - 2 * 86_400_000;
    const id = generateApprovalId();
    await createPendingApprovalStore({ rootDir: root }).persist({
      id,
      toolName: "Write",
      inputHash: "0".repeat(64),
      input: { path: "b.md" },
      runId: "run_abcd1235",
      sessionId: "sess_00000000000000ab",
      surface: "single-turn",
      createdAt: new Date(created).toISOString(),
      expiresAt: new Date(created + 86_400_000).toISOString(),
      ifUnanswered: "pause-lane",
      agreementRevision: POLICY,
    });
    return { root, id };
  };

  test("the fallback sweep applies a due fallback; a read before it changes no byte", async () => {
    const root = join(a.dir, ".crewhaus", "sessions");
    mkdirSync(root, { recursive: true });
    const created = Date.now() - 2 * 86_400_000;
    const store = createPendingApprovalStore({ rootDir: root });
    const id = generateApprovalId();
    await store.persist({
      id,
      toolName: "Write",
      inputHash: "0".repeat(64),
      input: { path: "a.md" },
      runId: "run_abcd1234",
      sessionId: "sess_00000000000000aa",
      surface: "single-turn",
      createdAt: new Date(created).toISOString(),
      expiresAt: new Date(created + 86_400_000).toISOString(),
      ifUnanswered: "deny",
      agreementRevision: POLICY,
    });
    const before = tree(a.dir);
    const listed = await home.call("GET", `/api/v1/harnesses/${a.id}/decisions`);
    expect(listed.status).toBeLessThan(500);
    expect(tree(a.dir)).toEqual(before);
    const paused: string[] = [];
    const warnings: string[] = [];
    await DECISION_FALLBACKS_SWEEP.run({
      now: Date.now(),
      jobs: {} as never,
      home: portsFor([a, bare], paused),
      warn: (m) => warnings.push(m),
    });
    expect(warnings).toEqual([]);
    expect(paused).toEqual([]);
    expect(foldReadOnly(root).records.find((r) => r.id === id)).toMatchObject({
      decision: "deny",
      resolvedBy: "policy",
      appliedBy: "sys:scheduler",
    });
  });

  // A folder's mode stops no one on Windows, and root opens whatever a mode says.
  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "sessions that can't be opened are named by the fallback sweep, wherever its files keep them",
    async () => {
      const e = await home.harness("echo");
      const own = join(e.dir, ".crewhaus", "sessions");
      const moved = join(e.dir, "state");
      for (const each of [own, moved]) mkdirSync(each, { recursive: true });
      const sweep = async () => {
        const warnings: string[] = [];
        await DECISION_FALLBACKS_SWEEP.run({
          now: Date.now(),
          jobs: {} as never,
          home: portsFor([e], []),
          warn: (m) => warnings.push(m),
        });
        return warnings;
      };
      for (const place of [own, moved]) {
        if (place === moved) writeFileSync(join(e.dir, ".env"), "CREWHAUS_SESSION_DIR=state\n");
        expect(await sweep()).toEqual([]);
        chmodSync(place, 0);
        const warned = await sweep().finally(() => chmodSync(place, 0o700));
        expect(warned).toEqual([
          expect.stringMatching(
            new RegExp(`^the decision fallbacks of ${e.id}: the approvals cannot be read: `),
          ),
        ]);
      }
    },
  );

  test("the agreement facts sweep keeps a conflict the inbox then lists for the owner", async () => {
    const settings = join(a.dir, ".crewhaus", "settings.json");
    mkdirSync(join(a.dir, ".crewhaus"), { recursive: true });
    writeFileSync(
      settings,
      JSON.stringify({ permissions: { rules: [{ type: "alwaysAllow", pattern: "Bash" }] } }),
    );
    const warnings: string[] = [];
    await authoritySnapshotSweep().run({
      now: Date.now(),
      jobs: {} as never,
      home: portsFor([a], []),
      warn: (m) => warnings.push(m),
    });
    expect(warnings).toEqual([]);
    const snapshot = readAuthoritySnapshot(home.t.hangarRoot, a.id);
    expect(snapshot?.conflicts.map((c) => `${c.setting} > ${c.agreement}`)).toContain(
      "Bash > Bash",
    );
    const inbox = await home.call("GET", "/api/v1/attention?kind=policy-conflict");
    const items = (inbox.body["items"] as Array<Record<string, unknown>>) ?? [];
    expect(items.some((i) => i["kind"] === "policy-conflict" && i["harness"] === a.id)).toBe(true);
  });

  test("a pause-lane fallback pauses intake through Home's own port, and is then done", async () => {
    const c = await home.harness("charlie");
    const { root, id } = await parkPauseLane(c.dir);
    expect(hasDueFallback(c.dir, { now: Date.now(), rootDir: root })).toBe(true);
    await home.t.server.scheduler.tick();
    const read = refreshOperatorRecord(c.dir);
    expect(read.state === "present" ? read.record.intake : null).toMatchObject({
      paused: true,
      by: "sys:scheduler",
      reason: "decision-deadline",
    });
    // The request still waits for a person, and nothing is left to apply.
    expect(foldReadOnly(root).records.find((r) => r.id === id)?.decision).toBeUndefined();
    expect(hasDueFallback(c.dir, { now: Date.now(), rootDir: root })).toBe(false);
  });

  test("a pause that fails is not recorded as done, and the next pass pauses", async () => {
    const d = await home.harness("delta");
    const { root } = await parkPauseLane(d.dir);
    let answers = [false, true];
    const calls: string[] = [];
    const ports = {
      hangarRoot: home.t.hangarRoot,
      liveHarnesses: () => [d],
      pauseForDeadline: async (h: { id: string }) => {
        calls.push(h.id);
        const [next, ...rest] = answers;
        answers = rest;
        return next ?? true;
      },
    } as unknown as HomePorts;
    const pass = async () => {
      const warnings: string[] = [];
      await DECISION_FALLBACKS_SWEEP.run({
        now: Date.now(),
        jobs: {} as never,
        home: ports,
        warn: (m) => warnings.push(m),
      });
      return warnings;
    };
    const first = await pass();
    expect(first.some((w) => w.includes("could not be paused"))).toBe(true);
    expect(hasDueFallback(d.dir, { now: Date.now(), rootDir: root })).toBe(true);
    expect(await pass()).toEqual([]);
    expect(hasDueFallback(d.dir, { now: Date.now(), rootDir: root })).toBe(false);
    // Done: a third pass takes no lease and pauses nothing.
    expect(await pass()).toEqual([]);
    expect(calls).toEqual([d.id, d.id]);
  });
});
