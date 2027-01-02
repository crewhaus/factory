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
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  rmdirSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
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
import { type Vault, type VaultObservation, openVault } from "@crewhaus/people/vault";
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
import { type ErasureHarnessRow, RunNotCancelledError, rootDigestOf } from "./erasure";
import { ErasureStoppedError } from "./grants";
import {
  MODES_IGNORED,
  beforeWrite,
  damageNotes,
  filesUnder,
  fixture,
  ok,
  readIndex,
  readPack,
  removeFolderLink,
  removeTempDirs,
  scan,
  withMode,
} from "./test-helpers";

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
      "reach:hrn_00000000000000a1",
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
    // Slow by construction: fourteen fleets, each stopped once and then finished.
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

  test("a log that can't say who ran in it stops the run, and the dry run names the harness", async () => {
    const s = await fleet();
    const log = join(s.sessions, `${PLAIN}.jsonl`);
    const whole = readFileSync(log, "utf8");
    writeFileSync(log, `{"kind":"run_stamp\n${whole}`);
    const line = { code: "unread-harness", hrn: s.A } as const;
    const plan = ok(await s.admin.planErasure(s.sam));
    expect(plan.residue).toContainEqual(line);
    expect(await s.admin.runErasure(s.sam, { nonce: plan.nonce, confirm: "Sam" })).toEqual(
      expect.objectContaining({ ok: false, reason: "unreadable" }),
    );
    expect(s.vault.row(s.sam)?.state).toBe("active");
    writeFileSync(log, whole);
    expect(ok(await s.admin.planErasure(s.sam)).residue).not.toContainEqual(line);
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

describe("an erasure and what a harness learned", () => {
  const BETA = "hrn_00000000000000b2";
  const learned = (s: Awaited<ReturnType<typeof fleet>>) =>
    scan([join(s.crewhaus, "memories")], MARKER).hits.length > 0;
  /** Sam's profile, given to the harness that holds the copy too, and its erasure. */
  const both = async () => {
    const s = await fleet();
    const grant = mintId("pgr");
    const file = join(s.vaultRoot, "grants", `${grant}.json`);
    jsonl(file, [{ pgr: grant, person: s.sam, harness: BETA }]);
    const plan = ok(await s.admin.planErasure(s.sam));
    const run = () => s.admin.runErasure(s.sam, { nonce: plan.nonce, confirm: "Sam" });
    return { s, run, away: `${s.dirB}-away` };
  };
  const held = (where: string): string =>
    `what the harness alpha learned from this profile may have been copied to ${where}, which can't be looked in now`;

  test("goes only while each harness it was given to can be looked in for a copy", async () => {
    for (const registered of [true, false]) {
      const { s, run, away } = await both();
      const row = s.rows[1] as ErasureHarnessRow;
      s.ports.onStep = (step) => {
        if (step !== "grants") return;
        if (registered) renameSync(s.dirB, away);
        else s.rows.splice(1, 1);
      };
      await expect(run()).rejects.toThrow(held(registered ? "beta" : BETA));
      expect(learned(s)).toBe(true);
      s.ports.onStep = () => {};
      if (registered) renameSync(away, s.dirB);
      else s.rows.push(row);
      ok(await run());
      await expectErased(s);
    }
  }, 40_000); // two erasures, each run twice

  test("also when that harness was finished before", async () => {
    const { s, run, away } = await both();
    const cancel = s.ports.cancelRun;
    s.ports.cancelRun = async () => {};
    await expect(run()).rejects.toThrow("has not stopped yet");
    expect(s.vault.row(s.sam)?.erasure?.reach?.map((on) => on.done)).toEqual([undefined, true]);
    s.ports.cancelRun = cancel;
    renameSync(s.dirB, away);
    await expect(run()).rejects.toThrow(held("beta"));
    expect(learned(s)).toBe(true);
    renameSync(away, s.dirB);
    ok(await run());
    await expectErased(s);
  }, 20_000); // an erasure run three times

  /** Modes hold neither on Windows nor for root. */
  const modesHold = process.platform !== "win32" && process.getuid?.() !== 0;
  const memoriesOf = (dir: string) => join(dir, ".crewhaus", "memories");

  test.if(modesHold)(
    "nor while one of them is here and can't be read",
    async () => {
      const { s, run } = await both();
      const closed = memoriesOf(s.dirB);
      s.ports.onStep = (step) => {
        if (step === "grants") chmodSync(closed, 0o000);
      };
      try {
        await expect(run()).rejects.toThrow(held("beta"));
        expect(learned(s)).toBe(true);
      } finally {
        chmodSync(closed, 0o700);
      }
      s.ports.onStep = () => {};
      ok(await run());
      await expectErased(s);
      // Known before anything is marked, that stops the run there.
      const { s: next } = await both();
      chmodSync(memoriesOf(next.dirB), 0o000);
      try {
        const plan = ok(await next.admin.planErasure(next.sam));
        expect(plan.residue).toContainEqual({ code: "unread-harness", hrn: BETA } as never);
        const refused = await next.admin.runErasure(next.sam, {
          nonce: plan.nonce,
          confirm: "Sam",
        });
        expect(refused).toMatchObject({ ok: false });
        expect(next.vault.row(next.sam)?.state).toBe("active");
      } finally {
        chmodSync(memoriesOf(next.dirB), 0o700);
      }
    },
    40_000,
  ); // two fleets, an erasure run twice and one that is refused

  test.if(modesHold)(
    "and stays while a copy can't be deleted",
    async () => {
      const { s, run } = await both();
      const kept = memoriesOf(s.dirB);
      s.ports.onStep = (step) => {
        if (step === "grants") chmodSync(kept, 0o500);
      };
      try {
        await expect(run()).rejects.toThrow(
          "could not erase pulled-copies, facts of the harness alpha (in beta)",
        );
        expect(learned(s)).toBe(true);
      } finally {
        chmodSync(kept, 0o700);
      }
      s.ports.onStep = () => {};
      ok(await run());
      await expectErased(s);
    },
    20_000,
  ); // an erasure run twice

  test("a shared store that is a link holds nothing up and is named", async () => {
    const { s, run } = await both();
    s.ports.onStep = (step) => {
      if (step !== "grants") return;
      renameSync(s.sharedDir, `${s.sharedDir}-real`);
      symlinkSync(`${s.sharedDir}-real`, s.sharedDir);
    };
    const { residue } = ok(await run());
    expect(residue).toContainEqual({ code: "unread-stores", hrn: s.A } as never);
    expect(learned(s)).toBe(false);
  }, 20_000);

  test.if(modesHold)(
    "what could not be searched stays named, also once it can be",
    async () => {
      const { s, run } = await both();
      const [real, summaries] = [`${s.sharedDir}-real`, join(s.crewhaus, "sessions-index")];
      s.ports.onStep = (step) => {
        if (step !== "grants") return;
        renameSync(s.sharedDir, real);
        symlinkSync(real, s.sharedDir);
        chmodSync(summaries, 0o500);
      };
      try {
        await expect(run()).rejects.toThrow(
          "could not erase session-summaries of the harness alpha;",
        );
        expect(learned(s)).toBe(false);
      } finally {
        chmodSync(summaries, 0o700);
      }
      s.ports.onStep = () => {};
      rmSync(s.sharedDir);
      renameSync(real, s.sharedDir);
      const { residue } = ok(await run());
      expect(residue).toContainEqual({ code: "unread-stores", hrn: s.A } as never);
    },
    20_000,
  ); // an erasure run twice

  test.if(modesHold)(
    "and stays while its line in the shared store can't be deleted",
    async () => {
      const { s, run } = await both();
      s.ports.onStep = (step) => {
        if (step === "grants") chmodSync(s.sharedDir, 0o500);
      };
      try {
        await expect(run()).rejects.toThrow(
          "shared-store, facts of the harness alpha (in the shared",
        );
        expect(learned(s)).toBe(true);
      } finally {
        chmodSync(s.sharedDir, 0o700);
      }
      s.ports.onStep = () => {};
      ok(await run());
      await expectErased(s);
    },
    20_000,
  ); // an erasure run twice

  test.if(modesHold)(
    "a closed harness it was not given to does not refuse the run",
    async () => {
      const s = await fleet();
      chmodSync(memoriesOf(s.dirB), 0o000);
      try {
        const plan = ok(await s.admin.planErasure(s.sam));
        ok(await s.admin.runErasure(s.sam, { nonce: plan.nonce, confirm: "Sam" }));
      } finally {
        chmodSync(memoriesOf(s.dirB), 0o700);
      }
    },
    20_000,
  );

  test("one it was not given to, and that is away, holds nothing up and is named", async () => {
    const s = await fleet((step) => {
      if (step === "grants") renameSync(s.dirB, `${s.dirB}-away`);
    });
    const plan = ok(await s.admin.planErasure(s.sam));
    const { residue } = ok(await s.admin.runErasure(s.sam, { nonce: plan.nonce, confirm: "Sam" }));
    expect(residue.filter(({ code }) => code === "unread-stores")).toEqual([
      { code: "unread-stores", hrn: s.A },
    ]);
    expect(learned(s)).toBe(false);
  }, 20_000);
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

  test("so is what a later run of that sub-agent's conversation started, by the log that says who ran there", async () => {
    const s = await fleet();
    const [CHILD, NEXT, STARTER] = ["c4", "c5", "c6"].map((end) => `sess_00000000000000${end}`) as [
      string,
      string,
      string,
    ];
    const logOf = (id: string) => join(s.sessions, `${id}.jsonl`);
    const start = (childRunId: string) => ({
      kind: "sub_agent_start",
      payload: { name: "helper", childSessionId: CHILD, childRunId },
    });
    const later = mintId("run");
    writeFileSync(
      logOf(S1),
      `${readFileSync(logOf(S1), "utf8")}${JSON.stringify(start(mintId("run")))}\n`,
    );
    jsonl(logOf(STARTER), [start(later)]);
    jsonl(logOf(NEXT), [
      { kind: "run_stamp", payload: { run: mintId("run"), parent: later } },
      { kind: "user_message", payload: { content: `${MARKER} passed on` } },
    ]);
    const plan = ok(await s.admin.planErasure(s.sam));
    // Nothing is left of the one between: its log is gone.
    expect(plan.stores["conversations"]).toBe(2);
    ok(await s.admin.runErasure(s.sam, { nonce: plan.nonce, confirm: "Sam" }));
    expect([NEXT, STARTER].map((id) => existsSync(logOf(id)))).toEqual([false, true]);
    await expectErased(s);
  }, 30_000); // a grant's keys, and an erasure

  test("an article that doesn't say which conversation wrote it stays, and is named to who asks and in no record", async () => {
    const s = await fleet();
    const store = createWikiStore({ specName: "bot", rootDir: join(s.crewhaus, "wiki") });
    await store.write({
      slug: "about-sam",
      title: "T",
      body: "left here",
      createdBy: { sessionId: S1 },
    });
    const file = join(store.path(), "articles", "about-sam.md");
    writeFileSync(
      file,
      readFileSync(file, "utf8").replace(/createdBy:\n {2}sessionId: .*/, "createdBy:"),
    );
    const line = { code: "unnamed-writers", hrn: s.A, articles: ["about-sam"] } as const;
    const plan = ok(await s.admin.planErasure(s.sam));
    expect(plan.residue).toContainEqual(line);
    const done = ok(await s.admin.runErasure(s.sam, { nonce: plan.nonce, confirm: "Sam" }));
    expect(done.residue).toContainEqual(line);
    expect((await store.get("about-sam"))?.body).toBe("left here");
    const kept = JSON.stringify(s.vault.readErasures());
    expect([kept.includes("unnamed-writers"), kept.includes("about-sam")]).toEqual([true, false]);
  }, 30_000); // a grant's keys, and an erasure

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

/**
 * One harness that two people each gave a real grant, with one conversation that used Sam's.
 * Lighter than the fleet, for tests that stop an erasure many times.
 */
async function shared() {
  const f = await fixture();
  const hrn = "hrn_00000000000000d4";
  const dir = join(f.hangarRoot, "..", "one");
  const sessions = join(dir, ".crewhaus", "sessions");
  mkdirSync(sessions, { recursive: true });
  const touchedFile = join(dir, ".crewhaus", "run", "control", "people", "touched.jsonl");
  const own = f.as(f.owner);
  /** Let `harness` use a profile, whether it is registered here or not. */
  const give = async (person: string, harness: string): Promise<string> =>
    ok(
      await own.createGrant(person, {
        harness,
        slot: "asker",
        purposes: ["communication"],
        processing: { mode: "this-computer" },
      }),
    ).grant;
  const join1 = async (label: string) => {
    const person = ok(await own.createPerson({ kind: "personal", label })).person;
    ok(await own.addClaim(person, { area: "comm", value: `${label} likes short updates.` }));
    return { person, grant: await give(person, hrn) };
  };
  /** One more line in the harness's record of who was where. */
  const touch = (line: string): void => {
    mkdirSync(join(touchedFile, ".."), { recursive: true });
    const before = existsSync(touchedFile) ? readFileSync(touchedFile, "utf8") : "";
    writeFileSync(touchedFile, `${before}${line}\n`);
  };
  const talk = (session: string, grant: string, run?: string): void => {
    jsonl(join(sessions, `${session}.jsonl`), [
      { kind: "user_message", payload: { content: "x" } },
    ]);
    touch(
      JSON.stringify({
        v: 1,
        at: "2026-11-12T08:00:00.000Z",
        session,
        ...(run !== undefined ? { run } : {}),
        grant,
        rev: 1,
      }),
    );
  };
  const calls = { cancel: [] as string[], supersede: [] as string[] };
  /** Where the harness is said to keep its conversations. */
  const place: { sessions: string | undefined } = { sessions };
  const rows: ErasureHarnessRow[] = [{ hrn, dir, name: "one" }];
  const ports = {
    sessionRootOf: (_dir: string): string | undefined => place.sessions,
    harnesses: (): readonly ErasureHarnessRow[] => rows,
    cancelRun: async (_hrn: string, id: string): Promise<void> => {
      calls.cancel.push(id);
      append(runsLedger(dir), { id, state: "cancelled" });
    },
    supersede: async (_hrn: string, decisions: readonly string[]): Promise<void> => {
      calls.supersede.push(...decisions);
    },
    hangarRoot: f.hangarRoot,
    mayManage: () => true,
  };
  const adminOver = (vault: Vault, onStep?: (step: string) => void, actor = f.owner) =>
    createPeopleAdmin({
      vault,
      receipts: f.receipts,
      actor,
      now: f.clock.now,
      erasure: { ...ports, ...(onStep !== undefined ? { onStep } : {}) },
    });
  const observed = (observe: (event: VaultObservation) => void): Vault => {
    const vault = openVault({
      root: f.vaultRoot,
      secrets: f.secrets,
      now: f.clock.now,
      observe,
    });
    if (!vault.ok) throw new Error(vault.reason);
    return vault;
  };
  const packOf = (grant: string): string =>
    join(f.vaultRoot, "harnesses", hrn, "packs", `${grant}.sealed`);
  const grantFile = (grant: string): string => join(f.vaultRoot, "grants", `${grant}.json`);
  /** Erase Sam, or whoever `person` is, through `admin`. */
  const erase = async (admin: ReturnType<typeof adminOver>, person: string, label = "Sam") => {
    const plan = ok(await admin.planErasure(person));
    return admin.runErasure(
      person,
      plan.resuming ? { nonce: "", confirm: "" } : { nonce: plan.nonce, confirm: label },
    );
  };
  return {
    ...f,
    hrn,
    dir,
    sessions,
    touchedFile,
    own,
    joined: join1,
    give,
    touch,
    talk,
    calls,
    place,
    rows,
    ports,
    adminOver,
    observed,
    packOf,
    grantFile,
    erase,
  };
}

describe("an erased person's place in a harness", () => {
  test("no pack and no index names them, and another person's grant there is untouched", async () => {
    const s = await shared();
    const sam = await s.joined("Sam");
    const dana = await s.joined("Dana");
    expect(await readIndex(s, s.hrn)).toEqual([sam.grant, dana.grant].sort());
    const before = readFileSync(s.packOf(dana.grant), "utf8");
    ok(await s.erase(s.adminOver(s.vault), sam.person));
    expect(await readIndex(s, s.hrn)).toEqual([dana.grant]);
    expect(existsSync(s.packOf(sam.grant))).toBe(false);
    expect(existsSync(s.grantFile(sam.grant))).toBe(false);
    expect(readFileSync(s.packOf(dana.grant), "utf8")).toBe(before);
    // The last person's erasure leaves the harness no index at all.
    ok(await s.erase(s.adminOver(s.vault), dana.person, "Dana"));
    expect(await readIndex(s, s.hrn)).toBeUndefined();
  }, 20_000); // two grants, two erasures

  test("so too after an erasure stopped at any file write and run again", async () => {
    const s = await shared();
    const dana = await s.joined("Dana");
    let stopped = 0;
    for (let k = 1; ; k += 1) {
      const sam = await s.joined("Sam");
      const theirs = readFileSync(s.packOf(dana.grant), "utf8");
      let writes = 0;
      let threw = false;
      const admin = s.adminOver(
        s.observed((event) => {
          if (event.op !== "write") return;
          writes += 1;
          if (writes !== k) return;
          threw = true;
          throw new Error(`stopped at write ${k}`);
        }),
      );
      try {
        await s.erase(admin, sam.person);
      } catch (err) {
        expect((err as Error).message).toBe(`stopped at write ${k}`);
      }
      // From the write that marks the profile on, the harness reads none of their notes.
      if (k === 1) expect(s.vault.row(sam.person)?.state).toBe("erasing");
      expect(existsSync(s.packOf(sam.grant))).toBe(false);
      if (s.vault.row(sam.person) !== undefined) {
        ok(await s.erase(s.adminOver(s.vault), sam.person));
      }
      expect(s.vault.row(sam.person)).toBeUndefined();
      expect(existsSync(s.grantFile(sam.grant))).toBe(false);
      expect({ k, index: await readIndex(s, s.hrn) }).toEqual({ k, index: [dana.grant] });
      expect(readFileSync(s.packOf(dana.grant), "utf8")).toBe(theirs);
      if (!threw) break;
      stopped += 1;
    }
    expect(stopped).toBeGreaterThanOrEqual(4);
    // Slow by construction: one profile, grant and erasure for each file an erasure writes.
  }, 120_000);

  test("the grant files go only once the index is written without them", async () => {
    const s = await shared();
    const sam = await s.joined("Sam");
    const dana = await s.joined("Dana");
    const index = join(s.vaultRoot, "harnesses", s.hrn, "index.sealed");
    // A folder where the index belongs: it can be neither written nor deleted.
    rmSync(index);
    mkdirSync(index);
    expect((await s.erase(s.adminOver(s.vault), sam.person)).ok).toBe(false);
    expect(s.vault.row(sam.person)?.state).toBe("erasing");
    expect(existsSync(s.grantFile(sam.grant))).toBe(true);
    rmSync(index, { recursive: true });
    ok(await s.erase(s.adminOver(s.vault), sam.person));
    expect(existsSync(s.grantFile(sam.grant))).toBe(false);
    expect(await readIndex(s, s.hrn)).toEqual([dana.grant]);
  }, 20_000); // two grants, one erasure run twice

  test("another person's notes that can't be opened do not stop the erasure", async () => {
    const s = await shared();
    const sam = await s.joined("Sam");
    const dana = await s.joined("Dana");
    damageNotes(s.vaultRoot, dana.person);
    ok(await s.erase(s.adminOver(s.vault), sam.person));
    expect(s.vault.row(sam.person)).toBeUndefined();
    expect(await readIndex(s, s.hrn)).toEqual([dana.grant]);
  }, 20_000); // two grants, one erasure
});

describe("an erasure and a harness's files that can't be reached", () => {
  const OTHER = "hrn_00000000000000f5";

  test.skipIf(MODES_IGNORED)(
    "with a pack that can't be deleted, nothing is marked, and it runs once it can be",
    async () => {
      const s = await shared();
      const sam = await s.joined("Sam");
      const folder = join(s.vaultRoot, "harnesses", s.hrn);
      for (const [path, mode] of [
        [join(folder, "packs"), 0o600],
        [join(folder, "packs"), 0o500],
        [folder, 0o000],
      ] as const) {
        const answer = await withMode(path, mode, () => s.erase(s.adminOver(s.vault), sam.person));
        expect({ mode, answer }).toEqual({
          mode,
          answer: expect.objectContaining({ ok: false, reason: "unreadable" }),
        });
        expect(s.vault.row(sam.person)?.state).toBe("active");
        expect((await readPack(s, s.hrn, sam.grant, 1)).notes).toHaveLength(1);
      }
      ok(await s.erase(s.adminOver(s.vault), sam.person));
      expect(existsSync(s.packOf(sam.grant))).toBe(false);
      expect(await readIndex(s, s.hrn)).toBeUndefined();
    },
    20_000, // a dry run and a run for each mode
  );

  test.skipIf(MODES_IGNORED)(
    "once marked, it stops with the grant file in place, and finishes later",
    async () => {
      const s = await shared();
      const sam = await s.joined("Sam");
      const folder = join(s.vaultRoot, "harnesses", s.hrn);
      const vault = s.observed((event) => {
        if (event.op === "write" && event.file.endsWith("/index.json")) chmodSync(folder, 0o000);
      });
      const plan = ok(await s.adminOver(vault).planErasure(sam.person));
      const input = { nonce: plan.nonce, confirm: "Sam" };
      expect(await s.adminOver(vault).runErasure(sam.person, input)).toMatchObject({
        ok: false,
        reason: "unreadable",
      });
      chmodSync(folder, 0o700);
      expect(s.vault.row(sam.person)?.state).toBe("erasing");
      expect(existsSync(s.grantFile(sam.grant))).toBe(true);
      ok(await s.erase(s.adminOver(s.vault), sam.person));
      expect(existsSync(s.grantFile(sam.grant))).toBe(false);
      expect(await readIndex(s, s.hrn)).toBeUndefined();
    },
    20_000, // a grant's keys, and an erasure run twice
  );

  test("stopped before the mark by one harness, it builds the other's pack again", async () => {
    const s = await shared();
    const sam = await s.joined("Sam");
    await s.give(sam.person, OTHER);
    const packs = join(s.vaultRoot, "harnesses", OTHER, "packs");
    const aside = join(s.hangarRoot, "..", "aside");
    renameSync(packs, aside);
    symlinkSync(aside, packs);
    const stopped = await s.erase(s.adminOver(s.vault), sam.person);
    expect(stopped).toMatchObject({ ok: false, reason: "unsafe-path" });
    expect(stopped).not.toHaveProperty("notBuilt");
    expect(s.vault.row(sam.person)?.state).toBe("active");
    const { notes } = await readPack(s, s.hrn, sam.grant, 1);
    expect(notes.map((n) => n.value)).toEqual(["Sam likes short updates."]);
    // One that can't be built again beside it is named.
    const dana = await s.joined("Dana");
    damageNotes(s.vaultRoot, dana.person);
    expect(await s.erase(s.adminOver(s.vault), sam.person)).toMatchObject({
      ok: false,
      reason: "unsafe-path",
      notBuilt: [s.hrn],
    });
    removeFolderLink(packs);
    renameSync(aside, packs);
    ok(await s.erase(s.adminOver(s.vault), sam.person));
  }, 20_000); // three grants, three erasures

  test("a changed profile names the harness that could not be built again", async () => {
    const s = await shared();
    const sam = await s.joined("Sam");
    const dana = await s.joined("Dana");
    const vault = beforeWrite(s.vault, async () => {
      ok(await s.own.addClaim(sam.person, { area: "comm", value: "Likes tea." }));
      damageNotes(s.vaultRoot, dana.person);
    });
    expect(await s.erase(s.adminOver(vault), sam.person)).toMatchObject({
      ok: false,
      reason: "inventory-changed",
      notBuilt: [s.hrn],
    });
    expect(s.vault.row(sam.person)?.state).toBe("active");
    const receipt = s.receiptsNow().find((r) => r.kind === "people.erasure.run");
    expect(receipt?.state).toBe("rejected");
    expect(receipt?.effects).toEqual([{ kind: "packs", status: "failed", observed: s.hrn }]);
  }, 20_000); // two grants and their keys

  test("a grant on a harness that is not registered here goes too, and only that one", async () => {
    const s = await shared();
    const sam = await s.joined("Sam");
    const dana = await s.joined("Dana");
    const [mine, theirs] = [await s.give(sam.person, OTHER), await s.give(dana.person, OTHER)];
    expect(await readIndex(s, OTHER)).toEqual([mine, theirs].sort());
    ok(await s.erase(s.adminOver(s.vault), sam.person));
    expect(await readIndex(s, OTHER)).toEqual([theirs]);
    expect(readdirSync(join(s.vaultRoot, "harnesses", OTHER, "packs"))).toEqual([
      `${theirs}.sealed`,
    ]);
    expect(existsSync(s.grantFile(mine))).toBe(false);
  }, 20_000); // four grants, one erasure

  test("a grant whose file is gone leaves every index too, and one that can't be sealed is deleted", async () => {
    for (const custody of ["readable", "unreadable"] as const) {
      const s = await shared();
      const sam = await s.joined("Sam");
      const dana = await s.joined("Dana");
      const [mine, theirs] = [await s.give(sam.person, OTHER), await s.give(dana.person, OTHER)];
      // Its file and its pack are gone, and only the index still names it.
      rmSync(s.grantFile(mine));
      rmSync(join(s.vaultRoot, "harnesses", OTHER, "packs", `${mine}.sealed`));
      expect(await readIndex(s, OTHER)).toEqual([mine, theirs].sort());
      const slot = [...s.secrets.items.keys()].find((name) => name.includes(OTHER)) as string;
      const value = s.secrets.items.get(slot) as string;
      if (custody === "unreadable") s.secrets.items.set(slot, "damaged");
      const done = ok(await s.erase(s.adminOver(s.vault), sam.person));
      s.secrets.items.set(slot, value);
      const effects = s.receiptsNow().find((r) => r.kind === "people.erasure.run")?.effects;
      const failed = { kind: "index", status: "failed", observed: OTHER } as const;
      if (custody === "readable") {
        expect(await readIndex(s, OTHER)).toEqual([theirs]);
        expect(done).not.toHaveProperty("notIndexed");
        expect(effects).not.toContainEqual(failed);
      } else {
        expect(await readIndex(s, OTHER)).toBeUndefined();
        expect(done.notIndexed).toEqual([OTHER]);
        expect(effects).toContainEqual(failed);
      }
      expect(await readIndex(s, s.hrn)).toEqual([dana.grant]);
    }
  }, 40_000); // two vaults, each with four grants and an erasure

  test("a pack folder of another harness that can't be cleared stops it before the mark", async () => {
    const s = await shared();
    const sam = await s.joined("Sam");
    const packs = join(s.vaultRoot, "harnesses", OTHER, "packs");
    mkdirSync(join(packs, ".."), { recursive: true });
    const aside = join(s.hangarRoot, "..", "aside");
    mkdirSync(aside);
    symlinkSync(aside, packs);
    expect(await s.erase(s.adminOver(s.vault), sam.person)).toMatchObject({
      ok: false,
      reason: "unsafe-path",
    });
    expect(s.vault.row(sam.person)?.state).toBe("active");
    expect((await readPack(s, s.hrn, sam.grant, 1)).notes).toHaveLength(1);
    removeFolderLink(packs);
    ok(await s.erase(s.adminOver(s.vault), sam.person));
  }, 20_000); // a grant's keys, and an erasure run twice

  test("a grant file that can't be read is named before anything is marked", async () => {
    const s = await shared();
    const sam = await s.joined("Sam");
    const lost = mintId("pgr");
    writeFileSync(s.grantFile(lost), "{");
    const answer = await s.erase(s.adminOver(s.vault), sam.person);
    expect(answer).toMatchObject({ ok: false, reason: "unreadable" });
    const detail = answer.ok ? "" : answer.detail;
    expect(detail).toContain(`Repair grants/${lost}.json, or restore it from a backup`);
    expect(detail).toContain(`crewhaus people revoke ${lost}`);
    expect(detail).toContain("an erasure can't find the conversations that used a grant");
    expect(s.vault.row(sam.person)?.state).toBe("active");
    // Whoever has the profile and not the vault learns that a file can't be read, not which.
    const other = mintId("prn");
    const index = filesUnder(join(s.vaultRoot, "spaces")).find((p) => p.endsWith("index.json"));
    const doc = JSON.parse(readFileSync(index as string, "utf8")) as { rows: { owner: string }[] };
    for (const row of doc.rows) row.owner = other;
    writeFileSync(index as string, JSON.stringify(doc));
    const theirs = await s.erase(s.adminOver(s.vault, undefined, other), sam.person);
    expect(theirs).toMatchObject({ ok: false, reason: "unreadable" });
    expect(JSON.stringify(theirs)).not.toContain(lost);
  }, 20_000); // a grant's keys, and a dry run

  test("a grant file that can't be read once the profile is marked stops it until it can", async () => {
    const s = await shared();
    const sam = await s.joined("Sam");
    const dana = await s.joined("Dana");
    const [mine, theirs] = [await s.give(sam.person, OTHER), await s.give(dana.person, OTHER)];
    const whole = readFileSync(s.grantFile(mine), "utf8");
    const vault = s.observed((event) => {
      if (event.op !== "write" || !event.file.endsWith("/index.json")) return;
      writeFileSync(s.grantFile(mine), "{");
    });
    expect(await s.erase(s.adminOver(vault), sam.person)).toMatchObject({
      ok: false,
      reason: "unreadable",
      detail: expect.stringMatching(
        new RegExp(`A grant file can't be read.*Repair grants/${mine}.json, or restore it`),
      ),
    });
    expect(s.vault.row(sam.person)?.state).toBe("erasing");
    expect(existsSync(s.grantFile(sam.grant))).toBe(true);
    writeFileSync(s.grantFile(mine), whole);
    ok(await s.erase(s.adminOver(s.vault), sam.person));
    expect(await readIndex(s, OTHER)).toEqual([theirs]);
    expect(existsSync(s.grantFile(mine))).toBe(false);
  }, 20_000); // four grants, an erasure run twice

  test("a pack no record names goes as well, on every harness", async () => {
    const s = await shared();
    const sam = await s.joined("Sam");
    const dana = await s.joined("Dana");
    const pack = readFileSync(s.packOf(sam.grant));
    const packs = dirname(s.packOf(sam.grant));
    const elsewhere = join(s.vaultRoot, "harnesses", OTHER, "packs");
    const plant = (): void => {
      mkdirSync(elsewhere, { recursive: true });
      writeFileSync(join(packs, `.${sam.grant}.sealed.0123456789ab.tmp`), pack);
      writeFileSync(join(elsewhere, `${sam.grant}.sealed`), pack);
    };
    plant();
    // Gone when the mark lands, and once more after it, as a run that stopped there may
    // leave them.
    const atMark: string[] = [];
    const vault = s.observed((event) => {
      if (event.op !== "write" || !event.file.endsWith("/index.json")) return;
      if (atMark.length === 0)
        atMark.push(...readdirSync(packs), ...readdirSync(elsewhere), "marked");
      plant();
    });
    const plan = ok(await s.adminOver(vault).planErasure(sam.person));
    let armed = true;
    const admin = s.adminOver(vault, (step) => {
      if (!armed || step !== "grants") return;
      armed = false;
      expect(readdirSync(packs)).toEqual([`${dana.grant}.sealed`]);
      expect(readdirSync(elsewhere)).toEqual([]);
    });
    ok(await admin.runErasure(sam.person, { nonce: plan.nonce, confirm: "Sam" }));
    expect(armed).toBe(false);
    expect(atMark).toEqual([`${dana.grant}.sealed`, "marked"]);
  }, 20_000); // two grants, one erasure

  test("with conversations looked for where they are not, the dry run says so and nothing is marked", async () => {
    const s = await shared();
    const sam = await s.joined("Sam");
    s.talk(S1, sam.grant);
    s.place.sessions = join(s.dir, "data");
    const admin = s.adminOver(s.vault);
    const plan = ok(await admin.planErasure(sam.person));
    // Nothing was unreadable, and neither the dry run nor the refusal says so.
    expect(plan.residue.filter((r) => r.hrn === s.hrn)).toEqual([
      { code: "conversations-in-default", hrn: s.hrn },
    ]);
    expect(await admin.runErasure(sam.person, { nonce: plan.nonce, confirm: "Sam" })).toMatchObject(
      {
        ok: false,
        reason: "conversations-in-default",
        message: expect.stringMatching(
          /^Nothing was erased\. Conversations that used this profile are still in \.crewhaus\/sessions of one/,
        ),
      },
    );
    expect(s.vault.row(sam.person)?.state).toBe("active");
    s.place.sessions = s.sessions;
    ok(await s.erase(admin, sam.person));
    expect(existsSync(join(s.sessions, `${S1}.jsonl`))).toBe(false);
  }, 20_000); // a grant's keys, and an erasure
});

describe("an erasure and where a harness keeps its conversations", () => {
  /** Sam's profile, used in one conversation of a harness that keeps them in `data/sessions`. */
  const moved = async () => {
    const s = await shared();
    const sam = await s.joined("Sam");
    s.talk(S1, sam.grant);
    const data = join(s.dir, "data", "sessions");
    mkdirSync(join(data, ".."));
    renameSync(s.sessions, data);
    const log = join(data, `${S1}.jsonl`);
    return { s, sam, data, log };
  };

  /** A request of `S1` that waits in `sessionRoot`. */
  const waitingIn = async (sessionRoot: string): Promise<string> => {
    const id = `appr_${"e3".repeat(8)}`;
    await createPendingApprovalStore({ rootDir: sessionRoot }).persist({
      id,
      toolName: "send_note",
      inputHash: hashApprovalInput("send_note", {}),
      input: {},
      runId: "run_abcd1234",
      sessionId: S1,
      surface: "single-turn",
      createdAt: "2026-11-12T08:00:00.000Z",
    } as never);
    return id;
  };

  /** Answer that request with no. */
  const denied = (sessionRoot: string) => {
    const now = () => new Date("2026-11-12T09:00:00.000Z");
    return createPendingApprovalStore({ rootDir: sessionRoot, now }).decide(
      `appr_${"e3".repeat(8)}`,
      { choice: "deny", actor: {} },
      { authorize: () => ({ ok: true }) },
    );
  };

  /** An `onStep` that stops at `step` once. */
  const stopOnce = (step: string) => {
    let armed = true;
    return (at: string): void => {
      if (!armed || at !== step) return;
      armed = false;
      throw new Error(`stopped after ${step}`);
    };
  };

  const elsewhereIn = (residue: readonly { code: string }[] | undefined) =>
    (residue ?? []).filter((line) => line.code === "conversations-elsewhere");

  test("harnesses that keep them in different places end in every order of the two shells", async () => {
    const OTHER = "hrn_00000000000000f5";
    const line = (hrn: string, id: string) => ({
      ...{ code: "conversations-elsewhere", hrn, sessions: [id] },
    });
    for (const dataFirst of [true, false]) {
      for (const shells of [["unset"], ["set", "unset"], ["set", "set", "unset"]] as const) {
        const s = await shared();
        const sam = await s.joined("Sam");
        const dir = join(s.hangarRoot, "..", "two");
        s.rows.push({ hrn: OTHER, dir, name: "two" });
        const grants = { [s.hrn]: sam.grant, [OTHER]: await s.give(sam.person, OTHER) };
        // One keeps its conversations in `data/sessions` and has no default folder.
        const [data, usual] = (dataFirst ? s.rows : [...s.rows].reverse()) as [
          ErasureHarnessRow,
          ErasureHarnessRow,
        ];
        const logOf = (row: ErasureHarnessRow): string =>
          row === data
            ? join(row.dir, "data", "sessions", `${S1}.jsonl`)
            : join(row.dir, ".crewhaus", "sessions", `${S2}.jsonl`);
        rmSync(s.sessions, { recursive: true });
        for (const row of s.rows) {
          const [session, run] = [row === data ? S1 : S2, mintId("run")];
          const at = "2026-11-12T08:00:00.000Z";
          jsonl(logOf(row), [{ kind: "trace" }]);
          jsonl(join(row.dir, ".crewhaus", "run", "control", "people", "touched.jsonl"), [
            { v: 1, at, session, run, grant: grants[row.hrn], rev: 1 },
          ]);
          append(runsLedger(row.dir), { id: run, state: "running", session, at });
        }
        let shell: "set" | "unset" = "set";
        s.ports.sessionRootOf = (at) =>
          join(at, ...(shell === "set" ? ["data"] : [".crewhaus"]), "sessions");
        const asked: string[] = [];
        s.ports.cancelRun = async (hrn, id) => {
          asked.push(hrn);
          const row = s.rows.find((r) => r.hrn === hrn) as ErasureHarnessRow;
          append(runsLedger(row.dir), { id, state: "cancelled" });
        };
        const admin = s.adminOver(s.vault, stopOnce("grants"));
        // A shell that leaves some behind in a default folder begins nothing.
        expect(await s.erase(admin, sam.person)).toMatchObject({
          reason: "conversations-in-default",
        });
        shell = "unset";
        await expect(s.erase(admin, sam.person)).rejects.toThrow("stopped after grants");
        for (const next of shells.slice(0, -1)) {
          shell = next;
          const err = await s.erase(admin, sam.person).then(
            () => new Error("it ended"),
            (thrown: Error) => thrown,
          );
          expect(err.message).toStartWith(`some of the conversations of the harness ${usual.name}`);
          expect(err.message).not.toContain(`the harness ${data.name}`);
          expect(existsSync(logOf(data))).toBe(false);
          expect(existsSync(logOf(usual))).toBe(true);
        }
        shell = "unset";
        const wasThere = shells.length > 1;
        // One that is finished is not asked for again, not even for its folder.
        if (wasThere) renameSync(data.dir, `${data.dir}-away`);
        const { residue } = ok(await s.erase(admin, sam.person));
        expect(elsewhereIn(residue)).toEqual(wasThere ? [] : [line(data.hrn, S1)]);
        expect(existsSync(logOf(data))).toBe(!wasThere);
        expect(existsSync(logOf(usual))).toBe(false);
        expect([...asked].sort()).toEqual([s.hrn, OTHER]);
      }
    }
  }, 90_000); // six vaults, each with two grants and an erasure run three to five times

  test("one stop names every harness that needs something, and the others are done", async () => {
    const s = await shared();
    const sam = await s.joined("Sam");
    s.talk(S1, sam.grant);
    for (const [i, name] of ["two", "three"].entries()) {
      const [hrn, dir] = [`hrn_00000000000000f${i}`, join(s.hangarRoot, "..", name)];
      mkdirSync(join(dir, ".crewhaus"), { recursive: true });
      s.rows.push({ hrn, dir, name });
      await s.give(sam.person, hrn);
    }
    const away = s.rows.slice(1).map((row) => row.dir);
    const admin = s.adminOver(s.vault, (step) => {
      if (step === "grants") for (const dir of away) renameSync(dir, `${dir}-away`);
    });
    await expect(s.erase(admin, sam.person)).rejects.toThrow(
      /^the folder of the harness two is not there; .*\nthe folder of the harness three is not there; /,
    );
    expect(s.vault.row(sam.person)?.erasure?.reach?.map((on) => on.done)).toEqual([
      true,
      undefined,
      undefined,
    ]);
    expect(existsSync(join(s.sessions, `${S1}.jsonl`))).toBe(false);
    for (const dir of away) renameSync(`${dir}-away`, dir);
    ok(await s.erase(s.adminOver(s.vault), sam.person));
  }, 20_000); // three grants, an erasure run twice

  test("requests that can't be read in one harness do not keep it from the next", async () => {
    const s = await shared();
    const sam = await s.joined("Sam");
    s.talk(S1, sam.grant);
    const [hrn, dir] = ["hrn_00000000000000f5", join(s.hangarRoot, "..", "two")];
    mkdirSync(join(dir, ".crewhaus"), { recursive: true });
    s.rows.push({ hrn, dir, name: "two" });
    await s.give(sam.person, hrn);
    s.ports.sessionRootOf = (at) => join(at, ".crewhaus", "sessions");
    const file = join(s.sessions, "approvals.jsonl");
    const admin = s.adminOver(s.vault, (step) => {
      if (step === "grants") mkdirSync(file, { recursive: true });
    });
    await expect(s.erase(admin, sam.person)).rejects.toThrow(
      "part of what the harness one keeps could not be read",
    );
    const reach = s.vault.row(sam.person)?.erasure?.reach;
    expect(reach?.map((on) => on.done)).toEqual([undefined, true]);
    rmSync(file, { recursive: true });
    ok(await s.erase(s.adminOver(s.vault), sam.person));
  }, 20_000); // two grants, an erasure run twice

  test("whatever keeps it from one harness does not keep it from the next", async () => {
    type Two = Awaited<ReturnType<typeof shared>> & {
      readonly grant: string;
      rootOf(at: string): string | undefined;
    };
    const usual = (at: string) => join(at, ".crewhaus", "sessions");
    const running = (s: Two): void => {
      const id = mintId("run");
      s.talk(S2, s.grant, id);
      append(runsLedger(s.dir), { id, state: "running", session: S2 });
    };
    const causes: readonly (readonly [string, (s: Two) => void, (s: Two) => void])[] = [
      ["is not registered here", () => {}, (s) => void s.rows.shift()],
      [
        "are kept outside its folder",
        () => {},
        (s) => {
          s.rootOf = (at) => (at === s.dir ? undefined : usual(at));
        },
      ],
      [
        "has not stopped yet",
        (s) => {
          running(s);
          s.ports.cancelRun = async () => {};
        },
        () => {},
      ],
      [
        "is still in use",
        (s) => {
          s.ports.cancelRun = async (_hrn, id) => {
            append(runsLedger(s.dir), { id, state: "cancelled" });
            running(s);
          };
          running(s);
        },
        () => {},
      ],
      [
        "are still in .crewhaus/sessions of one",
        (s) => {
          const data = join(s.dir, "data", "sessions");
          mkdirSync(join(data, ".."));
          renameSync(s.sessions, data);
          s.rootOf = (at) => (at === s.dir ? data : usual(at));
        },
        (s) => jsonl(join(s.sessions, `${S1}.jsonl`), [{ kind: "trace" }]),
      ],
      [
        "are not here, nor were they found",
        (s) => rmSync(join(s.sessions, `${S1}.jsonl`)),
        (s) => {
          s.rootOf = (at) => join(at, "data", "sessions");
        },
      ],
    ];
    for (const [says, before, once] of causes) {
      const f = await shared();
      const sam = await f.joined("Sam");
      const s: Two = { ...f, grant: sam.grant, rootOf: usual };
      s.talk(S1, sam.grant);
      const [hrn, dir] = ["hrn_00000000000000f5", join(s.hangarRoot, "..", "two")];
      mkdirSync(usual(dir), { recursive: true });
      s.rows.push({ hrn, dir, name: "two" });
      await s.give(sam.person, hrn);
      s.ports.sessionRootOf = (at) => s.rootOf(at);
      before(s);
      const admin = s.adminOver(s.vault, (step) => {
        if (step === "grants") once(s);
      });
      await expect(s.erase(admin, sam.person)).rejects.toThrow(says);
      const reach = s.vault.row(sam.person)?.erasure?.reach;
      expect([says, ...(reach ?? []).map((on) => on.done)]).toEqual([says, undefined, true]);
    }
  }, 60_000); // six vaults, each with two grants and an erasure

  test("a finished harness is looked at again when it was used since, or one that stays is found", async () => {
    for (const found of [false, true]) {
      const s = await shared();
      const sam = await s.joined("Sam");
      s.talk(S1, sam.grant);
      const [hrn, dir] = ["hrn_00000000000000f5", join(s.hangarRoot, "..", "two")];
      mkdirSync(join(dir, ".crewhaus", "sessions"), { recursive: true });
      s.rows.push({ hrn, dir, name: "two" });
      await s.give(sam.person, hrn);
      const data = join(s.dir, "data", "sessions");
      const log = join(found ? data : s.sessions, `${found ? S1 : S2}.jsonl`);
      if (found) {
        mkdirSync(join(data, ".."));
        renameSync(s.sessions, data);
      }
      let shell = ".crewhaus";
      s.ports.sessionRootOf = (at) => join(at, shell, "sessions");
      const admin = s.adminOver(s.vault, (step) => {
        if (step === "grants" && existsSync(dir)) renameSync(dir, `${dir}-away`);
      });
      await expect(s.erase(admin, sam.person)).rejects.toThrow("the harness two is not there");
      const reach = s.vault.row(sam.person)?.erasure?.reach;
      expect(reach?.map((on) => on.done)).toEqual([true, undefined]);
      if (found) shell = "data";
      else s.talk(S2, sam.grant);
      expect(existsSync(log)).toBe(true);
      renameSync(`${dir}-away`, dir);
      // A run that stops in it is gone on with by the next.
      const again = s.adminOver(s.vault, stopOnce(`reach:${s.hrn}`));
      await expect(s.erase(again, sam.person)).rejects.toThrow("stopped after reach");
      const { residue } = ok(await s.erase(again, sam.person));
      expect(elsewhereIn(residue)).toEqual([]);
      expect(existsSync(log)).toBe(false);
      expect(readFileSync(s.touchedFile, "utf8")).not.toContain(sam.grant);
    }
  }, 40_000); // two vaults, each with two grants and an erasure run three times

  test("a finished harness whose list can't be read when the erasure ends is named", async () => {
    const s = await shared();
    const sam = await s.joined("Sam");
    s.talk(S1, sam.grant);
    const [hrn, dir] = ["hrn_00000000000000f5", join(s.hangarRoot, "..", "two")];
    mkdirSync(join(dir, ".crewhaus", "sessions"), { recursive: true });
    s.rows.push({ hrn, dir, name: "two" });
    await s.give(sam.person, hrn);
    const admin = s.adminOver(s.vault, (step) => {
      if (step === "grants" && existsSync(dir)) renameSync(dir, `${dir}-away`);
    });
    const again = () => s.erase(admin, sam.person);
    await expect(again()).rejects.toThrow("the harness two is not there");
    const list = readFileSync(s.touchedFile);
    const said = () =>
      s.vault.row(sam.person)?.erasure?.residue.filter(({ code }) => code === "unread-harness");
    writeFileSync(s.touchedFile, '{"v":1,');
    await expect(again()).rejects.toThrow("the harness two is not there");
    expect(said()).toEqual([{ code: "unread-harness", hrn: s.hrn }]);
    // Said only for as long as it is so.
    writeFileSync(s.touchedFile, list);
    await expect(again()).rejects.toThrow("the harness two is not there");
    expect(said()).toEqual([]);
    renameSync(s.dir, `${s.dir}-away`);
    await expect(again()).rejects.toThrow("the harness two is not there");
    expect(said()).toEqual([{ code: "unread-harness", hrn: s.hrn }]);
    renameSync(`${s.dir}-away`, s.dir);
    writeFileSync(s.touchedFile, '{"v":1,');
    renameSync(`${dir}-away`, dir);
    const { residue } = ok(await s.erase(s.adminOver(s.vault), sam.person));
    expect(residue).toContainEqual({ code: "unread-harness", hrn: s.hrn } as never);
  }, 30_000); // two grants, an erasure run four times

  test("one named as staying, in another place than the one a harness was finished in, holds nothing up", async () => {
    const s = await shared();
    const sam = await s.joined("Sam");
    for (const session of [S1, S2]) s.talk(session, sam.grant);
    const data = join(s.dir, "data", "sessions");
    mkdirSync(data, { recursive: true });
    renameSync(join(s.sessions, `${S2}.jsonl`), join(data, `${S2}.jsonl`));
    const [hrn, dir] = ["hrn_00000000000000f5", join(s.hangarRoot, "..", "two")];
    mkdirSync(join(dir, ".crewhaus", "sessions"), { recursive: true });
    s.rows.push({ hrn, dir, name: "two" });
    await s.give(sam.person, hrn);
    let shell = ".crewhaus";
    s.ports.sessionRootOf = (at) => join(at, shell, "sessions");
    const admin = s.adminOver(s.vault, (step) => {
      if (step === "grants" && existsSync(dir)) renameSync(dir, `${dir}-away`);
    });
    await expect(s.erase(admin, sam.person)).rejects.toThrow("the harness two is not there");
    renameSync(`${dir}-away`, dir);
    shell = "data";
    const { residue } = ok(await s.erase(s.adminOver(s.vault), sam.person));
    expect(elsewhereIn(residue)).toEqual([
      { code: "conversations-elsewhere", hrn: s.hrn, sessions: [S2] },
    ] as never);
    expect(existsSync(join(data, `${S2}.jsonl`))).toBe(true);
  }, 20_000); // two grants, an erasure run twice

  test("what a place holds once the profile is marked keeps it from being left for another", async () => {
    for (const kind of ["request", "answered", "joined"] as const) {
      const { s, sam, data } = await moved();
      mkdirSync(s.sessions);
      const admin = s.adminOver(s.vault, stopOnce("grants"));
      await expect(s.erase(admin, sam.person)).rejects.toThrow("stopped after grants");
      if (kind === "joined") s.talk(S2, sam.grant);
      else await waitingIn(s.sessions);
      if (kind === "answered") await denied(s.sessions);
      const again = s.adminOver(s.vault, stopOnce(`reach:${s.hrn}`));
      await expect(s.erase(again, sam.person)).rejects.toThrow("stopped after reach");
      s.place.sessions = data;
      await expect(s.erase(admin, sam.person)).rejects.toThrow("found in another folder");
    }
  }, 40_000); // three vaults, each with a grant and an erasure run three times

  test("one that aged out, with no folder for conversations at all, is named and the erasure ends", async () => {
    for (const stop of [undefined, "grants", "records", "keys"]) {
      const { s, sam, data } = await moved();
      rmSync(data, { recursive: true });
      const at = stop === undefined || stop === "grants" ? stop : `${stop}:${s.hrn}`;
      const admin = s.adminOver(s.vault, at !== undefined ? stopOnce(at) : undefined);
      if (at !== undefined) {
        await expect(s.erase(admin, sam.person)).rejects.toThrow(`stopped after ${at}`);
      }
      const { residue } = ok(await s.erase(admin, sam.person));
      expect(elsewhereIn(residue)).toEqual([
        { code: "conversations-elsewhere", hrn: s.hrn, sessions: [S1] },
      ] as never);
      expect(existsSync(s.sessions)).toBe(false);
    }
    // A link to a folder that is away may lead to a key: that is not "no folder".
    const { s, sam } = await moved();
    const admin = s.adminOver(s.vault, (step) => {
      if (step === `records:${s.hrn}`) symlinkSync(join(s.dir, "away"), s.sessions);
    });
    await expect(s.erase(admin, sam.person)).rejects.toThrow("a digest key could not be replaced");
  }, 40_000); // five vaults, each with a grant and an erasure run up to twice

  test("a harness it was given to and never used in is finished from any place", async () => {
    const { s, sam, data } = await moved();
    writeFileSync(s.touchedFile, "");
    rmSync(data, { recursive: true });
    const admin = s.adminOver(s.vault, stopOnce("grants"));
    await expect(s.erase(admin, sam.person)).rejects.toThrow("stopped after grants");
    s.place.sessions = data;
    // Once the records name one it has to be found, or looked for where it was before.
    const row = { v: 1, at: "2026-11-12T08:30:00.000Z", session: S1, grant: sam.grant, rev: 1 };
    s.touch(JSON.stringify(row));
    await expect(s.erase(admin, sam.person)).rejects.toThrow("are not here, nor were they found");
    writeFileSync(s.touchedFile, "");
    expect(elsewhereIn(ok(await s.erase(admin, sam.person)).residue)).toEqual([]);
    expect(s.vault.row(sam.person)).toBeUndefined();
  }, 20_000); // a grant's keys, and an erasure run three times

  test("a place that holds a saved conversation or a request of one is not left for another", async () => {
    for (const kind of ["saved", "request", "answered"] as const) {
      const { s, sam, data, log } = await moved();
      mkdirSync(s.sessions);
      const saved = join(s.sessions, `${S1}.json`);
      if (kind === "saved") writeFileSync(saved, "{}");
      const pending = kind === "request" ? [await waitingIn(s.sessions)] : [];
      const requests = join(s.sessions, "approvals.jsonl");
      if (kind === "answered") {
        await waitingIn(s.sessions);
        await denied(s.sessions);
      }
      const admin = s.adminOver(s.vault, stopOnce("grants"));
      await expect(s.erase(admin, sam.person)).rejects.toThrow("stopped after grants");
      s.place.sessions = data;
      await expect(s.erase(admin, sam.person)).rejects.toThrow("found in another folder");
      s.place.sessions = s.sessions;
      const { residue } = ok(await s.erase(admin, sam.person));
      // What is here is gone, and the log that is not is named.
      expect(existsSync(saved)).toBe(false);
      expect(s.calls.supersede).toEqual(pending);
      expect(existsSync(requests) && readFileSync(requests, "utf8").includes(S1)).toBe(false);
      expect(elsewhereIn(residue)).toEqual([
        { code: "conversations-elsewhere", hrn: s.hrn, sessions: [S1] },
      ] as never);
      expect(existsSync(log)).toBe(true);
    }
  }, 30_000); // three vaults, each with a grant and an erasure run three times

  test("one that was there when it began and is gone when it ends is named among what stays", async () => {
    for (const stop of ["grants", "knowledge", "removing", "sessions", "records"]) {
      const s = await shared();
      const sam = await s.joined("Sam");
      s.talk(S1, sam.grant);
      const at = stop === "grants" ? stop : `${stop}:${s.hrn}`;
      const admin = s.adminOver(s.vault, stopOnce(at));
      // Its waiting requests can't be removed, which comes before any log.
      const lock = join(s.sessions, "approvals.d", "lock");
      if (stop === "removing") {
        await waitingIn(s.sessions);
        mkdirSync(lock, { recursive: true });
      }
      await expect(s.erase(admin, sam.person)).rejects.toThrow(
        stop === "removing" ? /lock/ : `stopped after ${at}`,
      );
      rmSync(lock, { recursive: true, force: true });
      const log = join(s.sessions, `${S1}.jsonl`);
      const moved = existsSync(log);
      expect({ stop, moved }).toEqual({ stop, moved: !["sessions", "records"].includes(stop) });
      if (moved) renameSync(log, join(s.dir, "moved.jsonl"));
      const { residue } = ok(await s.erase(admin, sam.person));
      // One the erasure removed itself, in the run that stopped, is not said to be anywhere.
      const named = moved
        ? [{ code: "conversations-elsewhere", hrn: s.hrn, sessions: [S1] } as const]
        : [];
      expect({ stop, said: elsewhereIn(residue) }).toEqual({ stop, said: named });
      expect(elsewhereIn(s.vault.readErasures().at(-1)?.residue)).toEqual(named);
    }
  }, 50_000); // five vaults, each with a grant and an erasure run twice

  test("one finished from another shell stops until it looks in the same place", async () => {
    const { s, sam, data, log } = await moved();
    s.place.sessions = data;
    let armed = true;
    const admin = s.adminOver(s.vault, (step) => {
      if (!armed || step !== "grants") return;
      armed = false;
      throw new Error("stopped after grants");
    });
    await expect(s.erase(admin, sam.person)).rejects.toThrow("stopped after grants");
    // The mark says where they were without a path.
    const mark = s.vault.row(sam.person)?.erasure;
    expect(mark?.reach?.[0]?.rootDigest).toBe(rootDigestOf(s.dir, data));
    expect(JSON.stringify(mark)).not.toContain("data");
    s.place.sessions = s.sessions;
    await expect(s.erase(admin, sam.person)).rejects.toThrow(
      "some of the conversations of the harness one were found in another folder than the one looked in now; set CREWHAUS_SESSION_DIR as it was then",
    );
    expect(s.vault.row(sam.person)?.state).toBe("erasing");
    expect(existsSync(log)).toBe(true);
    // Left in the default folder meanwhile, a copy stops it too, and is named for what it is.
    s.place.sessions = data;
    mkdirSync(s.sessions, { recursive: true });
    const copy = join(s.sessions, `${S1}.jsonl`);
    writeFileSync(copy, "");
    await expect(s.erase(admin, sam.person)).rejects.toThrow(
      "Conversations that used this profile are still in .crewhaus/sessions of one",
    );
    rmSync(copy);
    ok(await s.erase(admin, sam.person));
    expect(existsSync(log)).toBe(false);
    expect(s.vault.row(sam.person)).toBeUndefined();
  }, 20_000); // a grant's keys, and an erasure run four times

  test("begun and finished with the place in another letter case, it is one place", async () => {
    for (const usual of [false, true]) {
      const { s, sam, data, log: movedLog } = await moved();
      if (usual) renameSync(data, s.sessions);
      const [place, cased] = usual
        ? [s.sessions, join(s.dir, ".CREWHAUS", "Sessions")]
        : [data, join(s.dir, "DATA", "Sessions")];
      if (!existsSync(cased)) return; // a disk that tells the two apart
      const log = usual ? join(place, `${S1}.jsonl`) : movedLog;
      s.place.sessions = place;
      const admin = s.adminOver(s.vault, stopOnce("grants"));
      await expect(s.erase(admin, sam.person)).rejects.toThrow("stopped after grants");
      s.place.sessions = cased;
      expect(existsSync(log)).toBe(true);
      expect(elsewhereIn(ok(await s.erase(admin, sam.person)).residue)).toEqual([]);
      expect(existsSync(log)).toBe(false);
    }
  }, 30_000); // two vaults, each with a grant and an erasure run twice

  test("a conversation that is not where it looks is named among what stays", async () => {
    const { s, sam, log } = await moved();
    // The default folder is there and empty, as a start from another shell leaves it.
    mkdirSync(s.sessions);
    const admin = s.adminOver(s.vault);
    const line = { code: "conversations-elsewhere", hrn: s.hrn, sessions: [S1] } as const;
    // However long ago it was used: nobody finds it once the profile is gone.
    s.clock.advance(60 * 86_400_000);
    const plan = ok(await admin.planErasure(sam.person));
    expect(plan.residue).toContainEqual(line);
    // What stays is not counted among what goes.
    expect(plan.stores).not.toHaveProperty("conversations");
    expect(ok(await s.erase(admin, sam.person)).residue).toContainEqual(line);
    expect(existsSync(log)).toBe(true);
  }, 20_000); // a grant's keys, and an erasure

  test("one begun where no conversation is finishes where they are, with all that is there", async () => {
    const { s, sam, data, log } = await moved();
    const [OLD, CHILD] = ["sess_00000000000000e1", "sess_00000000000000e2"];
    const elsewhere = (...sessions: string[]) => ({
      ...{ code: "conversations-elsewhere", hrn: s.hrn, sessions },
    });
    const elsewhereOf = (residue: readonly { code: string }[] | undefined) =>
      (residue ?? []).filter((line) => line.code === "conversations-elsewhere");
    // One was let go of long ago. The other started a sub-agent and has a request that waits.
    s.touch(
      JSON.stringify({ v: 1, at: "2026-09-01T00:00:00.000Z", session: OLD, grant: sam.grant }),
    );
    jsonl(log, [{ kind: "sub_agent_start", payload: { childSessionId: CHILD } }]);
    jsonl(join(data, `${CHILD}.jsonl`), [{ kind: "user_message", payload: { content: "x" } }]);
    const pending = await waitingIn(data);
    // Past the people records: only the mark still names the conversations.
    let stopAt = `records:${s.hrn}`;
    const admin = s.adminOver(s.vault, (step) => {
      if (step === stopAt) throw new Error(`stopped after ${step}`);
    });
    await expect(s.erase(admin, sam.person)).rejects.toThrow("stopped after records");
    const mark = () => s.vault.row(sam.person)?.erasure;
    expect(elsewhereOf(mark()?.residue)).toEqual([elsewhere(S1, OLD)]);
    // A third place that holds none of them is no better, and says what is so.
    s.place.sessions = join(s.dir, "other");
    await expect(s.erase(admin, sam.person)).rejects.toThrow(
      "are not here, nor were they found where this erasure looked before; set CREWHAUS_SESSION_DIR to where the harness keeps them, or as it was before to finish without them",
    );
    expect(mark()?.reach?.[0]?.rootDigest).toBe(rootDigestOf(s.dir, s.sessions));
    // The mark has the new place before anything there is removed.
    s.place.sessions = data;
    stopAt = `reach:${s.hrn}`;
    await expect(s.erase(admin, sam.person)).rejects.toThrow("stopped after reach");
    expect(existsSync(log)).toBe(true);
    expect(mark()?.reach?.[0]).toMatchObject({
      sessions: [S1, OLD, CHILD].sort(),
      decisions: [pending],
      rootDigest: rootDigestOf(s.dir, data),
    });
    expect(elsewhereOf(mark()?.residue)).toEqual([elsewhere(OLD)]);
    // From here on it is the place it began in.
    s.place.sessions = s.sessions;
    await expect(s.erase(admin, sam.person)).rejects.toThrow("found in another folder");
    s.place.sessions = data;
    stopAt = "";
    const done = ok(await s.erase(admin, sam.person));
    expect(elsewhereOf(done.residue)).toEqual([elsewhere(OLD)]);
    expect(elsewhereOf(s.vault.readErasures().at(-1)?.residue)).toEqual([elsewhere(OLD)]);
    expect(s.calls.supersede).toEqual([pending]);
    for (const id of [S1, CHILD]) expect(existsSync(join(data, `${id}.jsonl`))).toBe(false);
  }, 30_000); // a grant's keys, and an erasure run five times

  test("one back where it was looked for goes too, and is no longer among what stays", async () => {
    const { s, sam } = await moved();
    const CHILD = "sess_00000000000000e2";
    mkdirSync(s.sessions);
    let armed = true;
    // Past the people records: only the mark still says that the conversation used the profile.
    const admin = s.adminOver(s.vault, (step) => {
      if (!armed || step !== `records:${s.hrn}`) return;
      armed = false;
      throw new Error("stopped after records");
    });
    await expect(s.erase(admin, sam.person)).rejects.toThrow("stopped after records");
    jsonl(join(s.sessions, `${S1}.jsonl`), [
      { kind: "sub_agent_start", payload: { childSessionId: CHILD } },
    ]);
    jsonl(join(s.sessions, `${CHILD}.jsonl`), [{ kind: "trace" }]);
    const pending = await waitingIn(s.sessions);
    const { residue } = ok(await s.erase(admin, sam.person));
    expect(s.calls.supersede).toEqual([pending]);
    expect(residue.map((line) => line.code)).not.toContain("conversations-elsewhere");
    for (const id of [S1, CHILD]) {
      expect(existsSync(join(s.sessions, `${id}.jsonl`))).toBe(false);
    }
  }, 20_000); // a grant's keys, and an erasure run twice

  test("one that joins once the profile is marked is named too when it is not there", async () => {
    const { s, sam } = await moved();
    mkdirSync(s.sessions);
    const LATER = "sess_00000000000000d9";
    let armed = true;
    const admin = s.adminOver(s.vault, (step) => {
      if (step !== "grants" || !armed) return;
      armed = false;
      s.touch(
        JSON.stringify({ v: 1, at: "2026-11-12T08:30:00.000Z", session: LATER, grant: sam.grant }),
      );
    });
    const line = { code: "conversations-elsewhere", hrn: s.hrn, sessions: [S1, LATER] } as const;
    const { residue } = ok(await s.erase(admin, sam.person));
    expect(residue).toContainEqual(line);
    expect(s.vault.readErasures().at(-1)?.residue).toEqual(residue);
  }, 20_000); // a grant's keys, and an erasure

  test("a dry run holds only for the place it looked in", async () => {
    const { s, sam, data } = await moved();
    rmSync(data, { recursive: true });
    const admin = s.adminOver(s.vault);
    const digests = new Set<string | undefined>();
    // Nothing is found in either, and only the place differs.
    for (const place of [data, join(s.dir, "other")]) {
      s.place.sessions = place;
      digests.add(ok(await admin.planErasure(sam.person)).planDigest);
    }
    expect(digests.size).toBe(2);
  }, 20_000); // a grant's keys

  test("a conversation under a grant with no file is said to be there, and no other is", async () => {
    const s = await shared();
    const sam = await s.joined("Sam");
    const dana = await s.joined("Dana");
    const admin = s.adminOver(s.vault);
    s.talk(S1, sam.grant);
    s.talk(S2, dana.grant);
    const line = { code: "conversations-no-record", hrn: s.hrn } as const;
    const residueNow = async () => ok(await admin.planErasure(sam.person)).residue;
    expect(await residueNow()).not.toContainEqual(line);
    // A file that is there and can't be read is one the run stops for, and names itself.
    const file = readFileSync(s.grantFile(dana.grant), "utf8");
    writeFileSync(s.grantFile(dana.grant), "{");
    expect(await residueNow()).not.toContainEqual(line);
    writeFileSync(s.grantFile(dana.grant), file);
    // One the plan covers is erased, whichever other grant it used as well.
    const theirs = readFileSync(s.touchedFile, "utf8");
    s.talk(S1, mintId("pgr"));
    expect(await residueNow()).not.toContainEqual(line);
    writeFileSync(s.touchedFile, theirs);
    rmSync(s.grantFile(sam.grant));
    expect(await residueNow()).toContainEqual(line);
    const done = ok(await s.erase(admin, sam.person));
    expect(done.residue).toContainEqual(line);
    // The pack nothing accounted for went as the profile was marked.
    expect(done.noRecord).toEqual([s.hrn]);
    expect(existsSync(s.packOf(sam.grant))).toBe(false);
    expect(
      s.receiptsNow().find((r) => r.kind === "people.erasure.run" && r.state === "succeeded")
        ?.effects,
    ).toContainEqual({ kind: "packs", status: "done", note: "no-record", observed: s.hrn });
  }, 20_000); // two grants, an erasure

  test("a grant an unfinished erasure names is that profile's, not one without a record", async () => {
    const s = await shared();
    const [sam, dana] = [await s.joined("Sam"), await s.joined("Dana")];
    s.talk(S1, sam.grant);
    s.talk(S2, dana.grant);
    const admin = s.adminOver(s.vault, stopOnce("grants"));
    await expect(s.erase(admin, dana.person, "Dana")).rejects.toThrow("stopped after grants");
    expect(existsSync(s.grantFile(dana.grant))).toBe(false);
    const { residue } = ok(await s.erase(admin, sam.person));
    expect(residue.filter((line) => line.hrn === s.hrn)).toEqual([]);
    ok(await s.erase(admin, dana.person, "Dana"));
  }, 20_000); // two grants, two erasures, one run twice

  test("a harness whose list of conversations can't be read is named, and stops nothing", async () => {
    const s = await shared();
    const sam = await s.joined("Sam");
    const admin = s.adminOver(s.vault);
    const [hrn, dir] = ["hrn_00000000000000f5", join(s.hangarRoot, "..", "two")];
    s.rows.push({ hrn, dir, name: "two" });
    const list = join(dir, ".crewhaus", "run", "control", "people", "touched.jsonl");
    const row = { v: 1, at: "2026-11-12T08:00:00.000Z", session: S2 };
    const said = async () =>
      ok(await admin.planErasure(sam.person)).residue.filter((line) => line.hrn === hrn);
    // The profile was never given to it, as far as the vault knows.
    expect(await said()).toEqual([]);
    jsonl(list, [row]);
    expect(await said()).toEqual([]);
    writeFileSync(list, `${JSON.stringify(row)}\n{"v":1,`);
    expect(await said()).toEqual([{ code: "unread-harness", hrn }]);
    jsonl(list, [{ ...row, grant: "not a grant's id" }]);
    expect(await said()).toEqual([{ code: "unread-harness", hrn }]);
    truncateSync(list, LOG_MAX_BYTES + 1);
    expect(await said()).toEqual([{ code: "unread-harness", hrn }]);
    expect(ok(await s.erase(admin, sam.person)).residue).toContainEqual({
      ...{ code: "unread-harness", hrn },
    });
  }, 20_000); // a grant's keys, and an erasure

  test("a pack without a record that it took is named by each run that stops, and by the one that ends", async () => {
    const s = await shared();
    const [sam, dana] = [await s.joined("Sam"), await s.joined("Dana")];
    const OTHER = "hrn_00000000000000f5";
    const theirs = await s.give(dana.person, OTHER);
    const pack = join(s.vaultRoot, "harnesses", OTHER, "packs", `${theirs}.sealed`);
    rmSync(s.grantFile(dana.grant));
    const admin = s.adminOver(s.vault, stopOnce("grants"));
    const stopped = await s.erase(admin, sam.person).then(
      () => undefined,
      (err: unknown) => err,
    );
    expect(stopped).toBeInstanceOf(ErasureStoppedError);
    expect(stopped).toMatchObject({
      message: "stopped after grants",
      left: { noRecord: [s.hrn] },
    });
    expect(existsSync(s.packOf(dana.grant))).toBe(false);
    // Another file is lost before the next run, which the vault itself stops.
    rmSync(s.grantFile(theirs));
    const unread = s.grantFile(mintId("pgr"));
    writeFileSync(unread, "{");
    expect(await s.erase(admin, sam.person)).toMatchObject({
      ...{ ok: false, reason: "unreadable", noRecord: [s.hrn] },
      detail: expect.stringContaining("Repair grants/"),
    });
    rmSync(unread);
    const index = join(s.vaultRoot, "harnesses", s.hrn, "index.sealed");
    rmSync(index, { force: true });
    mkdirSync(index);
    const both = [s.hrn, OTHER];
    expect(await s.erase(admin, sam.person)).toMatchObject({ ok: false, noRecord: both });
    expect(existsSync(pack)).toBe(false);
    rmSync(index, { recursive: true });
    expect(ok(await s.erase(admin, sam.person)).noRecord).toEqual(both);
    const receipts = s.receiptsNow().filter((r) => r.kind === "people.erasure.run");
    const effect = { kind: "packs", status: "done", note: "no-record", observed: both.join(", ") };
    for (const state of ["failed", "succeeded"] as const) {
      expect(receipts.filter((r) => r.state === state).flatMap((r) => r.effects)).toContainEqual(
        effect as never,
      );
    }
  }, 30_000); // three grants, an erasure run four times

  test("one digest stands for one place, however it is spelled and wherever the folder is", async () => {
    const { s, data } = await moved();
    const digest = rootDigestOf(s.dir, data);
    expect(digest).toMatch(/^[0-9a-f]{64}$/);
    symlinkSync(s.dir, `${s.dir}-link`);
    symlinkSync(data, join(s.dir, "here"));
    expect(rootDigestOf(`${s.dir}-link`, data)).toBe(digest);
    expect(rootDigestOf(s.dir, join(`${s.dir}-link`, "data", "sessions"))).toBe(digest);
    expect(rootDigestOf(s.dir, join(s.dir, "here"))).toBe(digest);
    expect(rootDigestOf(s.dir, s.sessions)).not.toBe(digest);
    // Another letter case, on a disk that takes it for the same folder.
    const cased = join(s.dir, "DATA", "Sessions");
    const foldsCase = existsSync(cased);
    if (foldsCase) {
      expect(rootDigestOf(s.dir, cased)).toBe(digest);
      // What is there is named as the disk names it, also above a folder that is not.
      const none = rootDigestOf(s.dir, join(s.dir, "data", "none"));
      expect(rootDigestOf(s.dir, join(s.dir, "DATA", "none"))).toBe(none);
    }
    // One that is not there yet has its place too, also when a link leads to it.
    expect(existsSync(s.sessions)).toBe(false);
    const linked = join(`${s.dir}-link`, ".crewhaus", "sessions");
    expect(rootDigestOf(s.dir, linked)).toBe(rootDigestOf(s.dir, s.sessions));
    renameSync(s.dir, `${s.dir}-moved`);
    expect(rootDigestOf(`${s.dir}-moved`, join(`${s.dir}-moved`, "data", "sessions"))).toBe(digest);
  }, 20_000); // a grant's keys
});

describe("a profile used while it is erased", () => {
  const LATER = "sess_00000000000000d9";

  test("used after the dry run, nothing is marked and the harness still reads the profile", async () => {
    const s = await shared();
    const sam = await s.joined("Sam");
    s.talk(S1, sam.grant);
    const later: Readonly<Record<string, () => Promise<() => unknown>>> = {
      "in another conversation": async () => {
        const before = readFileSync(s.touchedFile, "utf8");
        s.talk(LATER, sam.grant);
        return () => writeFileSync(s.touchedFile, before);
      },
      "in a run of the same conversation": async () => {
        const before = readFileSync(s.touchedFile, "utf8");
        s.talk(S1, sam.grant, mintId("run"));
        return () => writeFileSync(s.touchedFile, before);
      },
      "where the record can't be read": async () => {
        const before = readFileSync(s.touchedFile, "utf8");
        s.touch("{");
        return () => writeFileSync(s.touchedFile, before);
      },
      "through another grant": async () => {
        const { grant } = ok(
          await s.own.createGrant(sam.person, {
            harness: s.hrn,
            slot: "helper",
            purposes: ["communication"],
            processing: { mode: "this-computer" },
          }),
        );
        expect(existsSync(s.packOf(grant))).toBe(true);
        return () => rmSync(s.grantFile(grant));
      },
      "with the folder gone": async () => {
        renameSync(s.dir, `${s.dir}-away`);
        return () => renameSync(`${s.dir}-away`, s.dir);
      },
      "with an empty folder in its place": async () => {
        renameSync(s.dir, `${s.dir}-away`);
        mkdirSync(s.dir);
        return () => {
          rmdirSync(s.dir);
          renameSync(`${s.dir}-away`, s.dir);
        };
      },
      "with its conversations kept elsewhere": async () => {
        s.place.sessions = undefined;
        return () => {
          s.place.sessions = s.sessions;
        };
      },
      "with its conversations moved to another place in its folder": async () => {
        const moved = join(s.dir, "data");
        renameSync(s.sessions, moved);
        s.place.sessions = moved;
        return () => {
          renameSync(moved, s.sessions);
          s.place.sessions = s.sessions;
        };
      },
      "with its conversations looked for where they are not": async () => {
        s.place.sessions = join(s.dir, "data");
        return () => {
          s.place.sessions = s.sessions;
        };
      },
      "and given a note": async () => {
        const { claim } = ok(
          await s.own.addClaim(sam.person, {
            area: "comm",
            value: "Likes tea.",
            purposes: ["communication"],
          }),
        );
        return async () => {
          const { notes } = await readPack(s, s.hrn, sam.grant, 1);
          expect(notes.map((n) => n.id)).toContain(claim);
          ok(await s.own.reviewClaim(claim, { verdict: "reject" }));
        };
      },
      "beside a grant file that can't be read": async () => {
        const file = s.grantFile(mintId("pgr"));
        writeFileSync(file, "{");
        return () => rmSync(file);
      },
    };
    for (const [how, use] of Object.entries(later)) {
      let undo = (): unknown => undefined;
      const vault = beforeWrite(s.vault, async () => {
        undo = await use();
      });
      const answer = await s.erase(s.adminOver(vault), sam.person);
      const reason = answer.ok ? "erased" : answer.reason;
      expect({ how, reason }).toEqual({ how, reason: "inventory-changed" });
      expect(s.vault.row(sam.person)?.state).toBe("active");
      await undo();
      expect(existsSync(join(s.sessions, `${S1}.jsonl`))).toBe(true);
      const { notes } = await readPack(s, s.hrn, sam.grant, 1);
      expect({ how, notes: notes.map((n) => n.value) }).toEqual({
        how,
        notes: ["Sam likes short updates."],
      });
      expect(await readIndex(s, s.hrn)).toContain(sam.grant);
    }
    // Undisturbed, the same erasure runs.
    ok(await s.erase(s.adminOver(s.vault), sam.person));
  }, 60_000); // a dry run and a run for each way

  test("used by a run until it stopped, that conversation is erased too, and named in the mark first", async () => {
    for (const stop of [false, true]) {
      const s = await shared();
      const sam = await s.joined("Sam");
      const run = mintId("run");
      const pending = `appr_${"d9".repeat(8)}`;
      const use = async (): Promise<void> => {
        s.talk(LATER, sam.grant, run);
        append(runsLedger(s.dir), {
          id: run,
          state: "running",
          session: LATER,
          at: "2026-11-12T08:00:00.000Z",
        });
        await createPendingApprovalStore({ rootDir: s.sessions }).persist({
          id: pending,
          toolName: "send_note",
          inputHash: hashApprovalInput("send_note", {}),
          input: {},
          runId: run,
          sessionId: LATER,
          surface: "single-turn",
          createdAt: "2026-11-12T08:00:00.000Z",
        } as never);
      };
      s.talk(S1, sam.grant);
      let armed = true;
      const named: unknown[] = [];
      const admin = s.adminOver(s.vault, (async (step: string) => {
        if (armed && step === "grants") {
          armed = false;
          await use();
        }
        if (step !== `reach:${s.hrn}`) return;
        const reach = s.vault.row(sam.person)?.erasure?.reach?.[0];
        named.push([reach?.sessions, reach?.runs, reach?.decisions]);
        // Nothing of the harness has been removed yet.
        expect(existsSync(join(s.sessions, `${LATER}.jsonl`))).toBe(true);
        expect(existsSync(join(s.sessions, `${S1}.jsonl`))).toBe(true);
        if (stop && named.length === 1) throw new Error("stopped after reach");
      }) as (step: string) => void);
      if (stop) {
        await expect(s.erase(admin, sam.person)).rejects.toThrow("stopped after reach");
        expect(s.vault.row(sam.person)?.state).toBe("erasing");
      }
      ok(await s.erase(admin, sam.person));
      const reach = [[S1, LATER].sort(), [run], [pending]];
      expect(named).toEqual(stop ? [reach, reach] : [reach]);
      expect(s.calls).toEqual({ cancel: [run], supersede: [pending] });
      for (const id of [S1, LATER]) {
        expect(existsSync(join(s.sessions, `${id}.jsonl`))).toBe(false);
      }
      expect(readFileSync(s.touchedFile, "utf8")).not.toContain(sam.grant);
      expect(s.vault.row(sam.person)).toBeUndefined();
    }
  }, 30_000); // two harnesses, one erased in two runs

  test("with a record that can't be read once the runs stopped, the profile stays marked", async () => {
    const s = await shared();
    const sam = await s.joined("Sam");
    s.talk(S1, sam.grant);
    const before = readFileSync(s.touchedFile, "utf8");
    let armed = true;
    const admin = s.adminOver(s.vault, (step) => {
      if (!armed || step !== "grants") return;
      armed = false;
      s.touch("{");
    });
    await expect(s.erase(admin, sam.person)).rejects.toThrow(
      "part of what the harness one keeps could not be read, so it was not erased",
    );
    expect(s.vault.row(sam.person)?.state).toBe("erasing");
    expect(existsSync(join(s.sessions, `${S1}.jsonl`))).toBe(true);
    writeFileSync(s.touchedFile, before);
    ok(await s.erase(admin, sam.person));
    expect(existsSync(join(s.sessions, `${S1}.jsonl`))).toBe(false);
  }, 20_000); // a grant's keys, and an erasure run twice

  test("a harness that keeps using the profile stops the erasure after eight looks", async () => {
    const s = await shared();
    const sam = await s.joined("Sam");
    let uses = 0;
    let keepOn = true;
    const use = (): void => {
      uses += 1;
      const run = mintId("run");
      const session = `sess_${uses.toString(16).padStart(16, "0")}`;
      s.talk(session, sam.grant, run);
      append(runsLedger(s.dir), { id: run, state: "running", session });
    };
    const cancel = s.ports.cancelRun;
    s.ports.cancelRun = async (hrn, id) => {
      await cancel(hrn, id);
      if (keepOn) use();
    };
    use();
    await expect(s.erase(s.adminOver(s.vault), sam.person)).rejects.toThrow("still in use");
    expect(s.calls.cancel).toHaveLength(8);
    expect(existsSync(join(s.sessions, "sess_0000000000000001.jsonl"))).toBe(true);
    expect(s.vault.row(sam.person)?.state).toBe("erasing");
    keepOn = false;
    ok(await s.erase(s.adminOver(s.vault), sam.person));
    expect(readdirSync(s.sessions).filter((name) => name.startsWith("sess_"))).toEqual([]);
  }, 20_000); // a grant's keys, and an erasure run twice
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
      "rootDigest",
      "holds",
      "clearing",
      "done",
      "notBuilt",
      "notCleared",
      "notIndexed",
      "noRecord",
      "elsewhere",
      "unreadGrants",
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
      "notBuilt",
      "unchecked",
      "withdrawn",
    ]) {
      expect({ name, masked: isCredentialKey(name) }).toEqual({ name, masked: false });
    }
  });
});
