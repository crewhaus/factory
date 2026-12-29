/**
 * A person's erasure, across heads. A `people.erasure.run` whose process died after the
 * profile was marked: a head with no people area (as Home is composed) settles it `unknown`,
 * and `crewhaus people erase` then finishes it from the mark. A CLI head's recovery runs it
 * itself, decided by the people permission domain: while the profile names the receipt's
 * actor it runs and finishes the erasure; once it names someone else, it settles forbidden and
 * the vault is left as it was. The dry run prints the digest a confirmed run is bound to.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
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
import {
  type DomainChecker,
  ensureAccessSetUp,
  localActorOf,
  openAccess,
} from "@crewhaus/access-control";
import { mintId } from "@crewhaus/control-contract";
import { append, appendTouchedRow, controlPaths, foldStates } from "@crewhaus/control-records";
import { AREA_RUNTIMES, wireControl, workspaceCommandsLedger } from "@crewhaus/control-service";
import { createPeopleAdmin } from "@crewhaus/people-service";
import { type Vault, openVault } from "@crewhaus/people/vault";
import { createPendingApprovalStore, openApprovalsIn } from "@crewhaus/session-store";
import { cliAuthorizeActor } from "./control-authority";
import { runPeopleCommand } from "./people-cmd";
import { peopleDomains } from "./people-domains";
import {
  erasurePortsFor,
  grantRevocationFor,
  harnessSessionRoot,
  peopleRuntime,
} from "./people-runtime";

const roots: string[] = [];
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const ME = { username: "sam", hostname: "laptop" };
const KEY = "ab".repeat(32);

/** A Home with an owner, a member, a vault, and one profile marked as being erased. */
async function scene(actorIs: "owner" | "member") {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "crewhaus-people-erase-")));
  roots.push(base);
  const hangarRoot = join(base, "hangar");
  const env = {
    HOME: join(base, "home"),
    CREWHAUS_HANGAR_ROOT: hangarRoot,
    CREWHAUS_REGISTRY_ROOT: join(base, "registry"),
    CREWHAUS_PEOPLE_SPACE_KEY: KEY,
  };
  const now = () => Date.parse("2026-11-12T09:00:00.000Z");
  const setUp = await ensureAccessSetUp(hangarRoot, { localActor: localActorOf(ME), now });
  if (!setUp.ok) throw new Error(setUp.reason);
  const owner = setUp.result.owner;
  const granted = await openAccess(hangarRoot).grant(
    { principal: owner },
    { member: "Riley", create: true, role: "operator", scope: "home" },
  );
  if (!granted.ok) throw new Error(granted.reason);
  const member = granted.result.principal;
  const vault = openVault({ root: join(hangarRoot, "people"), env }) as Vault;
  const control = wireControl(
    {
      hangarRoot,
      identity: ME,
      now,
      probe: { isAlive: () => false, startTimeMs: () => undefined },
      supervisorFor: () => undefined,
      drainRequest: () => async () => undefined,
    },
    { mode: "direct" },
  );
  const admin = createPeopleAdmin({
    vault,
    receipts: (request, effect) => control.commands.submit(request, effect),
    actor: owner,
    now,
  });
  const set = await admin.setup({ custody: "environment" });
  if (!set.ok) throw new Error(set.message);
  const made = await admin.createPerson({ kind: "personal", label: "Sam" });
  if (!made.ok) throw new Error(made.message);
  const psn = made.value.person;
  const actor = actorIs === "owner" ? owner : member;
  // The profile names the receipt's actor as its owner.
  const space = readdirSync(join(hangarRoot, "people", "spaces"))[0] as string;
  const index = join(hangarRoot, "people", "spaces", space, "index.json");
  const ownedBy = (principal: string): void => {
    const doc = JSON.parse(readFileSync(index, "utf8")) as { rows: { owner: string }[] };
    for (const row of doc.rows) row.owner = principal;
    writeFileSync(index, `${JSON.stringify(doc)}\n`);
  };
  ownedBy(actor);
  // A receipt whose process died after the mark.
  const cmd = mintId("cmd");
  const ledger = workspaceCommandsLedger(hangarRoot);
  append(ledger, {
    v: 1,
    id: cmd,
    kind: "people.erasure.run",
    target: `home/person/${psn}`,
    actor,
    via: "cli",
    fingerprint: "f".repeat(64),
    state: "accepted",
    acceptedAt: "2026-11-12T08:59:00.000Z",
    executor: {
      pid: 4_000_000,
      startedAt: "1970-01-01T00:00:01.000Z",
      host: hostname(),
      head: "cli",
    },
    effects: [],
    retry: { retryable: false, safety: "not-idempotent" },
  });
  await vault.write(async (w) =>
    w.markErasing(psn, {
      per: mintId("per"),
      by: actor,
      at: "2026-11-12T08:59:00.000Z",
      kekTarget: 2,
      inventoryDigest: "0".repeat(64),
      removed: { notes: 0, revisions: 0, rejected: 0, exports: 0 },
      residue: [],
      planDigest: "1".repeat(64),
      cmd,
      reach: [],
      stores: {},
    }),
  );
  const receiptState = (): unknown => {
    const fold = foldStates(ledger);
    if (!fold.ok) throw new Error(fold.reason);
    return fold.objects.get(cmd)?.state;
  };
  const outcomeOf = (): unknown => {
    const fold = foldStates(ledger);
    if (!fold.ok) throw new Error(fold.reason);
    return (fold.objects.get(cmd)?.record["outcome"] as { code?: string } | undefined)?.code;
  };
  /** A CLI head: the people area, and the domain checkers Home registers, counted. */
  const cliHead = (decided: { count: number }) => {
    const people = peopleDomains(hangarRoot)["people"] as DomainChecker;
    const counting: DomainChecker = (request) => {
      decided.count += 1;
      return people(request);
    };
    return wireControl(
      {
        hangarRoot,
        identity: ME,
        now,
        probe: { isAlive: () => false, startTimeMs: () => undefined },
        supervisorFor: () => undefined,
        drainRequest: () => async () => undefined,
        authorizeActor: cliAuthorizeActor({ hangarRoot, env, now, domains: { people: counting } }),
      },
      {
        mode: "direct",
        areas: [
          ...AREA_RUNTIMES,
          peopleRuntime({
            vault: () => vault,
            ports: () =>
              erasurePortsFor({
                env,
                hangarRoot,
                now,
                openRegistry: () => ({ list: () => [] }) as never,
              }),
            now,
          }),
        ],
      },
    );
  };
  return {
    env,
    hangarRoot,
    vault,
    psn,
    cmd,
    owner,
    member,
    ownedBy,
    receiptState,
    outcomeOf,
    cliHead,
    now,
  };
}

