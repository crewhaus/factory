/**
 * Erasing a person removes their data everywhere CrewHaus keeps it. A fleet of three
 * harnesses: in A, the person used a profile in one conversation (its files, its approval
 * requests, an in-flight run, what it left in memory, wiki and working state, a retention
 * pin, the people records); B pulled a shared copy of a fact captured there; C shares the
 * same words with no grant. Every item is gone or named as residue, another person's records
 * are intact, the dry run writes nothing, and a run stopped after any step finishes.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import { createContinuityStore } from "@crewhaus/continuity-store";
import { mintId } from "@crewhaus/control-contract";
import {
  append,
  ensureDigestKey,
  readTouchedSessions,
  runsLedger,
  takeNudgeMarkers,
} from "@crewhaus/control-records";
import {
  SHARED_DIR_DEFAULT,
  type SharedMemory,
  applyPull,
  memoryContentHash,
  planPull,
} from "@crewhaus/harness-lifecycle/knowledge-sync";
import { KNOWLEDGE_INDEX_REL, KNOWLEDGE_PROJECTION, buildShard } from "@crewhaus/knowledge-index";
import { createMemoryStore } from "@crewhaus/memory-store";
import {
  APPROVALS_DIGEST_KEY_FILE,
  createPendingApprovalStore,
  foldReadOnly,
  hashApprovalInput,
  supersedeErasedApprovals,
} from "@crewhaus/session-store";
import { isCredentialKey } from "@crewhaus/spec-patch";
import { LOG_MAX_BYTES } from "@crewhaus/tool-safety/regular-file";
import { createWikiStore } from "@crewhaus/wiki-store";
import { createPeopleAdmin } from "./admin";
import { type ErasureHarnessRow, RunNotCancelledError } from "./erasure";
import { fixture, ok, removeFolderLink, removeTempDirs, scan } from "./test-helpers";

afterAll(removeTempDirs);

const MARKER = ["PLANTED", "person", "7711"].join("-");
const CAPTURED = `${MARKER} prefers mornings`;
const S1 = "sess_00000000000000a1";
const S2 = "sess_00000000000000a2";
const PLAIN = "sess_00000000000000b3";

const tree = (roots: readonly string[]): string => {
  const hash = createHash("sha256");
  const walk = (dir: string): void => {
    let names: string[];
    try {
      names = readdirSync(dir).sort();
    } catch {
      return;
    }
    for (const name of names) {
      const path = join(dir, name);
      const st = statSync(path);
      if (st.isDirectory()) walk(path);
      else hash.update(`${path}\n${st.mtimeMs}\n`).update(readFileSync(path));
    }
  };
  for (const root of roots) walk(root);
  return hash.digest("hex");
};

const jsonl = (path: string, rows: readonly unknown[]): void => {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, rows.map((row) => `${JSON.stringify(row)}\n`).join(""));
};

/**
 * The fleet, with one profile used in harness A and another person's in A too. `onStep` is
 * called after each step outside the vault, and `vaultStep` after each of the vault's own.
 */
