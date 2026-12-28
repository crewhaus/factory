/**
 * Home's recovery sweeps: an interrupted run that asked for one automatic retry is retried
 * once, as the one who queued it: a member, and only while they may still submit runs, or
 * this computer's own user. Anyone else's starts nothing. A queued run past its queue limit is
 * cancelled, and so is one whose asker may no longer start it, whatever Home saw of the change
 * that took it away. Home's tick is driven by the test, on its clock.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import {
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  rmdirSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { localActorOf, openAccess } from "@crewhaus/access-control";
import { mintRunId } from "@crewhaus/control-contract";
import {
  append,
  controlPaths,
  ensureDigestKey,
  readClaim,
  readPage,
  runsLedger,
  storedLocalActor,
} from "@crewhaus/control-records";
import {
  SWEPT_FILE,
  commandsLedgerOf,
  currentLocalIdentity,
  readStoredActor,
} from "@crewhaus/control-service";
import { openHangarRegistry } from "@crewhaus/harness-registry";
import { acceptInvite } from "../__test__/browser";
import { type V1Home, v1Home } from "../__test__/v1-home";
import { makeFixtureHarness } from "../fixture";
import type { HomePorts } from "../sweeps";
import { bootTestServer } from "../testkit";
import { QUEUE_EXPIRY_SWEEP } from "./recovery";

let home: V1Home;
let clock = Date.now();

beforeAll(async () => {
  home = await v1Home({ now: () => clock });
}, 60_000);

afterAll(async () => {
  await home?.t.stop();
});

const rowsOf = (dir: string) =>
  readPage(runsLedger(dir), { limit: 1000 })
    .items.map((item) => ({ ...item.record }))
    .reverse();

/** Give the harness a compiled bundle, so a run of it can start. */
function bundled(dir: string): void {
  mkdirSync(join(dir, "dist"), { recursive: true });
  writeFileSync(join(dir, "dist", "daemon.ts"), "// bundle\n");
  writeFileSync(
    join(dir, "dist", "package.json"),
    JSON.stringify({
      name: "crewhaus-compiled-bundle",
      crewhaus: { specHash: "x", compiledWith: "0.9.0" },
    }),
  );
}

async function managed(name: string) {
  const h = await home.harness(name, { target: "managed" });
  bundled(h.dir);
  return h;
}

/** A run queued by `by` that asked to be retried once, interrupted while it ran. */
function interrupted(dir: string, by: string, more: Record<string, unknown> = {}): string {
  const id = mintRunId();
  const at = new Date(clock - 120_000).toISOString();
  for (const row of [
    { state: "queued", tenant: "home", by, onInterrupt: "retry-once", ...more },
    { state: "running", tenant: "home" },
    { state: "interrupted", tenant: "home" },
  ]) {
    append(runsLedger(dir), { id, at, trigger: { kind: "api" }, ...row });
  }
  const inputs = join(dir, controlPaths(dir).inputsDir);
  mkdirSync(inputs, { recursive: true });
  writeFileSync(
    join(inputs, `${id}.json`),
    `${JSON.stringify({ v: 1, run: id, input: "Brief." })}\n`,
  );
  return id;
}

const tick = async () => {
  await home.t.server.scheduler.tick();
  await home.t.server.scheduler.idle();
};

describe("an interrupted run that asked to be retried once", () => {
  test("is retried once, as a retry, and the retry asks for nothing more", async () => {
    const h = await managed("retry-once");
    const olly = await home.member("Olly", "operator");
    const old = interrupted(h.dir, olly.principal);
    await tick();
    clock += 61_000;
    await tick();
    const attempts = rowsOf(h.dir).filter((row) => row["attemptOf"] === old);
    expect(attempts).toHaveLength(1);
    expect(attempts[0]).toMatchObject({ state: "queued", by: olly.principal });
    expect((attempts[0]?.["trigger"] as { kind: string }).kind).toBe("retry");
    expect("onInterrupt" in (attempts[0] ?? {})).toBe(false);
    const claim = readClaim(runsLedger(h.dir), `retry/${old}`);
    expect(claim.ok && claim.content.record["by"]).toBe(olly.principal);
  });

  test("starts nothing once the person who queued it may no longer submit runs", async () => {
    const h = await managed("retry-once-revoked");
    const vic = await home.member("Vic", "operator");
    const old = interrupted(h.dir, vic.principal);
    const revoked = await openAccess(home.t.hangarRoot).revoke(
      { principal: home.owner },
      vic.grant,
    );
    expect(revoked.ok).toBe(true);
    clock += 61_000;
    await tick();
    expect(rowsOf(h.dir).some((row) => row["attemptOf"] === old)).toBe(false);
    const claim = readClaim(runsLedger(h.dir), `retry/${old}`);
    expect(claim.ok && claim.content.record["skipped"]).toBe("permission");
  });
});

