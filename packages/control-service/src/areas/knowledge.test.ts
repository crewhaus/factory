/**
 * What the stores say of a knowledge command whose outcome nobody saw: a change that landed is
 * settled `succeeded`, one that did not `failed`, and one nobody can tell stays `unknown`.
 * Each command is submitted for real, stopped before it is settled, then reconciled.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createContinuityStore, restoreFromTrash } from "@crewhaus/continuity-store";
import { KNOWLEDGE_MODULE } from "@crewhaus/control-contract";
import {
  append,
  controlPaths,
  ensureDigestKey,
  harnessLedger,
  personalItemDigest,
} from "@crewhaus/control-records";
import { createMemoryStore } from "@crewhaus/memory-store";
import { createWikiStore } from "@crewhaus/wiki-store";
import { commandsLedgerOf } from "../ledgers";
import { NEEDS_DECISION } from "../refusal";
import {
  NOW,
  type Rig,
  plantReceipt,
  removeFolderLink,
  removeTempDirs,
  rig,
  rowsOf,
  treeBytes,
} from "../test-helpers";
import { KNOWLEDGE_RUNTIME } from "./knowledge";

afterAll(removeTempDirs);

const HRN = "hrn_00000000000000c1";
const SESSION = "sess_00000000000000c1";

const facts = (r: Rig) =>
  createMemoryStore({ specName: "demo", rootDir: join(r.harness, ".crewhaus", "memories") });
const articles = (r: Rig) =>
  createWikiStore({ specName: "demo", rootDir: join(r.harness, ".crewhaus", "wiki") });
const working = (r: Rig) =>
  createContinuityStore({
    specName: "demo",
    rootDir: join(r.harness, ".crewhaus", "state"),
    now: () => new Date(r.clock.now),
  });
const fact = (id: string): string => `facts~demo~-~${id}`;

type Asked = {
  readonly kind: string;
  /** The item in the request's path. */
  readonly item?: string;
  /** The item the receipt names, when it is another one. */
  readonly named?: string;
  readonly body?: Readonly<Record<string, unknown>>;
};

/** One command that stopped after `act` and before it was settled, as recovery leaves it. */
async function interrupted(
  r: Rig,
  asked: Asked,
  act: (cmd: string) => unknown = () => undefined,
): Promise<string> {
  const named = asked.named ?? asked.item;
  const found = await new Promise<Parameters<typeof plantReceipt>[1]>((stopped, refused) => {
    r.service.commands
      .submit(
        {
          kind: asked.kind,
          target: named !== undefined ? `${HRN}/knowledge/${named}` : `home/harness/${HRN}`,
          ledger: { harness: r.harness },
          via: "home",
          params: { h: HRN, ...(asked.item !== undefined ? { item: asked.item } : {}) },
          body: asked.body ?? {},
        },
        async (receipt) => {
          await act(receipt.id);
          stopped(receipt);
          // The process ended here: nothing settles the command.
          return new Promise(() => undefined);
        },
      )
      .then(() => refused(new Error("the command ended")), refused);
  });
  plantReceipt(commandsLedgerOf(r.harness), {
    ...found,
    state: "unknown",
    outcome: NEEDS_DECISION,
  });
  return found.id;
}

async function settled(r: Rig, cmd: string): Promise<string> {
  await r.service.commands.reconcile("all");
  const rows = rowsOf(commandsLedgerOf(r.harness)).filter((row) => row["id"] === cmd);
  return String(rows.at(-1)?.["state"]);
}

const server = (more: Parameters<typeof rig>[0] = {}): Rig => rig({ mode: "server", ...more });

test("every command of the area that changes something can be reconciled, and none is run again", () => {
  expect(Object.keys(KNOWLEDGE_RUNTIME.reconcilers ?? {}).sort()).toEqual(
    KNOWLEDGE_MODULE.commandKinds.map(({ id }) => id).sort(),
  );
  expect(KNOWLEDGE_RUNTIME.executors).toBeUndefined();
});