async function fleet(onStep?: (step: string) => void, vaultStep?: (step: string) => void) {
  const f = await fixture(vaultStep !== undefined ? { onStep: vaultStep } : {});
  const root = join(f.hangarRoot, "..", "fleet");
  const [dirA, dirB, dirC] = ["alpha", "beta", "gamma"].map((name) => join(root, name)) as [
    string,
    string,
    string,
  ];
  for (const dir of [dirA, dirB, dirC])
    mkdirSync(join(dir, ".crewhaus", "sessions"), { recursive: true });
  const [A, B, C] = [
    "hrn_00000000000000a1",
    "hrn_00000000000000b2",
    "hrn_00000000000000c3",
  ] as const;
  const rows: ErasureHarnessRow[] = [
    { hrn: A, dir: dirA, name: "alpha" },
    { hrn: B, dir: dirB, name: "beta" },
    { hrn: C, dir: dirC, name: "gamma" },
  ];

  const sam = ok(await f.admin.createPerson({ kind: "personal", label: "Sam" })).person;
  const dana = ok(await f.admin.createPerson({ kind: "personal", label: "Dana" })).person;
  ok(await f.admin.addClaim(sam, { area: "comm", value: "Short updates." }));
  const [grant, other] = [mintId("pgr"), mintId("pgr")];
  for (const [pgr, person] of [
    [grant, sam],
    [other, dana],
  ] as const) {
    jsonl(join(f.vaultRoot, "grants", `${pgr}.json`), [{ pgr, person, harness: A }]);
    mkdirSync(join(f.vaultRoot, "harnesses", A, "packs"), { recursive: true });
    writeFileSync(join(f.vaultRoot, "harnesses", A, "packs", `${pgr}.sealed`), "{}\n");
  }

  // Harness A: the conversation that used Sam's profile, and Dana's.
  const crewhaus = join(dirA, ".crewhaus");
  const sessions = join(crewhaus, "sessions");
  const run = mintId("run");
  jsonl(join(crewhaus, "run", "control", "people", "touched.jsonl"), [
    { v: 1, at: "2026-11-20T00:00:00.000Z", session: S1, run, grant, rev: 1 },
    { v: 1, at: "2026-11-20T00:00:00.000Z", session: S2, grant: other, rev: 1 },
  ]);
  for (const pgr of [grant, other]) {
    jsonl(join(crewhaus, "run", "control", "people", "inbox", pgr, "000001.jsonl"), [{}]);
  }
  // Each log's own `people_projected` line names the grant its conversation used, as the
  // touched rows do: one rule, whichever record survived. The plain one used none.
  const projectedUnder = new Map<string, string>([
    [S1, grant],
    [S2, other],
  ]);
  for (const id of [S1, S2, PLAIN]) {
    const used = projectedUnder.get(id);
    jsonl(join(sessions, `${id}.jsonl`), [
      ...(used !== undefined ? [{ kind: "people_projected", payload: { grant: used } }] : []),
      { kind: "user_message", payload: { content: `${MARKER} ${id}` } },
    ]);
    jsonl(join(sessions, `${id}.json`), [{ id, name: "a call", target: "cli" }]);
    jsonl(join(sessions, `${id}.events.jsonl`), [{ kind: "trace" }]);
  }
  jsonl(join(crewhaus, "sessions-index", `${S1}.json`), [{ sessionId: S1, outcome: MARKER }]);
  append(runsLedger(dirA), {
    id: run,
    state: "running",
    session: S1,
    at: "2026-11-20T00:00:00.000Z",
  });
  const approvals = createPendingApprovalStore({ rootDir: sessions });
  const ask = (sessionId: string, note: string) => ({
    id: `appr_${createHash("sha256").update(note).digest("hex").slice(0, 16)}`,
    toolName: "send_note",
    inputHash: hashApprovalInput("send_note", { note }),
    input: { note },
    runId: "run_abcd1234",
    sessionId,
    surface: "single-turn",
    createdAt: "2026-11-12T08:00:00.000Z",
  });
  const pending = ask(S1, `${MARKER} pending`);
  const granted = ask(S1, `${MARKER} granted`);
  const theirs = ask(S2, "Dana's request");
  for (const record of [pending, granted, theirs]) await approvals.persist(record as never);
  await approvals.decide(
    granted.id,
    { choice: "grant", actor: {} },
    { authorize: () => ({ ok: true }) },
  );
  const facts = createMemoryStore({ specName: "bot", rootDir: join(crewhaus, "memories") });
  const captured = await facts.remember(CAPTURED, ["crm"], { provenance: { sessionId: S1 } });
  const older = await facts.remember(`${MARKER} once said evenings`, [], {
    provenance: { sessionId: S1 },
  });
  await facts.forget(older.id);
  await facts.compact();
  const kept = await facts.remember("Invoices go out on Mondays", [], {
    provenance: { sessionId: PLAIN },
  });
  await createWikiStore({ specName: "bot", rootDir: join(crewhaus, "wiki") }).write({
    slug: "about",
    title: "About",
    body: `${MARKER} in the wiki`,
    createdBy: { sessionId: S1 },
  });
  await createContinuityStore({
    specName: "bot",
    rootDir: join(crewhaus, "state"),
    sessionRootDir: sessions,
  }).appendRequirement({ text: `${MARKER} call back`, source: { sessionId: S1, turn: 1 } });
  writeFileSync(
    join(crewhaus, "retention.json"),
    JSON.stringify({
      version: 1,
      pins: [S1, S2],
      auditWindows: [
        { frameworkId: "soc2", controlId: "CC6.1", expiresAt: "2099-01-01T00:00:00Z" },
      ],
    }),
  );
  await ensureDigestKey(dirA);
  writeFileSync(join(dirA, "crewhaus.yaml"), "name: bot\ntarget: cli\n");

  // The shared store, B's pulled copy and C's line of the same words.
  const sharedDir = join(root, SHARED_DIR_DEFAULT);
  const line = (harness: string, fact: string): SharedMemory => ({
    contentHash: memoryContentHash(CAPTURED, ["crm"]),
    text: CAPTURED,
    tags: ["crm"],
    provenance: { harness, pushedAt: "2026-11-21T00:00:00.000Z" },
    origin: { harness, fact },
  });
  jsonl(join(sharedDir, "memories.jsonl"), [
    line(basename(dirA), captured.id),
    line("gamma", "mem_00000000000000c1"),
  ]);
  await applyPull(
    dirB,
    planPull({
      sharedMemories: [line(basename(dirA), captured.id)],
      sharedFragments: [],
      harnessMemoryHashes: new Set(),
      harnessFragmentHashes: new Set(),
    }),
    () => new Date("2026-11-22T00:00:00.000Z"),
    { specName: "seller" },
  );

  // A default backup (nothing to record) and one kept with people records, and an export.
  ok(
    (await f.vault.appendRetained({ at: "2026-11-23T00:00:00.000Z", kind: "backup", hrn: A }))
      ? { ok: true as const, value: true }
      : { ok: false as const, message: "no vault", reason: "no-vault" },
  );
  ok(await f.admin.writeExport(sam, {}, { path: join(f.hangarRoot, "..", "sam.json") }));

  const calls = { cancel: [] as string[], supersede: [] as string[] };
  const ports: {
    harnesses: () => readonly ErasureHarnessRow[];
    cancelRun: (hrn: string, id: string) => Promise<void>;
    supersede: (
      hrn: string,
      decisions: readonly string[],
      reason: "people-erased",
    ) => Promise<void>;
    sessionRootOf?: (dir: string) => string | undefined;
    hangarRoot: string;
    mayManage: () => boolean;
    onStep?: (step: string) => void | Promise<void>;
  } = {
    harnesses: () => rows,
    cancelRun: async (hrn: string, id: string) => {
      calls.cancel.push(`${hrn}/${id}`);
      append(runsLedger(dirA), { id, state: "cancelled", session: S1 });
    },
    supersede: async (hrn: string, decisions: readonly string[], reason: "people-erased") => {
      calls.supersede.push(`${hrn}/${[...decisions].sort().join("+")}/${reason}`);
    },
    hangarRoot: f.hangarRoot,
    mayManage: () => true,
    ...(onStep !== undefined ? { onStep } : {}),
  };
  const admin = createPeopleAdmin({
    vault: f.vault,
    receipts: f.receipts,
    actor: f.owner,
    now: f.clock.now,
    erasure: ports,
  });
  return {
    ...f,
    admin,
    ports,
    root,
    dirA,
    dirB,
    dirC,
    sharedDir,
    sessions,
    crewhaus,
    sam,
    dana,
    grant,
    other,
    run,
    pending,
    granted,
    theirs,
    captured: captured.id,
    older: older.id,
    kept: kept.id,
    calls,
    A,
    rows,
  };
}

