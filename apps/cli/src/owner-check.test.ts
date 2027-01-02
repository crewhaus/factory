import { afterAll, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LocalIdentity } from "@crewhaus/access-control";
import { mintId } from "@crewhaus/control-contract";
import {
  type ApproverRead,
  type HeldLease,
  acquireMutatingLease,
  controlPaths,
} from "@crewhaus/control-records";
import type { ControlService } from "@crewhaus/control-service";
import { BASELINES_FILENAME, type RunIndexEntry, pinRun } from "@crewhaus/eval-report";
import { RESERVED_ENV_NAMES, homeSpawnEnv } from "@crewhaus/harness-supervisor/job-kinds";
import { INTAKE_PAUSE_IGNORED_ENV } from "@crewhaus/runtime-core";
import { upsertEnvVar as upsertServiceEnvVar } from "@crewhaus/service-setup";
import { agentChildEnv } from "@crewhaus/tool-safety/env";
import {
  governedHome,
  governedTmp,
  linkMember,
  linkTo,
  project,
  removeGovernedDirs,
} from "./__test__/governed";
import { AGENT_TOOL_ENV } from "./approvals-cmd";
import { directControl } from "./daemon-cmd";
import { LEASE_REF_ENV } from "./mutating-lease";
import {
  NOT_THE_HOME_OWNER,
  NOT_THE_OWNER,
  NOT_THE_SPEC_OWNER,
  UNNAMED_HOME,
  homeOwnerCheck,
  notAPerson,
  ownerCheck,
  specOwnerCheck,
} from "./owner-check";
import { SERVER_ENV, envServerOf, writeMarkerRefusal } from "./remote-homes";

afterAll(removeGovernedDirs);

const OWNER_USER: LocalIdentity = { username: "owner", hostname: "laptop" };
const MEMBER_USER: LocalIdentity = { username: "rae", hostname: "laptop" };
const STRANGER: LocalIdentity = { username: "zed", hostname: "laptop" };

/** A decision service that counts every use and answers nothing. */
function countingControl(): { readonly control: Pick<ControlService, "decisions">; uses: number } {
  const counted = { uses: 0 } as { control: Pick<ControlService, "decisions">; uses: number };
  counted.control = {
    decisions: new Proxy({} as ControlService["decisions"], {
      get: () => {
        counted.uses += 1;
        return () => {
          throw new Error("the decision service was used");
        };
      },
    }),
  };
  return counted;
}

/** A harness governed by Home `A`, and the environment a terminal under `A` runs with. */
async function governed(): Promise<{
  readonly harness: string;
  readonly hangarRoot: string;
  readonly owner: string;
  readonly env: Record<string, string>;
}> {
  const a = await governedHome(OWNER_USER);
  const harness = governedTmp("crewhaus-owner-check-harness-");
  project(harness, a.owner, [], a.hangarRoot);
  return {
    harness,
    ...a,
    env: {
      CREWHAUS_HANGAR_ROOT: a.hangarRoot,
      CREWHAUS_REGISTRY_ROOT: governedTmp("crewhaus-owner-check-registry-"),
    },
  };
}