describe("an erasure whose process died after the mark", () => {
  test("a head with no people area settles it unknown; crewhaus people erase finishes it from the mark", async () => {
    const s = await scene("owner");
    const home = wireControl(
      {
        hangarRoot: s.hangarRoot,
        identity: ME,
        now: s.now,
        probe: { isAlive: () => false, startTimeMs: () => undefined },
        supervisorFor: () => undefined,
        drainRequest: () => async () => undefined,
      },
      { mode: "direct", areas: AREA_RUNTIMES },
    );
    await home.commands.recover("all");
    expect(s.receiptState()).toBe("unknown");
    expect(s.vault.row(s.psn)?.state).toBe("erasing");
    const out = await runPeopleCommand(["erase", s.psn], {
      env: s.env,
      now: s.now,
      identity: ME,
      isTTY: false,
      stdin: async () => undefined,
      prompt: () => undefined,
      openRegistry: () => ({ list: () => [] }) as never,
      redactor: async (text) => ({ text, secretRemains: false }),
    });
    expect(out.exitCode).toBe(0);
    expect(out.lines[0]).toBe(
      "Erased. A record that an erasure happened is kept; it contains nothing from the profile.",
    );
    expect(s.vault.row(s.psn)).toBeUndefined();
    expect(s.vault.readErasures().map((row) => row.cmd)).toEqual([s.cmd]);
  }, 20_000);

  test("crewhaus people erase run again, with no recovery before it, finishes it and says Erased", async () => {
    const s = await scene("owner");
    const out = await runPeopleCommand(["erase", s.psn], {
      env: s.env,
      now: s.now,
      identity: ME,
      isTTY: false,
      stdin: async () => undefined,
      prompt: () => undefined,
      openRegistry: () => ({ list: () => [] }) as never,
      redactor: async (text) => ({ text, secretRemains: false }),
    });
    expect(out).toEqual({
      lines: [
        "Erased. A record that an erasure happened is kept; it contains nothing from the profile.",
      ],
      exitCode: 0,
    });
    expect(s.receiptState()).toBe("succeeded");
    expect(s.vault.row(s.psn)).toBeUndefined();
    expect(s.vault.readErasures().map((row) => row.cmd)).toEqual([s.cmd]);
  }, 20_000);

  test("a resumed receipt whose process died after the erasure finished settles succeeded", async () => {
    const s = await scene("owner");
    await s.cliHead({ count: 0 }).commands.recover("all");
    expect(s.receiptState()).toBe("succeeded");
    // A second receipt for the same profile, accepted, whose process died after it finished
    // the first one's mark: erasures.jsonl names the first receipt.
    const again = mintId("cmd");
    const ledger = workspaceCommandsLedger(s.hangarRoot);
    append(ledger, {
      v: 1,
      id: again,
      kind: "people.erasure.run",
      target: `home/person/${s.psn}`,
      actor: s.owner,
      via: "cli",
      fingerprint: "e".repeat(64),
      state: "accepted",
      acceptedAt: "2026-11-12T08:59:30.000Z",
      executor: {
        pid: 4_000_001,
        startedAt: "1970-01-01T00:00:01.000Z",
        host: hostname(),
        head: "cli",
      },
      effects: [],
      retry: { retryable: false, safety: "not-idempotent" },
    });
    await s.cliHead({ count: 0 }).commands.recover("all");
    const fold = foldStates(ledger);
    if (!fold.ok) throw new Error(fold.reason);
    expect(fold.objects.get(again)?.state).toBe("succeeded");
    expect(JSON.stringify(fold.objects.get(again)?.record)).not.toContain("never started");
  }, 20_000);

  test("a CLI recovery runs a member's erasure while the profile names them, decided by the people domain", async () => {
    const s = await scene("member");
    const decided = { count: 0 };
    await s.cliHead(decided).commands.recover("all");
    expect(decided.count).toBeGreaterThan(0);
    expect(s.receiptState()).toBe("succeeded");
    expect(s.vault.row(s.psn)).toBeUndefined();
    expect(s.vault.readErasures().map((row) => row.cmd)).toEqual([s.cmd]);
  }, 20_000);

  test("once the profile names someone else, it settles forbidden and the vault is left as it was", async () => {
    const s = await scene("member");
    s.ownedBy(s.owner);
    const vaultBefore = readdirSync(join(s.hangarRoot, "people"), { recursive: true }).sort();
    const decided = { count: 0 };
    await s.cliHead(decided).commands.recover("all");
    expect(decided.count).toBeGreaterThan(0);
    expect(s.receiptState()).toBe("rejected");
    expect(s.outcomeOf()).toBe("forbidden");
    expect(s.vault.row(s.psn)?.state).toBe("erasing");
    expect(readdirSync(join(s.hangarRoot, "people"), { recursive: true }).sort()).toEqual(
      vaultBefore,
    );
  }, 20_000);
});