/** What is left after an erasure, as assertions. */
async function expectErased(s: Awaited<ReturnType<typeof fleet>>): Promise<void> {
  for (const ext of [".jsonl", ".json", ".events.jsonl"]) {
    expect(existsSync(join(s.sessions, `${S1}${ext}`))).toBe(false);
    expect(existsSync(join(s.sessions, `${S2}${ext}`))).toBe(true);
  }
  expect(existsSync(join(s.crewhaus, "sessions-index", `${S1}.json`))).toBe(false);
  const touched = readFileSync(
    join(s.crewhaus, "run", "control", "people", "touched.jsonl"),
    "utf8",
  );
  expect(touched).toContain(S2);
  // The erased conversation keeps one row, its id alone: a log written again under its id
  // still counts as one that used a profile.
  const rows = touched
    .split("\n")
    .filter((l) => l !== "")
    .map((l) => JSON.parse(l) as Record<string, unknown>);
  expect(rows.filter((r) => r["session"] === S1)).toEqual([
    { v: 1, at: "2026-11-20T00:00:00.000Z", session: S1 },
  ]);
  expect(touched).not.toContain(s.grant);
  expect(touched).not.toContain(s.run);
  expect(readTouchedSessions(s.dirA).sessions).toContain(S1);
  expect(existsSync(join(s.crewhaus, "run", "control", "people", "inbox", s.grant))).toBe(false);
  expect(existsSync(join(s.crewhaus, "run", "control", "people", "inbox", s.other))).toBe(true);
  expect(existsSync(join(s.vaultRoot, "grants", `${s.grant}.json`))).toBe(false);
  expect(existsSync(join(s.vaultRoot, "harnesses", s.A, "packs", `${s.grant}.sealed`))).toBe(false);
  expect(existsSync(join(s.vaultRoot, "grants", `${s.other}.json`))).toBe(true);
  const pins = JSON.parse(readFileSync(join(s.crewhaus, "retention.json"), "utf8")) as {
    pins: string[];
    auditWindows: unknown[];
  };
  expect(pins.pins).toEqual([S2]);
  expect(pins.auditWindows).toHaveLength(1);
  const rendezvous = readFileSync(join(s.sessions, "approvals.jsonl"), "utf8");
  expect(rendezvous).not.toContain(MARKER);
  expect(rendezvous).toContain(s.theirs.id);
  const live = (
    await createMemoryStore({ specName: "bot", rootDir: join(s.crewhaus, "memories") }).list()
  ).map((i) => i.entry.id);
  expect(live).toEqual([s.kept]);
  expect(scan([join(s.crewhaus, "memories")], MARKER).hits).toEqual([]);
  expect(scan([join(s.crewhaus, "wiki")], MARKER).hits).toEqual([]);
  expect(scan([join(s.crewhaus, "state")], MARKER).hits).toEqual([]);
  // B's pulled copy is gone; C's own line of the same words stays.
  expect(scan([join(s.dirB, ".crewhaus")], MARKER).hits).toEqual([]);
  const shared = readFileSync(join(s.sharedDir, "memories.jsonl"), "utf8")
    .split("\n")
    .filter((l) => l !== "")
    .map((l) => JSON.parse(l) as SharedMemory);
  expect(shared.map((l) => l.origin?.harness)).toEqual(["gamma"]);
  expect(s.vault.row(s.sam)).toBeUndefined();
  expect(s.vault.row(s.dana)?.state).toBe("active");
}

