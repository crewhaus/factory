/**
 * A claim is the act: what it settled holds for every reader from then on, also while its lines can't
 * be written. They are owed, and the next writer that can adds each of them once. What is
 * its line (a park, a deferral, an expiry) is refused instead, and can be made again.
 */
import { afterAll, afterEach, describe, expect, spyOn, test } from "bun:test";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { mintRunId } from "@crewhaus/control-contract";
import { publishClaim, readClaim } from "@crewhaus/control-records";
import {
  RequestClaimError,
  RequestsNotEndedError,
  _setApprovalSeamsForTest,
  sweepApprovals,
} from "./approvals/decide";
import { approvalsLedger } from "./approvals/log";
import {
  APPROVALS_DIGEST_KEY_FILE,
  APPROVALS_DIRNAME,
  DEFAULT_APPROVALS_FILENAME,
  type PendingApproval,
  approvalsDigestKey,
  createPendingApprovalStore,
  evictSessionApprovals,
  expireOpenApprovals,
  foldReadOnly,
  openApprovalsIn,
  openApprovalsOf,
  storedLocalActor,
  supersedeErasedApprovals,
  writeOwedLines,
} from "./index";
import {
  ALLOW,
  logLines,
  pending,
  removeTempRoots,
  rendezvousLines,
  tempRoot,
} from "./test-helpers";

const said = spyOn(console, "error").mockImplementation(() => undefined);
afterEach(() => {
  _setApprovalSeamsForTest(undefined);
  said.mockClear();
});
afterAll(() => {
  said.mockRestore();
  removeTempRoots();
});

type Store = ReturnType<typeof createPendingApprovalStore>;
type Place = "file" | "log" | "key";

const DAY = 86_400_000;
const RUN = mintRunId();
const SESSION = "sess_00000000000000aa";
const SCOPE = `session:${SESSION}`;
const PLACES = [{ path: "/work/out.txt", at: ["/work/out.txt"] }];

/** A request the runtime parked, bound to its run and scope. */
const parked = (overrides: Partial<PendingApproval> = {}): PendingApproval =>
  pending({
    sessionId: SESSION,
    runId: RUN,
    places: PLACES,
    binding: {
      runId: RUN,
      resumeScope: SCOPE,
      sessionId: SESSION,
      resourceRevisionBound: false,
    } as never,
    ...overrides,
  });

const overdue = (ifUnanswered: PendingApproval["ifUnanswered"]): Partial<PendingApproval> => ({
  createdAt: new Date(Date.now() - 2 * DAY).toISOString(),
  expiresAt: new Date(Date.now() - DAY).toISOString(),
  ...(ifUnanswered !== undefined ? { ifUnanswered } : {}),
  agreementRevision: "sha256:agreement",
  actionClass: "draft",
});

const pathOf = (root: string, place: Place): string =>
  ({
    file: join(root, DEFAULT_APPROVALS_FILENAME),
    log: join(root, APPROVALS_DIRNAME, "decisions", "000001.jsonl"),
    key: join(root, APPROVALS_DIGEST_KEY_FILE),
  })[place];

/** `act` while these files take nothing (and the key can't be read). */
async function closing<T>(root: string, places: readonly Place[], act: () => Promise<T>) {
  for (const place of places) chmodSync(pathOf(root, place), place === "key" ? 0 : 0o400);
  try {
    return await act();
  } finally {
    for (const place of places) chmodSync(pathOf(root, place), 0o600);
  }
}

const grant = (store: Store, id: string) => store.decide(id, { choice: "grant", actor: {} }, ALLOW);
const fallBack = (store: Store, id: string) =>
  store.applyFallback(id, { appliedBy: "sys:scheduler" });
const recordOf = (root: string, id: string) =>
  foldReadOnly(root).records.find((r) => r.id === id) as PendingApproval;
const events = (root: string, id: string) =>
  logLines(root)
    .filter((line) => line["decision"] === id)
    .map((line) => line["event"]);
const claimFile = (root: string, claim: string) =>
  join(root, APPROVALS_DIRNAME, "claims", `${claim}.json`);

// Root writes and reads a file whatever its mode says.
const root = process.getuid?.() === 0;
/** A mode keeps no one from reading a file on Windows. */
const CLOSED: readonly (readonly Place[])[] =
  process.platform === "win32"
    ? [["file"], ["log"]]
    : [["file"], ["log"], ["file", "log"], ["key"]];