describe("ownerCheck", () => {
  const reader = (read: ApproverRead) => (_dir: string) => read;

  /** The environment of a computer whose Home knows nobody. */
  const nobodysHome = (): Record<string, string> => ({
    CREWHAUS_HANGAR_ROOT: join(governedTmp("crewhaus-owner-check-home-"), "hangar"),
  });

  test("no approver projection, on a computer whose Home knows nobody: the local user is the owner", () => {
    const counted = countingControl();
    expect(
      ownerCheck("/h", reader({ state: "absent" }), nobodysHome(), {
        control: counted.control,
        identity: STRANGER,
      }),
    ).toEqual({ ok: true });
    expect(counted.uses).toBe(0);
  });

  test("no approver projection: the owner is Home's, as its records name them", async () => {
    const home = await governedHome(OWNER_USER);
    linkMember(home.hangarRoot, MEMBER_USER, home.owner);
    const env = { CREWHAUS_HANGAR_ROOT: home.hangarRoot };
    const as = (identity: LocalIdentity) =>
      ownerCheck("/h", reader({ state: "absent" }), env, { identity });
    expect(as(OWNER_USER)).toEqual({ ok: true, principal: home.owner });
    for (const other of [MEMBER_USER, STRANGER]) {
      expect(as(other)).toEqual({ ok: false, reason: NOT_THE_OWNER });
    }
    writeFileSync(join(home.hangarRoot, "access", "grants.jsonl"), "{not json\n");
    const unread = as(OWNER_USER);
    expect([unread.ok, !unread.ok && unread.reason.includes("cannot be read")]).toEqual([
      false,
      true,
    ]);
  });

  test("a projection that cannot be read refuses, naming the verb that rewrites it", () => {
    const counted = countingControl();
    const out = ownerCheck(
      "/h",
      reader({ state: "unreadable", reason: "its version is not 1" }),
      {},
      { control: counted.control, identity: OWNER_USER },
    );
    expect(out.ok).toBe(false);
    if (!out.ok) {
      expect(out.reason).toContain("its version is not 1");
      expect(out.reason).toContain("`crewhaus access sync`");
    }
    expect(counted.uses).toBe(0);
  });

  test("a projection that does not name the Home that wrote it refuses, naming the verb that rewrites it", async () => {
    const a = await governedHome(OWNER_USER);
    const harness = governedTmp("crewhaus-owner-check-harness-");
    project(harness, a.owner);
    const counted = countingControl();
    const out = ownerCheck(
      harness,
      undefined,
      { CREWHAUS_HANGAR_ROOT: a.hangarRoot },
      {
        control: counted.control,
        identity: OWNER_USER,
      },
    );
    expect(out).toEqual({ ok: false, reason: UNNAMED_HOME });
    expect(UNNAMED_HOME).toContain("`crewhaus access sync`");
    expect(counted.uses).toBe(0);
  });

  const projection = { owner: "prn_owner" } as unknown as Extract<
    ApproverRead,
    { state: "present" }
  >["projection"];

  test("a command started by an agent's tool is refused before the projection is read", () => {
    const env = { CREWHAUS_AGENT_TOOL: "Bash" };
    for (const read of [{ state: "absent" }, { state: "present", projection }] as const) {
      let calls = 0;
      const counting = (_dir: string): ApproverRead => {
        calls++;
        return read;
      };
      expect(ownerCheck("/h", counting, env)).toEqual({
        ok: false,
        reason: "this command was started by an agent's tool; a person makes this change",
      });
      expect(calls).toBe(0);
    }
  });

  test("a command Home runs as a job makes an owner's move only when Home decided the owner", () => {
    const counted = countingControl();
    const refused = ownerCheck(
      "/h",
      reader({ state: "absent" }),
      { CREWHAUS_HOME_JOB: "1" },
      { control: counted.control, identity: STRANGER },
    );
    expect(refused).toEqual({
      ok: false,
      reason:
        "this command was run by Home for someone it did not decide is the owner; the owner makes this change",
    });
    // The positive control: the same job, decided by Home, is asked who owns the harness.
    expect(
      ownerCheck(
        "/h",
        reader({ state: "absent" }),
        { ...nobodysHome(), CREWHAUS_HOME_JOB: "1", CREWHAUS_HOME_JOB_OWNER: "1" },
        { control: counted.control, identity: STRANGER },
      ),
    ).toEqual({ ok: true });
    expect(counted.uses).toBe(0);
  });

  test("a job Home did not decide for the owner is refused, its owner name set to empty", () => {
    const counted = countingControl();
    expect(
      ownerCheck(
        "/h",
        reader({ state: "absent" }),
        { CREWHAUS_HOME_JOB: "1", CREWHAUS_HOME_JOB_OWNER: "" },
        { control: counted.control, identity: OWNER_USER },
      ),
    ).toEqual({
      ok: false,
      reason:
        "this command was run by Home for someone it did not decide is the owner; the owner makes this change",
    });
    expect(counted.uses).toBe(0);
  });
});

