/**
 * `crewhaus retire` as a command: a live daemon is refused without `--stop`, a dry run
 * changes nothing, and a retirement stops, disables, records and archives.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import {
  type Dirent,
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { type LocalIdentity, ensureAccessSetUp, localActorOf } from "@crewhaus/access-control";
import { EXIT_FOR_ERROR, mintId } from "@crewhaus/control-contract";
import {
  append,
  casAppend,
  delegationsLedger,
  foldStates,
  readHomeInstallationBindings,
  readOperatorRecord,
  writeHarnessIdentity,
  writeHomeInstallationBinding,
} from "@crewhaus/control-records";
import { commandsLedgerOf, retireSteps, workspaceCommandsLedger } from "@crewhaus/control-service";
import { connectionsById, disconnectApp, refreshLeases } from "@crewhaus/github-app";
import {
  HARNESS_IDENTITY_REL,
  openHangarRegistry,
  unbindCommand,
} from "@crewhaus/harness-registry";
import type { ProcessOps, SpawnedProcess } from "@crewhaus/harness-supervisor";
import { openVault } from "@crewhaus/people/vault";
import { createHomeSecrets } from "@crewhaus/secrets-manager";
import {
  createPendingApprovalStore,
  foldReadOnly,
  generateApprovalId,
  hashApprovalInput,
} from "@crewhaus/session-store";
import { leasePathOf, readLease, shellWord } from "@crewhaus/tool-codehost/credentials";
import {
  removeRoots as removeHomes,
  seedHome,
} from "../../../packages/github-app/src/test-helpers";
import { fakeGitHub } from "../../../packages/service-fakes/src/index";
import { directControl, harnessIdOf, runDaemonCommand } from "./daemon-cmd";
import { runGithubCommand } from "./github-cmd";
import { runHarnessCommand } from "./harness-cmd";
import { runRepoCommand } from "./repo-cmd";
import { type HeavyRetireSteps, retireCommand } from "./retire-cmd";

const roots: string[] = [];
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

type Child = { pid: number; signals: string[]; exit: () => void };

/** Process ops whose children are records: nothing is spawned. */
function fakeOps(): ProcessOps & { children: Child[] } {
  let nextPid = 7_001;
  const live = new Map<number, { startTimeMs: number; commandLine: string }>();
  const children: Child[] = [];
  const signal = (pid: number, name: string): void => {
    const child = children.find((c) => c.pid === pid);
    child?.signals.push(name);
    child?.exit();
  };
  return {
    children,
    spawn: (request) => {
      const pid = nextPid++;
      let settle: (v: { code: number | null; signal: string | null }) => void = () => {};
      const exited = new Promise<{ code: number | null; signal: string | null }>((r) => {
        settle = r;
      });
      children.push({
        pid,
        signals: [],
        exit: () => {
          live.delete(pid);
          settle({ code: null, signal: "SIGTERM" });
        },
      });
      live.set(pid, { startTimeMs: Date.now(), commandLine: request.argv.join(" ") });
      return {
        pid,
        exited,
        write: () => {},
        closeStdin: () => {},
        unref: () => {},
      } as SpawnedProcess;
    },
    isAlive: (pid) => live.has(pid),
    startTimeMs: (pid) => live.get(pid)?.startTimeMs,
    commandLine: (pid) => live.get(pid)?.commandLine,
    terminate: (pid) => signal(pid, "SIGTERM"),
    forceKill: (pid) => signal(pid, "SIGKILL"),
  } as ProcessOps & { children: Child[] };
}

/** Every path under `dir` with its bytes: what "nothing changed" compares. */
function tree(dir: string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (at: string): void => {
    let entries: Dirent[];
    try {
      entries = readdirSync(at, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const path = join(at, entry.name);
      if (entry.isDirectory()) {
        out.set(path, "dir");
        walk(path);
      } else out.set(path, readFileSync(path, "latin1"));
    }
  };
  walk(dir);
  return out;
}

type StepAnswer = { step: string; ok: boolean; detail: string };

function setUp(
  over: {
    /** Replaces the last step before the archive. */
    readonly tombstoneRegistry?: (at: {
      readonly root: string;
      readonly dir: string;
    }) => Promise<StepAnswer>;
  } = {},
) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "retire-cmd-")));
  roots.push(root);
  const dir = join(root, "harness");
  mkdirSync(join(dir, "dist"), { recursive: true });
  writeFileSync(join(dir, "dist", "daemon.ts"), "// compiled bundle\n");
  writeFileSync(
    join(dir, "crewhaus.yaml"),
    "name: concierge\ntarget: channel\nagent:\n  model: anthropic/claude-sonnet-4\n  instructions: hi\n",
  );
  const registryRoot = join(root, "registry");
  const hangarRoot = join(root, "hangar");
  const row = openHangarRegistry({ root: registryRoot, env: {} }).upsert({
    dir,
    specName: "concierge",
    target: "channel",
  });
  const ops = fakeOps();
  const opts = {
    env: { CREWHAUS_REGISTRY_ROOT: registryRoot, CREWHAUS_HANGAR_ROOT: hangarRoot },
    ops,
    cwd: dir,
  };
  const calls: string[] = [];
  const ok = (step: string) => async () => {
    calls.push(step);
    return { step, ok: true, detail: "ok" };
  };
  const heavy: HeavyRetireSteps = {
    backupState: ok("backupState"),
    complianceEvidence: ok("complianceEvidence"),
    auditVerify: ok("auditVerify"),
    pushKnowledge: ok("pushKnowledge"),
    tombstoneRegistry:
      over.tombstoneRegistry !== undefined
        ? async () => {
            calls.push("tombstoneRegistry");
            return (over.tombstoneRegistry as NonNullable<typeof over.tombstoneRegistry>)({
              root,
              dir,
            });
          }
        : ok("tombstoneRegistry"),
  };
  const retire = (
    run: {
      stop?: boolean;
      dryRun?: boolean;
      harnessDir?: string;
      cwd?: string;
      includePeople?: boolean;
      opts?: Parameters<typeof retireCommand>[0]["opts"];
      github?: Parameters<typeof retireCommand>[0]["github"];
    } = {},
  ) =>
    retireCommand({
      ...(run.includePeople !== undefined ? { includePeople: run.includePeople } : {}),
      ...(run.github !== undefined ? { github: run.github } : {}),
      harnessDir: run.harnessDir ?? dir,
      specName: "concierge",
      archiveDir: join(root, "archive"),
      pins: {},
      force: false,
      pushKnowledge: false,
      stop: run.stop ?? false,
      dryRun: run.dryRun ?? false,
      forceUnverified: false,
      heavy,
      opts: run.cwd !== undefined ? { ...(run.opts ?? opts), cwd: run.cwd } : (run.opts ?? opts),
    });
  return { root, dir, hangarRoot, registryRoot, row, ops, opts, calls, retire };
}