describe("the dry run", () => {
  test("prints the digest a confirmed run is bound to, and a wrong one is refused", async () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "crewhaus-people-erase-dry-")));
    roots.push(base);
    const env = {
      HOME: join(base, "home"),
      CREWHAUS_HANGAR_ROOT: join(base, "hangar"),
      CREWHAUS_REGISTRY_ROOT: join(base, "registry"),
      CREWHAUS_PEOPLE_SPACE_KEY: KEY,
    };
    const run = (argv: readonly string[], input: readonly string[] = []) => {
      const lines = [...input];
      return runPeopleCommand(argv, {
        env,
        now: () => Date.parse("2026-11-12T09:00:00.000Z"),
        identity: ME,
        isTTY: false,
        stdin: async () => lines.shift(),
        prompt: () => undefined,
        openRegistry: () => ({ list: () => [] }) as never,
        redactor: async (text) => ({ text, secretRemains: false }),
      });
    };
    expect((await run(["init", "--custody", "environment"])).exitCode).toBe(0);
    const added = await run(["add", "--kind", "personal"], ["Sam"]);
    const psn = /psn_[0-9a-z]{26}/.exec(added.lines[0] ?? "")?.[0] as string;
    const dry = await run(["erase", psn, "--dry-run"]);
    const line = dry.lines.at(-1) ?? "";
    const prefix = /--expect ([0-9a-f]{12})$/.exec(line)?.[1];
    expect(line).toStartWith(`To erase it: crewhaus people erase ${psn} --expect `);
    expect(prefix).toMatch(/^[0-9a-f]{12}$/);
    expect((await run(["erase", psn, "--expect", "0000000000ff"], ["Sam"])).lines[0]).toContain(
      "changed since the dry run",
    );
    const done = await run(["erase", psn, "--expect", prefix as string], ["Sam"]);
    expect(done.exitCode).toBe(0);
  }, 20_000);
});