describe.skipIf(root)("what a claim settled", () => {
  test.each<
    [
      string,
      Partial<PendingApproval>,
      (store: Store, id: string) => Promise<unknown>,
      object,
      Partial<PendingApproval>,
      string,
    ]
  >([
    [
      "a person's yes",
      {},
      grant,
      { outcome: "decided", record: { decision: "grant" } },
      { decision: "grant" },
      "decide",
    ],
    [
      "a person's no",
      {},
      (store, id) => store.decide(id, { choice: "deny", actor: {} }, ALLOW),
      { outcome: "decided", record: { decision: "deny" } },
      { decision: "deny" },
      "decide",
    ],
    [
      "the agreement's no",
      overdue("deny"),
      fallBack,
      { outcome: "applied", applied: "deny" },
      { decision: "deny", resolvedBy: "policy" },
      "decide",
    ],
    [
      "a request asked again",
      {},
      (store, id) => store.supersede(id, { reason: "decided-in-error", actor: {} }, ALLOW),
      { outcome: "superseded" },
      { supersededReason: "decided-in-error" },
      "supersede",
    ],
    [
      "a yes of someone who may no longer decide",
      { decision: "grant", decidedAt: new Date().toISOString() },
      (store, id) =>
        store.supersede(id, { actor: {}, via: "system", reason: "decider-revoked" }, ALLOW),
      { outcome: "superseded" },
      { supersededReason: "decider-revoked" },
      "supersede",
    ],
  ])("holds while its lines can't be written: %s", async (_, of, act, answer, state, event) => {
    for (const places of CLOSED) {
      const at = tempRoot();
      const store = createPendingApprovalStore({ rootDir: at });
      const p = parked(of);
      await store.persist(p);
      const before = events(at, p.id);
      const made = await closing(at, places, () => act(store, p.id));
      expect(made).toMatchObject({ ...answer, owed: expect.any(String) });
      expect(recordOf(at, p.id)).toMatchObject(state);
      expect(events(at, p.id)).toEqual(
        before.concat(places.includes("file") && !places.includes("log") ? [event] : []),
      );

      // The next writer adds what is missing, once, whatever it came for.
      for (const other of [pending(), pending()]) await store.persist(other);
      expect(recordOf(at, p.id)).toMatchObject(state);
      expect(events(at, p.id).filter((e) => e === event)).toEqual([event]);
      expect(rendezvousLines(at).filter((l) => l["id"] === p.id)).toHaveLength(2);
    }
  });

  test("the request asked in its place is there for every reader, and can be decided and ended", async () => {
    for (const places of CLOSED) {
      const at = tempRoot();
      const store = createPendingApprovalStore({ rootDir: at });
      const [decided, ended, revoked] = [parked(), parked(), parked()];
      for (const each of [decided, ended, revoked]) await store.persist(each);
      const again = async (id: string) => {
        const reason = { reason: "decided-in-error", actor: {} };
        const made = await store.supersede(id, reason, ALLOW);
        expect(made.fresh?.id).toBe(made.record?.supersededBy as string);
        expect(recordOf(at, made.fresh?.id as string)).toMatchObject({
          supersedes: { id },
          sessionId: SESSION,
          binding: { runId: RUN, resumeScope: SCOPE },
        });
        return made.fresh?.id as string;
      };
      const ids = await closing(at, places, async () => {
        const first = await again(decided.id);
        expect(await grant(store, first)).toMatchObject({ outcome: "decided" });
        const second = await again(ended.id);
        // Asked again twice: the last one is what is open.
        const third = await again(await again(revoked.id));
        const now = () => new Date();
        const open = openApprovalsIn(at, [SESSION], Date.now());
        expect([...open].sort()).toEqual([first, second, third].sort());
        expect(await supersedeErasedApprovals(at, [third], now)).toMatchObject({
          superseded: [third],
        });
        // What is open of the run: the granted one, unspent, and the one asked again.
        const cancel = { reason: "run-cancelled", via: "system" } as const;
        const done = await store.supersedeRun([RUN], cancel);
        expect([...done.superseded].sort()).toEqual([first, second].sort());
        expect(openApprovalsIn(at, [SESSION], Date.now())).toEqual([]);
        return { first, second, third };
      });
      await store.persist(pending({ sessionId: "sess_00000000000000bb" }));
      expect(openApprovalsIn(at, [SESSION], Date.now())).toEqual([]);
      expect(events(at, ids.first)).toEqual(["park", "decide", "supersede"]);
      expect(events(at, ids.second)).toEqual(["park", "supersede"]);
      expect(events(at, ids.third)).toEqual(["park", "supersede"]);
      expect(foldReadOnly(at).records).toHaveLength(8);
    }
    // Many locked writes, on a busy machine.
  }, 20_000);

  test("no line is written before one it follows, also when the files open again in between", async () => {
    const at = tempRoot();
    const store = createPendingApprovalStore({ rootDir: at });
    const p = parked();
    await store.persist(p);
    await closing(at, ["log"], () => grant(store, p.id));
    chmodSync(pathOf(at, "log"), 0o400);
    _setApprovalSeamsForTest({ afterFold: () => chmodSync(pathOf(at, "log"), 0o600) });
    const cancel = { reason: "run-cancelled", via: "system" } as const;
    expect(await store.supersedeRun([RUN], cancel)).toEqual({
      superseded: [p.id],
      owed: expect.any(String),
    });
    _setApprovalSeamsForTest(undefined);
    expect(events(at, p.id)).toEqual(["park"]);
    await store.persist(pending());
    expect(events(at, p.id)).toEqual(["park", "decide", "supersede"]);
  });

  test("a sweep, a retired harness and an erasure wait for owed lines, so the log lacks none", async () => {
    type Rewrite = (at: string, reopen: () => void) => Promise<unknown>;
    // Each time the log opens again right after the repairs could not write to it.
    const onSecond = (reopen: () => void) => {
      let calls = 0;
      return () => {
        calls += 1;
        if (calls === 2) reopen();
        return new Date();
      };
    };
    const rewrites: [string, Rewrite][] = [
      ["a sweep", (at) => sweepApprovals(at, Date.now() - DAY, () => new Date())],
      [
        "a retired harness",
        (at) => expireOpenApprovals(at, { reason: "retired", now: () => new Date() }),
      ],
      ["an erasure", (at, reopen) => evictSessionApprovals(at, [SESSION], onSecond(reopen))],
    ];
    for (const [who, rewrite] of rewrites) {
      const at = tempRoot();
      const store = createPendingApprovalStore({ rootDir: at });
      const [granted, denied] = [parked(), parked()];
      for (const each of who === "an erasure" ? [denied] : [granted, denied]) {
        await store.persist(each);
      }
      const log = pathOf(at, "log");
      await closing(at, ["log"], async () => {
        if (who !== "an erasure") await grant(store, granted.id);
        await store.decide(denied.id, { choice: "deny", actor: {} }, ALLOW);
        const reopen = () => chmodSync(log, 0o600);
        _setApprovalSeamsForTest({ afterFold: reopen });
        await expect(rewrite(at, reopen)).rejects.toThrow("the decision log");
      });
      _setApprovalSeamsForTest(undefined);
      await rewrite(at, () => undefined);
      expect(events(at, denied.id).slice(0, 2)).toEqual(["park", "decide"]);
    }
  });

  test("a grant is spent once, and the call it covers goes out", async () => {
    for (const places of CLOSED.filter((p) => !p.includes("key"))) {
      const at = tempRoot();
      const store = createPendingApprovalStore({ rootDir: at });
      const p = parked();
      await store.persist(p);
      await grant(store, p.id);
      const spend = () =>
        store.consume(p.id, {
          runId: mintRunId(),
          resumeScope: SCOPE,
          places: PLACES,
          approvers: { state: "absent" },
        });
      const spent = await closing(at, places, spend);
      expect(spent).toMatchObject({ outcome: "consumed", owed: expect.any(String) });
      expect(await spend()).toMatchObject({ outcome: "refused", reason: "consumed" });
      expect(events(at, p.id).filter((e) => e === "consume")).toEqual(["consume"]);
    }
  });

  test("lines that are owed keep no other request from its decision", async () => {
    const at = tempRoot();
    const store = createPendingApprovalStore({ rootDir: at });
    const all = [parked(), parked(), parked()];
    for (const each of all) await store.persist(each);
    await closing(at, ["file", "log"], async () => {
      for (const { id } of all)
        expect(await grant(store, id)).toMatchObject({ outcome: "decided" });
    });
    expect(foldReadOnly(at).records.map((r) => r.decision)).toEqual(["grant", "grant", "grant"]);
    await store.persist(pending());
    for (const { id } of all) expect(events(at, id)).toEqual(["park", "decide"]);
  });

  test("a line that fails after the claim is made is owed like any other", async () => {
    const at = tempRoot();
    const store = createPendingApprovalStore({ rootDir: at });
    const p = parked();
    await store.persist(p);
    _setApprovalSeamsForTest({ afterClaim: () => chmodSync(pathOf(at, "file"), 0o400) });
    expect(await grant(store, p.id)).toMatchObject({
      outcome: "decided",
      owed: expect.stringContaining("the approvals log"),
    });
    _setApprovalSeamsForTest(undefined);
    chmodSync(pathOf(at, "file"), 0o600);
    expect(await store.decide(p.id, { choice: "deny", actor: {} }, ALLOW)).toMatchObject({
      outcome: "already-decided",
      winner: { decision: "grant" },
    });
    expect(events(at, p.id)).toEqual(["park", "decide"]);
  });

  test("that lines are owed is said once, and again when it happens again", async () => {
    const at = tempRoot();
    const store = createPendingApprovalStore({ rootDir: at });
    const [first, second, third] = [parked(), parked(), parked()];
    for (const each of [first, second, third]) await store.persist(each);
    await closing(at, ["log"], async () => {
      for (const { id } of [first, second]) {
        await grant(store, id);
        // Another root's writes say nothing about this one's.
        await createPendingApprovalStore({ rootDir: tempRoot() }).persist(pending());
      }
    });
    expect(said).toHaveBeenCalledTimes(1);
    expect(String(said.mock.calls[0]?.[0])).toContain("holds, but its lines are still owed");
    await store.persist(pending());
    await closing(at, ["log"], () => grant(store, third.id));
    expect(said).toHaveBeenCalledTimes(2);
  });

  test("many owed lines are looked for in the log once", async () => {
    const at = tempRoot();
    const store = createPendingApprovalStore({ rootDir: at });
    const all = Array.from({ length: 12 }, () => parked());
    for (const each of all) await store.persist(each);
    await closing(at, ["file"], async () => {
      for (const { id } of all) await grant(store, id);
    });
    // A long log: what a repair reads is this, however many lines it adds.
    const filler = `${JSON.stringify({ v: 1, event: "park", decision: "appr_00000000000000ff", pad: "x".repeat(400) })}\n`;
    writeFileSync(pathOf(at, "log"), filler.repeat(2_000), { flag: "a" });
    const parse = spyOn(JSON, "parse");
    await store.persist(pending());
    const parsed = parse.mock.calls.length;
    parse.mockRestore();
    expect(foldReadOnly(at).records.filter((r) => r.decision === "grant")).toHaveLength(12);
    expect(parsed).toBeGreaterThan(2_000);
    expect(parsed).toBeLessThan(4_000);
  }, 20_000);
});