describe("a retire in a folder whose .env file names Home's folders", () => {
  test("ends nothing in that Home and changes nothing, a dry run too", async () => {
    const s = setUp();
    writeFileSync(join(s.dir, ".env"), "CREWHAUS_HANGAR_ROOT=./.x\n");
    const before = tree(s.root);
    for (const dryRun of [true, false]) {
      const out = await s.retire({ cwd: s.dir, dryRun });
      expect(out.exitCode).toBe(EXIT_FOR_ERROR.invalid);
      expect(out.lines).toEqual([
        expect.stringContaining("crewhaus retire: CREWHAUS_HANGAR_ROOT is set in ./.env."),
      ]);
    }
    expect(tree(s.root)).toEqual(before);
    expect(s.calls).toEqual([]);
  });
});

describe("the state a retire keeps holds no people record", () => {
  const TOKENS = ["run/control-token", "run/gateway-jwt-secret", "run/mcp-token"];
  const ORDINARY = "sess_00000000000000b2";

  /** Three run tokens, one people record and an ordinary conversation. */
  function seed(dir: string): string {
    const state = join(dir, ".crewhaus");
    mkdirSync(join(state, "run", "control", "people"), { recursive: true });
    mkdirSync(join(state, "sessions"), { recursive: true });
    for (const rel of TOKENS) writeFileSync(join(state, rel), randomBytes(24).toString("hex"));
    writeFileSync(
      join(state, "run", "control", "people", "touched.jsonl"),
      `${JSON.stringify({ v: 1, at: "2026-11-20T00:00:00.000Z", session: "sess_00000000000000a1", grant: mintId("pgr"), rev: 1 })}\n`,
    );
    writeFileSync(join(state, "sessions", `${ORDINARY}.jsonl`), "{}\n");
    return state;
  }

  test("without --include-people the archive keeps the conversation, and neither the tokens nor the record", async () => {
    const s = setUp();
    seed(s.dir);
    const out = await s.retire();
    expect(out.exitCode).toBe(0);
    const archived = join(s.root, "archive", "crewhaus-state");
    expect(existsSync(join(archived, "sessions", `${ORDINARY}.jsonl`))).toBe(true);
    for (const rel of TOKENS) expect(existsSync(join(archived, rel))).toBe(false);
    expect(existsSync(join(archived, "run", "control", "people"))).toBe(false);
    expect(out.lines.join("\n")).toContain("left 1 people file(s) out of the archived state");
  });

  test("a copy a rehearsal left is not in the archive, with or without the people records", async () => {
    for (const includePeople of [false, true]) {
      const s = setUp();
      const state = seed(s.dir);
      const key = join(state, "rehearsal-work", "rh_1", ".crewhaus", "run", "control", "keys");
      mkdirSync(key, { recursive: true });
      writeFileSync(join(key, "app.json"), "{}\n");
      const out = await s.retire({ includePeople });
      expect([includePeople, out.exitCode]).toEqual([includePeople, 0]);
      const archived = join(s.root, "archive", "crewhaus-state");
      expect(existsSync(join(archived, "sessions", `${ORDINARY}.jsonl`))).toBe(true);
      expect([includePeople, existsSync(join(archived, "rehearsal-work"))]).toEqual([
        includePeople,
        false,
      ]);
      expect(out.lines.join("\n")).toContain("left 1 rehearsal's copy out of the archived state");
    }
  });

  test("with --include-people the record stays, a warning names it, and the vault lists the archive", async () => {
    const s = setUp();
    seed(s.dir);
    const vault = openVault({
      root: join(s.hangarRoot, "people"),
      env: { CREWHAUS_PEOPLE_SPACE_KEY: "ab".repeat(32) },
    });
    if (!vault.ok) throw new Error(vault.reason);
    await vault.setUp({ custody: "environment", owner: mintId("prn") });
    const out = await s.retire({ includePeople: true });
    expect(out.exitCode).toBe(0);
    const archived = join(s.root, "archive", "crewhaus-state");
    expect(existsSync(join(archived, "run", "control", "people", "touched.jsonl"))).toBe(true);
    expect(out.lines.join("\n")).toContain(
      "warning: kept 1 people file(s) in the archived state (--include-people): run/control/people/touched.jsonl",
    );
    expect(vault.readRetained()).toEqual([
      expect.objectContaining({ v: 1, kind: "archive", hrn: s.row.id }),
    ]);
  });

  test("a linked people directory is never followed: nothing is archived, and where it leads stays", async () => {
    const s = setUp();
    const state = seed(s.dir);
    const outside = join(s.root, "outside-people");
    mkdirSync(outside);
    writeFileSync(join(outside, "keep.jsonl"), "{}\n");
    rmSync(join(state, "run", "control", "people"), { recursive: true });
    symlinkSync(outside, join(state, "run", "control", "people"));
    const out = await s.retire();
    expect([out.exitCode, s.calls]).toEqual([1, []]);
    expect(out.lines.join("\n")).toContain("could not be read whole");
    expect(readFileSync(join(outside, "keep.jsonl"), "utf8")).toBe("{}\n");
    expect(existsSync(join(s.root, "archive"))).toBe(false);
    expect(existsSync(join(state, "sessions", `${ORDINARY}.jsonl`))).toBe(true);
  });
});

