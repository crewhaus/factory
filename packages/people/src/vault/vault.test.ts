/**
 * The vault: sealed records round-trip and refuse to open anywhere else, notes are
 * compare-and-set, the root is checked before anything is made, and reads write nothing.
 */
import { afterAll, describe, expect, test } from "bun:test";
import {
  appendFileSync,
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { mintId } from "@crewhaus/control-contract";
import { DOMAIN, aesKey, bytesOf, hmacHex, keyCheck, open, personKeyAad } from "./crypto";
import { VaultError } from "./files";
import {
  OWNER,
  fakeSecrets,
  filesUnder,
  mustOpen,
  readyVault,
  removeTempDirs,
  snapshot,
  tempDir,
} from "./test-helpers";
import {
  type ErasureMark,
  type ErasureReach,
  type Vault,
  type VaultObservation,
  normalizeNote,
  openVault,
} from "./vault";

afterAll(removeTempDirs);

type Note = { id: string; rev: number; area: string; value: string; situation?: string };

const note = (id: string, value: string): Note => ({ id, rev: 0, area: "communication", value });

async function person(vault: Vault, label = "Sam"): Promise<string> {
  return vault.write(async (w) => {
    const made = await w.createPerson({ kind: "personal", owner: OWNER, data: { label } });
    return made.person;
  });
}

async function addNote(vault: Vault, psn: string, value: string, id = mintId("pcl")) {
  const answer = await vault.appendClaimRevision(psn, note(id, value), { expectRev: 0 });
  if ("conflict" in answer) throw new Error("conflict");
  return id;
}

async function failure(run: () => Promise<unknown>): Promise<VaultError> {
  try {
    await run();
  } catch (err) {
    if (err instanceof VaultError) return err;
    throw err;
  }
  throw new Error("expected a VaultError");
}

function spaceDir(root: string): string {
  const spaces = readdirSync(join(root, "spaces"));
  return join(root, "spaces", spaces[0] as string);
}

describe("round trips", () => {
  test("every record kind writes and reads back", async () => {
    const { vault } = await readyVault();
    const psn = await person(vault, "Sam");
    const pcl = await addNote(vault, psn, "Prefers short daily updates.");
    await vault.write(async (w) => {
      await w.writeRejected(psn, [{ fp: "ab", claim: pcl }]);
      w.appendExport(psn, {
        pex: mintId("pex"),
        at: "t",
        by: OWNER,
        counts: { notes: 1 },
        sha256: "0",
      });
      w.appendActivity(psn, {
        at: "t",
        actor: OWNER,
        event: "claim.created",
        counts: { notes: 1 },
      });
    });
    expect((await vault.readPerson<{ label: string }>(psn)).data.label).toBe("Sam");
    const claims = await vault.readClaims<Note>(psn);
    expect(claims.map((c) => [c.id, c.rev, c.value])).toEqual([
      [pcl, 1, "Prefers short daily updates."],
    ]);
    expect(await vault.readRejected(psn)).toEqual([{ fp: "ab", claim: pcl }]);
    expect(vault.readExports(psn)).toHaveLength(1);
    expect(vault.readActivity(psn, 10).rows.map((r) => r.event)).toEqual(["claim.created"]);
    expect(vault.row(psn)).toEqual({
      person: psn,
      kind: "personal",
      owner: OWNER,
      viewers: [],
      rev: 1,
      state: "active",
    });
  });

  test("a wrong space key is locked, with the reason, before any record is read", async () => {
    const { root, secrets } = await readyVault();
    for (const [name, value] of secrets.items) {
      secrets.items.set(name, `${value[0] === "0" ? "1" : "0"}${value.slice(1)}`);
    }
    const reopened = mustOpen({ root, secrets });
    const status = await reopened.status();
    expect(status).toEqual(
      expect.objectContaining({
        state: "locked",
        reason: "The key in the credential store does not open these profiles.",
      }),
    );
    const err = await failure(() => reopened.readPerson(mintId("psn")));
    expect(err.code).toBe("locked");
  });

  test("a notes segment copied into another profile does not open there", async () => {
    const { vault, root } = await readyVault();
    const sam = await person(vault, "Sam");
    const dana = await person(vault, "Dana");
    await addNote(vault, sam, "Prefers short daily updates.");
    const persons = join(spaceDir(root), "persons");
    cpSync(join(persons, sam, "claims"), join(persons, dana, "claims"), { recursive: true });
    const err = await failure(() => vault.readClaims(dana));
    expect(err.code).toBe("tampered");
    expect(err.message).toBe(
      `A sealed note of profile ${dana} does not open: it was changed, moved from another profile or replayed.`,
    );
  });

  test("a person key copied to another profile does not open there", async () => {
    const { vault, root, secrets } = await readyVault();
    const sam = await person(vault, "Sam");
    const dana = await person(vault, "Dana");
    const persons = join(spaceDir(root), "persons");
    cpSync(join(persons, sam, "key.json"), join(persons, dana, "key.json"));
    // A cold cache, as the next command would have.
    const reopened = mustOpen({ root, secrets });
    const err = await failure(() => reopened.readPerson(dana));
    expect(err.code).toBe("tampered");
    expect(err.message).toContain(`The key of profile ${dana} does not open`);
    expect((await reopened.readPerson<{ label: string }>(sam)).data.label).toBe("Sam");
  });

  test("a revision replayed at another revision, and a flipped byte, do not open", async () => {
    const { vault, root } = await readyVault();
    const psn = await person(vault);
    await addNote(vault, psn, "Prefers short daily updates.");
    const segment = join(spaceDir(root), "persons", psn, "claims", "000001.sealed");
    const original = readFileSync(segment, "utf8");
    writeFileSync(segment, original.replace('"rev":1', '"rev":2'));
    expect((await failure(() => vault.readClaims(psn))).code).toBe("tampered");
    const line = JSON.parse(original) as { ct: string };
    const flipped = `${line.ct[0] === "0" ? "1" : "0"}${line.ct.slice(1)}`;
    writeFileSync(segment, original.replace(line.ct, flipped));
    const err = await failure(() => vault.readClaims(psn));
    expect(err.code).toBe("tampered");
    expect(err.message).toContain("A sealed note");
  });
});

describe("a sealed file binds its revision", () => {
  /** The file with its outer revision moved by one, its sealed bytes unchanged. */
  function bumpRev(file: string): void {
    const value = JSON.parse(readFileSync(file, "utf8")) as { rev: number };
    writeFileSync(file, `${JSON.stringify({ ...value, rev: value.rev + 1 })}\n`);
  }

  test("the profile record at another revision does not open", async () => {
    const { vault, root } = await readyVault();
    const psn = await person(vault);
    expect((await vault.readPerson<{ label: string }>(psn)).data.label).toBe("Sam");
    bumpRev(join(spaceDir(root), "persons", psn, "person.sealed"));
    const err = await failure(() => vault.readPerson(psn));
    expect(err.code).toBe("tampered");
    expect(err.message).toContain("A sealed person of profile");
  });

  test("the rejected set at another revision does not open", async () => {
    const { vault, root } = await readyVault();
    const psn = await person(vault);
    await vault.write(async (w) => w.writeRejected(psn, [{ fp: "ab", claim: mintId("pcl") }]));
    expect(await vault.readRejected(psn)).toHaveLength(1);
    bumpRev(join(spaceDir(root), "persons", psn, "rejected.sealed"));
    const err = await failure(() => vault.readRejected(psn));
    expect(err.code).toBe("tampered");
    expect(err.message).toContain("A sealed rejected of profile");
  });
});

describe("the space key is only an HKDF base", () => {
  const liveKey = (secrets: Map<string, string>): Uint8Array =>
    bytesOf([...secrets.values()][0] as string) as Uint8Array;

  test("the key check is not an HMAC under the raw space key", async () => {
    const { root, secrets } = await readyVault();
    const meta = JSON.parse(readFileSync(join(root, "vault.json"), "utf8")) as {
      home: string;
      kekCheck: string;
    };
    const raw = liveKey(secrets.items);
    expect(meta.kekCheck).toBe(await keyCheck(raw, meta.home, 1));
    const direct = await crypto.subtle.importKey(
      "raw",
      raw,
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    expect(meta.kekCheck).not.toBe(await hmacHex(direct, `${DOMAIN}/kek-check|${meta.home}|1`));
  });

  test("a person key does not open with AES-GCM under the raw space key", async () => {
    const { vault, root, secrets } = await readyVault();
    const psn = await person(vault);
    const space = readdirSync(join(root, "spaces"))[0] as string;
    const wrapped = JSON.parse(
      readFileSync(join(spaceDir(root), "persons", psn, "key.json"), "utf8"),
    ) as { iv: string; ct: string; kekVersion: number };
    const opened = await open(
      await aesKey(liveKey(secrets.items)),
      wrapped,
      personKeyAad(space, psn, wrapped.kekVersion),
    );
    expect(opened).toBeUndefined();
    // The vault itself still opens it.
    expect((await vault.readPerson<{ label: string }>(psn)).data.label).toBe("Sam");
  });
});

describe("the grants a person has, and the copies kept with people records", () => {
  test("grantsOf reads ids only, tolerates an absent directory, and passes over a bad name", async () => {
    const { vault, root } = await readyVault();
    const psn = await person(vault);
    expect(vault.grantsOf(psn)).toEqual({ grants: [], unread: 0, unreadGrants: [] });
    const pgr = mintId("pgr");
    mkdirSync(join(root, "grants"), { recursive: true });
    writeFileSync(
      join(root, "grants", `${pgr}.json`),
      JSON.stringify({ pgr, person: psn, harness: "hrn_00000000000000a1", purposes: ["x"] }),
    );
    writeFileSync(join(root, "grants", "not-a-grant.json"), "{}");
    // One that is no JSON, and one that says nobody's name: either may be this person's.
    const unread = [mintId("pgr"), mintId("pgr")].sort() as [string, string];
    writeFileSync(join(root, "grants", `${unread[0]}.json`), "not json");
    writeFileSync(join(root, "grants", `${unread[1]}.json`), JSON.stringify({ pgr: unread[1] }));
    expect(vault.grantsOf(psn)).toEqual({
      grants: [{ pgr, person: psn, harness: "hrn_00000000000000a1" }],
      unread: 2,
      unreadGrants: unread,
    });
    expect(vault.grantsOf(mintId("psn")).grants).toEqual([]);
    await vault.write(async (w) =>
      w.removeGrant({ pgr, person: psn, harness: "hrn_00000000000000a1" }),
    );
    expect(existsSync(join(root, "grants", `${pgr}.json`))).toBe(false);
    // Removing it again is done.
    await vault.write(async (w) =>
      w.removeGrant({ pgr, person: psn, harness: "hrn_00000000000000a1" }),
    );
  });

  test("a copy kept with people records is recorded without the key, and never where no vault is", async () => {
    const { root, secrets } = await readyVault();
    const locked = mustOpen({ root, secrets: { ...secrets, get: async () => null } });
    expect(
      await locked.appendRetained({
        at: "2026-11-20T00:00:00.000Z",
        kind: "backup",
        hrn: "hrn_00000000000000a1",
      }),
    ).toBe(true);
    expect(locked.readRetained()).toEqual([
      { v: 1, at: "2026-11-20T00:00:00.000Z", kind: "backup", hrn: "hrn_00000000000000a1" },
    ]);
    const none = mustOpen({ root: join(tempDir(), "people"), secrets });
    expect(await none.appendRetained({ at: "2026-11-20T00:00:00.000Z", kind: "archive" })).toBe(
      false,
    );
    expect(existsSync(none.root)).toBe(false);
  });
});

describe("a harness's index", () => {
  test("is removed for that harness only, twice is fine, and never through a link", async () => {
    const { vault, root, base } = await readyVault();
    const [one, two] = ["hrn_0000000000000001", "hrn_0000000000000002"] as const;
    const at = (hrn: string): string => join(root, "harnesses", hrn, "index.sealed");
    await vault.write(async (w) => {
      for (const hrn of [one, two]) w.writeHarnessIndex(hrn, { iv: "a", ct: "b" });
      w.writePack(one, mintId("pgr"), { iv: "a", ct: "b" });
    });
    await vault.write(async (w) => {
      w.removeHarnessIndex(one);
      w.removeHarnessIndex(one);
      w.removeHarnessIndex("../people");
    });
    expect([existsSync(at(one)), existsSync(at(two))]).toEqual([false, true]);
    expect(readdirSync(join(root, "harnesses", one, "packs"))).toHaveLength(1);
    const elsewhere = join(base, "elsewhere");
    mkdirSync(elsewhere);
    writeFileSync(join(elsewhere, "index.sealed"), "theirs");
    const linked = "hrn_0000000000000003";
    symlinkSync(elsewhere, join(root, "harnesses", linked));
    const err = await failure(() => vault.write(async (w) => w.removeHarnessIndex(linked)));
    expect(err.code).toBe("unsafe-path");
    expect(readFileSync(join(elsewhere, "index.sealed"), "utf8")).toBe("theirs");
  });
});

describe("a mark that grows while the erasure runs", () => {
  test("unites what is added, sorted, and keeps everything else the plan recorded", async () => {
    const { vault } = await readyVault();
    const [sam, dana] = [await person(vault, "Sam"), await person(vault, "Dana")];
    const hrn = "hrn_0000000000000001";
    const add = { hrn, sessions: ["sess_a", "sess_b"], runs: ["run_1"], decisions: ["appr_1"] };
    const extend = (psn: string, reach: readonly ErasureReach[]) =>
      vault.write(async (w) => w.extendErasure(psn, reach));
    expect((await failure(() => extend(sam, [add]))).code).toBe("invalid");
    expect((await failure(() => extend(mintId("psn"), [add]))).code).toBe("not-found");
    const mark: ErasureMark = {
      per: mintId("per"),
      by: OWNER,
      at: "2026-11-12T09:00:00.000Z",
      kekTarget: 2,
      inventoryDigest: "0".repeat(64),
      removed: { notes: 1, revisions: 1, rejected: 0, exports: 0 },
      residue: [],
      planDigest: "1".repeat(64),
      stores: { conversations: 1 },
      reach: [
        {
          ...{ hrn, grants: ["pgr_1"], sessions: ["sess_c"], runs: [], decisions: ["appr_2"] },
          rootDigest: "2".repeat(64),
        },
      ],
    };
    await vault.write(async (w) => w.markErasing(sam, mark));
    const unknown = { hrn: "hrn_0000000000000002", sessions: ["sess_x"], runs: [], decisions: [] };
    await extend(sam, [add, unknown]);
    await extend(sam, [add]);
    expect(vault.row(sam)?.erasure).toEqual({
      ...mark,
      reach: [
        {
          hrn,
          grants: ["pgr_1"],
          sessions: ["sess_a", "sess_b", "sess_c"],
          runs: ["run_1"],
          decisions: ["appr_1", "appr_2"],
          rootDigest: "2".repeat(64),
        },
      ],
    });
    expect(vault.row(dana)?.state).toBe("active");
    // Where the conversations are, and what stays, are the newest that were given.
    const [rootDigest, residue] = ["3".repeat(64), [{ code: "thredz" as const, hrn }]];
    await vault.write(async (w) => w.extendErasure(sam, [{ ...add, rootDigest }], { residue }));
    await extend(sam, [add]);
    const moved = vault.row(sam)?.erasure;
    expect([moved?.reach?.[0]?.rootDigest, moved?.residue]).toEqual([rootDigest, residue]);
    // What was found and done on a harness stays said, and lost packs add up.
    const said = { holds: true, clearing: rootDigest, done: true } as const;
    const lost = (...noRecord: string[]) =>
      vault.write(async (w) => w.extendErasure(sam, [], { noRecord }));
    await extend(sam, [{ ...add, ...said }]);
    await lost("hrn_b");
    await lost("hrn_a");
    await extend(sam, [add]);
    const last = vault.row(sam)?.erasure;
    expect(last?.reach?.[0]).toMatchObject(said);
    expect([last?.noRecord, last?.residue]).toEqual([["hrn_a", "hrn_b"], residue]);
  });
});

describe("compare-and-set", () => {
  test("two writers at revision 3: the second is told the current note, at revision 4", async () => {
    const { vault } = await readyVault();
    const psn = await person(vault);
    const pcl = await addNote(vault, psn, "one");
    for (const [rev, value] of [
      [1, "two"],
      [2, "three"],
    ] as const) {
      const answer = await vault.appendClaimRevision(psn, note(pcl, value), { expectRev: rev });
      expect("conflict" in answer).toBe(false);
    }
    const first = await vault.appendClaimRevision(psn, note(pcl, "four"), { expectRev: 3 });
    expect(first).toEqual({ rev: 4, claim: { ...note(pcl, "four"), rev: 4 } });
    const second = await vault.appendClaimRevision(psn, note(pcl, "other"), { expectRev: 3 });
    expect(second).toEqual({
      conflict: "stale_claim_revision",
      current: { ...note(pcl, "four"), rev: 4 },
    });
    expect((await vault.readClaims<Note>(psn)).map((c) => c.value)).toEqual([
      "one",
      "two",
      "three",
      "four",
    ]);
  });

  test("a profile update is compare-and-set too", async () => {
    const { vault } = await readyVault();
    const psn = await person(vault, "Sam");
    const ok = await vault.write((w) => w.updatePerson(psn, { label: "Samuel" }, { expectRev: 1 }));
    expect(ok).toEqual({ rev: 2 });
    const stale = await vault.write((w) => w.updatePerson(psn, { label: "S" }, { expectRev: 1 }));
    expect(stale).toEqual({
      conflict: "stale_person_revision",
      current: { rev: 2, data: { label: "Samuel" } },
    });
  });
});

/** File modes stop nobody on Windows, which has none, or as root. */
const MODES_IGNORED = process.platform === "win32" || process.getuid?.() === 0;

describe("a line an earlier append left unfinished", () => {
  /** A piece of a line, and a whole one without its end: no reader takes either. */
  const TAILS = (line: string): readonly string[] => [line.slice(0, 40), line];

  test("never takes the next note revision with it", async () => {
    for (const which of [0, 1]) {
      const { vault, root } = await readyVault();
      const psn = await person(vault);
      const id = await addNote(vault, psn, "first");
      const segment = join(spaceDir(root), "persons", psn, "claims", "000001.sealed");
      const [line] = readFileSync(segment, "utf8").split("\n") as [string];
      const other = line.replace(/"rev":1/, '"rev":2');
      appendFileSync(segment, TAILS(other)[which] as string);
      const before = await vault.readClaims<Note>(psn);
      expect(before.map((n) => n.rev)).toEqual([1]);
      expect(
        await vault.appendClaimRevision(psn, note(id, "second"), { expectRev: 1 }),
      ).toMatchObject({ rev: 2 });
      const after = await vault.readClaims<Note>(psn);
      expect(after.map((n) => [n.rev, n.value])).toEqual([
        [1, "first"],
        [2, "second"],
      ]);
      await addNote(vault, psn, "another");
      expect(await vault.readClaims<Note>(psn)).toHaveLength(3);
    }
  }, 20_000); // two vaults and their keys

  test("never takes the next export, activity or erasure record with it", async () => {
    const { vault, root } = await readyVault();
    const psn = await person(vault);
    const dir = join(spaceDir(root), "persons", psn);
    const row = { at: "t", actor: OWNER, event: "claim.created", counts: { notes: 1 } } as const;
    const exported = { at: "t", by: OWNER, counts: { notes: 1 }, sha256: "0" };
    await vault.write(async (w) => {
      w.appendActivity(psn, row);
      w.appendExport(psn, { pex: mintId("pex"), ...exported });
    });
    appendFileSync(join(dir, "activity", "000001.jsonl"), '{"v":1,"at":"t","act');
    appendFileSync(join(dir, "exports.jsonl"), '{"v":1,"pex":"pe');
    writeFileSync(join(root, "erasures.jsonl"), '{"v":1,"per":"per');
    const pex = mintId("pex");
    await vault.write(async (w) => {
      w.appendActivity(psn, row);
      w.appendExport(psn, { pex, ...exported });
    });
    expect(vault.readActivity(psn, 10).rows).toHaveLength(2);
    expect(vault.readExports(psn).map((e) => e.pex)).toContain(pex);
    expect(vault.readExports(psn)).toHaveLength(2);
    const { digest } = await vault.inventory(psn);
    await vault.write(async (w) => {
      w.markErasing(psn, {
        per: mintId("per"),
        by: OWNER,
        at: "2026-11-12T09:00:00.000Z",
        kekTarget: 2,
        inventoryDigest: digest,
        removed: { notes: 0, revisions: 0, rejected: 0, exports: 2 },
        residue: [],
      });
      await w.eraseMarked(psn);
    });
    expect(vault.readErasures()).toHaveLength(1);
  }, 20_000); // a vault's keys, and their rotation

  test("a revision that can't be read back is an error, never an answer", async () => {
    const { vault, root, secrets } = await readyVault();
    const psn = await person(vault);
    const id = await addNote(vault, psn, "first");
    const segment = join(spaceDir(root), "persons", psn, "claims", "000001.sealed");
    const size = readFileSync(segment).length;
    const losing = mustOpen({
      root,
      secrets,
      observe: (event) => {
        if (event.op === "write" && event.file.includes("/claims/")) truncateSync(segment, size);
      },
    });
    const err = await failure(() =>
      losing.appendClaimRevision(psn, note(id, "second"), { expectRev: 1 }),
    );
    expect(err.code).toBe("unreadable");
  });
});

describe("what a harness is given", () => {
  const HRN = "hrn_00000000000000a1";
  const SEALED = { iv: "a", ct: "b" };

  test.skipIf(MODES_IGNORED)(
    "a file that can't be looked at or deleted is an error, never taken for gone",
    async () => {
      const { vault, root } = await readyVault();
      const pgr = mintId("pgr");
      const grant = { pgr, person: mintId("psn"), harness: HRN };
      await vault.write(async (w) => {
        w.writePack(HRN, pgr, SEALED);
        w.writeHarnessIndex(HRN, SEALED);
      });
      const dir = join(root, "harnesses", HRN);
      const pack = join(dir, "packs", `${pgr}.sealed`);
      const record = join(root, "grants", `${pgr}.json`);
      mkdirSync(dirname(record));
      writeFileSync(record, "{}\n");
      const none: ReadonlySet<string> = new Set();
      const inPacks = [
        ["removePack", () => vault.write(async (w) => w.removePack(HRN, pgr))],
        ["removeGrant", () => vault.write(async (w) => w.removeGrant(grant))],
        ["keepOnlyPacks", () => vault.write(async (w) => w.keepOnlyPacks(HRN, none))],
        ["removeHarness", () => vault.write(async (w) => w.removeHarness(HRN))],
      ] as const;
      const index = [
        "removeHarnessIndex",
        () => vault.write(async (w) => w.removeHarnessIndex(HRN)),
      ] as const;
      for (const [at, modes, acts] of [
        [join(dir, "packs"), [0o000, 0o400, 0o600, 0o500], inPacks],
        [dir, [0o000, 0o400, 0o600], [...inPacks, index]],
        [dir, [0o500], [index]],
        [join(root, "harnesses"), [0o000, 0o600], [...inPacks, index]],
      ] as const) {
        for (const mode of modes) {
          for (const [name, act] of acts) {
            await vault.write(async (w) => w.writeHarnessIndex(HRN, SEALED));
            chmodSync(at, mode);
            let err: VaultError;
            try {
              err = await failure(act);
            } finally {
              chmodSync(at, 0o700);
            }
            expect([name, mode, err.code]).toEqual([name, mode, "unreadable"]);
            // It says which file by its place in the vault, never by this computer's path.
            expect(err.message).not.toContain(root);
            expect(existsSync(pack)).toBe(true);
            // A grant whose pack is still there is still on record.
            expect(existsSync(record)).toBe(true);
          }
        }
      }
      await vault.write(async (w) => {
        w.removeGrant(grant);
        w.removeHarnessIndex(HRN);
      });
      expect(filesUnder(join(root, "harnesses"))).toEqual([]);
      expect(existsSync(record)).toBe(false);
    },
    20_000, // several writes under the lock for each mode
  );

  test("deleting a pack or writing an index takes every copy that was never put in place, and nothing else", async () => {
    const { vault, root } = await readyVault();
    const [gone, kept] = [mintId("pgr"), mintId("pgr")];
    await vault.write(async (w) => {
      w.writePack(HRN, gone, SEALED);
      w.writePack(HRN, kept, SEALED);
    });
    const packs = join(root, "harnesses", HRN, "packs");
    writeFileSync(join(packs, `.${gone}.sealed.0123456789ab.tmp`), "x");
    writeFileSync(join(packs, `.${kept}.sealed.0123456789ab.tmp`), "x");
    const unplaced = join(root, "harnesses", HRN, ".index.sealed.0123456789ab.tmp");
    for (const act of ["writeHarnessIndex", "removeHarnessIndex"] as const) {
      writeFileSync(unplaced, "x");
      await vault.write(async (w) => w[act](HRN, SEALED));
      expect(existsSync(unplaced)).toBe(false);
    }
    await vault.write(async (w) => w.removePack(HRN, gone));
    expect(readdirSync(packs).sort()).toEqual(
      [`.${kept}.sealed.0123456789ab.tmp`, `${kept}.sealed`].sort(),
    );
  });

  test("keepOnlyPacks leaves the packs it is given and nothing else, whatever its name", async () => {
    const { vault, root } = await readyVault();
    const [a, b] = [mintId("pgr"), mintId("pgr")];
    await vault.write(async (w) => {
      w.writePack(HRN, a, SEALED);
      w.writePack(HRN, b, SEALED);
    });
    const packs = join(root, "harnesses", HRN, "packs");
    writeFileSync(join(packs, `.${a}.sealed.0123456789ab.tmp`), "x");
    writeFileSync(join(packs, `${a}.sealed.bak`), "x");
    mkdirSync(join(packs, "folder"));
    writeFileSync(join(packs, "folder", `${b}.sealed`), "x");
    expect(vault.packHolders(b)).toEqual({ harnesses: [HRN], unread: 0 });
    expect(vault.packsBeside(HRN, new Set([a, b]))).toEqual(
      [`.${a}.sealed.0123456789ab.tmp`, `${a}.sealed.bak`, "folder"].sort(),
    );
    expect(vault.packsBeside("../people", new Set())).toEqual([]);
    await vault.write(async (w) => w.keepOnlyPacks(HRN, new Set([a])));
    expect(readdirSync(packs)).toEqual([`${a}.sealed`]);
    expect(vault.packHolders(b)).toEqual({ harnesses: [], unread: 0 });
    await vault.write(async (w) => {
      w.keepOnlyPacks(HRN, new Set([a]));
      w.keepOnlyPacks("hrn_00000000000000ff", new Set());
      w.keepOnlyPacks("../../vault.json", new Set());
    });
    expect(readdirSync(packs)).toEqual([`${a}.sealed`]);
    expect(vault.harnessFolders()).toEqual([HRN]);
  });

  test("harnessIndex reads the index as it is sealed, and nothing that is not one", async () => {
    const { vault, root } = await readyVault();
    expect(vault.harnessIndex(HRN)).toBeUndefined();
    await vault.write(async (w) => w.writeHarnessIndex(HRN, SEALED));
    expect(vault.harnessIndex(HRN)).toMatchObject(SEALED);
    expect(vault.harnessIndex("../people")).toBeUndefined();
    writeFileSync(join(root, "harnesses", HRN, "index.sealed"), "{");
    expect(vault.harnessIndex(HRN)).toBeUndefined();
  });

  test("a grant's record is absent, present, or there and not readable", async () => {
    const { vault, root } = await readyVault();
    const [pgr, psn] = [mintId("pgr"), mintId("psn")];
    expect(vault.grantRecord(pgr)).toEqual({ state: "absent" });
    expect(vault.grantRecord("../vault")).toEqual({ state: "absent" });
    mkdirSync(join(root, "grants"));
    const file = `grants/${pgr}.json`;
    for (const [text, named] of [
      ["{", {}],
      ["", {}],
      [JSON.stringify({ pgr, person: psn }), { person: psn }],
      [JSON.stringify({ pgr, person: "sam" }), {}],
    ] as const) {
      writeFileSync(join(root, file), text);
      expect(vault.grantRecord(pgr)).toEqual({ state: "unreadable", file, ...named });
      expect(vault.grantRecords()).toEqual({ records: [], unread: 1, unreadGrants: [pgr] });
    }
    if (MODES_IGNORED) return;
    chmodSync(join(root, "grants"), 0o000);
    try {
      expect(vault.grantRecord(pgr)).toEqual({ state: "unreadable", file });
      const none = { records: [], unread: 1, unreadGrants: [], unlisted: true };
      expect(vault.grantRecords()).toEqual(none as never);
    } finally {
      chmodSync(join(root, "grants"), 0o700);
    }
  });
});

describe("the root", () => {
  test("a root under a .git ancestor is refused and nothing is created", () => {
    const base = tempDir();
    mkdirSync(join(base, "repo", ".git"), { recursive: true });
    const root = join(base, "repo", "home", "people");
    const refused = openVault({ root, secrets: fakeSecrets() });
    expect(refused).toEqual({
      ok: false,
      code: "in-git-work-tree",
      reason: `Profiles can't be kept inside a git work tree (${join(base, "repo")}), where they could be committed. Set CREWHAUS_HANGAR_ROOT to a directory outside it.`,
    });
    expect(existsSync(join(base, "repo", "home"))).toBe(false);
  });

  test.skipIf(process.platform === "win32")(
    "a root reached through a link into a git work tree is refused by its physical path",
    () => {
      const base = tempDir();
      mkdirSync(join(base, "repo", ".git"), { recursive: true });
      mkdirSync(join(base, "repo", "sub"));
      // No ancestor of the name holds .git; the directory the link leads into does.
      symlinkSync(join(base, "repo", "sub"), join(base, "elsewhere"));
      const refused = openVault({ root: join(base, "elsewhere", "a", "b", "people") });
      expect(refused.ok).toBe(false);
      if (!refused.ok) {
        expect(refused.code).toBe("in-git-work-tree");
        expect(refused.reason).toContain(`(${join(base, "repo")})`);
      }
      expect(readdirSync(join(base, "repo", "sub"))).toEqual([]);
    },
  );

  test("a root at or under a registered harness directory is refused and nothing is created", () => {
    const base = tempDir();
    const harness = join(base, "steward");
    mkdirSync(harness);
    for (const root of [harness, join(harness, ".crewhaus", "people")]) {
      const refused = openVault({ root, harnessDirs: [harness] });
      expect(refused.ok).toBe(false);
      if (!refused.ok) {
        expect(refused.code).toBe("in-harness");
        expect(refused.reason).toContain("CREWHAUS_HANGAR_ROOT");
      }
    }
    expect(readdirSync(harness)).toEqual([]);
  });

  test("an ancestor holding only .crewhaus is not a harness: the default root is accepted", async () => {
    const base = tempDir();
    mkdirSync(join(base, ".crewhaus"));
    const root = join(base, ".crewhaus", "hangar", "people");
    const vault = mustOpen({ root, secrets: fakeSecrets(), harnessDirs: [join(base, "other")] });
    expect((await vault.setUp({ custody: "keychain", owner: OWNER })).created).toBe(true);
  });
});

describe("work", () => {
  test("listing N profiles opens each one's record exactly once, and writes nothing", async () => {
    const events: VaultObservation[] = [];
    const { vault, root, secrets } = await readyVault();
    const ids: string[] = [];
    for (const name of ["A", "B", "C", "D"]) ids.push(await person(vault, name));
    const counted = mustOpen({ root, secrets, observe: (event) => events.push(event) });
    for (const row of counted.rows()) await counted.readPerson(row.person);
    const opens = events.filter((e) => e.op === "open" && e.record === "person");
    expect(opens.map((e) => (e as { person: string }).person).sort()).toEqual([...ids].sort());
    expect(events.filter((e) => e.op === "write")).toEqual([]);
  });

  test("reads change no byte and no modification time, and create nothing", async () => {
    const { vault, root } = await readyVault();
    const psn = await person(vault);
    await addNote(vault, psn, "a note");
    const before = snapshot([root]);
    await vault.status();
    vault.rows();
    await vault.readPerson(psn);
    await vault.readClaims(psn);
    await vault.readRejected(psn);
    vault.readExports(psn);
    vault.readActivity(psn, 5);
    await vault.inventory(psn);
    await vault.erasureNonce(psn, "d", 1);
    expect(snapshot([root])).toEqual(before);
  });

  test("a vault not set up answers so, and its reads create nothing", async () => {
    const base = tempDir();
    const root = join(base, "hangar", "people");
    const vault = mustOpen({ root, secrets: fakeSecrets() });
    expect(await vault.status()).toEqual({ state: "not-set-up" });
    expect(vault.rows()).toEqual([]);
    expect(filesUnder(base)).toEqual([]);
    expect(readdirSync(base)).toEqual([]);
  });
});

test("notes compare by meaning: case, spacing and compatible forms fold", () => {
  expect(normalizeNote("  Prefers\tSHORT\n updates ")).toBe("prefers short updates");
  expect(normalizeNote("ﬁne")).toBe("fine");
});