describe.skipIf(root)("what is its line", () => {
  test("is refused while the line can't be written, and made once it can", async () => {
    const until = new Date(Date.now() + DAY).toISOString();
    for (const places of CLOSED) {
      const at = tempRoot();
      const store = createPendingApprovalStore({ rootDir: at });
      const p = parked();
      await store.persist(p);
      const other = parked();
      await store.persist(other);
      const fresh = pending();
      const acts = [
        () => store.persist(fresh),
        () => store.defer(p.id, { until, reason: "other", actor: {} }, ALLOW),
      ];
      await closing(at, places, async () => {
        for (const act of acts) await expect(act()).rejects.toThrow("session-store:");
        // While a line is owed, none of theirs is written either.
        await grant(store, other.id);
        const logged = logLines(at).length;
        for (const act of acts) await expect(act()).rejects.toThrow("session-store:");
        expect(logLines(at)).toHaveLength(logged);
      });
      expect(foldReadOnly(at).records.map((r) => [r.id, r.deferredUntil])).toEqual([
        [p.id, undefined],
        [other.id, undefined],
      ]);
      for (const act of acts) await act();
      expect(recordOf(at, p.id).deferredUntil).toBe(until);
      expect(recordOf(at, fresh.id)).toBeDefined();
    }
  });

  test("the agreement's one deferral lasts as long as it was made for, also when its line came later", async () => {
    for (const places of CLOSED) {
      const at = tempRoot();
      let now = Date.now();
      const store = createPendingApprovalStore({ rootDir: at, now: () => new Date(now) });
      const p = parked(overdue("defer"));
      await store.persist(p);
      await closing(at, places, () =>
        expect(fallBack(store, p.id)).rejects.toThrow("session-store:"),
      );
      const claim = readClaim(approvalsLedger(at), `fallback/${p.id}`);
      const until = claim.ok ? String(claim.content.record["until"]) : "";
      now += 60_000;
      expect(await fallBack(store, p.id)).toMatchObject({ outcome: "applied", applied: "defer" });
      expect(recordOf(at, p.id).deferredUntil).toBe(until);
      expect(await fallBack(store, p.id)).toMatchObject({ outcome: "not-due" });
      now = Date.parse(until) + 1;
      expect(await fallBack(store, p.id)).toMatchObject({ outcome: "expired" });
      expect([...new Set(events(at, p.id))]).toEqual(["park", "defer", "expire"]);
    }
  });
});