describe("whom Home's automatic retry runs for", () => {
  const skippedOf = (dir: string, run: string) => {
    const claim = readClaim(runsLedger(dir), `retry/${run}`);
    return claim.ok ? claim.content.record : undefined;
  };
  const inputsOf = (dir: string) => readdirSync(join(dir, controlPaths(dir).inputsDir)).sort();
  const ownDigest = async (dir: string): Promise<string> => {
    const key = await ensureDigestKey(dir);
    if (key.state !== "present") throw new Error(key.state);
    return storedLocalActor(key.hmac, localActorOf(currentLocalIdentity()));
  };

  test("a run no member and no user of this computer queued starts nothing, and its one retry is claimed as skipped", async () => {
    const h = await managed("retry-once-actor");
    // This computer's user is linked to the owner here, so their digest names nobody.
    const own = await ownDigest(h.dir);
    for (const by of ["sys:reconcile", "sys:x", `local:#${"0".repeat(64)}`, own]) {
      const old = interrupted(h.dir, by);
      const rows = rowsOf(h.dir).length;
      const inputs = inputsOf(h.dir);
      clock += 61_000;
      await tick();
      const record = skippedOf(h.dir, old);
      expect([by, record?.["skipped"]]).toEqual([by, "actor"]);
      // The claim holds the reason and names no one.
      expect("by" in (record ?? {})).toBe(false);
      expect(rowsOf(h.dir)).toHaveLength(rows);
      expect(inputsOf(h.dir)).toEqual(inputs);
      clock += 61_000;
      await tick();
      expect(skippedOf(h.dir, old)).toEqual(record);
      expect(rowsOf(h.dir)).toHaveLength(rows);
    }
  }, 20_000); // eight recovery ticks

  test("while the access records can't be read nothing is claimed or started, and once they can it is decided", async () => {
    const h = await managed("retry-once-damaged");
    const old = interrupted(h.dir, await ownDigest(h.dir));
    const rows = rowsOf(h.dir).length;
    for (const file of ["links.jsonl", "revision.json"]) {
      const path = join(home.t.hangarRoot, "access", file);
      const text = readFileSync(path, "utf8");
      writeFileSync(path, "not a record\n");
      try {
        clock += 61_000;
        await tick();
      } finally {
        writeFileSync(path, text);
      }
      expect([file, skippedOf(h.dir, old)]).toEqual([file, undefined]);
      expect(rowsOf(h.dir)).toHaveLength(rows);
    }
    clock += 61_000;
    await tick();
    expect(skippedOf(h.dir, old)?.["skipped"]).toBe("actor");
    expect(rowsOf(h.dir)).toHaveLength(rows);
  }, 20_000); // three recovery ticks

  test("while the harness's approver list can't be read nothing is claimed or started, and once it can it is decided", async () => {
    const h = await managed("retry-once-no-list");
    const old = interrupted(h.dir, await ownDigest(h.dir));
    const rows = rowsOf(h.dir).length;
    // A directory at its name: Home can neither read it nor write the list anew.
    const file = join(h.dir, controlPaths(h.dir).approversFile);
    rmSync(file, { force: true });
    mkdirSync(join(file, "kept"), { recursive: true });
    // The list is read again a second after it was last read.
    const real = Date.now;
    let ahead = 0;
    const later = spyOn(Date, "now").mockImplementation(() => real() + ahead);
    const pass = async () => {
      ahead += 5_000;
      clock += 61_000;
      await tick();
    };
    try {
      await pass();
      expect(skippedOf(h.dir, old)).toBeUndefined();
      expect(rowsOf(h.dir)).toHaveLength(rows);
      rmSync(file, { recursive: true });
      await pass();
    } finally {
      later.mockRestore();
    }
    expect(skippedOf(h.dir, old)?.["skipped"]).toBe("actor");
    expect(rowsOf(h.dir)).toHaveLength(rows);
  }, 20_000); // two recovery ticks

  test("a retry Home skipped is still there for a person to ask for, once", async () => {
    const h = await managed("retry-after-skip");
    const vic = await home.member("Vera", "operator");
    const runs = [
      interrupted(h.dir, await ownDigest(h.dir)),
      interrupted(h.dir, vic.principal),
    ] as const;
    const revoked = await openAccess(home.t.hangarRoot).revoke(
      { principal: home.owner },
      vic.grant,
    );
    expect(revoked.ok).toBe(true);
    clock += 61_000;
    await tick();
    expect(runs.map((run) => skippedOf(h.dir, run)?.["skipped"])).toEqual(["actor", "permission"]);
    for (const run of runs) {
      const ask = () =>
        home.call("POST", `/api/v1/runs/${run}/retry?harness=${h.id}`, { body: {} });
      const answers = await Promise.all([ask(), ask()]);
      expect(answers.map((answer) => answer.status).sort()).toEqual([202, 409]);
      expect((await ask()).status).toBe(409);
      const attempts = rowsOf(h.dir).filter(
        (row) => row["attemptOf"] === run && row["state"] === "queued",
      );
      expect(attempts.map((row) => row["by"])).toEqual([home.owner]);
    }
    // Home never adds one of its own.
    const rows = rowsOf(h.dir).length;
    clock += 61_000;
    await tick();
    expect(rowsOf(h.dir)).toHaveLength(rows);
  }, 20_000); // two recovery ticks and six requests

  test("a run this computer's own user queued is retried once as them, while no member is linked to them", async () => {
    let now = Date.now();
    const t = bootTestServer({ now: () => now });
    try {
      const dir = makeFixtureHarness(join(t.harnessesRoot, "own"), {
        specName: "own",
        target: "managed",
      });
      bundled(dir);
      const added = await t.api("/api/harnesses", {
        method: "POST",
        body: JSON.stringify({ dir }),
      });
      expect(added.body["entry"]).toBeDefined();
      const own = await ownDigest(dir);
      expect(await readStoredActor(t.hangarRoot, dir, currentLocalIdentity())).toBe(own);
      const old = interrupted(dir, own);
      const pass = async () => {
        now += 61_000;
        await t.server.scheduler.tick();
        await t.server.scheduler.idle();
      };
      // While the digest key cannot be read, nothing is decided and nothing is claimed.
      const keyFile = join(dir, controlPaths(dir).digestKeyFile);
      const key = readFileSync(keyFile, "utf8");
      writeFileSync(keyFile, "not a key\n");
      await pass();
      expect(skippedOf(dir, old)).toBeUndefined();
      expect(rowsOf(dir).some((row) => row["attemptOf"] === old)).toBe(false);
      writeFileSync(keyFile, key);
      await pass();
      await pass();
      const attempts = rowsOf(dir).filter(
        (row) => row["attemptOf"] === old && row["state"] === "queued",
      );
      expect(attempts.map((row) => row["by"])).toEqual([own]);
      expect(skippedOf(dir, old)?.["skipped"]).toBeUndefined();
    } finally {
      await t.stop();
    }
  }, 20_000); // a Home of its own and three recovery ticks
});