describe("facts", () => {
  const correcting = (item: string): Asked => ({
    kind: "knowledge.facts.correct",
    item,
    body: { text: "The office opens at nine", reason: "read the sign" },
  });

  test("a correction that landed: succeeded, with one new fact", async () => {
    const r = server();
    const old = await facts(r).remember("The office opens at eight", []);
    const cmd = await interrupted(r, correcting(fact(old.id)), (id) =>
      facts(r).supersede(old.id, "The office opens at nine", {
        reason: "read the sign",
        author: { kind: "operator", via: "hangar", cmd: id },
      }),
    );
    expect(await settled(r, cmd)).toBe("succeeded");
    expect((await facts(r).list()).filter((each) => each.status === "live")).toHaveLength(1);
  });

  test("one stopped between the new fact and the old one's end: finished, then succeeded", async () => {
    const r = server();
    const old = await facts(r).remember("The office opens at eight", []);
    const cmd = await interrupted(r, correcting(fact(old.id)), (id) =>
      // The successor's line landed, and the old fact's end did not.
      appendFileSync(
        facts(r).path(),
        `${JSON.stringify({
          id: "mem_00000000000000aa",
          text: "The office opens at nine",
          tags: [],
          createdAt: new Date(NOW).toISOString(),
          schemaVersion: 2,
          provenance: {
            correctionOf: old.id,
            author: { kind: "operator", via: "hangar", cmd: id },
          },
        })}\n`,
      ),
    );
    expect(await settled(r, cmd)).toBe("succeeded");
    const items = await facts(r).list();
    expect(items).toHaveLength(2);
    expect(items.map((each) => [each.entry.id, each.status, each.entry.supersededBy])).toEqual([
      [old.id, "superseded", "mem_00000000000000aa"],
      ["mem_00000000000000aa", "live", undefined],
    ]);
  });

  test("one that never reached the store: failed, and nothing is written there", async () => {
    const r = server();
    const old = await facts(r).remember("The office opens at eight", []);
    const before = treeBytes(join(r.harness, ".crewhaus", "memories"));
    const cmd = await interrupted(r, correcting(fact(old.id)));
    expect(await settled(r, cmd)).toBe("failed");
    expect(treeBytes(join(r.harness, ".crewhaus", "memories"))).toEqual(before);
  });

  test("a forgotten fact is found by the handle its receipt names", async () => {
    const r = server();
    const key = await ensureDigestKey(r.harness);
    if (key.state !== "present") throw new Error("no key");
    const old = await facts(r).remember("The printer is on floor two", []);
    const named = fact(`mem_${await personalItemDigest(key.hmac, old.id)}`);
    const asked: Asked = {
      kind: "knowledge.facts.forget",
      item: fact(old.id),
      named,
      body: { reason: "gone" },
    };
    const never = await interrupted(r, asked);
    expect(await settled(r, never)).toBe("failed");
    const cmd = await interrupted(r, asked, () => facts(r).forget(old.id));
    expect(await settled(r, cmd)).toBe("succeeded");
  });

  test("a mark is compared with what was asked for, either way", async () => {
    const r = server();
    const key = await ensureDigestKey(r.harness);
    if (key.state !== "present") throw new Error("no key");
    const { id } = await facts(r).remember("Sam takes two sugars", []);
    const named = fact(`mem_${await personalItemDigest(key.hmac, id)}`);
    const asked = (item: string, category: "person" | null): Asked => ({
      kind: "knowledge.facts.mark",
      item,
      named,
      body: { category },
    });
    expect(await settled(r, await interrupted(r, asked(fact(id), "person")))).toBe("failed");
    expect(
      await settled(
        r,
        await interrupted(r, asked(fact(id), "person"), () =>
          facts(r).annotate(id, { category: "person" }),
        ),
      ),
    ).toBe("succeeded");
    expect(
      await settled(
        r,
        await interrupted(r, asked(named, null), () => facts(r).annotate(id, { category: null })),
      ),
    ).toBe("succeeded");
  });
});