describe("crewhaus retire", () => {
  test("a live daemon without --stop is refused and nothing changes, here or in Home", async () => {
    const s = setUp();
    expect((await runDaemonCommand(["start", "--no-preflight"], s.opts)).exitCode).toBe(0);
    const harnessBefore = tree(s.dir);
    const homeBefore = tree(s.hangarRoot);
    const out = await s.retire();
    expect(out.exitCode).not.toBe(0);
    expect(out.lines.join("\n")).toContain("Stop it first, or run `crewhaus retire --stop`");
    expect(tree(s.dir)).toEqual(harnessBefore);
    expect(tree(s.hangarRoot)).toEqual(homeBefore);
    expect(s.calls).toEqual([]);
    expect(s.ops.children[0]?.signals).toEqual([]);
    await runDaemonCommand(["stop"], s.opts);
  }, 20_000); // an adopted daemon's exit is noticed on the pump's real-time poll

  test("a dry run writes no receipt, no key and no lease, and lists every step", async () => {
    const s = setUp();
    const harnessBefore = tree(s.dir);
    const homeBefore = tree(s.hangarRoot);
    const out = await s.retire({ dryRun: true });
    expect(out.exitCode).toBe(0);
    const text = out.lines.join("\n");
    expect(text).toContain("disable the harness so nothing starts it");
    expect(text).toContain("Connections: none are registered here.");
    expect(tree(s.dir)).toEqual(harnessBefore);
    expect(tree(s.hangarRoot)).toEqual(homeBefore);
    expect(existsSync(join(s.hangarRoot, "control"))).toBe(false);
  });

  test("a dry run lists the delegation rules that end, and still says to revoke connections", async () => {
    const s = setUp();
    const id = mintId("rule");
    const planted = await casAppend(delegationsLedger(s.dir), id, null, {
      v: 1,
      at: new Date().toISOString(),
      id,
      state: "enabled",
      kind: "delegate",
      action: "merge",
      revision: 1,
      scope: { harness: "hrn_0123456789abcdef" },
      terms: { days: 14 },
      termsDigest: "a".repeat(64),
      ceilingDigest: `sha256:${"b".repeat(64)}`,
      policyRevision: `sha256:${"c".repeat(64)}`,
      consequencesDigest: "d".repeat(64),
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      owner: `local:#${"e".repeat(64)}`,
      cmd: mintId("cmd"),
    });
    expect(planted.ok && planted.applied).toBe(true);
    const out = await s.retire({ dryRun: true });
    expect(out.exitCode).toBe(0);
    const text = out.lines.join("\n");
    expect(text).toContain("retire.delegations — 1 delegation rule(s) end");
    expect(text).toContain(
      "channel and service credentials — none are registered here; revoke them where they were issued (do this by hand)",
    );
  });

  test("--stop stops it, disables it, records the retirement and archives the row", async () => {
    const s = setUp();
    expect((await runDaemonCommand(["start", "--no-preflight"], s.opts)).exitCode).toBe(0);
    const out = await s.retire({ stop: true });
    expect(out.exitCode).toBe(0);
    expect(s.ops.children[0]?.signals).toEqual(["SIGTERM"]);
    expect(s.calls).toEqual([
      "backupState",
      "complianceEvidence",
      "auditVerify",
      "tombstoneRegistry",
    ]);

    // The harness's state moved into the archive, disabled and recorded stopped.
    const operator = JSON.parse(
      readFileSync(
        join(s.root, "archive", "crewhaus-state", "run", "control", "operator.json"),
        "utf8",
      ),
    ) as Record<string, unknown>;
    expect(operator["deployment"]).toMatchObject({ disabled: true });
    expect(operator["desired"]).toBe("stopped");
    // Where it lives, only its control directory is left, and it says disabled again.
    const live = [...tree(join(s.dir, ".crewhaus")).keys()];
    const controlDir = join(s.dir, ".crewhaus", "run", "control");
    expect(live.length).toBeGreaterThan(0);
    expect(
      live.filter((p) => p !== join(s.dir, ".crewhaus", "run") && !p.startsWith(controlDir)),
    ).toEqual([]);
    const kept = JSON.parse(readFileSync(join(controlDir, "operator.json"), "utf8")) as Record<
      string,
      unknown
    >;

    // One receipt in Home's own ledger, one lifecycle line naming it, the row archived.
    const fold = foldStates(workspaceCommandsLedger(s.hangarRoot));
    if (!fold.ok) throw new Error(fold.reason);
    const receipts = [...fold.objects.values()].map((o) => o.record as Record<string, unknown>);
    expect(receipts.map((r) => [r["kind"], r["state"]])).toEqual([
      ["controls.retire", "succeeded"],
    ]);
    const receipt = receipts[0] as Record<string, unknown>;
    expect(receipt["target"]).toBe(`home/harness/${s.row.id}`);
    expect(out.lines.at(-1)).toBe(`Done (${receipt["id"]})`);
    const lines = readFileSync(join(s.hangarRoot, "control", "lifecycle.jsonl"), "utf8")
      .split("\n")
      .filter((l) => l !== "")
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      type: "harness.retired",
      harness: s.row.id,
      cmd: receipt["id"],
      by: receipt["actor"],
    });
    expect(kept["deployment"]).toMatchObject({
      disabled: true,
      cmd: receipt["id"],
      by: receipt["actor"],
    });
    expect(kept["desired"]).toBe("stopped");
    const row = openHangarRegistry({ root: s.registryRoot, env: {} }).get(s.row.id);
    expect(row?.archived).toMatchObject({ cmd: receipt["id"], by: receipt["actor"] });
    const kinds = (receipt["effects"] as Array<{ kind: string }>).map((e) => e.kind);
    expect(kinds.indexOf("retire.stop")).toBe(0);
    expect(kinds.indexOf("retire.archive")).toBeGreaterThan(-1);
    expect(kinds.indexOf("retire.archive")).toBeLessThan(kinds.indexOf("retire.keep-disabled"));
    expect(kinds.indexOf("retire.keep-disabled")).toBeLessThan(kinds.indexOf("retire.lifecycle"));
  }, 20_000); // an adopted daemon's exit is noticed on the pump's real-time poll

  test("a retired harness is not started again from where it lives", async () => {
    const s = setUp();
    expect((await runDaemonCommand(["start", "--no-preflight"], s.opts)).exitCode).toBe(0);
    expect((await s.retire({ stop: true })).exitCode).toBe(0);
    expect(s.ops.children).toHaveLength(1);
    const again = await runDaemonCommand(["start", "--no-preflight"], s.opts);
    expect(again.exitCode).toBe(38);
    expect(again.lines.join("\n")).toContain("crewhaus daemon enable");
    expect(s.ops.children).toHaveLength(1);
  }, 20_000); // an adopted daemon's exit is noticed on the pump's real-time poll
});