describe("an interrupted run queued from a browser session", () => {
  /** A member signed in from a browser, and the session their commands name. */
  async function browsing(h: { id: string; dir: string }, name: string) {
    const invited = await openAccess(home.t.hangarRoot).createInvite(
      { principal: home.owner },
      { role: "operator", scope: "home" },
    );
    if (!invited.ok) throw new Error(invited.reason);
    const browser = await acceptInvite(home.t.fetchRaw, invited.result.code, name);
    const queued = await home.call("POST", `/api/v1/harnesses/${h.id}/runs`, {
      body: { input: "x", admission: "queue" },
      secret: browser.session,
    });
    expect(queued.status).toBe(202);
    const id = (queued.body["run"] as { id: string }).id;
    const row = rowsOf(h.dir).find((each) => each["id"] === id);
    const session = String(row?.["bySession"]);
    expect(session).toMatch(/^crd_/);
    return { principal: String(browser.answer["principal"]), device: browser.device, session };
  }

  test("is retried under that session while its device stands, and never once the device is revoked", async () => {
    const h = await managed("retry-once-session");
    const ana = await browsing(h, "Ana");
    const by = { bySession: ana.session };
    const first = interrupted(h.dir, ana.principal, by);
    clock += 61_000;
    await tick();
    const attempts = rowsOf(h.dir).filter((row) => row["attemptOf"] === first);
    expect(attempts).toHaveLength(1);
    expect(attempts[0]).toMatchObject({ state: "queued", by: ana.principal, ...by });
    const receipt = readPage(commandsLedgerOf(h.dir), { limit: 1000 }).items.find(
      (item) => item.record["id"] === attempts[0]?.["cmd"],
    );
    expect(receipt?.record["sessionRef"]).toBe(ana.session);

    const revoked = await home.call("POST", `/api/v1/access/devices/${ana.device}/revoke`, {
      body: {},
    });
    expect(revoked.status).toBe(200);
    const second = interrupted(h.dir, ana.principal, by);
    clock += 61_000;
    await tick();
    expect(rowsOf(h.dir).some((row) => row["attemptOf"] === second)).toBe(false);
    const claim = readClaim(runsLedger(h.dir), `retry/${second}`);
    expect(claim.ok && claim.content.record["skipped"]).toBe("permission");
  }, 20_000); // a browser's sign-in and two recovery ticks
});