describe("articles kept here", () => {
  const ID = "wiki~demo~-~hours";
  async function withArticle(): Promise<Rig> {
    const r = server();
    await articles(r).write({ slug: "hours", title: "Hours", body: "Eight." });
    return r;
  }

  test("a new version names its command, also after another one followed", async () => {
    const r = await withArticle();
    const asked: Asked = {
      kind: "knowledge.wiki.revise",
      item: ID,
      body: { body: "Nine.", expectVersion: 1 },
    };
    expect(await settled(r, await interrupted(r, asked))).toBe("failed");
    const cmd = await interrupted(r, asked, async (id) => {
      const by = { kind: "operator", via: "hangar", cmd: id } as const;
      const at = { slug: "hours", title: "Hours" };
      await articles(r).write({ ...at, body: "Nine.", expectedVersion: 1, author: by });
      await articles(r).write({ ...at, body: "Ten.", expectedVersion: 2 });
    });
    expect(await settled(r, cmd)).toBe("succeeded");
  });

  test("an archive is compared with the state; signals that moved on since stay unknown", async () => {
    const r = await withArticle();
    const archive: Asked = {
      kind: "knowledge.wiki.archive",
      item: ID,
      body: { archived: true, expectVersion: 1 },
    };
    expect(await settled(r, await interrupted(r, archive))).toBe("failed");
    const done = await interrupted(r, archive, () => articles(r).setStatus("hours", "archived"));
    expect(await settled(r, done)).toBe("succeeded");

    const signals: Asked = {
      kind: "knowledge.wiki.signals",
      item: ID,
      body: { confidence: 0.75, expectVersion: 1 },
    };
    const landed = await interrupted(r, signals, () =>
      articles(r).setSignals("hours", { confidence: 0.75 }),
    );
    expect(await settled(r, landed)).toBe("succeeded");
    const since = await interrupted(r, signals, () =>
      articles(r).setSignals("hours", { confidence: 0.2 }),
    );
    expect(await settled(r, since)).toBe("unknown");
  });
});

describe("records that name what was done", () => {
  test("a retired lesson, a kept conversation and an erasure", async () => {
    const r = server();
    const lesson = "lessons~-~-~l00000000000000c1";
    const retire: Asked = { kind: "knowledge.lessons.retire", item: lesson };
    expect(await settled(r, await interrupted(r, retire))).toBe("unknown");
    const put = (rel: string, text: string): void => {
      mkdirSync(dirname(join(r.harness, rel)), { recursive: true });
      writeFileSync(join(r.harness, rel), text);
    };
    const retired = await interrupted(r, retire, (cmd) =>
      put(".crewhaus/lessons/retired.jsonl", `${JSON.stringify({ v: 1, lesson: "l1", cmd })}\n`),
    );
    expect(await settled(r, retired)).toBe("succeeded");

    const { id } = await facts(r).remember("The door code changes", [], {
      provenance: { sessionId: SESSION },
    });
    const keep: Asked = { kind: "knowledge.evidence.keep", item: fact(id) };
    expect(await settled(r, await interrupted(r, keep))).toBe("failed");
    const kept = await interrupted(r, keep, () =>
      put(".crewhaus/retention.json", JSON.stringify({ version: 1, pins: [SESSION] })),
    );
    expect(await settled(r, kept)).toBe("succeeded");

    const erase: Asked = { kind: "knowledge.erase", body: { items: [fact(id)] } };
    // Some of it may have happened: never said not to have.
    expect(await settled(r, await interrupted(r, erase))).toBe("unknown");
    const dir = controlPaths(r.harness).knowledgeErasuresDir;
    const erased = await interrupted(r, erase, (cmd) => {
      const row = { v: 1, id: `erasure_${"0".repeat(32)}`, cmd };
      expect(append(harnessLedger(r.harness, { dir }), row).ok).toBe(true);
    });
    expect(await settled(r, erased)).toBe("succeeded");
  });
});