describe.skipIf(root)("while a line is owed", () => {
  test("a spend that is refused, and the agreement's deferral, are made only once it is there", async () => {
    const at = tempRoot();
    const store = createPendingApprovalStore({ rootDir: at });
    const [granted, late, other] = [parked(), parked(overdue("defer")), parked()];
    for (const each of [granted, late, other]) await store.persist(each);
    await grant(store, granted.id);
    const elsewhere = () =>
      store.consume(granted.id, {
        runId: mintRunId(),
        resumeScope: "session:sess_00000000000000bb",
        places: PLACES,
        approvers: { state: "absent" },
      });
    await closing(at, ["file"], async () => {
      await grant(store, other.id);
      const logged = logLines(at).length;
      for (const act of [elsewhere, () => fallBack(store, late.id)]) {
        await expect(act()).rejects.toThrow("the approvals log");
      }
      expect(logLines(at)).toHaveLength(logged);
      expect(existsSync(claimFile(at, `fallback/${late.id}`))).toBe(false);
    });
    expect(await elsewhere()).toMatchObject({ outcome: "refused" });
    expect(await fallBack(store, late.id)).toMatchObject({ applied: "defer" });
    expect(recordOf(at, granted.id).consumedAt).toBeUndefined();
  });

  test("a grant whose revisions moved is retired only once it is there", async () => {
    const at = tempRoot();
    const store = createPendingApprovalStore({ rootDir: at });
    const binding = { ...(parked().binding as object), specHash: "sha256:one" } as never;
    const [granted, other] = [parked({ binding }), parked()];
    for (const each of [granted, other]) await store.persist(each);
    await grant(store, granted.id);
    const spend = () =>
      store.consume(granted.id, {
        runId: mintRunId(),
        resumeScope: SCOPE,
        specHash: "sha256:two",
        places: PLACES,
        approvers: { state: "absent" },
      });
    await closing(at, ["file"], async () => {
      await grant(store, other.id);
      await expect(spend()).rejects.toThrow("the approvals log");
    });
    expect(recordOf(at, granted.id).supersededBy).toBeUndefined();
    const refused = await spend();
    expect(refused).toMatchObject({ outcome: "refused", fresh: { runId: expect.any(String) } });
    expect(recordOf(at, granted.id).supersededBy).toBeDefined();
  });

  test("without the key a request is ended all the same: its line keeps the door and not who", async () => {
    const at = tempRoot();
    const store = createPendingApprovalStore({ rootDir: at });
    const p = parked();
    await store.persist(p);
    const by = { reason: "decided-in-error", actor: { local: "local:ada@desk" }, via: "cli" };
    const act = () => store.supersede(p.id, by as Parameters<Store["supersede"]>[1], ALLOW);
    expect(await closing(at, ["key"], act)).toMatchObject({
      outcome: "superseded",
      owed: expect.stringContaining("digest key"),
    });
    await store.persist(pending());
    const line = logLines(at).find((l) => l["decision"] === p.id && l["event"] === "supersede");
    expect(line).toMatchObject({ surface: "cli", outcome: "repaired" });
    expect(line).not.toHaveProperty("by");
  });

  test("the lines added later say who decided, as the ones written at once do", async () => {
    const said = async (closed: boolean) => {
      const at = tempRoot();
      const store = createPendingApprovalStore({ rootDir: at });
      const [byPerson, byPolicy, again, byUser, erased, revoked] = [
        parked(),
        parked(overdue("deny")),
        parked(),
        parked(),
        parked(),
        parked(),
      ];
      const ended = mintRunId();
      const cancelled = parked({ runId: ended, binding: undefined as never });
      const all = [byPerson, byPolicy, again, byUser, cancelled, erased, revoked];
      for (const each of all) await store.persist(each);
      const actor = { principal: "prn_01jc0000000000000000000001" };
      await closing(at, closed ? ["log"] : [], async () => {
        await store.decide(byPerson.id, { choice: "grant", actor, via: "cli" }, ALLOW);
        await fallBack(store, byPolicy.id);
        await store.supersede(again.id, { reason: "decided-in-error", actor }, ALLOW);
        const user = { actor: { local: "local:ada@desk" }, via: "cli" } as const;
        await store.supersede(byUser.id, { reason: "decided-in-error", ...user }, ALLOW);
        await store.supersedeRun([ended], { reason: "run-cancelled", via: "system" });
        await supersedeErasedApprovals(at, [erased.id], () => new Date());
        const why = "people-grant-revoked";
        await supersedeErasedApprovals(at, [revoked.id], () => new Date(), why);
      });
      await store.persist(pending());
      const key = await storedLocalActor(
        ((await approvalsDigestKey(at)) as { hmac: CryptoKey }).hmac,
        "local:ada@desk",
      );
      const line = logLines(at).find((l) => l["decision"] === byUser.id && l["event"] !== "park");
      expect(line).toMatchObject({ surface: "cli", by: key });
      return all.map(({ id }) => {
        const line = logLines(at).find((l) => l["decision"] === id && l["event"] !== "park");
        // Its time, its request and its digests are of this root alone.
        const own = /^(at|by|decision|outcome|runId|\w+Digest)$/;
        const rest = Object.entries(line ?? {}).filter(([key]) => !own.test(key));
        const by = String(line?.["by"]).replace(/#.*/, "#");
        return { outcome: line?.["outcome"], rest, by };
      });
    };
    const [now, later] = [await said(false), await said(true)];
    expect(now.map((l) => l.outcome)).toEqual(Array(7).fill(undefined));
    expect(later.map((l) => l.outcome)).toEqual(Array(7).fill("repaired"));
    expect(later.map(({ rest, by }) => ({ rest, by }))).toEqual(
      now.map(({ rest, by }) => ({ rest, by })),
    );
    expect(now[3]?.by).toBe("local:#");
    for (const { rest } of later.slice(4)) {
      expect(Object.fromEntries(rest)["surface"]).toBe("system");
    }
  });
});

describe("ending requests ends every one of them", () => {
  const ENDS: [string, string, (store: Store, at: string, ids: string[]) => Promise<unknown>][] = [
    [
      "a run that is cancelled",
      "run-cancelled",
      (store) => store.supersedeRun([RUN], { reason: "run-cancelled", via: "system" }),
    ],
    [
      "a grant of a person's notes that is revoked",
      "people-grant-revoked",
      (_, at, ids) => supersedeErasedApprovals(at, ids, () => new Date(), "people-grant-revoked"),
    ],
    [
      "a person who is erased",
      "people-erased",
      (_, at, ids) => supersedeErasedApprovals(at, ids, () => new Date()),
    ],
  ];

  async function asked(at: string) {
    const store = createPendingApprovalStore({ rootDir: at });
    const all = [parked(), parked(), parked()];
    for (const each of all) await store.persist(each);
    await grant(store, (all[1] as PendingApproval).id);
    const other = pending();
    await store.persist(other);
    return { store, ids: all.map(({ id }) => id), other: other.id };
  }
  const reasons = (at: string, ids: readonly string[]) =>
    ids.map((id) => recordOf(at, id).supersededReason);

  test.skipIf(root).each(ENDS)(
    "%s, also while no line can be written",
    async (_, reason, end) => {
      for (const places of CLOSED) {
        const at = tempRoot();
        const { store, ids, other } = await asked(at);
        const ended = await closing(at, places, () => end(store, at, ids));
        expect(ended).toEqual({ superseded: ids, owed: expect.any(String) });
        expect(reasons(at, [...ids, other])).toEqual([reason, reason, reason, undefined]);
        for (const id of ids) expect((await grant(store, id)).outcome).toBe("already-decided");
        expect(await end(store, at, ids)).toEqual({ superseded: [] });
        for (const id of ids)
          expect(events(at, id).filter((e) => e === "supersede")).toHaveLength(1);
        expect(foldReadOnly(at).records).toHaveLength(4);
      }
    },
    20_000,
  );

  test.each(ENDS)("%s, also when one of them can't be ended", async (_, reason, end) => {
    const at = tempRoot();
    const { store, ids } = await asked(at);
    const [damaged, ...others] = ids as [string, string, string];
    mkdirSync(claimFile(at, `supersede/${damaged}`), { recursive: true });
    const failed = await end(store, at, ids).then(
      () => undefined,
      (err: unknown) => err,
    );
    expect(failed).toBeInstanceOf(RequestsNotEndedError);
    expect((failed as RequestsNotEndedError).open).toEqual([damaged]);
    expect((failed as RequestsNotEndedError).superseded).toEqual(others);
    expect((failed as Error).message).toContain(`supersede/${damaged}`);
    expect(reasons(at, ids)).toEqual([undefined, reason, reason]);
    for (const id of others) expect(events(at, id)).toContain("supersede");
  });

  test.skipIf(root).each(ENDS)(
    "%s: one that can't be ended is named, and what is owed for the others is said",
    async (_, reason, end) => {
      const at = tempRoot();
      const { store, ids } = await asked(at);
      const [damaged, ...others] = ids as [string, string, string];
      mkdirSync(claimFile(at, `supersede/${damaged}`), { recursive: true });
      said.mockClear();
      const failed = await closing(at, ["file"], () =>
        end(store, at, ids).then(
          () => undefined,
          (err: unknown) => err,
        ),
      );
      expect(failed).toMatchObject({
        open: [damaged],
        superseded: others,
        owed: expect.stringContaining("the approvals log"),
      });
      expect(said).toHaveBeenCalledTimes(1);
      expect(reasons(at, ids)).toEqual([undefined, reason, reason]);
      // Made again once the claim can be made: the rest is ended.
      rmSync(claimFile(at, `supersede/${damaged}`), { recursive: true });
      expect(await end(store, at, ids)).toEqual({ superseded: [damaged] });
      expect(openApprovalsIn(at, [SESSION], Date.now())).toHaveLength(1);
    },
  );

  test("an id stands for what was asked in its place, however often and whenever", async () => {
    const now = () => new Date();
    for (const [, reason, end] of ENDS) {
      for (const when of ["before", "meanwhile"] as const) {
        const at = tempRoot();
        const { store, ids, other } = await asked(at);
        const [first, ...rest] = ids as [string, string, string];
        const steps = ["appr_00000000000000a1", "appr_00000000000000a2"];
        const replace = () => {
          [first, ...steps].slice(0, 2).forEach((id, i) => {
            const claim = {
              supersededBy: steps[i] as string,
              reason: "decided-in-error",
              parkedAt: now().toISOString(),
            };
            expect(publishClaim(approvalsLedger(at), `supersede/${id}`, claim).ok).toBe(true);
          });
        };
        if (when === "before") replace();
        else if (reason === "run-cancelled") {
          // The other ends have no seam after the fold: theirs is the first look at the clock.
          _setApprovalSeamsForTest({
            afterFold: () => {
              _setApprovalSeamsForTest(undefined);
              replace();
            },
          });
        }
        const ended =
          reason === "run-cancelled" || when === "before"
            ? await end(store, at, ids)
            : await supersedeErasedApprovals(
                at,
                ids,
                (() => {
                  let calls = 0;
                  return () => {
                    calls += 1;
                    if (calls === 1) replace();
                    return now();
                  };
                })(),
                reason as "people-erased",
              );
        const { superseded } = ended as { superseded: string[] };
        expect([...superseded].sort()).toEqual([steps[1] as string, ...rest].sort());
        expect(reasons(at, [steps[1] as string, ...rest])).toEqual([reason, reason, reason]);
        // Only the request of no one's run or conversation is left.
        expect(openApprovalsIn(at, [SESSION], Date.now())).toEqual([other]);
        expect((await grant(store, steps[1] as string)).outcome).toBe("already-decided");
        expect(events(at, first)).toEqual(["park", "supersede"]);
        for (const id of steps) expect(events(at, id)).toEqual(["park", "supersede"]);
      }
    }
  }, 20_000);

  test("what a run waits on is read as the cancel withdraws it, and writes nothing", async () => {
    const at = tempRoot();
    const { store, ids, other } = await asked(at);
    const old = parked({ createdAt: new Date(Date.now() - 31 * DAY).toISOString() });
    await store.persist(old);
    const before = readFileSync(join(at, DEFAULT_APPROVALS_FILENAME), "utf8");
    expect([...openApprovalsOf(at, [RUN], Date.now(), 30)].sort()).toEqual([...ids].sort());
    expect(openApprovalsOf(at, [mintRunId()], Date.now(), 30)).toEqual([]);
    expect(openApprovalsOf(tempRoot(), [RUN], Date.now(), 30)).toEqual([]);
    expect(readFileSync(join(at, DEFAULT_APPROVALS_FILENAME), "utf8")).toBe(before);
    await store.supersedeRun([RUN], { reason: "run-cancelled", via: "system" });
    expect(openApprovalsOf(at, [RUN], Date.now(), 30)).toEqual([]);
    expect(recordOf(at, other).supersededBy).toBeUndefined();
  });

  test("a run's request that another run's spend asked again is ended with it, and read as open", async () => {
    const at = tempRoot();
    const store = createPendingApprovalStore({ rootDir: at });
    const bound = { runId: RUN, resumeScope: SCOPE, sessionId: SESSION };
    const p = parked({
      binding: { ...bound, specHash: "sha256:a", resourceRevisionBound: false } as never,
    });
    await store.persist(p);
    await grant(store, p.id);
    const other = mintRunId();
    const answer = await store.consume(p.id, {
      runId: other,
      resumeScope: SCOPE,
      specHash: "sha256:b",
      places: PLACES,
      approvers: { state: "absent" },
    });
    const fresh = (answer as { fresh?: PendingApproval }).fresh as PendingApproval;
    expect(fresh.runId).toBe(other);
    expect(openApprovalsOf(at, [RUN], Date.now(), 30)).toEqual([fresh.id]);
    const cancel = () => store.supersedeRun([RUN], { reason: "run-cancelled", via: "system" });
    expect(await cancel()).toEqual({ superseded: [fresh.id] });
    expect(recordOf(at, fresh.id)).toMatchObject({
      supersededBy: RUN,
      supersededReason: "run-cancelled",
    });
    expect(openApprovalsOf(at, [RUN], Date.now(), 30)).toEqual([]);
    expect(await cancel()).toEqual({ superseded: [] });
  });

  test("a line whose id is no approval's is no request, and keeps nothing from ending", async () => {
    const at = tempRoot();
    const { store, ids } = await asked(at);
    const odd = JSON.stringify({ ...parked(), id: "../odd" });
    appendFileSync(join(at, DEFAULT_APPROVALS_FILENAME), `${odd}\n`);
    expect(openApprovalsIn(at, [SESSION], Date.now())).not.toContain("../odd");
    const done = await store.supersedeRun([RUN], { reason: "run-cancelled", via: "system" });
    expect(done).toEqual({ superseded: ids });
  });

  test("a claim someone else made first is theirs, and its lines are completed", async () => {
    const at = tempRoot();
    const { store, ids } = await asked(at);
    const [theirs, ...mine] = ids as [string, string, string];
    _setApprovalSeamsForTest({
      afterFold: () => {
        _setApprovalSeamsForTest(undefined);
        const parkedAt = new Date().toISOString();
        const claim = { supersededBy: RUN, reason: "run-cancelled", parkedAt };
        publishClaim(approvalsLedger(at), `supersede/${theirs}`, claim);
      },
    });
    const ended = await store.supersedeRun([RUN], { reason: "run-cancelled", via: "system" });
    expect(ended).toEqual({ superseded: mine });
    for (const id of ids) expect(events(at, id).filter((e) => e === "supersede")).toHaveLength(1);
  });
});

describe("a claim that can't be read or made", () => {
  test("is the trouble of its request alone, and nobody decides that one", async () => {
    const at = tempRoot();
    const store = createPendingApprovalStore({ rootDir: at });
    const [half, blocked, sound] = [parked(), parked(), parked()];
    for (const each of [half, blocked, sound]) await store.persist(each);
    mkdirSync(join(at, APPROVALS_DIRNAME, "claims", "decision"), { recursive: true });
    writeFileSync(claimFile(at, `decision/${half.id}`), "{");
    mkdirSync(claimFile(at, `decision/${blocked.id}`));
    for (const { id } of [half, blocked]) {
      await expect(grant(store, id)).rejects.toBeInstanceOf(RequestClaimError);
      expect(recordOf(at, id).decision).toBeUndefined();
    }
    expect(await grant(store, sound.id)).toEqual({
      outcome: "decided",
      record: expect.objectContaining({ decision: "grant" }),
    });
  });

  // A folder's mode stops no one on Windows, and root writes whatever a mode says.
  test.skipIf(root || process.platform === "win32")(
    "a fallback that can't be claimed is an error, never one that was applied before",
    async () => {
      for (const fallback of ["deny", "defer", "pause-lane"] as const) {
        const at = tempRoot();
        const store = createPendingApprovalStore({ rootDir: at });
        const p = parked(overdue(fallback));
        await store.persist(p);
        const claims = join(at, APPROVALS_DIRNAME, "claims");
        mkdirSync(claims, { recursive: true });
        chmodSync(claims, 0o500);
        await expect(fallBack(store, p.id)).rejects.toBeInstanceOf(RequestClaimError);
        chmodSync(claims, 0o700);
        expect(await fallBack(store, p.id)).toMatchObject({ outcome: "applied" });
      }
    },
  );

  test("a deferral that can't be read is not taken for none: nothing is applied past it", async () => {
    const at = tempRoot();
    const store = createPendingApprovalStore({ rootDir: at });
    const p = parked(overdue("defer"));
    await store.persist(p);
    mkdirSync(join(at, APPROVALS_DIRNAME, "claims", "fallback"), { recursive: true });
    writeFileSync(claimFile(at, `fallback/${p.id}`), "{");
    await expect(fallBack(store, p.id)).rejects.toBeInstanceOf(RequestClaimError);
    expect(existsSync(claimFile(at, `fallback/${p.id}`))).toBe(true);
    expect(events(at, p.id)).toEqual(["park"]);
  });

  // Each kind of claim, with its line owed, so that the claim alone says what was settled.
  const spend = (store: Store, id: string) =>
    store.consume(id, {
      runId: mintRunId(),
      resumeScope: SCOPE,
      places: PLACES,
      approvers: { state: "absent" },
    });
  const KINDS: readonly {
    readonly kind: "decision" | "supersede" | "consume" | "fallback";
    readonly of: Partial<PendingApproval>;
    readonly granted: boolean;
    readonly settle: (store: Store, id: string) => Promise<unknown>;
    readonly state: Partial<PendingApproval>;
    readonly event: string;
  }[] = [
    {
      kind: "decision",
      of: {},
      granted: false,
      settle: (store, id) => store.decide(id, { choice: "deny", actor: {} }, ALLOW),
      state: { decision: "deny" },
      event: "decide",
    },
    {
      kind: "supersede",
      of: {},
      granted: true,
      settle: (store) => store.supersedeRun([RUN], { reason: "run-cancelled", via: "system" }),
      state: { supersededReason: "run-cancelled" },
      event: "supersede",
    },
    {
      kind: "supersede",
      of: {},
      granted: false,
      settle: (store) => store.supersedeRun([RUN], { reason: "run-cancelled", via: "system" }),
      state: { supersededReason: "run-cancelled" },
      event: "supersede",
    },
    {
      kind: "consume",
      of: {},
      granted: true,
      settle: spend,
      state: { decision: "grant", consumedAt: expect.any(String) as never },
      event: "consume",
    },
    {
      kind: "fallback",
      of: overdue("defer"),
      granted: false,
      settle: (store, id) => expect(fallBack(store, id)).rejects.toThrow("session-store:"),
      state: { ifUnanswered: "defer" },
      event: "defer",
    },
  ];
  const without = (field: string, by: string) => (text: string) =>
    text.replace(new RegExp(`"${field}":"[^"]+"`), by);
  const DAMAGE: readonly [string, (text: string) => string | undefined, string?][] = [
    ["cut short", (text) => text.slice(0, 20)],
    ["empty", () => ""],
    ["closed to this account", () => undefined],
    ["a deferral until no time", without("until", '"until":"soon"'), "fallback"],
    ["a deferral until a bare year", without("until", '"until":"2"'), "fallback"],
    ["a deferral without its time", without("until", '"x":1'), "fallback"],
  ];
  const CASES = KINDS.flatMap((each) =>
    DAMAGE.filter(([, , only]) => only === undefined || only === each.kind).map(
      ([how, damage]) =>
        [`${each.kind}${each.granted ? " of a grant" : ""}, ${how}`, each, damage] as const,
    ),
  );

  test.skipIf(root || process.platform === "win32").each(CASES)(
    "keeps its request from being decided, put off or spent, and no other one: %s",
    async (_, { kind, of, granted, settle, state, event }, damage) => {
      const at = tempRoot();
      const store = createPendingApprovalStore({ rootDir: at });
      const [p, beside] = [parked(of), parked({ runId: "run_other", binding: undefined as never })];
      await store.persist(p);
      if (granted) await grant(store, p.id);
      await store.persist(beside);
      await closing(at, ["file", "log"], () => settle(store, p.id));
      const file = claimFile(at, `${kind}/${p.id}`);
      const was = readFileSync(file, "utf8");
      const damaged = damage(was);
      expect(damaged).not.toBe(was);
      if (damaged === undefined) chmodSync(file, 0);
      else writeFileSync(file, damaged);

      const until = new Date(Date.now() + DAY).toISOString();
      for (const act of [
        () => grant(store, p.id),
        () => store.decide(p.id, { choice: "deny", actor: {} }, ALLOW),
        () => store.defer(p.id, { until, reason: "other", actor: {} }, ALLOW),
        () => spend(store, p.id),
        () => store.persist({ ...p, decision: "grant", consumedAt: until }),
      ]) {
        const failed = await act().then(
          (answer) => answer,
          (err: unknown) => err,
        );
        expect(failed).toBeInstanceOf(RequestClaimError);
        expect((failed as Error).message).toContain(p.id);
      }
      if (of.ifUnanswered !== undefined) {
        await expect(fallBack(store, p.id)).rejects.toBeInstanceOf(RequestClaimError);
      }
      for (const other of ["decision", "consume"]) {
        if (other !== kind && !(granted && other === "decision")) {
          expect(existsSync(claimFile(at, `${other}/${p.id}`))).toBe(false);
        }
      }
      expect(foldReadOnly(at).faults.map(({ id }) => id)).toEqual([p.id]);
      expect(await grant(store, beside.id)).toMatchObject({ outcome: "decided" });

      // Once it can be read again, it says what it said, and its line is added once.
      if (damaged === undefined) chmodSync(file, 0o600);
      else writeFileSync(file, was);
      for (const each of [pending(), pending()]) await store.persist(each);
      if (kind === "fallback") await fallBack(store, p.id);
      expect(recordOf(at, p.id)).toMatchObject(state);
      expect(events(at, p.id).filter((e) => e === event)).toEqual([event]);
    },
    20_000,
  );

  test("a request with a decision that can't be read can still be ended", async () => {
    const at = tempRoot();
    const store = createPendingApprovalStore({ rootDir: at });
    const p = parked();
    await store.persist(p);
    await grant(store, p.id);
    writeFileSync(claimFile(at, `decision/${p.id}`), "{");
    const done = await store.supersedeRun([RUN], { reason: "run-cancelled", via: "system" });
    expect(done).toEqual({ superseded: [p.id] });
    expect(recordOf(at, p.id).supersededReason).toBe("run-cancelled");
  });
});

describe("a grant that is ended while it is being spent", () => {
  test.each([
    ["before the spend's claim", "afterFold", "readable"],
    ["right after the spend's claim", "afterClaim", "readable"],
    ["right after the spend's claim, by a claim that can't be read", "afterClaim", "damaged"],
    ["right after it, and asked again", "afterClaim", "replaced"],
  ] as const)("is not spent: %s", async (_, seam, how) => {
    const at = tempRoot();
    const store = createPendingApprovalStore({ rootDir: at });
    const p = parked();
    await store.persist(p);
    await grant(store, p.id);
    const again = "appr_00000000000000b1";
    _setApprovalSeamsForTest({
      [seam]: () => {
        _setApprovalSeamsForTest(undefined);
        const claim = {
          ...(how === "replaced"
            ? { supersededBy: again, reason: "decided-in-error" }
            : { supersededBy: RUN, reason: "run-cancelled" }),
          parkedAt: new Date().toISOString(),
        };
        publishClaim(approvalsLedger(at), `supersede/${p.id}`, claim);
        if (how === "damaged") writeFileSync(claimFile(at, `supersede/${p.id}`), "{");
      },
    });
    const spend = () =>
      store.consume(p.id, {
        runId: mintRunId(),
        resumeScope: SCOPE,
        places: PLACES,
        approvers: { state: "absent" },
      });
    const answer = await spend();
    expect(answer).toMatchObject({ outcome: "refused", reason: "superseded" });
    expect((answer as { fresh?: PendingApproval }).fresh?.id).toBe(
      how === "replaced" ? again : (undefined as never),
    );
    // Nothing says it was spent, now or after the next writer.
    expect(existsSync(claimFile(at, `consume/${p.id}`))).toBe(false);
    await store.persist(pending());
    expect(recordOf(at, p.id).consumedAt).toBeUndefined();
    expect(events(at, p.id)).not.toContain("consume");
    if (how === "damaged") await expect(spend()).rejects.toBeInstanceOf(RequestClaimError);
    else expect(await spend()).toMatchObject({ outcome: "refused", reason: "superseded" });
  });
});

describe("a record whose lines can't be made", () => {
  const deep = `${"[".repeat(60_000)}${"]".repeat(60_000)}`;
  /** A request bound to the run whose places no digest can be made of. */
  const plant = (at: string, places: string, over: Partial<PendingApproval> = {}) => {
    const p = parked(over);
    const line = JSON.stringify({ ...p, places: "HERE" }).replace('"HERE"', places);
    appendFileSync(join(at, DEFAULT_APPROVALS_FILENAME), `${line}\n`);
    return p;
  };
  const DAMAGED: [string, string][] = [
    ["a number JSON has no word for", "[1e999]"],
    ["nested without end", deep],
  ];

  test.each(DAMAGED)("is its own trouble: %s", async (_, places) => {
    const at = tempRoot();
    const store = createPendingApprovalStore({ rootDir: at });
    const others = [parked(), parked(), parked()];
    for (const each of others.slice(0, 1)) await store.persist(each);
    const damaged = plant(at, places);
    for (const each of others.slice(1)) await store.persist(each);
    expect(await store.decide(damaged.id, { choice: "deny", actor: {} }, ALLOW)).toMatchObject({
      outcome: "decided",
      owed: expect.any(String),
    });
    expect(recordOf(at, damaged.id).decision).toBe("deny");
    expect(await grant(store, others[0]?.id as string)).toEqual({
      outcome: "decided",
      record: expect.objectContaining({ decision: "grant" }),
    });
    const second = plant(at, places);
    const done = await store.supersedeRun([RUN], { reason: "run-cancelled", via: "system" });
    expect([...done.superseded].sort()).toEqual([second, ...others].map(({ id }) => id).sort());
    await store.persist(pending());
    for (const { id } of others) expect(events(at, id).at(-1)).toBe("supersede");
    // Each is named once, with why.
    const named = said.mock.calls.map((call) => String(call[0]));
    expect(named).toHaveLength(2);
    for (const { id } of [damaged, second]) {
      expect(named.filter((line) => line.includes(id))).toHaveLength(1);
    }
  });

  test("is swept, retired and erased like any other", async () => {
    const places = "[1e999]";
    const old = { createdAt: new Date(Date.now() - 40 * DAY).toISOString() };
    const now = () => new Date();
    const at = tempRoot();
    const store = createPendingApprovalStore({ rootDir: at });
    const kept = parked();
    await store.persist(kept);
    const [stale, granted, waiting] = [
      plant(at, places, old),
      plant(at, places),
      plant(at, places),
    ];
    await grant(store, granted.id);
    const swept = await sweepApprovals(at, Date.now() - 30 * DAY, now);
    expect(swept.evictedIds).toEqual([stale.id]);
    expect(rendezvousLines(at).map((l) => l["id"])).toEqual([kept.id, granted.id, waiting.id]);
    // What its claim settled still holds, and is not in the file as if its line were in the log.
    expect(recordOf(at, granted.id).decision).toBe("grant");
    expect(rendezvousLines(at)[1]).not.toHaveProperty("decision");
    expect(events(at, granted.id)).toEqual([]);
    // As it is written now its lines can be made: the next writer adds them.
    await store.persist(pending({ sessionId: "sess_00000000000000bb" }));
    expect(events(at, granted.id)).toEqual(["decide"]);

    const retired = tempRoot();
    const before = createPendingApprovalStore({ rootDir: retired });
    await before.persist(parked());
    const open = [plant(retired, places), plant(retired, places)];
    await grant(before, (open[0] as PendingApproval).id);
    const { expired } = await expireOpenApprovals(retired, { reason: "retired", now });
    expect(expired).toHaveLength(3);
    for (const { id } of open) {
      expect(recordOf(retired, id).expiredAt).toBeDefined();
      expect((await grant(before, id)).outcome).not.toBe("decided");
    }
    expect(openApprovalsIn(retired, [SESSION], Date.now())).toEqual([]);

    const { evicted } = await evictSessionApprovals(at, [SESSION], now);
    expect([...evicted].sort()).toEqual([kept.id, granted.id, waiting.id].sort());
    expect(rendezvousLines(at)).toHaveLength(1);
  });

  // The request asked in its place, by this store or by a claim another writer made.
  const askAgain: [string, (store: Store, at: string, id: string) => Promise<string>][] = [
    [
      "by this store",
      async (store, _, id) => {
        const reason = { reason: "decided-in-error", actor: {} };
        const made = await store.supersede(id, reason, ALLOW);
        expect(made).toMatchObject({ outcome: "superseded", owed: expect.any(String) });
        return made.fresh?.id as string;
      },
    ],
    [
      "by another writer's claim",
      async (_, at, id) => {
        const supersededBy = "appr_00000000000000d1";
        const parkedAt = new Date().toISOString();
        const claim = { supersededBy, reason: "decided-in-error", parkedAt };
        expect(publishClaim(approvalsLedger(at), `supersede/${id}`, claim).ok).toBe(true);
        return supersededBy;
      },
    ],
  ];

  test.each(askAgain)(
    "and is asked again: a sweep keeps the new one, and its line comes after the log's: %s",
    async (_, ask) => {
      const at = tempRoot();
      const store = createPendingApprovalStore({ rootDir: at });
      const p = plant(at, "[1e999]");
      const fresh = await ask(store, at, p.id);
      const swept = await sweepApprovals(at, Date.now() - 30 * DAY, () => new Date());
      expect(swept.live.map(({ id }) => id)).toEqual([p.id, fresh]);
      // The file never holds what the log has no line of.
      expect(rendezvousLines(at).map((l) => l["id"])).toEqual([p.id]);
      expect(events(at, fresh)).toEqual([]);
      expect(openApprovalsIn(at, [SESSION], Date.now())).toEqual([fresh]);
      // As the file holds it now its lines can be made: the next writer parks it, sealed.
      await store.persist(pending());
      expect(events(at, p.id)).toEqual(["supersede"]);
      expect(events(at, fresh)).toEqual(["park"]);
      expect(rendezvousLines(at).find((l) => l["id"] === fresh)).toMatchObject({
        bindingDigest: expect.any(String),
        binding: { placesDigest: expect.any(String) },
      });
      await grant(store, fresh);
      const { places } = recordOf(at, fresh);
      const spend = { runId: RUN, resumeScope: SCOPE, places: places as never };
      expect(await store.consume(fresh, { ...spend, approvers: { state: "absent" } })).toEqual({
        outcome: "consumed",
        record: expect.objectContaining({ id: fresh }),
      });
    },
  );

  test.each(askAgain)(
    "and is asked again: no act writes the new one before it is parked: %s",
    async (_, ask) => {
      const at = tempRoot();
      const store = createPendingApprovalStore({ rootDir: at });
      const binding = { ...parked().binding, specHash: "sha256:a" } as never;
      const p = plant(at, "[1e999]", { binding });
      const fresh = await ask(store, at, p.id);
      const until = new Date(Date.now() + DAY).toISOString();
      const putOff = { until, reason: "other", actor: {} };
      const never = async (act: () => Promise<unknown>) => {
        await expect(act()).rejects.toThrow(`the lines of ${fresh} can't be made`);
        expect(rendezvousLines(at).map((l) => l["id"])).toEqual([p.id]);
        expect(events(at, fresh)).toEqual([]);
      };
      await never(() => store.defer(fresh, putOff, ALLOW));
      const { bindingDigest: _seal, ...asked } = recordOf(at, fresh);
      await never(() => store.persist(asked));
      // Decided, it is refused at the spend before a line of it is written, and nothing retires it.
      const spend = { runId: RUN, resumeScope: SCOPE, places: PLACES };
      expect(await grant(store, fresh)).toMatchObject({
        outcome: "decided",
        owed: expect.any(String),
      });
      for (const specHash of ["sha256:a", "sha256:b"]) {
        const now = { ...spend, specHash, approvers: { state: "absent" } } as const;
        await never(() => store.consume(fresh, now));
      }
      expect(existsSync(claimFile(at, `supersede/${fresh}`))).toBe(false);
      // Another request beside it is put off as ever.
      const other = parked();
      await store.persist(other);
      expect((await store.defer(other.id, putOff, ALLOW)).outcome).toBe("deferred");
    },
  );

  test("and is asked again: one that has a line of its own outlives the old one, damaged or not", async () => {
    const at = tempRoot();
    const store = createPendingApprovalStore({ rootDir: at });
    const p = parked({ createdAt: new Date(Date.now() - 40 * DAY).toISOString() });
    await store.persist(p);
    const supersededBy = "appr_00000000000000d2";
    const claim = { supersededBy, reason: "decided-in-error", parkedAt: new Date().toISOString() };
    expect(publishClaim(approvalsLedger(at), `supersede/${p.id}`, claim).ok).toBe(true);
    plant(at, "[1e999]", { id: supersededBy, supersedes: { id: p.id } });
    expect((await grant(store, supersededBy)).owed).toBeDefined();
    const swept = await sweepApprovals(at, Date.now() - 30 * DAY, () => new Date());
    expect(swept.evictedIds).toEqual([p.id]);
    expect(rendezvousLines(at).map((l) => l["id"])).toEqual([supersededBy]);
    expect(recordOf(at, supersededBy).decision).toBe("grant");
  });

  test("and is asked again: the new one is swept with it, and ended with its harness", async () => {
    const now = () => new Date();
    const old = { createdAt: new Date(Date.now() - 40 * DAY).toISOString() };
    for (const [, ask] of askAgain.slice(1)) {
      const at = tempRoot();
      const store = createPendingApprovalStore({ rootDir: at });
      const kept = parked();
      await store.persist(kept);
      const p = plant(at, "[1e999]", old);
      const fresh = await ask(store, at, p.id);
      const swept = await sweepApprovals(at, Date.now() - 30 * DAY, now);
      expect(swept.evictedIds).toEqual([p.id, fresh]);
      expect(swept.live.map(({ id }) => id)).toEqual([kept.id]);

      const retired = tempRoot();
      const before = createPendingApprovalStore({ rootDir: retired });
      const second = await ask(before, retired, plant(retired, "[1e999]").id);
      const { expired } = await expireOpenApprovals(retired, { reason: "retired", now });
      expect(expired).toEqual([second]);
      expect(openApprovalsIn(retired, [SESSION], Date.now())).toEqual([]);
      expect((await grant(before, second)).outcome).toBe("expired");
    }
  });

  test("what of it can't be written as JSON is left out when the file is rewritten", async () => {
    const at = tempRoot();
    const store = createPendingApprovalStore({ rootDir: at });
    const p = plant(at, '["deep"]');
    const isDeep = (value: unknown) => Array.isArray(value) && value[0] === "deep";
    const { stringify } = JSON;
    const written = spyOn(JSON, "stringify").mockImplementation(((value: unknown) => {
      // What the engine answers for a value nested deeper than its stack.
      if (isDeep(value) || isDeep((value as { places?: unknown } | null)?.places)) {
        throw new RangeError("Maximum call stack size exceeded.");
      }
      return stringify(value);
    }) as typeof JSON.stringify);
    try {
      await expireOpenApprovals(at, { reason: "retired", now: () => new Date() });
    } finally {
      written.mockRestore();
    }
    const [line] = rendezvousLines(at);
    expect(line).toMatchObject({ id: p.id, runId: RUN, expiredAt: expect.any(String) });
    expect(line).not.toHaveProperty("places");
    expect((await grant(store, p.id)).outcome).toBe("expired");
  });
});

describe("a decision log that can't be used", () => {
  const LOG = (at: string) => join(at, APPROVALS_DIRNAME, "decisions");
  const BLOCKED: [string, (at: string) => () => void][] = [
    [
      "a file in the place of its folder",
      (at) => {
        renameSync(LOG(at), `${LOG(at)}.kept`);
        writeFileSync(LOG(at), "");
        return () => {
          rmSync(LOG(at));
          renameSync(`${LOG(at)}.kept`, LOG(at));
        };
      },
    ],
    [
      "a folder in the place of its file",
      (at) => {
        const file = join(LOG(at), "000001.jsonl");
        renameSync(file, `${LOG(at)}.kept`);
        mkdirSync(file);
        return () => {
          rmSync(file, { recursive: true });
          renameSync(`${LOG(at)}.kept`, file);
        };
      },
    ],
    ...(root || process.platform === "win32"
      ? []
      : [
          [
            "its folder is closed",
            (at: string) => {
              chmodSync(LOG(at), 0);
              return () => chmodSync(LOG(at), 0o700);
            },
          ] as [string, (at: string) => () => void],
        ]),
  ];

  test.each(BLOCKED)("keeps no request from its claim: %s", async (_, block) => {
    const at = tempRoot();
    const store = createPendingApprovalStore({ rootDir: at });
    const all = [parked(), parked(), parked()];
    const [denied, spent, ended] = all as [PendingApproval, PendingApproval, PendingApproval];
    for (const each of all) await store.persist(each);
    await grant(store, spent.id);
    const open = block(at);
    const owed = expect.any(String);
    expect(await store.decide(denied.id, { choice: "deny", actor: {} }, ALLOW)).toMatchObject({
      outcome: "decided",
      owed,
    });
    expect(
      await store.consume(spent.id, {
        runId: mintRunId(),
        resumeScope: SCOPE,
        places: PLACES,
        approvers: { state: "absent" },
      }),
    ).toMatchObject({ outcome: "consumed", owed });
    expect(await store.supersedeRun([RUN], { reason: "run-cancelled", via: "system" })).toEqual({
      superseded: [ended.id],
      owed,
    });
    await expect(store.persist(pending())).rejects.toThrow("the decision log");
    open();
    await writeOwedLines(at);
    expect(events(at, denied.id)).toEqual(["park", "decide"]);
    expect(events(at, spent.id)).toEqual(["park", "decide", "consume"]);
    expect(events(at, ended.id)).toEqual(["park", "supersede"]);
  });

  test.skipIf(root || process.platform === "win32")(
    "an act that can make no claim fails, says why and changes nothing",
    async () => {
      const at = tempRoot();
      const store = createPendingApprovalStore({ rootDir: at });
      const p = parked();
      await store.persist(p);
      const folder = join(at, APPROVALS_DIRNAME);
      const before = logLines(at);
      chmodSync(folder, 0o500);
      const cancel = () => store.supersedeRun([RUN], { reason: "run-cancelled", via: "system" });
      for (const act of [() => grant(store, p.id), cancel, () => writeOwedLines(at)]) {
        await expect(act()).rejects.toThrow();
      }
      chmodSync(folder, 0o700);
      expect(logLines(at)).toEqual(before);
      expect(openApprovalsIn(at, [SESSION], Date.now())).toEqual([p.id]);
      expect(await cancel()).toEqual({ superseded: [p.id] });
    },
  );
});