describe("a job of Home's that carries the owner's part", () => {
  const CMD = mintId("cmd");
  /** The environment of such a job, under the lease `ref` names. */
  const told = (hangarRoot: string, ref: string): Record<string, string> => ({
    CREWHAUS_HANGAR_ROOT: hangarRoot,
    CREWHAUS_HOME_JOB: "1",
    CREWHAUS_HOME_JOB_OWNER: "1",
    CREWHAUS_HOME_JOB_COMMAND: CMD,
    [LEASE_REF_ENV]: ref,
  });
  const lease = async (
    dir: string,
    who: Partial<Parameters<typeof acquireMutatingLease>[1]> = {},
  ): Promise<HeldLease> => {
    const held = await acquireMutatingLease(dir, {
      head: "server",
      kind: "judge calibrate",
      cmd: CMD,
      owner: true,
      ...who,
    });
    if (!held.ok) throw new Error("the lease is held");
    return held;
  };
  const both = (
    dir: string,
    env: Record<string, string>,
    control = countingControl(),
    job: { readonly jobKind?: string } = { jobKind: "judge calibrate" },
  ) => [
    ownerCheck(dir, undefined, env, { identity: STRANGER, control: control.control, ...job }),
    specOwnerCheck(dir, { env, identity: STRANGER, control: control.control, ...job }),
  ];

  test("is the owner's on that harness, whoever it runs as, and no list or user is asked", async () => {
    const h = await governed();
    const held = await lease(h.harness);
    const counted = countingControl();
    const env = told(h.hangarRoot, held.lease.leaseRef);
    expect(both(h.harness, env, counted)).toEqual([{ ok: true }, { ok: true }]);
    expect(counted.uses).toBe(0);
    held.release();
    // The lease is asked at each call.
    expect(both(h.harness, env, { control: directControl({ env }), uses: 0 })).toEqual([
      { ok: false, reason: NOT_THE_OWNER },
      { ok: false, reason: NOT_THE_SPEC_OWNER },
    ]);
  });

  test("anything less gives nothing: the harness's own list decides, or the command is refused", async () => {
    const other = mintId("cmd");
    for (const [what, who, change, ok] of [
      ["no owner's part on the lease", { owner: undefined }, {}, "list"],
      ["a lease for another receipt", { cmd: other }, {}, "list"],
      ["a lease with no receipt", { cmd: undefined }, { CREWHAUS_HOME_JOB_COMMAND: "" }, "list"],
      ["a lease for another kind of job", { kind: "pii tune" }, {}, "list"],
      ["a lease a terminal took", { head: "cli" }, {}, "list"],
      ["another lease's ref", {}, { [LEASE_REF_ENV]: "x" }, "list"],
      ["no owner's part told", {}, { CREWHAUS_HOME_JOB_OWNER: "" }, "refused"],
      ["an agent's tool", {}, { [AGENT_TOOL_ENV]: "Bash" }, "refused"],
      ["no job", {}, { CREWHAUS_HOME_JOB: "" }, "list"],
    ] as const) {
      const h = await governed();
      const held = await lease(h.harness, who as never);
      const env = { ...told(h.hangarRoot, held.lease.leaseRef), ...change };
      const answers = both(h.harness, env, { control: directControl({ env }), uses: 0 });
      expect([what, answers.map((a) => a.ok)]).toEqual([what, [false, false]]);
      const asList = answers[0]?.ok === false && answers[0].reason === NOT_THE_OWNER;
      expect([what, asList ? "list" : "refused"]).toEqual([what, ok]);
      held.release();
    }
  }, 30_000);

  test("a command that names no kind of job is judged by the list, under that lease too", async () => {
    const h = await governed();
    const held = await lease(h.harness);
    const env = told(h.hangarRoot, held.lease.leaseRef);
    expect(both(h.harness, env, { control: directControl({ env }), uses: 0 }, {})).toEqual([
      { ok: false, reason: NOT_THE_OWNER },
      { ok: false, reason: NOT_THE_SPEC_OWNER },
    ]);
    held.release();
  });

  test("so do another harness's lease and a holder that is gone", async () => {
    const h = await governed();
    const other = governedTmp("crewhaus-owner-check-harness-");
    const held = await lease(other);
    const env = told(h.hangarRoot, held.lease.leaseRef);
    const control = { control: directControl({ env }), uses: 0 };
    expect(both(h.harness, env, control).map((a) => a.ok)).toEqual([false, false]);
    held.release();

    const gone = await lease(h.harness);
    const file = join(h.harness, controlPaths(h.harness).mutatingLeaseFile);
    const child = Bun.spawn(["true"]);
    await child.exited;
    writeFileSync(file, `${JSON.stringify({ ...gone.lease, pid: child.pid })}\n`);
    const late = told(h.hangarRoot, gone.lease.leaseRef);
    expect(both(h.harness, late, control).map((a) => a.ok)).toEqual([false, false]);
  });
});

describe("what Home tells the commands it starts, as the owner check reads it", () => {
  test("a job that carries the owner's part passes; any other job, and an API run, does not", () => {
    const owners = homeSpawnEnv({ needs: ["h.spec.edit.security"] }, "ref-1", {});
    expect(notAPerson(owners)).toBeUndefined();
    for (const env of [
      homeSpawnEnv({ needs: ["h.eval.run"], decider: "owner" }, "ref-1", {}),
      homeSpawnEnv({}, undefined, {}),
    ]) {
      expect(notAPerson(env)).toContain("run by Home for someone it did not decide is the owner");
    }
    // Home started by an agent's tool tells its jobs so, and the check refuses there first.
    const byTool = { CREWHAUS_AGENT_TOOL: "Bash" };
    expect(
      notAPerson(homeSpawnEnv({ needs: ["h.spec.edit.security"] }, "ref-1", byTool)),
    ).toContain("started by an agent's tool");
  });
});

