/**
 * Every earlier memory, wiki and Thredz route says where the versioned API answers the same,
 * or is listed with the reason nothing does; and each address named is one this Home serves.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { createWikiStore } from "@crewhaus/wiki-store";
import { type V1Home, v1Home } from "./__test__/v1-home";
import { NO_SUCCESSOR, successorOf } from "./legacy-successors";
import { matchRequest } from "./route-match";
import { ROUTE_TABLE } from "./route-table";

const ID = "hrn_0123456789abcdef";
/** The rows this map speaks for: by key, as the table names them. */
const SPOKEN_FOR = /^(?:memory|wiki|thredz|continuity|knowledge$|search$)/;

describe("the map", () => {
  const rows = ROUTE_TABLE.filter((row) => row.v1 !== true && SPOKEN_FOR.test(row.key));

  test("each row has a successor this Home serves, or a reason it has none", () => {
    expect(rows.length).toBeGreaterThan(40);
    for (const row of rows) {
      const successor = successorOf(row.key, { id: ID });
      expect([row.key, successor !== undefined]).toEqual([
        row.key,
        !Object.hasOwn(NO_SUCCESSOR, row.key),
      ]);
      if (successor === undefined) continue;
      const path = new URL(successor, "http://home").pathname.split("/").filter((s) => s !== "");
      const served = ["GET", "POST"].some((method) => matchRequest(method, path)?.row.v1 === true);
      expect([successor, served]).toEqual([successor, true]);
    }
  });

  test("no reason is kept for a row that is gone, and any other row has no successor", () => {
    const keys = new Set(rows.map((row) => row.key));
    expect(Object.keys(NO_SUCCESSOR).filter((key) => !keys.has(key))).toEqual([]);
    for (const key of ["sessions", "toString", "knowledge.reindex"]) {
      expect(successorOf(key, { id: ID })).toBeUndefined();
    }
  });
});

describe("the answers", () => {
  let home: V1Home;
  let h: { id: string; dir: string };
  beforeAll(async () => {
    home = await v1Home();
    h = await home.harness("linked");
    await createWikiStore({ specName: "linked", rootDir: join(h.dir, ".crewhaus", "wiki") }).write({
      slug: "hours",
      title: "Hours",
      body: "Open at eight.",
    });
  }, 60_000);
  afterAll(() => home?.t.stop());

  test("a read and a write each name it, and a route with none does not", async () => {
    const at = `/api/h/${h.id}`;
    const items = `</api/v1/harnesses/${h.id}/knowledge/items?type=wiki>; rel="successor-version"`;
    const read = await home.call("GET", `${at}/memory/wiki/hours`);
    expect([read.status, read.headers.get("link")]).toEqual([200, items]);
    const saved = await home.call("PUT", `${at}/memory/wiki/hours`, {
      body: { title: "Hours", body: "Open at nine.", expectedVersion: 1 },
    });
    expect([saved.status, saved.headers.get("link")]).toEqual([200, items]);
    const list = await home.call("GET", `/api/v1/harnesses/${h.id}/knowledge/items?type=wiki`);
    expect((list.body["items"] as unknown[]).length).toBe(1);
    const reflect = await home.call("GET", `${at}/memory/reflect`);
    expect([reflect.status, reflect.headers.get("link")]).toEqual([200, null]);
  });
});