describe("who a retirement of a governed harness is recorded as", () => {
  const OWNER: LocalIdentity = { username: "owner", hostname: "laptop" };

  /** Plant an active `local` link from `identity` to `principal` in `hangarRoot`'s access records. */
  function linkTo(hangarRoot: string, identity: LocalIdentity, principal: string, by: string) {
    const link = mintId("lnk");
    const at = new Date().toISOString();
    const dir = join(hangarRoot, "access");
    appendFileSync(
      join(dir, "principals.jsonl"),
      `${JSON.stringify({ id: principal, kind: "member", state: "active", at, by })}\n`,
    );
    appendFileSync(
      join(dir, "links.jsonl"),
      `${JSON.stringify({
        id: link,
        principal,
        provider: "local",
        subjectRef: "e".repeat(64),
        verifiedVia: "owner",
        state: "active",
        at,
        by,
      })}\n`,
    );
    const file = join(dir, "subjects.json");
    const subjects = JSON.parse(readFileSync(file, "utf8")) as { links: Record<string, string> };
    subjects.links[link] = localActorOf(identity);
    writeFileSync(file, `${JSON.stringify(subjects, null, 2)}\n`);
  }

  /**
   * Retire a harness whose approver list Home A wrote: from A itself, or, when `foreign`, from
   * another Home root whose records link the same user to A's owner.
   */
  async function retiredFrom(foreign: boolean) {
    const s = setUp();
    const a = await ensureAccessSetUp(s.hangarRoot, { localActor: localActorOf(OWNER) });
    if (!a.ok) throw new Error(a.reason);
    const control = join(s.dir, ".crewhaus", "run", "control");
    mkdirSync(control, { recursive: true });
    writeFileSync(
      join(control, "approvers.json"),
      `${JSON.stringify({
        v: 1,
        epoch: 1,
        generatedAt: new Date().toISOString(),
        harness: "hrn_00000000000000d1",
        owner: a.result.owner,
        governedSince: new Date(Date.now() - 86_400_000).toISOString(),
        members: [],
        links: [],
        accessRoot: realpathSync(s.hangarRoot),
      })}\n`,
    );
    let runFrom = s.hangarRoot;
    if (foreign) {
      runFrom = join(s.root, "other-home");
      const b = await ensureAccessSetUp(runFrom, {
        localActor: localActorOf({ username: "eve", hostname: "laptop" }),
      });
      if (!b.ok) throw new Error(b.reason);
      linkTo(runFrom, OWNER, a.result.owner, b.result.owner);
    }
    const env = { ...s.opts.env, CREWHAUS_HANGAR_ROOT: runFrom };
    const out = await s.retire({ opts: { ...s.opts, env, identity: OWNER } });
    expect(out.exitCode).toBe(0);
    const fold = foldStates(workspaceCommandsLedger(runFrom));
    if (!fold.ok) throw new Error(fold.reason);
    const receipt = [...fold.objects.values()][0]?.record as Record<string, unknown>;
    const kept = JSON.parse(readFileSync(join(control, "operator.json"), "utf8")) as {
      deployment?: { by?: string };
    };
    return { owner: a.result.owner, actor: receipt["actor"], by: kept.deployment?.by };
  }

  test("run from another Home root, it is the keyed local actor", async () => {
    const { actor, by } = await retiredFrom(true);
    expect(actor).toMatch(/^local:#[0-9a-f]{64}$/);
    expect(by).toBe(actor as string);
  }, 20_000); // two Homes' access records are set up

  test("run from the Home root the list names, it is the owner", async () => {
    const { owner, actor, by } = await retiredFrom(false);
    expect(actor).toBe(owner);
    expect(by).toBe(owner);
  }, 20_000); // the Home's access records are set up
});

/** The workspace ledger's receipts, as written. */
function workspaceReceipts(hangarRoot: string): Record<string, unknown>[] {
  const fold = foldStates(workspaceCommandsLedger(hangarRoot));
  if (!fold.ok) throw new Error(fold.reason);
  return [...fold.objects.values()].map((o) => o.record as Record<string, unknown>);
}

/** Home's lifecycle lines. */
function lifecycleLines(hangarRoot: string): Record<string, unknown>[] {
  return readFileSync(join(hangarRoot, "control", "lifecycle.jsonl"), "utf8")
    .split("\n")
    .filter((l) => l !== "")
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

describe("crewhaus retire is done only when every step after the archive did its part", () => {
  test("a harness it cannot keep disabled where it lives is Not done, and the line names daemon disable", async () => {
    // The last step before the archive leaves `.crewhaus` a link out of the harness, so
    // the operator record can't be written where the harness lives.
    const s = setUp({
      tombstoneRegistry: async ({ root, dir }) => {
        rmSync(join(dir, ".crewhaus"), { recursive: true, force: true });
        symlinkSync(join(root, "absent"), join(dir, ".crewhaus"));
        return { step: "tombstoneRegistry", ok: true, detail: "ok" };
      },
    });
    const out = await s.retire();
    expect(out.exitCode).not.toBe(0);
    const receipts = workspaceReceipts(s.hangarRoot);
    expect(receipts.map((r) => [r["kind"], r["state"]])).toEqual([["controls.retire", "failed"]]);
    const receipt = receipts[0] as Record<string, unknown>;
    expect(out.lines.at(-1)).toBe(`Not done (${receipt["id"]})`);
    const text = out.lines.join("\n");
    expect(text).toContain("✗ keepDisabled");
    expect(out.lines.some((l) => l.includes("crewhaus daemon disable") && l.includes(s.dir))).toBe(
      true,
    );
    expect((receipt["outcome"] as { code?: string } | undefined)?.code).toBe("internal");
    expect(receipt["effects"]).toContainEqual({ kind: "retire.keep-disabled", status: "failed" });
    // The steps after it still ran: the lifecycle line and the registry row landed.
    expect(lifecycleLines(s.hangarRoot)).toContainEqual(
      expect.objectContaining({ type: "harness.retired", cmd: receipt["id"] }),
    );
    const row = openHangarRegistry({ root: s.registryRoot, env: {} }).get(s.row.id);
    expect(row?.archived).toMatchObject({ cmd: receipt["id"] });
  });
});

describe("retire marks only the registry row of its own directory", () => {
  test("a copy of a registered harness retires as itself: no row archived, no harness named", async () => {
    const s = setUp();
    expect(writeHarnessIdentity(s.dir, { id: s.row.id }).ok).toBe(true);
    const copy = join(s.root, "copy");
    cpSync(s.dir, copy, { recursive: true });
    const out = await s.retire({ harnessDir: copy, cwd: copy });
    expect(out.exitCode).toBe(0);
    const registry = openHangarRegistry({ root: s.registryRoot, env: {} });
    expect(registry.get(s.row.id)?.archived).toBeUndefined();
    const receipts = workspaceReceipts(s.hangarRoot);
    expect(receipts.map((r) => [r["kind"], r["state"]])).toEqual([
      ["controls.retire", "succeeded"],
    ]);
    const receipt = receipts[0] as Record<string, unknown>;
    // Given no target, the receipt names itself.
    expect(receipt["target"]).toBe(`home/cmd/${receipt["id"]}`);
    expect(out.lines.at(-1)).toBe(`Done (${receipt["id"]})`);
    const lines = lifecycleLines(s.hangarRoot);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ type: "harness.retired", harness: null, cmd: receipt["id"] });
  });

  test("a harness retired through a link to its directory archives its own row", async () => {
    const s = setUp();
    expect(writeHarnessIdentity(s.dir, { id: s.row.id }).ok).toBe(true);
    const link = join(s.root, "link");
    symlinkSync(s.dir, link);
    const out = await s.retire({ harnessDir: link, cwd: link });
    expect(out.exitCode).toBe(0);
    const receipt = workspaceReceipts(s.hangarRoot)[0] as Record<string, unknown>;
    expect(receipt["target"]).toBe(`home/harness/${s.row.id}`);
    const row = openHangarRegistry({ root: s.registryRoot, env: {} }).get(s.row.id);
    expect(row?.archived).toMatchObject({ cmd: receipt["id"] });
  });
});

