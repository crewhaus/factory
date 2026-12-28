/**
 * A person's erasure, in the session store: a conversation that used a profile is never
 * summarized; `purgeSessions` removes its files, its proof bundles, its runs' spills and
 * its approval requests (each leaving a content-free `evict` line), on a grant that names
 * it, and nothing else; and a grant made before the session root's key is replaced is
 * refused at the spend, never consumed.
 */
import { afterAll, describe, expect, spyOn, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { mintRunId } from "@crewhaus/control-contract";
import type { ErasureGrant } from "@crewhaus/control-contract/knowledge";
import { rotateDigestKey } from "@crewhaus/control-records";
import { purgeSessions, sessionFilesOf } from "./erasure";
import {
  APPROVALS_DIGEST_KEY_FILE,
  APPROVALS_LOCK_FILE,
  DEFAULT_APPROVALS_FILENAME,
  createPendingApprovalStore,
  openApprovalsIn,
  summarizeSessionIntoIndex,
  supersedeErasedApprovals,
} from "./index";
import {
  ALLOW,
  logLines,
  pending,
  removeTempRoots,
  rendezvousLines,
  tempRoot,
} from "./test-helpers";

afterAll(removeTempRoots);

const TOUCHED = "sess_00000000000000a1";
const OTHER = "sess_00000000000000b2";
const RUN = "run_0123456789abcdef";
const MARKER = ["PLANTED", "person", "5511"].join("-");
const now = () => new Date("2026-11-20T00:00:00.000Z");

function harness(): { crewhaus: string; sessions: string } {
  const crewhaus = join(realpathSync(tempRoot("people-erasure-")), ".crewhaus");
  const sessions = join(crewhaus, "sessions");
  mkdirSync(sessions, { recursive: true });
  for (const id of [TOUCHED, OTHER]) {
    for (const ext of [".json", ".jsonl", ".events.jsonl"]) {
      writeFileSync(join(sessions, `${id}${ext}`), `${MARKER} ${id}\n`);
    }
    mkdirSync(join(crewhaus, "proofs", "demo", id), { recursive: true });
    writeFileSync(join(crewhaus, "proofs", "demo", id, "turn-1.json"), `${MARKER}\n`);
  }
  mkdirSync(join(crewhaus, "tool-results", RUN), { recursive: true });
  writeFileSync(join(crewhaus, "tool-results", RUN, "tu_1.txt"), `${MARKER}\n`);
  return { crewhaus, sessions };
}

const grantFor = (sessions: string, targets: readonly string[]): ErasureGrant => ({
  nonce: "n",
  digest: "d",
  scopes: [
    { store: "sessions", root: sessions, targets },
    { store: "rendezvous", root: sessions, targets },
  ],
});

describe("a conversation that used a profile", () => {
  test("is never summarized; its untouched twin is", () => {
    const { crewhaus, sessions } = harness();
    const lines = (projected: boolean) =>
      [
        { kind: "user_message", payload: { content: "draft it" } },
        ...(projected ? [{ kind: "people_projected", payload: { grant: "pgr_x" } }] : []),
        { kind: "assistant_message", payload: { content: [{ type: "text", text: "done" }] } },
      ]
        .map((e) => JSON.stringify(e))
        .join("\n");
    writeFileSync(join(sessions, `${TOUCHED}.jsonl`), `${lines(true)}\n`);
    writeFileSync(join(sessions, `${OTHER}.jsonl`), `${lines(false)}\n`);
    const index = join(crewhaus, "sessions-index");
    expect(summarizeSessionIntoIndex(TOUCHED, join(sessions, `${TOUCHED}.jsonl`), index)).toBe(
      undefined,
    );
    expect(existsSync(join(index, `${TOUCHED}.json`))).toBe(false);
    expect(summarizeSessionIntoIndex(OTHER, join(sessions, `${OTHER}.jsonl`), index)).toBeDefined();
    expect(existsSync(join(index, `${OTHER}.json`))).toBe(true);
  });

  test("nor is one its people records name: a sub-agent a touched conversation started", () => {
    const { crewhaus, sessions } = harness();
    const CHILD = "sess_00000000000000c3";
    const plain = (text: string) =>
      [
        { kind: "user_message", payload: { content: text } },
        { kind: "assistant_message", payload: { content: [{ type: "text", text: "done" }] } },
      ].map((e) => JSON.stringify(e));
    writeFileSync(
      join(sessions, `${TOUCHED}.jsonl`),
      `${[
        ...plain("draft it"),
        JSON.stringify({ kind: "sub_agent_start", payload: { name: "h", childSessionId: CHILD } }),
      ].join("\n")}\n`,
    );
    writeFileSync(join(sessions, `${CHILD}.jsonl`), `${plain(MARKER).join("\n")}\n`);
    writeFileSync(join(sessions, `${OTHER}.jsonl`), `${plain("hello").join("\n")}\n`);
    mkdirSync(join(crewhaus, "run", "control", "people"), { recursive: true });
    writeFileSync(
      join(crewhaus, "run", "control", "people", "touched.jsonl"),
      `${JSON.stringify({ v: 1, at: "2026-11-20T00:00:00.000Z", session: TOUCHED })}\n`,
    );
    const index = join(crewhaus, "sessions-index");
    for (const id of [TOUCHED, CHILD]) {
      expect(summarizeSessionIntoIndex(id, join(sessions, `${id}.jsonl`), index)).toBeUndefined();
      expect(existsSync(join(index, `${id}.json`))).toBe(false);
    }
    expect(summarizeSessionIntoIndex(OTHER, join(sessions, `${OTHER}.jsonl`), index)).toBeDefined();
  });
});

describe("purgeSessions", () => {
  test("removes the conversation's files and requests, and nothing of another's", async () => {
    const { crewhaus, sessions } = harness();
    const store = createPendingApprovalStore({ rootDir: sessions, now });
    const mine = pending({ sessionId: TOUCHED, input: { note: MARKER } });
    const granted = pending({ sessionId: TOUCHED, input: { note: `${MARKER}-2` } });
    const theirs = pending({ sessionId: OTHER });
    for (const record of [mine, granted, theirs]) await store.persist(record);
    await store.decide(granted.id, { choice: "grant", actor: {} }, ALLOW);
    expect(openApprovalsIn(sessions, [TOUCHED], now().getTime())).toEqual(
      [mine.id, granted.id].sort(),
    );
    expect(sessionFilesOf(sessions, [TOUCHED], [RUN])).toEqual({
      files: [`${TOUCHED}.events.jsonl`, `${TOUCHED}.json`, `${TOUCHED}.jsonl`],
      dirs: [`proofs/demo/${TOUCHED}`, `tool-results/${RUN}`],
      unread: 0,
    });

    const done = await purgeSessions(sessions, [TOUCHED], grantFor(sessions, [TOUCHED, RUN]), {
      runs: [RUN],
      now,
    });
    expect(done).toEqual({ files: 3, dirs: 2, approvals: 2 });
    for (const ext of [".json", ".jsonl", ".events.jsonl"]) {
      expect(existsSync(join(sessions, `${TOUCHED}${ext}`))).toBe(false);
      expect(existsSync(join(sessions, `${OTHER}${ext}`))).toBe(true);
    }
    expect(existsSync(join(crewhaus, "proofs", "demo", TOUCHED))).toBe(false);
    expect(existsSync(join(crewhaus, "proofs", "demo", OTHER))).toBe(true);
    expect(existsSync(join(crewhaus, "tool-results", RUN))).toBe(false);
    expect(rendezvousLines(sessions).map((r) => r["id"])).toEqual([theirs.id]);
    expect(readFileSync(join(sessions, DEFAULT_APPROVALS_FILENAME), "utf8")).not.toContain(MARKER);
    const log = logLines(sessions);
    const evicts = log.filter((l) => l["event"] === "evict");
    expect(evicts.map((l) => [l["decision"], l["reason"]]).sort()).toEqual(
      [
        [mine.id, "erased"],
        [granted.id, "erased"],
      ].sort(),
    );
    expect(
      log
        .filter((l) => l["reason"] === "people-erased")
        .map((l) => l["decision"])
        .sort(),
    ).toEqual([mine.id, granted.id].sort());
    expect(JSON.stringify(log)).not.toContain(MARKER);
    // A re-run finds nothing.
    expect(
      await purgeSessions(sessions, [TOUCHED], grantFor(sessions, [TOUCHED, RUN]), {
        runs: [RUN],
        now,
      }),
    ).toEqual({ files: 0, dirs: 0, approvals: 0 });
  });

  test("refuses a grant that does not name the conversation, removing nothing", async () => {
    const { sessions } = harness();
    await expect(purgeSessions(sessions, [TOUCHED], grantFor(sessions, [OTHER]))).rejects.toThrow(
      "does not name every session",
    );
    await expect(
      purgeSessions(sessions, [TOUCHED], {
        nonce: "n",
        digest: "d",
        scopes: [{ store: "summaries", root: sessions, targets: [TOUCHED] }],
      }),
    ).rejects.toThrow("does not cover");
    expect(existsSync(join(sessions, `${TOUCHED}.jsonl`))).toBe(true);
  });

  test("a run of any family the contract classifies can be named; only a spill-shaped one has a directory", async () => {
    const { crewhaus, sessions } = harness();
    const runs = [
      RUN,
      "grun_0123456789abcdef",
      "run_abc",
      "run_channel",
      "wf_123e4567-e89b-42d3-a456-426614174000",
    ];
    const done = await purgeSessions(sessions, [TOUCHED], grantFor(sessions, [TOUCHED, ...runs]), {
      runs,
      now,
    });
    expect(done).toEqual({ files: 3, dirs: 2, approvals: 0 });
    expect(existsSync(join(crewhaus, "tool-results", RUN))).toBe(false);
    // An id of no known family is refused, removing nothing.
    const again = harness();
    await expect(
      purgeSessions(again.sessions, [TOUCHED], grantFor(again.sessions, [TOUCHED, "nope_1"]), {
        runs: ["nope_1"],
      }),
    ).rejects.toThrow("does not name every run");
    expect(existsSync(join(again.sessions, `${TOUCHED}.jsonl`))).toBe(true);
  });

  test("a session root that is not there holds nothing to remove", async () => {
    const root = join(realpathSync(tempRoot("people-erasure-absent-")), ".crewhaus", "sessions");
    expect(await purgeSessions(root, [TOUCHED], grantFor(root, [TOUCHED]), { now })).toEqual({
      files: 0,
      dirs: 0,
      approvals: 0,
    });
    expect(existsSync(root)).toBe(false);
  });

  test("a moved session root: its files go from there, proofs and spills from the state directory", async () => {
    const { crewhaus } = harness();
    const harnessDir = join(crewhaus, "..");
    const moved = join(harnessDir, "data", "sessions");
    mkdirSync(moved, { recursive: true });
    writeFileSync(join(moved, `${TOUCHED}.jsonl`), `${MARKER}\n`);
    const done = await purgeSessions(moved, [TOUCHED], grantFor(moved, [TOUCHED, RUN]), {
      runs: [RUN],
      now,
      stateDir: crewhaus,
    });
    expect(done).toEqual({ files: 1, dirs: 2, approvals: 0 });
    expect(existsSync(join(moved, `${TOUCHED}.jsonl`))).toBe(false);
    expect(existsSync(join(crewhaus, "proofs", "demo", TOUCHED))).toBe(false);
    expect(existsSync(join(crewhaus, "tool-results", RUN))).toBe(false);
  });

  test("a root the disk names as the grant does is the grant's, however it was asked for", async () => {
    const { sessions } = harness();
    const asked = join(sessions, "..", "asked-otherwise");
    const native = realpathSync.native;
    // As Windows answers for another letter case: only `native` gives the name on the disk.
    const answers = spyOn(realpathSync, "native").mockImplementation(((p: string) =>
      p === asked ? native(sessions) : native(p)) as typeof native);
    try {
      const done = await purgeSessions(sessions, [TOUCHED], grantFor(asked, [TOUCHED]), { now });
      expect(done.files).toBe(3);
    } finally {
      answers.mockRestore();
    }
    expect(existsSync(join(sessions, `${TOUCHED}.jsonl`))).toBe(false);
  });

  test("a linked proofs directory is never descended", async () => {
    const { crewhaus, sessions } = harness();
    const outside = join(realpathSync(tempRoot("people-erasure-out-")), "proofs");
    mkdirSync(join(outside, "demo", TOUCHED), { recursive: true });
    writeFileSync(join(outside, "demo", TOUCHED, "turn-1.json"), "{}\n");
    const real = join(crewhaus, "proofs");
    rmSync(real, { recursive: true, force: true });
    symlinkSync(outside, real);
    const left = sessionFilesOf(sessions, [TOUCHED], [RUN]);
    expect([left.dirs, left.unread]).toEqual([[`tool-results/${RUN}`], 1]);
    await purgeSessions(sessions, [TOUCHED], grantFor(sessions, [TOUCHED]), { now });
    expect(existsSync(join(outside, "demo", TOUCHED, "turn-1.json"))).toBe(true);
  });

  test("each link among what a conversation left is counted; a plain file beside it is not", () => {
    const { crewhaus, sessions } = harness();
    const outside = realpathSync(tempRoot("people-erasure-links-"));
    const unread = () => sessionFilesOf(sessions, [TOUCHED], [RUN]).unread;
    writeFileSync(join(crewhaus, "proofs", ".DS_Store"), "");
    writeFileSync(join(sessions, ".DS_Store"), "");
    expect(unread()).toBe(0);
    const links = [
      join(sessions, `${TOUCHED}.jsonl`),
      join(crewhaus, "proofs", "demo", TOUCHED),
      join(crewhaus, "proofs", "other"),
      join(crewhaus, "tool-results", RUN),
    ];
    for (const [n, path] of links.entries()) {
      rmSync(path, { recursive: true, force: true });
      symlinkSync(outside, path);
      expect([path, unread()]).toEqual([path, n + 1]);
    }
    // Another conversation's, or a run nobody named, is not this one's.
    symlinkSync(outside, join(sessions, "sess_00000000000000f9.json"));
    expect(unread()).toBe(links.length);
  });
});

describe("the session root's key, replaced by an erasure", () => {
  test("a grant made before is refused at the spend, never consumed", async () => {
    const root = realpathSync(tempRoot("people-erasure-key-"));
    const store = createPendingApprovalStore({ rootDir: root, now });
    const record = pending({
      sessionId: OTHER,
      runId: RUN,
      places: [{ path: "/work/out.txt", at: ["/work/out.txt"] }],
      binding: {
        runId: RUN,
        resumeScope: `session:${OTHER}`,
        sessionId: OTHER,
        resourceRevisionBound: false,
      } as never,
    });
    await store.persist(record);
    await store.decide(record.id, { choice: "grant", actor: {} }, ALLOW);
    expect(
      await rotateDigestKey(root, { file: APPROVALS_DIGEST_KEY_FILE, lock: APPROVALS_LOCK_FILE }),
    ).toEqual({ rotated: true });
    const answer = await store.consume?.(record.id, {
      runId: mintRunId(),
      resumeScope: `session:${OTHER}`,
      places: [{ path: "/work/out.txt", at: ["/work/out.txt"] }],
      approvers: { state: "absent" },
    });
    expect(answer?.outcome).toBe("refused");
    expect(logLines(root).some((l) => l["event"] === "consume")).toBe(false);
  });

  test("withdrawing an erased person's request is idempotent", async () => {
    const root = realpathSync(tempRoot("people-erasure-withdraw-"));
    const store = createPendingApprovalStore({ rootDir: root, now });
    const record = pending({ sessionId: TOUCHED });
    await store.persist(record);
    expect((await supersedeErasedApprovals(root, [record.id], now)).superseded).toEqual([
      record.id,
    ]);
    expect((await supersedeErasedApprovals(root, [record.id], now)).superseded).toEqual([]);
  });
});