describe("what a CLI head's erasure acts through", () => {
  test("with no redactor given, it finds what a push wrote through the production one", async () => {
    const ports = erasurePortsFor({
      env: {},
      hangarRoot: "/nowhere",
      now: () => 0,
      openRegistry: () => ({ list: () => [] }) as never,
    });
    expect(ports.redact).toBeDefined();
    const given = async (text: string) => ({ text, secretRemains: false });
    expect(
      erasurePortsFor({
        env: {},
        hangarRoot: "/nowhere",
        now: () => 0,
        redact: given,
        openRegistry: () => ({ list: () => [] }) as never,
      }).redact,
    ).toBe(given);
  });

  test("a registry that cannot be read is said so, never read as none", () => {
    const ports = erasurePortsFor({
      env: {},
      hangarRoot: "/nowhere",
      now: () => 0,
      openRegistry: () => {
        throw new Error("EACCES");
      },
    });
    expect(() => ports.harnesses()).toThrow("the harness registry could not be read");
  });

  test("a revoked grant withdraws what its conversations ask, and says when they are kept elsewhere", async () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "crewhaus-people-revoke-")));
    roots.push(base);
    const dir = join(base, "alpha");
    const sessions = join(dir, ".crewhaus", "sessions");
    mkdirSync(sessions, { recursive: true });
    const [hrn, pgr] = ["hrn_00000000000000e7", mintId("pgr")];
    const session = "sess_00000000000000e7";
    const at = new Date().toISOString();
    expect(
      await appendTouchedRow(
        dir,
        {
          at,
          session,
          grant: pgr,
          rev: 1,
          slot: "asker",
          purpose: "communication",
          domains: [],
        },
        { sessionRoot: join(dir, ".crewhaus", "sessions") },
      ),
    ).toBe(true);
    writeFileSync(join(sessions, `${session}.jsonl`), "");
    const store = createPendingApprovalStore({ rootDir: sessions });
    const ids = ["appr_00000000000000e1", "appr_00000000000000e2"];
    for (const id of ids) {
      await store.persist({
        id,
        toolName: "Bash",
        inputHash: "h",
        runId: "run_x",
        sessionId: session,
        surface: "single-turn",
        createdAt: new Date().toISOString(),
      });
    }
    const entry = { id: hrn, kind: "local", dir, specName: "alpha" };
    const revoke = grantRevocationFor({
      env: {},
      hangarRoot: "/nowhere",
      now: () => Date.now(),
      openRegistry: () => ({ list: () => [entry] }) as never,
    });
    expect(await revoke(hrn, pgr)).toEqual({ withdrawn: 2 });
    expect(await revoke(hrn, pgr)).toEqual({ withdrawn: 0 });
    writeFileSync(join(dir, ".env"), `CREWHAUS_SESSION_DIR=${join(base, "elsewhere")}\n`);
    expect(await revoke(hrn, pgr)).toEqual({ withdrawn: 0, unchecked: "sessions-elsewhere" });
    rmSync(join(dir, ".env"));

    // A part of what names the conversations can't be read: what is found is withdrawn first.
    const touched = join(dir, controlPaths(dir).peopleTouchedFile);
    const rows = readFileSync(touched, "utf8");
    writeFileSync(touched, `${rows}{"v":\n`);
    const third = "appr_00000000000000e3";
    await store.persist({
      id: third,
      toolName: "Bash",
      inputHash: "h",
      runId: "run_x",
      sessionId: session,
      surface: "single-turn",
      createdAt: new Date().toISOString(),
    });
    expect(await revoke(hrn, pgr)).toEqual({ withdrawn: 1, unchecked: "records-unread" });
    writeFileSync(touched, rows);
    expect(await revoke(hrn, pgr)).toEqual({ withdrawn: 0 });
    expect(openApprovalsIn(sessions, [session], Date.now())).toEqual([]);

    // A folder that is not there (unmounted, moved) is not a harness with nothing to withdraw.
    renameSync(dir, `${dir}-moved`);
    expect(await revoke(hrn, pgr)).toEqual({ withdrawn: 0, unchecked: "harness-unknown" });
    renameSync(`${dir}-moved`, dir);
    expect(await revoke(hrn, pgr)).toEqual({ withdrawn: 0 });
    // Nor is one that is not registered here: its folder, and what waits there, may still be.
    expect(await revoke("hrn_00000000000000e8", pgr)).toEqual({
      withdrawn: 0,
      unchecked: "harness-unknown",
    });
  });

  test("the session root is the harness's own, from its environment files, and only inside its folder", () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "crewhaus-people-root-")));
    roots.push(base);
    const dir = join(base, "alpha");
    mkdirSync(join(dir, ".crewhaus", "sessions"), { recursive: true });
    expect(harnessSessionRoot(dir, {})).toBe(join(dir, ".crewhaus", "sessions"));
    writeFileSync(join(dir, ".env"), "CREWHAUS_SESSION_DIR=data/sessions\n");
    expect(harnessSessionRoot(dir, {})).toBe(join(dir, "data", "sessions"));
    // This process's own variable wins over the files, as it does for a start from here.
    expect(harnessSessionRoot(dir, { CREWHAUS_SESSION_DIR: join(dir, "own") })).toBe(
      join(dir, "own"),
    );
    expect(
      harnessSessionRoot(dir, { CREWHAUS_SESSION_DIR: join(base, "elsewhere") }),
    ).toBeUndefined();
    const ports = erasurePortsFor({
      env: { CREWHAUS_SESSION_DIR: join(base, "elsewhere") },
      hangarRoot: "/nowhere",
      now: () => 0,
      openRegistry: () => ({ list: () => [] }) as never,
    });
    expect(ports.sessionRootOf?.(dir)).toBeUndefined();
    // One that points out of the folder is never read, and neither is the default then.
    writeFileSync(join(dir, ".env"), `CREWHAUS_SESSION_DIR=${join(base, "elsewhere")}\n`);
    expect(harnessSessionRoot(dir, {})).toBeUndefined();
    // A default root that is a link out of the folder is never read either.
    rmSync(join(dir, ".env"));
    rmSync(join(dir, ".crewhaus", "sessions"), { recursive: true });
    mkdirSync(join(base, "victim"), { recursive: true });
    symlinkSync(join(base, "victim"), join(dir, ".crewhaus", "sessions"));
    expect(harnessSessionRoot(dir, {})).toBeUndefined();
  });
});
