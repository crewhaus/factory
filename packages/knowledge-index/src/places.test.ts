/** Where a person's change goes: the store that owns the bytes, and personal data by its handle only. */
import { afterAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { formatKnowledgeId } from "@crewhaus/control-contract/knowledge";
import { ensureDigestKey, personalItemDigest } from "@crewhaus/control-records";
import {
  HRN,
  SESS,
  memories,
  now,
  removeTempDirs,
  session,
  state,
  tempDir,
  touchedSession,
  wiki,
} from "./__test__/fixtures";
import { articlePlace, factPlace, recordedFactId, workingPlaces } from "./places";

afterAll(removeTempDirs);

const at = (dir: string) => ({ harnessDir: dir, hrn: HRN, now });
const fact = (localId: string, partition?: string): string =>
  formatKnowledgeId({
    store: "facts",
    spec: "bot",
    localId,
    ...(partition !== undefined ? { partition } : {}),
  }) ?? "";

async function handleOf(dir: string, id: string): Promise<string> {
  const key = await ensureDigestKey(dir);
  if (key.state !== "present") throw new Error("no key");
  return `mem_${await personalItemDigest(key.hmac, id)}`;
}

describe("a fact", () => {
  test("is found by its id, with its store's own address", async () => {
    const dir = tempDir();
    const { id } = await memories(dir).remember("Refunds over 500 need a manager", []);
    const place = await factPlace(at(dir), fact(id));
    expect(place).toMatchObject({
      specName: "bot",
      rootDir: join(dir, ".crewhaus", "memories"),
      factId: id,
      personal: false,
      marked: [],
    });
    expect(await place?.itemIdOf(id, false)).toBe(fact(id));
    for (const other of [
      fact("mem_00000000000000ff"),
      fact(id, "t.acme"),
      "facts~other~-~mem_00000000000000ff",
      "wiki~bot~-~refunds",
      "nothing",
    ]) {
      expect(await factPlace(at(dir), other)).toBeUndefined();
    }
  });

  test("marked personal, answers by its handle and never by its own id", async () => {
    const dir = tempDir();
    const store = memories(dir);
    const old = await store.remember("Sam takes tea", []);
    const handle = await handleOf(dir, old.id);
    // A handle means nothing before the mark.
    expect(await factPlace(at(dir), fact(handle))).toBeUndefined();
    await store.annotate(old.id, { category: "person" });
    const { successor } = await store.supersede(old.id, "Sam takes coffee", { reason: "asked" });
    for (const id of [old.id, successor.id]) {
      expect(await factPlace(at(dir), fact(id))).toBeUndefined();
      const place = await factPlace(at(dir), fact(await handleOf(dir, id)));
      expect(place).toMatchObject({ factId: id, personal: true });
      expect(place?.marked).toContain(old.id);
      expect(await place?.itemIdOf(id, true)).toBe(fact(await handleOf(dir, id)));
    }
  });

  test("captured while a person's profile was used, is personal with no mark of its own", async () => {
    const dir = tempDir();
    session(dir, SESS);
    const { id } = await memories(dir).remember("Sam is moving", [], {
      provenance: { sessionId: SESS },
    });
    const handle = await handleOf(dir, id);
    await touchedSession(dir, SESS);
    expect(await factPlace(at(dir), fact(id))).toBeUndefined();
    expect(await factPlace(at(dir), fact(handle))).toMatchObject({
      factId: id,
      personal: true,
      marked: [],
    });
  });
});

describe("what a lasting record names", () => {
  test("a fact's handle once there is a key, marked or not; anything else as it is", async () => {
    const dir = tempDir();
    const { id } = await memories(dir).remember("Sam takes tea", []);
    expect(await recordedFactId(at(dir), fact(id))).toBe(fact(id));
    const handle = fact(await handleOf(dir, id));
    expect(await recordedFactId(at(dir), fact(id))).toBe(handle);
    for (const other of [fact("mem_00000000000000ff"), handle, "wiki~bot~-~refunds"]) {
      expect(await recordedFactId(at(dir), other)).toBe(other);
    }
  });
});

describe("an article and working memory", () => {
  test("only those this harness keeps itself, by spec", async () => {
    const dir = tempDir();
    await wiki(dir).write({ slug: "refunds", title: "Refunds", body: "Text." });
    expect(articlePlace(at(dir), "wiki~bot~-~refunds")).toEqual({
      specName: "bot",
      rootDir: join(dir, ".crewhaus", "wiki"),
      slug: "refunds",
    });
    for (const other of ["wiki~-~c~refunds", "wiki~other~-~refunds", "wiki~bot~-~Not.A.Slug"]) {
      expect(articlePlace(at(dir), other)).toBeUndefined();
    }
    expect(workingPlaces(at(dir))).toEqual([]);
    await state(dir).writeFocus("One");
    await state(dir, { spec: "ant" }).writeFocus("Two");
    expect(workingPlaces(at(dir)).map((place) => place.specName)).toEqual(["ant", "bot"]);
  });
});
