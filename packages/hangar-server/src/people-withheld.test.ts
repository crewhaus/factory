/**
 * Home's legacy session routes and a conversation that used private profile notes:
 * the list keeps it to its id, times and counts, and the transcript route refuses it.
 */
import { describe, expect, test } from "bun:test";
import { chmodSync, lstatSync, mkdirSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { logLine, makeFixtureHarness } from "./fixture";
import { bootTestServer } from "./testkit";

const NOW = Date.parse("2026-08-03T00:00:00.000Z");
const TOUCHED = "sess_00000000000000a1";
const PLAIN = "sess_00000000000000a2";
const GRANT = "pgr_01jx0000000000000000000000";

describe("legacy session routes", () => {
  test("a touched conversation is listed with no content-derived field and its transcript refused", async () => {
    const t = bootTestServer({ now: () => NOW });
    try {
      const dir = makeFixtureHarness(join(t.harnessesRoot, "notes"), {
        sessions: [
          {
            id: TOUCHED,
            name: "dinner plans with Sam",
            updatedAt: "2026-08-02T00:00:00.000Z",
            log: [
              logLine("user_message", { text: "hello" }),
              logLine("people_projected", {
                projectionId: "p1",
                slot: "asker",
                kind: "asker",
                grant: GRANT,
                rev: 1,
                purpose: "communication",
                claimRefs: [],
                withheld: { count: 0, reasons: [] },
                chars: 10,
              }),
            ],
          },
          {
            id: PLAIN,
            name: "plain chat",
            updatedAt: "2026-08-02T00:00:00.000Z",
            log: [logLine("user_message", { text: "hi" })],
          },
        ],
      });
      mkdirSync(join(dir, ".crewhaus", "run", "control", "people"), { recursive: true });
      const reg = await t.api("/api/harnesses", { method: "POST", body: JSON.stringify({ dir }) });
      const id = (reg.body["entry"] as { id: string }).id;

      const list = await t.api(`/api/h/${id}/sessions`);
      expect(list.status).toBe(200);
      const rows = list.body["sessions"] as Record<string, unknown>[];
      const touched = rows.find((row) => row["id"] === TOUCHED);
      expect(touched).toEqual(expect.objectContaining({ name: "", model: "", hidden: ["people"] }));
      expect(JSON.stringify(list.body)).not.toContain("dinner plans");
      expect(rows.find((row) => row["id"] === PLAIN)?.["name"]).toBe("plain chat");

      const refused = await t.api(`/api/h/${id}/sessions/${TOUCHED}`);
      expect(refused.status).toBe(403);
      expect(refused.body["reason"]).toBe("people_withheld");
      expect(String(refused.body["error"])).toBe(
        "This conversation used private profile notes. It can't be shown here yet.",
      );
      const raw = await t.api(`/api/h/${id}/sessions/${TOUCHED}?raw=1`);
      expect(raw.status).toBe(403);

      const plain = await t.api(`/api/h/${id}/sessions/${PLAIN}`);
      expect(plain.status).toBe(200);

      // The raw browser answers the same for the conversation's log.
      const inspected = await t.api(
        `/api/h/${id}/inspect/raw?path=${encodeURIComponent(`.crewhaus/sessions/${TOUCHED}.jsonl`)}`,
      );
      expect(inspected.status).toBe(403);
      expect(inspected.body["reason"]).toBe("people_withheld");
      expect(JSON.stringify(inspected.body)).not.toContain("hello");
      const plainRaw = await t.api(
        `/api/h/${id}/inspect/raw?path=${encodeURIComponent(`.crewhaus/sessions/${PLAIN}.jsonl`)}`,
      );
      expect(plainRaw.status).toBe(200);
    } finally {
      await t.stop();
    }
  });

  test("records that can't be read withhold every conversation", async () => {
    if (process.platform === "win32" || process.getuid?.() === 0) return; // file modes
    const t = bootTestServer({ now: () => NOW });
    try {
      const dir = makeFixtureHarness(join(t.harnessesRoot, "unread"), {
        sessions: [
          {
            id: PLAIN,
            name: "plain chat",
            updatedAt: "2026-08-02T00:00:00.000Z",
            log: [logLine("user_message", { text: "hi there" })],
          },
        ],
      });
      const people = join(dir, ".crewhaus", "run", "control", "people");
      mkdirSync(people, { recursive: true });
      const file = join(people, "touched.jsonl");
      writeFileSync(file, "");
      chmodSync(file, 0o000);
      const reg = await t.api("/api/harnesses", { method: "POST", body: JSON.stringify({ dir }) });
      const id = (reg.body["entry"] as { id: string }).id;

      const list = await t.api(`/api/h/${id}/sessions`);
      expect(list.status).toBe(200);
      const rows = list.body["sessions"] as Record<string, unknown>[];
      expect(rows.find((row) => row["id"] === PLAIN)).toEqual(
        expect.objectContaining({ name: "", hidden: ["people"] }),
      );
      expect(String(list.body["note"])).toContain("couldn't be checked");
      expect(JSON.stringify(list.body)).not.toContain("plain chat");

      for (const path of [
        `/api/h/${id}/sessions/${PLAIN}`,
        `/api/h/${id}/sessions/${PLAIN}?raw=1`,
      ]) {
        const refused = await t.api(path);
        expect(refused.status).toBe(403);
        expect(refused.body["reason"]).toBe("people_withheld");
        expect(JSON.stringify(refused.body)).not.toContain("hi there");
      }
      const inspected = await t.api(
        `/api/h/${id}/inspect/raw?path=${encodeURIComponent(`.crewhaus/sessions/${PLAIN}.jsonl`)}`,
      );
      expect(inspected.status).toBe(403);
      chmodSync(file, 0o600);
    } finally {
      await t.stop();
    }
  });

  test("with the sessions folder unreachable, every saved summary is withheld: a people mark may be in it", async () => {
    const t = bootTestServer({ now: () => NOW });
    try {
      /** A harness with two saved summaries, and how each is answered. */
      const summarized = async (name: string) => {
        const dir = makeFixtureHarness(join(t.harnessesRoot, name), {
          sessionIndex: {
            [TOUCHED]: { summarizedAt: "2026-08-02T00:00:00.000Z", lastAnswer: "hello there" },
            [PLAIN]: { summarizedAt: "2026-08-02T00:00:00.000Z", lastAnswer: "hello there" },
          },
        });
        const reg = await t.api("/api/harnesses", {
          method: "POST",
          body: JSON.stringify({ dir }),
        });
        const id = (reg.body["entry"] as { id: string }).id;
        const summaries = async (served: boolean) => {
          for (const session of [TOUCHED, PLAIN]) {
            const rel = `.crewhaus/sessions-index/${session}.json`;
            const res = await t.api(`/api/h/${id}/inspect/raw?path=${encodeURIComponent(rel)}`);
            expect([name, session, res.status]).toEqual([name, session, served ? 200 : 403]);
            expect(JSON.stringify(res.body).includes("hello there")).toBe(served);
            if (!served) expect(res.body["reason"]).toBe("people_withheld");
          }
        };
        return { dir, id, summaries };
      };
      for (const holds of [true, false]) {
        const name = holds ? "far-people" : "far-plain";
        const { dir, id, summaries } = await summarized(name);
        const elsewhere = join(t.workspace, `${name}-elsewhere`);
        renameSync(join(dir, ".crewhaus", "sessions"), elsewhere);
        // What the folder outside holds decides nothing: it is never read.
        writeFileSync(
          join(elsewhere, `${TOUCHED}.jsonl`),
          `${JSON.stringify(logLine("people_projected", { grant: GRANT }))}\n`,
        );
        symlinkSync(elsewhere, join(dir, ".crewhaus", "sessions"), "junction");
        if (holds) {
          const people = join(dir, ".crewhaus", "run", "control", "people");
          mkdirSync(people, { recursive: true });
          writeFileSync(
            join(people, "touched.jsonl"),
            `${JSON.stringify({ v: 1, at: "2026-08-02T00:00:00.000Z", session: TOUCHED, grant: GRANT })}\n`,
          );
        }
        await summaries(false);
        // The list is empty, and its note says why.
        const list = await t.api(`/api/h/${id}/sessions`);
        expect([list.status, list.body["sessions"]]).toEqual([200, []]);
        expect(String(list.body["note"])).toContain("unreachable");
      }
      // A folder of its own that has no mark says that none did, where there are no records.
      const own = await summarized("own-plain");
      expect(lstatSync(join(own.dir, ".crewhaus", "sessions")).isDirectory()).toBe(true);
      await own.summaries(true);
    } finally {
      await t.stop();
    }
  }, 20_000);
});