describe("a queued run past its queue limit", () => {
  test("is cancelled queue_expired by Home's sweep; reads leave it queued until then", async () => {
    const h = await managed("queue-expiry");
    const id = mintRunId();
    append(runsLedger(h.dir), {
      id,
      state: "queued",
      at: new Date(clock).toISOString(),
      trigger: { kind: "api" },
      tenant: "home",
      by: "sys:test",
      queuedUntil: new Date(clock + 3_600_000).toISOString(),
    });
    const before = rowsOf(h.dir).length;
    const read = await home.call("GET", `/api/v1/runs/${id}?harness=${h.id}`);
    expect(read.status).toBe(200);
    await home.call("GET", `/api/v1/harnesses/${h.id}/runs`);
    expect(rowsOf(h.dir)).toHaveLength(before);
    clock += 3_600_000 + 61_000;
    await tick();
    expect(
      rowsOf(h.dir)
        .filter((row) => row["id"] === id)
        .at(-1),
    ).toMatchObject({
      state: "cancelled",
      reason: "queue_expired",
    });
  });
});

describe("a run that waits for a daemon, once its asker may no longer start it", () => {
  // A Home of its own: the owner's session ended by the clock the tests above moved.
  beforeAll(async () => {
    await home.t.stop();
    home = await v1Home({ now: () => clock });
  }, 60_000);
  const registry = () =>
    openHangarRegistry({
      root: home.t.registryRoot,
      env: { CREWHAUS_WATCHME_ROOT: join(home.t.workspace, "watchme") },
    });
  /** Queued through Home by this caller, and admitted by it. */
  async function admitted(h: { id: string; dir: string }, secret?: string): Promise<string> {
    const queued = await home.call("POST", `/api/v1/harnesses/${h.id}/runs`, {
      body: { input: "x", admission: "queue" },
      ...(secret !== undefined ? { secret } : {}),
    });
    expect(queued.status).toBe(202);
    const id = (queued.body["run"] as { id: string }).id;
    expect(readClaim(runsLedger(h.dir), `admit/${id}`).ok).toBe(true);
    return id;
  }
  const last = (dir: string, id: string) =>
    rowsOf(dir)
      .filter((row) => row["id"] === id)
      .at(-1);
  const remove = (principal: string, body: Record<string, unknown> = {}) =>
    home.call("POST", `/api/v1/access/members/${principal}/remove`, { body });
  const nextPass = async () => {
    clock += 61_000;
    await tick();
  };
  const taken = { state: "cancelled", reason: "authority-revoked", by: "sys:reconcile" };
  const effectsOf = (answer: { body: Record<string, unknown> }) =>
    (answer.body["receipt"] as { state: string; effects: Record<string, unknown>[] }).effects;

  test("the harness's folder was not there: the removal names it, and the run ends once it is back", async () => {
    const h = await managed("wait-away");
    const other = await managed("wait-there");
    const ana = await home.member("Ana-away", "operator");
    const waits = await admitted(h, ana.secret);
    const seen = await admitted(other, ana.secret);
    const owners = await admitted(h);
    await nextPass();
    expect(last(h.dir, waits)?.["state"]).toBe("queued");
    renameSync(h.dir, `${h.dir}-unplugged`);
    const gone = await remove(ana.principal);
    expect(gone.status).toBe(200);
    expect(effectsOf(gone)).toContainEqual({
      kind: "harness",
      ref: h.id,
      status: "unknown",
      note: "folder-away",
    });
    expect(last(other.dir, seen)?.["reason"]).toBe("authority-revoked");
    // It may be gone for good, so nothing waits for it.
    await nextPass();
    const mark = () =>
      JSON.parse(readFileSync(join(home.t.hangarRoot, SWEPT_FILE), "utf8")).accessRev;
    const at = mark();
    const { revocations } = home.t.server.controlService;
    expect(await revocations.catchUp()).toEqual({ swept: false });
    renameSync(`${h.dir}-unplugged`, h.dir);
    expect(last(h.dir, waits)?.["state"]).toBe("queued");
    await nextPass();
    expect(last(h.dir, waits)).toMatchObject(taken);
    expect(last(h.dir, owners)?.["state"]).toBe("queued");
    expect(mark()).toBe(at);
  }, 20_000);

  test("the list of harnesses could not be read: the removal stands and says so, and the run ends once it is back", async () => {
    const h = await managed("wait-unlisted");
    const ana = await home.member("Ana-unlisted", "operator");
    const waits = await admitted(h, ana.secret);
    await nextPass();
    const file = join(home.t.registryRoot, "harnesses.json");
    const whole = readFileSync(file, "utf8");
    writeFileSync(file, "{ not json");
    const gone = await remove(ana.principal, { stopRunning: true });
    expect(gone.status).toBe(200);
    expect(effectsOf(gone)).toContainEqual({
      kind: "harness",
      status: "unknown",
      note: "running-runs",
    });
    const mark = () => readFileSync(join(home.t.hangarRoot, SWEPT_FILE), "utf8");
    const held = mark();
    await nextPass();
    expect(mark()).toBe(held);
    writeFileSync(file, whole);
    expect(last(h.dir, waits)?.["state"]).toBe("queued");
    await nextPass();
    expect(last(h.dir, waits)).toMatchObject(taken);
    expect(mark()).not.toBe(held);
  }, 20_000);

  test("the harness left the group their role is on: the run ends there, and goes on where they still hold it", async () => {
    const h = await managed("wait-left-group");
    const kept = await managed("wait-in-group");
    registry().addGroup({ name: "team" });
    for (const { id } of [h, kept]) registry().setGroups(id, ["team"]);
    const ana = await home.member("Ana-group", "operator", { scope: "group:team" });
    const waits = await admitted(h, ana.secret);
    const goesOn = await admitted(kept, ana.secret);
    await nextPass();
    expect(last(h.dir, waits)?.["state"]).toBe("queued");
    registry().setGroups(h.id, []);
    await nextPass();
    expect(last(h.dir, waits)).toMatchObject(taken);
    expect(last(kept.dir, goesOn)?.["state"]).toBe("queued");
  }, 20_000);

  test("sign-in records that cannot be read decide nothing, and a run no command queued is not asked about", async () => {
    const h = await managed("wait-undecided");
    const ana = await home.member("Ana-undecided", "operator");
    const waits = await admitted(h, ana.secret);
    const terminals = mintRunId();
    append(runsLedger(h.dir), {
      id: terminals,
      state: "queued",
      at: new Date(clock).toISOString(),
      trigger: { kind: "cli" },
      by: ana.principal,
    });
    const file = join(home.t.hangarRoot, "access", "grants.jsonl");
    renameSync(file, `${file}.away`);
    mkdirSync(file);
    const { revocations } = home.t.server.controlService;
    const asker = { by: ana.principal, byCredential: ana.credential };
    expect(revocations.mayStart(h.id, asker)).toBeUndefined();
    const only = QUEUE_EXPIRY_SWEEP.run({
      home: {
        liveHarnesses: () => [h],
        mayStart: (harness, who) => revocations.mayStart(harness.id, who),
      } as Partial<HomePorts> as HomePorts,
      now: clock,
      warn: () => undefined,
    } as Parameters<typeof QUEUE_EXPIRY_SWEEP.run>[0]);
    await only;
    expect(last(h.dir, waits)?.["state"]).toBe("queued");
    rmdirSync(file);
    renameSync(`${file}.away`, file);
    const revoked = await openAccess(home.t.hangarRoot).revoke(
      { principal: home.owner },
      ana.grant,
    );
    expect(revoked.ok).toBe(true);
    expect(revocations.mayStart(h.id, asker)).toBe(false);
    const asked: unknown[] = [];
    await QUEUE_EXPIRY_SWEEP.run({
      home: {
        liveHarnesses: () => [h],
        mayStart: (harness, who) => {
          asked.push(who);
          return revocations.mayStart(harness.id, who);
        },
      } as Partial<HomePorts> as HomePorts,
      now: clock,
      warn: () => undefined,
    } as Parameters<typeof QUEUE_EXPIRY_SWEEP.run>[0]);
    expect(asked).toEqual([asker]);
    expect(last(h.dir, waits)).toMatchObject(taken);
    expect(last(h.dir, terminals)?.["state"]).toBe("queued");
  }, 20_000);

  test("while the list of harnesses cannot be read, a role on a group starts nothing, and what waits on one is left for later", async () => {
    const h = await managed("group-unlisted");
    registry().addGroup({ name: "crew" });
    registry().setGroups(h.id, ["crew"]);
    const ana = await home.member("Ana-crew", "operator", { scope: "group:crew" });
    const bob = await home.member("Bob-crew", "operator");
    const { commands, revocations } = home.t.server.controlService;
    /** What the check says to something that starts as this person now. */
    const starts = async (actor: string) => {
      const answer = await commands.submit(
        {
          kind: "runs.create",
          target: `home/harness/${h.id}`,
          ledger: { harness: h.dir },
          via: "home",
          actor,
        },
        async (_receipt, check) => ({
          settle: { state: "succeeded" as const },
          value: check("h.run.submit"),
        }),
      );
      return answer.ok && !answer.replayed ? answer.value : answer;
    };
    const all = async () => [
      await starts(ana.principal),
      revocations.mayStart(h.id, { by: ana.principal }),
      revocations.mayStart(h.id, { by: ana.principal, byCredential: ana.credential }),
      await starts(bob.principal),
      revocations.mayStart(h.id, { by: bob.principal }),
    ];
    expect(await all()).toEqual([true, true, true, true, true]);
    const file = join(home.t.registryRoot, "harnesses.json");
    const whole = readFileSync(file, "utf8");
    writeFileSync(file, "{ not json");
    try {
      expect(await all()).toEqual([false, undefined, undefined, true, true]);
      // Nor does a new group take the place of the list.
      const added = await home.t.api("/api/registry/groups", {
        method: "POST",
        body: JSON.stringify({ name: "other" }),
      });
      expect(added.status).toBe(409);
      const said = JSON.stringify(added);
      expect(said).toContain("cannot be read");
      expect(said).not.toContain(home.t.registryRoot);
      expect(readFileSync(file, "utf8")).toBe("{ not json");
    } finally {
      writeFileSync(file, whole);
    }
    expect(await all()).toEqual([true, true, true, true, true]);
  }, 20_000);
});