describe.skipIf(process.platform === "win32")(
  "retiring a harness whose sessions folder lies outside it",
  () => {
    test("expires no approval there, says so in its receipt, and leaves that folder as it was", async () => {
      const s = setUp();
      const outside = join(s.root, "other", ".crewhaus", "sessions");
      mkdirSync(outside, { recursive: true });
      const id = generateApprovalId();
      await createPendingApprovalStore({ rootDir: outside }).persist({
        id,
        toolName: "Write",
        inputHash: hashApprovalInput("Write", { path: "a.md" }),
        input: { path: "a.md" },
        runId: "run_1",
        sessionId: "sess_00000000deadbeef",
        surface: "single-turn",
        createdAt: new Date().toISOString(),
      });
      mkdirSync(join(s.dir, ".crewhaus"), { recursive: true });
      symlinkSync(outside, join(s.dir, ".crewhaus", "sessions"), "dir");
      const pendingIds = () =>
        foldReadOnly(outside)
          .records.filter((record) => record.decision === undefined)
          .map((record) => record.id);
      expect(pendingIds()).toEqual([id]);
      const before = tree(outside);
      const out = await s.retire();
      expect(out.exitCode).toBe(0);
      const receipt = workspaceReceipts(s.hangarRoot)[0] as Record<string, unknown>;
      expect(receipt["state"]).toBe("succeeded");
      expect(receipt["effects"]).toContainEqual({
        kind: "retire.approvals",
        status: "skipped",
        observed: "sessions folder outside the harness",
      });
      expect(tree(outside)).toEqual(before);
      expect(pendingIds()).toEqual([id]);
    });
  },
);

describe("a harness directory's id", () => {
  test("a copy whose harness.json names another directory's row has no id", () => {
    const s = setUp();
    expect(writeHarnessIdentity(s.dir, { id: s.row.id }).ok).toBe(true);
    const copy = join(s.root, "copy");
    cpSync(s.dir, copy, { recursive: true });
    expect(harnessIdOf(copy, s.opts)).toBeUndefined();
    expect(harnessIdOf(s.dir, s.opts)).toBe(s.row.id);
  });

  test("an unregistered harness answers its own harness.json id", () => {
    const s = setUp();
    const other = join(s.root, "other");
    mkdirSync(other, { recursive: true });
    const id = "hrn_0123456789abcdef";
    expect(writeHarnessIdentity(other, { id }).ok).toBe(true);
    expect(harnessIdOf(other, s.opts)).toBe(id);
  });

  test("a registered harness reached through a link answers its row's id", () => {
    const s = setUp();
    const link = join(s.root, "link");
    symlinkSync(s.dir, link);
    expect(harnessIdOf(link, s.opts)).toBe(s.row.id);
  });
});

describe("a retire's disable outranks an earlier enable that never finished", () => {
  test("after Home's retire disables the harness, crewhaus daemon start exits 38", async () => {
    const s = setUp();
    // A dead CLI's enable, accepted an hour ago and never finished.
    const enable = mintId("cmd");
    const planted = append(commandsLedgerOf(s.dir), {
      id: enable,
      v: 1,
      kind: "controls.enable",
      target: `home/harness/${s.row.id}`,
      actor: `local:#${"a".repeat(64)}`,
      via: "cli",
      fingerprint: "f".repeat(64),
      state: "accepted",
      acceptedAt: new Date(Date.now() - 3_600_000).toISOString(),
      executor: {
        pid: 999_999,
        startedAt: new Date(Date.now() - 3_600_000).toISOString(),
        host: hostname(),
        head: "cli",
      },
      effects: [],
      retry: { retryable: true, safety: "idempotent" },
    });
    expect(planted.ok).toBe(true);
    // Home's retire: stop and disable, then disable again where it lives, under its receipt.
    const answer = await directControl(s.opts).commands.submit(
      {
        kind: "controls.retire",
        target: `home/harness/${s.row.id}`,
        ledger: "workspace",
        via: "cli",
        body: {},
      },
      async (receipt) => {
        const steps = retireSteps({
          harnessDir: s.dir,
          harnessId: s.row.id,
          hangarRoot: s.hangarRoot,
          receipt,
          stop: false,
          now: () => Date.now(),
          probe: s.ops,
        });
        const disabled = await steps.stopAndDisable();
        const kept = await steps.keepDisabled();
        return {
          settle: {
            state: disabled.ok && kept.ok ? "succeeded" : "failed",
            effects: [...steps.effects()],
          },
          value: undefined,
        };
      },
    );
    expect(answer.ok && answer.receipt.state).toBe("succeeded");
    const started = await runDaemonCommand(["start", "--no-preflight"], s.opts);
    expect(started.exitCode).toBe(38);
    expect(s.ops.children).toEqual([]);
    const read = readOperatorRecord.refresh(s.dir);
    expect(read.state === "present" && read.record.deployment?.disabled).toBe(true);
    const fold = foldStates(commandsLedgerOf(s.dir));
    if (!fold.ok) throw new Error(fold.reason);
    const settled = fold.objects.get(enable);
    expect(settled?.state).toBe("unknown");
    expect(settled?.record["outcome"]).toMatchObject({ code: "interrupted" });
  });
});