describe("erasing a person", () => {
  test("removes their data everywhere, names what stays, and keeps a content-free record", async () => {
    const s = await fleet();
    const keyBefore = readFileSync(
      join(s.dirA, ".crewhaus", "run", "control", "keys", "digest.key"),
      "utf8",
    );
    const approvalsKeyBefore = readFileSync(join(s.sessions, APPROVALS_DIGEST_KEY_FILE), "utf8");
    const roots = [s.root, s.hangarRoot];
    const before = tree(roots);
    const plan = ok(await s.admin.planErasure(s.sam));
    // The dry run writes nothing anywhere.
    expect(tree(roots)).toBe(before);
    expect(plan.planDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(plan.stores).toEqual({
      conversations: 1,
      "conversation-files": 3,
      "fact-archive": 2,
      facts: 1,
      "people-records": 3,
      pins: 1,
      "pulled-copies": 1,
      requests: 2,
      "runs-in-flight": 1,
      "session-summaries": 1,
      "shared-store": 1,
      "wiki-versions": 1,
      "working-memory": 1,
    });
    const codes = plan.residue.map((r) => r.code);
    expect(codes).toEqual(
      expect.arrayContaining(["downloaded-export", "included-backup", "shared-other-harness"]),
    );
    expect(plan.residue).toContainEqual({
      code: "shared-other-harness",
      hrn: s.A,
      harness: "gamma",
    });
    expect(plan.residue).toContainEqual(
      expect.objectContaining({
        code: "included-backup",
        at: "2026-11-23T00:00:00.000Z",
        hrn: s.A,
      }),
    );

    const done = ok(await s.admin.runErasure(s.sam, { nonce: plan.nonce, confirm: "Sam" }));
    expect(done.residue).toEqual(plan.residue);
    await expectErased(s);
    expect(s.calls.cancel).toEqual([`${s.A}/${s.run}`]);
    // One call names all that is open in a harness.
    const both = [s.pending.id, s.granted.id].sort().join("+");
    expect(s.calls.supersede).toEqual([`${s.A}/${both}/people-erased`]);
    // Both of A's digest keys were replaced.
    expect(
      readFileSync(join(s.dirA, ".crewhaus", "run", "control", "keys", "digest.key"), "utf8"),
    ).not.toBe(keyBefore);
    expect(readFileSync(join(s.sessions, APPROVALS_DIGEST_KEY_FILE), "utf8")).not.toBe(
      approvalsKeyBefore,
    );
    // The record of it, and the receipt, hold no word of it.
    const [row] = s.vault.readErasures();
    expect(row?.cmd).toMatch(/^cmd_/);
    expect(row?.stores).toEqual(plan.stores);
    expect(scan([s.vaultRoot, join(s.hangarRoot, "control")], MARKER).hits).toEqual([]);
    expect(scan([s.vaultRoot, join(s.hangarRoot, "control")], "Short updates").hits).toEqual([]);
    expect(scan([join(s.crewhaus, "run", "knowledge")], MARKER).hits).toEqual([]);
    const receipt = s.receiptsNow().find((r) => r.kind === "people.erasure.run");
    expect(receipt?.state).toBe("succeeded");
    expect(receipt?.id).toBe(row?.cmd);
  }, 30_000);

  test("a request that can't be ended keeps no other one open, and the erasure ends it when run again", async () => {
    const s = await fleet();
    s.ports.supersede = async (_, decisions, reason) => {
      await supersedeErasedApprovals(s.sessions, decisions, () => new Date(), reason);
    };
    const plan = ok(await s.admin.planErasure(s.sam));
    const blocked = join(s.sessions, "approvals.d", "claims", "supersede", `${s.pending.id}.json`);
    mkdirSync(blocked, { recursive: true });
    const run = s.admin.runErasure(s.sam, { nonce: plan.nonce, confirm: "Sam" });
    await expect(run).rejects.toThrow(s.pending.id);
    const reasonOf = (id: string) =>
      foldReadOnly(s.sessions).records.find((r) => r.id === id)?.supersededReason;
    expect([reasonOf(s.pending.id), reasonOf(s.granted.id)]).toEqual([undefined, "people-erased"]);
    rmSync(blocked, { recursive: true });
    const again = ok(await s.admin.planErasure(s.sam));
    expect(again.resuming).toBe(true);
    ok(await s.admin.runErasure(s.sam, { nonce: again.nonce, confirm: "Sam" }));
    await expectErased(s);
  }, 30_000);

  test("a fact captured in the conversation after the dry run refuses the run, erasing nothing", async () => {
    const s = await fleet();
    const plan = ok(await s.admin.planErasure(s.sam));
    await createMemoryStore({ specName: "bot", rootDir: join(s.crewhaus, "memories") }).remember(
      "said after the dry run",
      [],
      { provenance: { sessionId: S1 } },
    );
    const before = tree([s.root, s.vaultRoot]);
    expect(await s.admin.runErasure(s.sam, { nonce: plan.nonce, confirm: "Sam" })).toEqual(
      expect.objectContaining({ ok: false, reason: "inventory-changed" }),
    );
    expect(tree([s.root, s.vaultRoot])).toBe(before);
    expect(s.vault.row(s.sam)?.state).toBe("active");
  }, 30_000);

  test("a run bound to the dry run's digest refuses one that does not match", async () => {
    const s = await fleet();
    const plan = ok(await s.admin.planErasure(s.sam));
    expect(
      await s.admin.runErasure(s.sam, { nonce: plan.nonce, confirm: "Sam", expect: "00000000" }),
    ).toEqual(expect.objectContaining({ ok: false, reason: "inventory-changed" }));
    expect(s.vault.row(s.sam)?.state).toBe("active");
    ok(
      await s.admin.runErasure(s.sam, {
        nonce: plan.nonce,
        confirm: "Sam",
        expect: (plan.planDigest as string).slice(0, 12),
      }),
    );
    expect(s.vault.row(s.sam)).toBeUndefined();
  }, 30_000);

  test("the search index of a harness it reached is built again, under the replaced key", async () => {
    const built: string[] = [];
    // The seam runs during the erasure, after the fleet exists.
    const s = await fleet(async (step) => {
      // An index built after the knowledge erasure, before the keys are replaced.
      if (step === "records:hrn_00000000000000a1") {
        await buildShard({ harnessDir: s.dirA, hrn: s.A, hangarRoot: s.hangarRoot });
        built.push(step);
      }
    });
    const shard = join(s.hangarRoot, KNOWLEDGE_INDEX_REL, s.A);
    const plan = ok(await s.admin.planErasure(s.sam));
    ok(await s.admin.runErasure(s.sam, { nonce: plan.nonce, confirm: "Sam" }));
    expect(built).toHaveLength(1);
    expect(existsSync(shard)).toBe(false);
    expect(takeNudgeMarkers(s.hangarRoot, [KNOWLEDGE_PROJECTION])).toContain(s.A);
  }, 30_000);

  test("an erasure stopped after any step finishes from its mark when run again", async () => {
    const outside = [
      "grants",
      "runs:hrn_00000000000000a1",
      "requests:hrn_00000000000000a1",
      "knowledge:hrn_00000000000000a1",
      "sessions:hrn_00000000000000a1",
      "pins:hrn_00000000000000a1",
      "records:hrn_00000000000000a1",
      "keys:hrn_00000000000000a1",
    ];
    const inVault = ["marked", "key-deleted", "records-deleted", "space-key-rotated", "recorded"];
    for (const stop of [...outside, ...inVault]) {
      let armed = false;
      const stopAt = (step: string): void => {
        if (armed && step === stop) {
          armed = false;
          throw new Error(`stopped after ${step}`);
        }
      };
      const s = outside.includes(stop) ? await fleet(stopAt) : await fleet(undefined, stopAt);
      const plan = ok(await s.admin.planErasure(s.sam));
      armed = true;
      await expect(
        s.admin.runErasure(s.sam, { nonce: plan.nonce, confirm: "Sam" }),
      ).rejects.toThrow(`stopped after ${stop}`);
      expect(s.vault.row(s.sam)?.state).toBe("erasing");
      const again = ok(await s.admin.planErasure(s.sam));
      expect(again.resuming).toBe(true);
      ok(await s.admin.runErasure(s.sam, { nonce: "", confirm: "" }));
      await expectErased(s);
      expect(s.vault.readErasures()).toHaveLength(1);
    }
    // Slow by construction: thirteen fleets, each stopped once and then finished.
  }, 240_000);
});

describe("an erasure that cannot reach a harness", () => {
  test("a harness gone from the registry when it resumes keeps the profile marked, until it is back", async () => {
    let stop = false;
    const s = await fleet((step) => {
      if (stop && step === "grants") {
        stop = false;
        throw new Error("stopped after grants");
      }
    });
    const plan = ok(await s.admin.planErasure(s.sam));
    stop = true;
    await expect(s.admin.runErasure(s.sam, { nonce: plan.nonce, confirm: "Sam" })).rejects.toThrow(
      "stopped after grants",
    );
    // The registry lists no harness now.
    s.ports.harnesses = () => [];
    await expect(s.admin.runErasure(s.sam, { nonce: "", confirm: "" })).rejects.toThrow(
      `(${s.A}) is not registered here`,
    );
    expect(s.vault.row(s.sam)?.state).toBe("erasing");
    expect(existsSync(join(s.sessions, `${S1}.jsonl`))).toBe(true);
    expect(s.vault.readErasures()).toEqual([]);
    // A registry that cannot be read stops it the same way.
    s.ports.harnesses = () => {
      throw new Error("the harness registry could not be read");
    };
    await expect(s.admin.runErasure(s.sam, { nonce: "", confirm: "" })).rejects.toThrow(
      "could not be read",
    );
    expect(s.vault.row(s.sam)?.state).toBe("erasing");
    // Registered again, it finishes.
    s.ports.harnesses = () => s.rows;
    ok(await s.admin.runErasure(s.sam, { nonce: "", confirm: "" }));
    await expectErased(s);
  }, 30_000);

  test("a registered harness whose folder is not there: the dry run names it, and the run refuses, marking nothing", async () => {
    const s = await fleet();
    s.ports.harnesses = () =>
      s.rows.map((row) => (row.hrn === s.A ? { ...row, dir: join(s.root, "unmounted") } : row));
    const plan = ok(await s.admin.planErasure(s.sam));
    expect(plan.residue).toContainEqual({ code: "unread-harness", hrn: s.A });
    expect(await s.admin.runErasure(s.sam, { nonce: plan.nonce, confirm: "Sam" })).toEqual(
      expect.objectContaining({ ok: false, reason: "unreadable" }),
    );
    expect(s.vault.row(s.sam)?.state).toBe("active");
    expect(existsSync(join(s.vaultRoot, "grants", `${s.grant}.json`))).toBe(true);
  }, 30_000);

  test("records of who was where that can't be read stop the run, on the first try and on a later one", async () => {
    let stop = false;
    const s = await fleet((step) => {
      if (stop && step === "grants") {
        stop = false;
        throw new Error("stopped after grants");
      }
    });
    const touched = join(s.crewhaus, "run", "control", "people", "touched.jsonl");
    const size = statSync(touched).size;
    // Past the limit: a regular file that is not read, and that may name the person.
    truncateSync(touched, LOG_MAX_BYTES + 1);
    const plan = ok(await s.admin.planErasure(s.sam));
    expect(plan.residue).toContainEqual({ code: "unread-harness", hrn: s.A });
    expect(await s.admin.runErasure(s.sam, { nonce: plan.nonce, confirm: "Sam" })).toEqual(
      expect.objectContaining({ ok: false, reason: "unreadable" }),
    );
    expect(s.vault.row(s.sam)?.state).toBe("active");
    truncateSync(touched, size);
    const readable = ok(await s.admin.planErasure(s.sam));
    stop = true;
    await expect(
      s.admin.runErasure(s.sam, { nonce: readable.nonce, confirm: "Sam" }),
    ).rejects.toThrow("stopped after grants");
    // A later try goes by the mark, and stops where it would have to read this file.
    truncateSync(touched, LOG_MAX_BYTES + 1);
    expect(ok(await s.admin.planErasure(s.sam)).resuming).toBe(true);
    await expect(s.admin.runErasure(s.sam, { nonce: "", confirm: "" })).rejects.toThrow(
      /part of what the harness \S+ keeps could not be read, so it was not erased/,
    );
    expect(s.vault.row(s.sam)?.state).toBe("erasing");
    truncateSync(touched, size);
    ok(await s.admin.runErasure(s.sam, { nonce: "", confirm: "" }));
    await expectErased(s);
  }, 30_000);

  test("a session root linked out of the harness is never acted through", async () => {
    const s = await fleet();
    // A's session root is a link to another harness's.
    const victim = join(s.root, "victim", ".crewhaus", "sessions");
    mkdirSync(join(victim, ".."), { recursive: true });
    renameSync(s.sessions, victim);
    symlinkSync(victim, s.sessions);
    const before = tree([victim]);
    const plan = ok(await s.admin.planErasure(s.sam));
    expect(plan.residue).toContainEqual({ code: "unread-harness", hrn: s.A });
    expect(await s.admin.runErasure(s.sam, { nonce: plan.nonce, confirm: "Sam" })).toEqual(
      expect.objectContaining({ ok: false, reason: "unreadable" }),
    );
    expect(tree([victim])).toBe(before);
    expect(s.vault.row(s.sam)?.state).toBe("active");
  }, 30_000);

  test("a trash kept behind a link stops the run before anything is marked", async () => {
    const s = await fleet();
    const elsewhere = join(s.root, "elsewhere");
    mkdirSync(elsewhere);
    const trash = join(s.dirA, ".crewhaus", "trash");
    rmSync(trash, { recursive: true, force: true });
    symlinkSync(elsewhere, trash);
    const plan = ok(await s.admin.planErasure(s.sam));
    expect(plan.residue).toContainEqual({ code: "unread-harness", hrn: s.A });
    expect(await s.admin.runErasure(s.sam, { nonce: plan.nonce, confirm: "Sam" })).toEqual(
      expect.objectContaining({ ok: false, reason: "unreadable" }),
    );
    expect(s.vault.row(s.sam)?.state).toBe("active");
  }, 30_000);

  test("so does a log, or proofs, of a conversation behind a link", async () => {
    for (const rel of [`sessions/${S1}.jsonl`, "proofs"]) {
      const s = await fleet();
      const path = join(s.crewhaus, rel);
      const elsewhere = join(s.root, "elsewhere");
      if (existsSync(path)) renameSync(path, elsewhere);
      else mkdirSync(elsewhere);
      symlinkSync(elsewhere, path);
      const before = tree([elsewhere]);
      const plan = ok(await s.admin.planErasure(s.sam));
      expect(plan.residue).toContainEqual({ code: "unread-harness", hrn: s.A });
      expect(await s.admin.runErasure(s.sam, { nonce: plan.nonce, confirm: "Sam" })).toEqual(
        expect.objectContaining({ ok: false, reason: "unreadable" }),
      );
      expect(s.vault.row(s.sam)?.state).toBe("active");
      expect(tree([elsewhere])).toBe(before);
    }
  }, 30_000);

  test("one already marked stops at a trash behind a link, and finishes once it is back", async () => {
    let stop = true;
    const s = await fleet((step) => {
      if (stop && step === "grants") {
        stop = false;
        throw new Error("stopped after grants");
      }
    });
    const plan = ok(await s.admin.planErasure(s.sam));
    await expect(s.admin.runErasure(s.sam, { nonce: plan.nonce, confirm: "Sam" })).rejects.toThrow(
      "stopped after grants",
    );
    const trash = join(s.dirA, ".crewhaus", "trash");
    const elsewhere = join(s.root, "elsewhere");
    if (existsSync(trash)) renameSync(trash, elsewhere);
    else mkdirSync(elsewhere);
    symlinkSync(elsewhere, trash);
    await expect(s.admin.runErasure(s.sam, { nonce: "", confirm: "" })).rejects.toThrow(
      "could not be read, so it was not erased",
    );
    expect(s.vault.row(s.sam)?.state).toBe("erasing");
    expect(existsSync(join(s.sessions, `${S1}.jsonl`))).toBe(true);
    removeFolderLink(trash);
    renameSync(elsewhere, trash);
    ok(await s.admin.runErasure(s.sam, { nonce: "", confirm: "" }));
    await expectErased(s);
  }, 30_000);

  test("a session root the harness moved inside its folder is the one erased", async () => {
    const s = await fleet();
    const moved = join(s.dirA, "data", "sessions");
    mkdirSync(join(moved, ".."), { recursive: true });
    renameSync(s.sessions, moved);
    // An empty default root, as a harness that moved its root may still have.
    mkdirSync(s.sessions, { recursive: true });
    s.ports.sessionRootOf = (dir) => (dir === s.dirA ? moved : join(dir, ".crewhaus", "sessions"));
    const keyBefore = readFileSync(join(moved, APPROVALS_DIGEST_KEY_FILE), "utf8");
    const plan = ok(await s.admin.planErasure(s.sam));
    expect(plan.stores["conversation-files"]).toBe(3);
    expect(plan.stores["requests"]).toBe(2);
    ok(await s.admin.runErasure(s.sam, { nonce: plan.nonce, confirm: "Sam" }));
    for (const ext of [".jsonl", ".json", ".events.jsonl"]) {
      expect(existsSync(join(moved, `${S1}${ext}`))).toBe(false);
      expect(existsSync(join(moved, `${S2}${ext}`))).toBe(true);
    }
    expect(readFileSync(join(moved, "approvals.jsonl"), "utf8")).not.toContain(MARKER);
    expect(readFileSync(join(moved, APPROVALS_DIGEST_KEY_FILE), "utf8")).not.toBe(keyBefore);
  }, 30_000);
});

describe("what an erasure reaches in a harness", () => {
  test("runs of every classified family, and a sub-agent's conversation, are erased", async () => {
    const s = await fleet();
    const CHILD = "sess_00000000000000c4";
    const touched = join(s.crewhaus, "run", "control", "people", "touched.jsonl");
    writeFileSync(
      touched,
      `${readFileSync(touched, "utf8")}${JSON.stringify({ v: 1, at: "2026-11-20T00:00:00.000Z", session: S1, run: "grun_0123456789abcdef", grant: s.grant, rev: 1 })}\n`,
    );
    append(runsLedger(s.dirA), {
      id: "run_abc",
      state: "succeeded",
      session: S1,
      at: "2026-11-20T00:00:00.000Z",
    });
    writeFileSync(
      join(s.sessions, `${S1}.jsonl`),
      `${readFileSync(join(s.sessions, `${S1}.jsonl`), "utf8")}${JSON.stringify({ kind: "sub_agent_start", payload: { name: "helper", childSessionId: CHILD } })}\n`,
    );
    jsonl(join(s.sessions, `${CHILD}.jsonl`), [
      { kind: "user_message", payload: { content: `${MARKER} passed down` } },
    ]);
    const plan = ok(await s.admin.planErasure(s.sam));
    expect(plan.stores["conversations"]).toBe(2);
    ok(await s.admin.runErasure(s.sam, { nonce: plan.nonce, confirm: "Sam" }));
    expect(existsSync(join(s.sessions, `${CHILD}.jsonl`))).toBe(false);
    await expectErased(s);
  }, 30_000);

  test("a run whose cancel did not succeed stops the erasure, and it finishes once the run stopped", async () => {
    const s = await fleet();
    const cancel = s.ports.cancelRun;
    s.ports.cancelRun = async () => {
      throw new RunNotCancelledError("the run could not be cancelled");
    };
    const plan = ok(await s.admin.planErasure(s.sam));
    await expect(s.admin.runErasure(s.sam, { nonce: plan.nonce, confirm: "Sam" })).rejects.toThrow(
      "could not be cancelled",
    );
    expect(s.vault.row(s.sam)?.state).toBe("erasing");
    expect(existsSync(join(s.sessions, `${S1}.jsonl`))).toBe(true);
    // A cancel that answers but leaves the run going stops it too.
    s.ports.cancelRun = async () => undefined;
    await expect(s.admin.runErasure(s.sam, { nonce: "", confirm: "" })).rejects.toThrow(
      "has not stopped yet",
    );
    expect(existsSync(join(s.sessions, `${S1}.jsonl`))).toBe(true);
    s.ports.cancelRun = cancel;
    ok(await s.admin.runErasure(s.sam, { nonce: "", confirm: "" }));
    await expectErased(s);
  }, 30_000);

  test("a harness the profile was granted on and never used in keeps its digest keys", async () => {
    const s = await fleet();
    const unused = mintId("pgr");
    jsonl(join(s.vaultRoot, "grants", `${unused}.json`), [
      { pgr: unused, person: s.sam, harness: "hrn_00000000000000c3" },
    ]);
    await ensureDigestKey(s.dirC);
    const keyOf = (dir: string) =>
      readFileSync(join(dir, ".crewhaus", "run", "control", "keys", "digest.key"), "utf8");
    const before = keyOf(s.dirC);
    const plan = ok(await s.admin.planErasure(s.sam));
    ok(await s.admin.runErasure(s.sam, { nonce: plan.nonce, confirm: "Sam" }));
    expect(keyOf(s.dirC)).toBe(before);
    await expectErased(s);
  }, 30_000);
});

describe("the erasure's own field names", () => {
  test("none is one the masker hides", () => {
    for (const name of [
      "planDigest",
      "cmd",
      "reach",
      "stores",
      "grants",
      "sessions",
      "runs",
      "decisions",
      "hrn",
      "harness",
      "kind",
      "at",
      "inFlight",
      "files",
      "pins",
      "records",
      "rows",
      "inboxes",
      "door",
      "unread",
      "truncated",
      "harnesses",
      "cancelRun",
      "supersede",
      "redact",
      "hangarRoot",
      "actor",
      "mayManage",
      "onStep",
      "expect",
      "includePeople",
      "peopleLeftOut",
      "peopleArtifactsLeftOut",
      "sessionRootOf",
      "blocked",
      "stateDir",
      "dedupeKeyFile",
      "undetermined",
      "contained",
    ]) {
      expect({ name, masked: isCredentialKey(name) }).toEqual({ name, masked: false });
    }
  });
});