describe("the names CrewHaus sets for the commands it starts are one set", () => {
  test("every owner's constant is in the set the env writers refuse", () => {
    for (const name of [AGENT_TOOL_ENV, LEASE_REF_ENV, INTAKE_PAUSE_IGNORED_ENV, SERVER_ENV]) {
      expect(RESERVED_ENV_NAMES.has(name)).toBe(true);
    }
  });

  test("the names an agent's tool sets on what it starts are the ones these commands read", () => {
    expect(agentChildEnv({}, "Lint")).toEqual({
      [AGENT_TOOL_ENV]: "Lint",
      [SERVER_ENV]: "",
      [LEASE_REF_ENV]: "",
    });
    expect(writeMarkerRefusal(agentChildEnv({}, "Lint"))).toContain("started by an agent's tool");
    expect(envServerOf(agentChildEnv({ [SERVER_ENV]: "https://home.example" }, "Lint"))).toBe(
      undefined,
    );
  });

  test("crewhaus services setup's writer refuses every name in the set, in any letter case", () => {
    const dir = mkdtempSync(join(tmpdir(), "owner-check-reserved-"));
    try {
      const path = join(dir, ".env");
      for (const name of RESERVED_ENV_NAMES) {
        for (const spelling of [name, name.toLowerCase()]) {
          expect(() => upsertServiceEnvVar(path, spelling, "1")).toThrow(spelling);
        }
      }
      expect(existsSync(path)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("homeOwnerCheck: what is Home's, and no one harness's", () => {
  const envOf = (hangarRoot: string) => ({ CREWHAUS_HANGAR_ROOT: hangarRoot });

  test("a Home that records nobody belongs to its local user", () => {
    const env = envOf(join(governedTmp(), "hangar"));
    expect(homeOwnerCheck(env, { identity: STRANGER })).toEqual({ ok: true });
  });

  test("a Home with an owner is theirs alone, and the answer names who asked", async () => {
    const home = await governedHome(OWNER_USER);
    const member = linkMember(home.hangarRoot, MEMBER_USER, home.owner);
    const env = envOf(home.hangarRoot);
    const as = (identity: LocalIdentity) => homeOwnerCheck(env, { identity });
    expect(as(OWNER_USER)).toEqual({ ok: true, principal: home.owner });
    expect(as(MEMBER_USER)).toEqual({ ok: false, reason: NOT_THE_HOME_OWNER, principal: member });
    expect(as(STRANGER)).toEqual({ ok: false, reason: NOT_THE_HOME_OWNER });
  });

  test("records with no owner left make no member the owner", async () => {
    const home = await governedHome(OWNER_USER);
    const member = linkMember(home.hangarRoot, MEMBER_USER, home.owner);
    rmSync(join(home.hangarRoot, "access", "grants.jsonl"));
    const env = envOf(home.hangarRoot);
    expect(homeOwnerCheck(env, { identity: MEMBER_USER })).toEqual({
      ok: false,
      reason: NOT_THE_HOME_OWNER,
      principal: member,
    });
    expect(homeOwnerCheck(env, { identity: STRANGER }).ok).toBe(true);
  });

  test("records that cannot be read give nobody the owner's part", async () => {
    const home = await governedHome(OWNER_USER);
    writeFileSync(join(home.hangarRoot, "access", "grants.jsonl"), "{not json\n");
    expect(homeOwnerCheck(envOf(home.hangarRoot), { identity: OWNER_USER }).ok).toBe(false);
  });

  test("an agent's tool, and a job Home did not decide for the owner, are never the owner", async () => {
    const home = await governedHome(OWNER_USER);
    const env = envOf(home.hangarRoot);
    const as = (extra: Record<string, string>) =>
      homeOwnerCheck({ ...env, ...extra }, { identity: OWNER_USER }).ok;
    expect(as({})).toBe(true);
    expect(as({ [AGENT_TOOL_ENV]: "shell" })).toBe(false);
    expect(as({ CREWHAUS_HOME_JOB: "1" })).toBe(false);
  });
});

describe("ownerCheck on a governed harness: only its owner, as the Home that wrote the list knows them", () => {
  test("the owner passes, named by their principal; an unset or empty agent-tool variable changes nothing", async () => {
    const g = await governed();
    for (const env of [g.env, { ...g.env, CREWHAUS_AGENT_TOOL: "" }]) {
      expect(ownerCheck(g.harness, undefined, env, { identity: OWNER_USER })).toEqual({
        ok: true,
        principal: g.owner,
      });
    }
  });

  test("a local user the Home does not link is refused", async () => {
    const g = await governed();
    expect(ownerCheck(g.harness, undefined, g.env, { identity: STRANGER })).toEqual({
      ok: false,
      reason: NOT_THE_OWNER,
    });
  });

  test("a linked member who decides as a maintainer is refused", async () => {
    const g = await governed();
    const member = linkMember(g.hangarRoot, MEMBER_USER, g.owner);
    project(g.harness, g.owner, [{ principal: member, decide: "maintainer" }], g.hangarRoot);
    expect(ownerCheck(g.harness, undefined, g.env, { identity: MEMBER_USER })).toEqual({
      ok: false,
      reason: NOT_THE_OWNER,
    });
  });

  test("a user linked to the owner only under another Hangar root is refused", async () => {
    const g = await governed();
    const b = await governedHome({ username: "eve", hostname: "laptop" });
    linkTo(b.hangarRoot, STRANGER, g.owner, b.owner);
    const env = { ...g.env, CREWHAUS_HANGAR_ROOT: b.hangarRoot };
    expect(ownerCheck(g.harness, undefined, env, { identity: STRANGER })).toEqual({
      ok: false,
      reason: NOT_THE_OWNER,
    });
    // The same link planted under the projection's own root resolves to the owner: the
    // refusal above is about the root, never a link the fixture failed to plant.
    linkTo(g.hangarRoot, STRANGER, g.owner, g.owner);
    expect(ownerCheck(g.harness, undefined, g.env, { identity: STRANGER })).toEqual({
      ok: true,
      principal: g.owner,
    });
  });

  test("a directory inside the governed harness, or a link to one, is governed by it", async () => {
    const g = await governed();
    const inside = join(g.harness, "eval", "nested");
    mkdirSync(inside, { recursive: true });
    const link = join(governedTmp("crewhaus-owner-check-link-"), "to-nested");
    symlinkSync(inside, link);
    for (const dir of [inside, link]) {
      expect(ownerCheck(dir, undefined, g.env, { identity: STRANGER })).toEqual({
        ok: false,
        reason: NOT_THE_OWNER,
      });
      expect(ownerCheck(dir, undefined, g.env, { identity: OWNER_USER })).toEqual({
        ok: true,
        principal: g.owner,
      });
    }
  });

  test("a projection above that cannot be read refuses, naming the verb that rewrites it", async () => {
    const g = await governed();
    writeFileSync(join(g.harness, ".crewhaus", "run", "control", "approvers.json"), "{not json");
    const inside = join(g.harness, "eval");
    mkdirSync(inside, { recursive: true });
    const out = ownerCheck(inside, undefined, g.env, { identity: OWNER_USER });
    expect(out.ok).toBe(false);
    expect(!out.ok && out.reason).toContain("`crewhaus access sync`");
  });

  test("a baseline pin over a changed protected criterion is made only for the owner, and names them", async () => {
    const g = await governed();
    const evalsDir = join(g.harness, ".crewhaus", "evals");
    const row = (runId: string, digest: string): RunIndexEntry => ({
      runId,
      specName: "shop",
      specHash: "h",
      datasetName: "smoke",
      datasetHash: "d",
      passRate: 1,
      meanScore: 1,
      sampleCount: 1,
      protectedCriteria: [{ id: "dates", digest }],
      ts: "2026-11-01T00:00:00.000Z",
      outDir: join(evalsDir, runId),
    });
    const cmd = "crewhaus eval-report baseline set";
    expect(pinRun(row("run_a", "d1"), "t1", evalsDir, { cmd, clearedPin: "replace" }).ok).toBe(
      true,
    );
    const file = join(evalsDir, BASELINES_FILENAME);
    const before = readFileSync(file, "utf8");
    const pinAs = (identity: LocalIdentity) =>
      pinRun(row("run_b", "d2"), "t2", evalsDir, {
        cmd,
        clearedPin: "replace",
        ownerCheck: () => ownerCheck(g.harness, undefined, g.env, { identity }),
      });
    const refused = pinAs(STRANGER);
    expect(!refused.ok && refused.refusal.code).toBe("protected");
    expect(!refused.ok && refused.refusal.reason).toContain(NOT_THE_OWNER);
    expect(readFileSync(file, "utf8")).toBe(before);
    const done = pinAs(OWNER_USER);
    expect(done.ok && done.pin.rebaselined).toEqual({
      from: "run_a",
      reason: "manual",
      cmd,
      protectedChange: true,
      by: g.owner,
    });
  });
});