describe("a retired harness's GitHub access", () => {
  test("the token Home issued is ended, and a dry run names it and ends nothing", async () => {
    const s = setUp();
    const fake = fakeGitHub();
    try {
      const seeded = await seedHome(fake, {
        at: { hangarRoot: s.hangarRoot, harnessDir: s.dir, harness: s.row.id },
      });
      await refreshLeases({ ...seeded, harnesses: [{ id: s.row.id, dir: s.dir }] });
      // Home's own record names the token, by the id it lists here, whatever is left in the
      // harness's folder and whichever id its own file names.
      rmSync(join(s.dir, leasePathOf("app")));
      expect(writeHarnessIdentity(s.dir, { id: OTHER }).ok).toBe(true);
      const dry = await s.retire({ dryRun: true, github: seeded.ports });
      expect(dry.lines.filter((line) => line.includes("github-lease"))).toEqual([
        expect.stringContaining("app"),
      ]);
      expect(fake.revokedTokens()).toEqual([]);
      expect((await s.retire({ github: seeded.ports })).exitCode).toBe(0);
      expect(fake.revokedTokens()).toEqual([fake.issuedTokens()[0]?.token as string]);
    } finally {
      await fake.stop();
    }
  }, 20_000); // A whole Home and its app are made, and a loopback GitHub is asked.

  /** A listed harness with an app's repository bound and a token out, and `crewhaus repo`. */
  async function bound(
    body: (b: {
      readonly s: ReturnType<typeof setUp>;
      readonly fake: ReturnType<typeof fakeGitHub>;
      readonly github: Awaited<ReturnType<typeof seedHome>>["ports"];
      /** Run a command a message printed, as it is printed. */
      readonly printed: (
        command: string,
      ) => Promise<{ readonly lines: readonly string[]; readonly exitCode: number }>;
    }) => Promise<void>,
  ): Promise<void> {
    const s = setUp();
    const fake = fakeGitHub();
    try {
      const seeded = await seedHome(fake, {
        at: { hangarRoot: s.hangarRoot, harnessDir: s.dir, harness: s.row.id },
      });
      expect(writeHarnessIdentity(s.dir, { id: s.row.id }).ok).toBe(true);
      await refreshLeases({ ...seeded, harnesses: [{ id: s.row.id, dir: s.dir }] });
      await body({
        s,
        fake,
        github: seeded.ports,
        printed: (command) => {
          // PowerShell sets the variable by itself first; the command that follows is the same.
          const words = command
            .replace(/^\$env:(\w+)='(.*?)'; /, "$1=$2 ")
            .split(" ")
            .map((word) => word.replace(/^(['"])(.*)\1$/, "$2"));
          const env: Record<string, string> = { ...s.opts.env };
          while (words[0]?.includes("=")) {
            const [name, value] = (words.shift() as string).split("=");
            env[name as string] = value as string;
          }
          const [crewhaus, family, ...rest] = words;
          expect(crewhaus).toBe("crewhaus");
          if (family === "harness") return runHarnessCommand(rest, { env });
          expect(family).toBe("repo");
          return runRepoCommand(rest, { env, cwd: s.root, github: seeded.ports });
        },
      });
    } finally {
      await fake.stop();
      removeHomes();
    }
  }
  const OTHER = "hrn_00000000000000e3";
  const receiptsOf = (s: ReturnType<typeof setUp>) =>
    workspaceReceipts(s.hangarRoot).filter((r) => r["kind"] === "controls.retire");

  for (const [what, spoil] of [
    ["kept", () => {}],
    ["changed", (dir: string) => writeHarnessIdentity(dir, { id: OTHER })],
    ["deleted", (dir: string) => rmSync(join(dir, HARNESS_IDENTITY_REL))],
  ] as const) {
    for (const left of ["nothing", "an empty folder"]) {
      test(
        `in a moved folder, its own id ${what} and ${left} in its place, retire refuses until the access is ended`,
        () =>
          bound(async ({ s, fake, github, printed }) => {
            const moved = join(s.root, "moved");
            renameSync(s.dir, moved);
            if (left !== "nothing") mkdirSync(s.dir);
            spoil(moved);
            const ends = `crewhaus repo unbind app --harness ${s.row.id}`;
            for (const dryRun of [true, false]) {
              const out = await s.retire({ harnessDir: moved, cwd: moved, github, dryRun });
              expect(out.exitCode).toBe(EXIT_FOR_ERROR.precondition_failed);
              expect(out.lines[0]).toContain("Home does not list this folder");
              expect(out.lines[0]).toContain(ends);
              expect(out.lines.at(-1)).toBe(
                `  try: crewhaus harness relocate ${s.row.id} ${shellWord(moved)}`,
              );
            }
            expect(receiptsOf(s)).toEqual([]);
            expect(existsSync(join(moved, ".crewhaus"))).toBe(true);
            expect(fake.revokedTokens()).toEqual([]);

            // A record that cannot be read is not "none".
            const record = join(s.hangarRoot, "connections", "installation-bindings.json");
            const text = readFileSync(record, "utf8");
            writeFileSync(record, "{");
            const unread = await s.retire({ harnessDir: moved, cwd: moved, github });
            expect(unread.exitCode).toBe(EXIT_FOR_ERROR.unavailable);
            expect(unread.lines[0]).toContain("Repair it first.");
            writeFileSync(record, text);

            expect((await printed(ends)).exitCode).toBe(0);
            expect(fake.revokedTokens()).toEqual([fake.issuedTokens()[0]?.token as string]);
            // What the folder still holds is not taken for ended either, until it is taken out.
            const holds = await s.retire({ harnessDir: moved, cwd: moved, github });
            expect(holds.exitCode).toBe(1);
            const own = `crewhaus repo unbind app --harness ${shellWord(moved)}`;
            expect(holds.lines.join("\n")).toContain(own);
            expect((await printed(own)).lines[0]).toStartWith("Took app out of this folder only");
            expect((await s.retire({ harnessDir: moved, cwd: moved, github })).exitCode).toBe(0);
          }),
        20_000,
      ); // A whole Home and its app are made, and a loopback GitHub is asked.
    }
  }

  /** The folder moved and listed as a harness of its own, with `place` where it was. */
  function movedAndListed(
    s: ReturnType<typeof setUp>,
    spoil: (dir: string) => unknown,
    place: "nothing" | "a link" | "an empty folder",
  ): string {
    const moved = join(s.root, "moved");
    renameSync(s.dir, moved);
    // Listed first as another harness, so the list has a row for each.
    writeHarnessIdentity(moved, { id: OTHER });
    const registry = openHangarRegistry({ root: s.registryRoot, env: {} });
    expect(registry.upsert({ dir: moved }).id).toBe(OTHER);
    writeHarnessIdentity(moved, { id: s.row.id });
    spoil(moved);
    if (place === "a link") symlinkSync(moved, s.dir);
    if (place === "an empty folder") mkdirSync(s.dir);
    return moved;
  }

  for (const [what, spoil] of [
    ["kept", () => {}],
    ["changed", (dir: string) => writeHarnessIdentity(dir, { id: OTHER })],
    ["deleted", (dir: string) => rmSync(join(dir, HARNESS_IDENTITY_REL))],
  ] as const) {
    for (const place of ["nothing", "a link", "an empty folder"] as const) {
      test(
        `with ${place} where the folder was, its own id ${what}, a retire and its dry run name what still stands`,
        () =>
          bound(async ({ s, fake, github, printed }) => {
            const moved = movedAndListed(s, spoil, place);
            const at = { harnessDir: moved, cwd: moved, github };
            const ends = `crewhaus repo unbind app --harness ${s.row.id}`;
            const none = "Home had no GitHub access on record for this harness";
            const stands = /for (hrn_[0-9a-f]+), which it lists at a folder .*\. To end it: (.+)$/;
            const dry = await s.retire({ ...at, dryRun: true });
            const out = await s.retire(at);
            expect(out.exitCode).toBe(0);
            for (const lines of [dry.lines, out.lines]) {
              expect(lines.join("\n")).toContain(none);
              const named = lines.flatMap((l) => l.match(stands)?.slice(1) ?? []);
              expect(named).toEqual([s.row.id, ends]);
            }
            expect(receiptsOf(s)[0]?.["effects"]).toContainEqual({
              kind: "retire.github-access",
              status: "skipped",
              note: "1 record of GitHub access that may be this harness's still stands.",
            });
            // Neither the receipt nor the archived log keeps what the answer named.
            const kept = JSON.stringify(receiptsOf(s)[0]?.["effects"]);
            expect(kept).not.toContain(s.row.id);
            expect(kept).not.toContain("crewhaus repo");
            const logs = new Bun.Glob("**/retirement.json").scanSync({ cwd: s.root, dot: true });
            expect([...logs].map((log) => readFileSync(join(s.root, log), "utf8"))).toEqual([
              expect.not.stringContaining("crewhaus repo"),
            ]);
            expect(fake.revokedTokens()).toEqual([]);
            expect((await printed(ends)).exitCode).toBe(0);
            expect(fake.revokedTokens()).toEqual([fake.issuedTokens()[0]?.token as string]);
          }),
        20_000,
      ); // A whole Home and its app are made, and a loopback GitHub is asked.
    }
  }

  test(
    "with two harnesses under one name and one folder moved, no suggestion ends the healthy one's access",
    () =>
      bound(async ({ s, fake, github, printed }) => {
        const healthy = join(s.root, "healthy");
        cpSync(s.dir, healthy, { recursive: true });
        const registry = openHangarRegistry({ root: s.registryRoot, env: {} });
        const id = registry.upsert({ dir: healthy }).id;
        expect(id).not.toBe(s.row.id);
        const recorded = readHomeInstallationBindings(s.hangarRoot);
        if (recorded.state !== "present") throw new Error("recorded");
        const binding = recorded.bindings[s.row.id]?.["app"] ?? null;
        await writeHomeInstallationBinding(s.hangarRoot, { harness: id, name: "app", binding });
        const secrets = await createHomeSecrets(s.hangarRoot);
        await refreshLeases({
          hangarRoot: s.hangarRoot,
          secrets,
          ports: github,
          harnesses: [{ id, dir: healthy }],
        });
        const kept = () => {
          const read = readHomeInstallationBindings(s.hangarRoot);
          expect(read.state === "present" && read.bindings[id]).toMatchObject({ app: {} });
          expect(fake.revokedTokens()).not.toContain(fake.issuedTokens()[1]?.token as string);
          expect(readLease(healthy, "app").state).toBe("present");
        };
        expect(fake.issuedTokens()).toHaveLength(2);
        const moved = join(s.root, "moved");
        renameSync(s.dir, moved);
        const unbind = `crewhaus repo unbind app --harness ${moved}`;
        const suggestions = new Set<string>();
        const retire = () => s.retire({ harnessDir: moved, cwd: moved, github });
        for (const run of [() => printed(unbind), retire]) {
          const { lines, exitCode } = await run();
          expect(exitCode).not.toBe(0);
          const text = lines.join("\n");
          expect(text).toContain(`Also on record as app, and left alone: ${id}.`);
          expect(text).not.toContain(`--harness ${id}`);
          suggestions.add(lines.at(-1)?.split("try: ")[1] as string);
        }
        expect([...suggestions]).toEqual([
          `crewhaus harness relocate ${s.row.id} ${shellWord(moved)}`,
        ]);
        // Each command the answer names, run as it is printed, leaves the healthy one alone.
        for (const command of suggestions) expect((await printed(command)).exitCode).toBe(0);
        kept();
        const done = await printed(unbind);
        expect(done.exitCode).toBe(0);
        // Its access was its own to end, so another harness's is not mentioned.
        expect(done.lines.join("\n")).not.toContain(id);
        kept();
        // Nothing is bound here any more, while the healthy one still has the name.
        const nothing = await printed(unbind);
        expect(nothing.exitCode).not.toBe(0);
        expect(nothing.lines.join("\n")).toContain(`left alone: ${id}.`);
        expect(nothing.lines.join("\n")).not.toContain("try: crewhaus repo unbind");
        const out = await retire();
        expect(out.exitCode).toBe(0);
        expect(out.lines.join("\n")).not.toContain(`--harness ${id}`);
        kept();
      }),
    20_000,
  ); // A whole Home and its app are made, and a loopback GitHub is asked.

  test(
    "an unlisted folder that never had GitHub access is told to join the list, and doing so ends nothing",
    () =>
      bound(async ({ s, fake, github, printed }) => {
        const fresh = join(s.root, "fresh");
        mkdirSync(fresh);
        cpSync(join(s.dir, "crewhaus.yaml"), join(fresh, "crewhaus.yaml"));
        const out = await s.retire({ harnessDir: fresh, cwd: fresh, github });
        expect(out.exitCode).toBe(EXIT_FOR_ERROR.precondition_failed);
        const add = `crewhaus harness add ${shellWord(fresh)}`;
        expect(out.lines.at(-1)).toBe(`  try: ${add}`);
        const unbind = await printed(`crewhaus repo unbind app --harness ${fresh}`);
        expect(unbind.lines.at(-1)).toEndWith(`try: ${add}`);
        expect((await printed(add)).exitCode).toBe(0);
        const again = await s.retire({ harnessDir: fresh, cwd: fresh, github });
        expect(again.exitCode).toBe(0);
        // Whatever its own files name, the other harness is mentioned, and with no command.
        expect(again.lines.join("\n")).toContain(`left alone: ${s.row.id}.`);
        expect(again.lines.join("\n")).not.toContain(`--harness ${s.row.id}`);
        expect(fake.revokedTokens()).toEqual([]);
        expect(readHomeInstallationBindings(s.hangarRoot)).toMatchObject({
          bindings: { [s.row.id]: { app: {} } },
        });
        expect(readLease(s.dir, "app").state).toBe("present");
      }),
    20_000,
  ); // A whole Home and its app are made, and a loopback GitHub is asked.

  test(
    "after a disconnect nothing is on record, so an unlisted folder retires and the row can go",
    () =>
      bound(async ({ s, github, printed }) => {
        const moved = join(s.root, "moved");
        cpSync(s.dir, moved, { recursive: true });
        const read = readHomeInstallationBindings(s.hangarRoot);
        if (read.state !== "present") throw new Error("recorded");
        const secrets = await createHomeSecrets(s.hangarRoot);
        const home = { hangarRoot: s.hangarRoot, secrets, ports: github };
        const byId = connectionsById(s.hangarRoot);
        if (typeof byId === "string") throw new Error(byId);
        const app = [...byId.values()].find((c) => c.kind === "github-app")?.id as string;
        const remove = `crewhaus harness remove ${s.row.id}`;
        await expect(printed(remove)).rejects.toThrow("keeps its id");
        const done = await disconnectApp(home, app, [{ id: s.row.id, dir: s.dir }]);
        expect([done.ok, done.reason]).toEqual([true, undefined]);
        // The copy's own file still lists the name, and that is all there is to take out.
        const own = `crewhaus repo unbind app --harness ${moved}`;
        expect((await printed(own)).exitCode).toBe(0);
        rmSync(join(moved, leasePathOf("app")), { force: true });
        expect((await s.retire({ harnessDir: moved, cwd: moved, github })).exitCode).toBe(0);
        expect((await printed(remove)).exitCode).toBe(0);
      }),
    20_000,
  ); // A whole Home and its app are made, and a loopback GitHub is asked.

  test(
    "while the list of harnesses is cut short, a retire, an unbind, a bind and a refresh say so, and leave it",
    () =>
      bound(async ({ s, fake, github, printed }) => {
        const second = join(s.root, "second");
        cpSync(s.dir, second, { recursive: true });
        const list = join(s.registryRoot, "harnesses.json");
        const id = openHangarRegistry({ root: s.registryRoot, env: {} }).upsert({ dir: second }).id;
        const read = readHomeInstallationBindings(s.hangarRoot);
        if (read.state !== "present") throw new Error("recorded");
        const binding = read.bindings[s.row.id]?.["app"] ?? null;
        await writeHomeInstallationBinding(s.hangarRoot, { harness: id, name: "app", binding });
        const byId = connectionsById(s.hangarRoot);
        if (typeof byId === "string") throw new Error(byId);
        const con = [...byId.values()].find((c) => c.kind === "repository")?.id as string;
        const whole = readFileSync(list, "utf8");
        const rows = JSON.parse(whole);
        const lost = rows.harnesses.map((row: { id: string }) =>
          row.id === id ? { ...row, dir: undefined } : row,
        );
        const refresh = (dir: string) =>
          runGithubCommand(["refresh", "--harness", dir], { env: s.opts.env ?? {}, github });
        const words = `Home cannot read its list of harnesses (${list}). Repair it, or move it away to start a new list.`;
        // Cut short, no folder is on it; with one row's folder lost, that one's is not.
        for (const [text, folders] of [
          [whole.slice(0, -20), [s.dir, second]],
          [JSON.stringify({ ...rows, harnesses: lost }), [second]],
        ] as const) {
          writeFileSync(list, text);
          for (const dir of folders) {
            for (const run of [
              () => s.retire({ harnessDir: dir, cwd: dir, github, dryRun: true }),
              () => s.retire({ harnessDir: dir, cwd: dir, github }),
              () => printed(`crewhaus repo unbind app --harness ${dir}`),
              () => printed(`crewhaus repo bind app ${con} --scope read --harness ${dir}`),
              () => refresh(dir),
            ]) {
              const out = await run();
              expect(out.exitCode).toBe(EXIT_FOR_ERROR.unavailable);
              expect(out.lines.join("\n")).toContain(words);
              expect(out.lines.join("\n")).not.toMatch(/hrn_|harness add|relocate|unbind [a-z]/);
            }
          }
          expect(readFileSync(list, "utf8")).toBe(text);
        }
        expect(fake.revokedTokens()).toEqual([]);
        // The listed harness beside the lost row is served; the lost one's access is only named.
        const out = await s.retire({ github, dryRun: true });
        expect(out.exitCode).toBe(0);
        const said = out.lines.filter((line) => line.includes(id));
        expect(said).toEqual([expect.stringContaining("so it may be a harness that is there.")]);
        // By its id, access ends from Home's own record alone.
        writeFileSync(list, whole.slice(0, -20));
        const ended = await printed(`crewhaus repo unbind app --harness ${s.row.id}`);
        expect(ended.exitCode).toBe(0);
        expect(ended.lines[0]).toEndWith(
          "Home cannot read its list of harnesses, so a folder that lists app still does.",
        );
        expect(fake.revokedTokens()).toEqual([fake.issuedTokens()[0]?.token as string]);
      }),
    30_000,
  ); // A whole Home and its app are made, a loopback GitHub is asked, and many commands run.

  test(
    "an unbind says when another Home still gives the harness the name, and the command it prints ends it",
    () =>
      bound(async ({ s, printed }) => {
        const other = join(s.root, "other-home");
        mkdirSync(other);
        const read = readHomeInstallationBindings(s.hangarRoot);
        if (read.state !== "present") throw new Error("recorded");
        await writeHomeInstallationBinding(other, {
          harness: s.row.id,
          name: "app",
          binding: read.bindings[s.row.id]?.["app"] ?? null,
        });
        openHangarRegistry({ root: s.registryRoot, env: {} }).noteHome(other);
        const out = await printed(`crewhaus repo unbind app --harness ${s.dir}`);
        expect(out.exitCode).toBe(0);
        const ends = unbindCommand("app", s.row.id, other);
        const said = out.lines.filter((l) => l.includes("Another Home"));
        expect(said, out.lines.join("\n")).toHaveLength(1);
        expect(said[0]).toEndWith(`To end it: ${ends}`);
        expect((await printed(ends)).exitCode).toBe(0);
        expect(readHomeInstallationBindings(other)).not.toMatchObject({
          bindings: { [s.row.id]: { app: {} } },
        });
      }),
    20_000,
  ); // A whole Home and its app are made, and a loopback GitHub is asked.
});