describe("working memory", () => {
  test("a clear is found by the files it moved", async () => {
    const r = server();
    await working(r).writeFocus("Answer the hours question");
    const { fingerprint } = await working(r).planClear("focus");
    const clear: Asked = {
      kind: "knowledge.working.clear",
      body: { scope: "focus", fingerprint },
    };
    expect(await settled(r, await interrupted(r, clear))).toBe("failed");
    const cmd = await interrupted(r, clear, () => working(r).clear("focus"));
    expect(await settled(r, cmd)).toBe("succeeded");
    // Something else was moved meanwhile: that is not what this one asked for.
    const other: Asked = { ...clear, body: { scope: "focus", fingerprint: "a".repeat(64) } };
    expect(await settled(r, await interrupted(r, other))).toBe("unknown");
  });

  test("a clear whose snapshot is not to be seen is nobody's to call, unless what it named is still there", async () => {
    const r = server();
    const root = join(r.harness, ".crewhaus");
    await working(r).writeFocus("Answer the hours question");
    const clear: Asked = {
      kind: "knowledge.working.clear",
      body: {
        scope: "focus",
        fingerprint: (await working(r).planClear("focus")).fingerprint,
      },
    };
    const cmd = await interrupted(r, clear, async () => {
      await working(r).clear("focus");
      rmSync(join(root, "trash"), { recursive: true });
    });
    expect(await settled(r, cmd)).toBe("unknown");
  });

  test("a restore is done when its own record says so, and by nothing else", async () => {
    const r = server();
    const root = join(r.harness, ".crewhaus");
    const cleared = async () => {
      await working(r).writeFocus("Answer the hours question");
      return (await working(r).clear("focus")).ts;
    };
    const asked = (stamp: string): Asked => ({
      kind: "knowledge.working.restore",
      body: { stamp },
    });
    const ts = await cleared();
    expect(await settled(r, await interrupted(r, asked(ts)))).toBe("unknown");
    // Purged, or kept where nobody looks: the snapshot is not in the list, and was not put back.
    const purged = await interrupted(r, asked(ts), () =>
      rmSync(join(root, "trash", ts), { recursive: true }),
    );
    expect(await settled(r, purged)).toBe("unknown");
    const linked = await interrupted(r, asked(await cleared()), () => {
      renameSync(join(root, "trash"), join(root, "kept"));
      symlinkSync(join(root, "kept"), join(root, "trash"));
    });
    expect(await settled(r, linked)).toBe("unknown");
    removeFolderLink(join(root, "trash"));
    renameSync(join(root, "kept"), join(root, "trash"));
    const again = (await working(r).listTrash())[0]?.ts as string;
    const cmd = await interrupted(r, asked(again), (id) =>
      restoreFromTrash(again, root, { cmd: id }),
    );
    expect(await settled(r, cmd)).toBe("succeeded");
  });
});

describe("what only Home can see", () => {
  const save: Asked = { kind: "knowledge.wiki.revise", item: "wiki~-~c~hours", body: {} };

  test("an article kept in Thredz is asked through the port, and without one stays unknown", async () => {
    const without = server();
    expect(await settled(without, await interrupted(without, save))).toBe("unknown");
    for (const [answer, state] of [
      ["done", "succeeded"],
      ["not-done", "failed"],
      ["unknown", "unknown"],
    ] as const) {
      const seen: string[] = [];
      const r = server({
        observeExternal: async (receipt) => {
          seen.push(receipt.id);
          return answer;
        },
      });
      const cmd = await interrupted(r, save);
      expect([answer, await settled(r, cmd)]).toEqual([answer, state]);
      expect(seen).toEqual([cmd]);
    }
  });

  test("a harness that has no folder any more is never said to have changed", async () => {
    const r = server();
    const cmd = await interrupted(r, {
      kind: "knowledge.facts.forget",
      item: fact("mem_00000000000000aa"),
    });
    rmSync(join(r.harness, ".crewhaus", "memories"), { recursive: true, force: true });
    expect(await settled(r, cmd)).toBe("unknown");
  });
});
