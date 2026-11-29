/**
 * The people events are non-conversational: a session log that holds `people_projected` and
 * `people_withheld` lines replays to exactly the messages it replays to without them.
 */
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AppendEvent, openEventLog } from "@crewhaus/event-log";
import { replayMessageHistory } from "./index";

const root = mkdtempSync(join(tmpdir(), "crewhaus-people-replay-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const conversation: AppendEvent[] = [
  { kind: "user_message", payload: { content: "draft the reply" } },
  {
    kind: "assistant_message",
    payload: { content: [{ type: "text", text: "here it is", citations: null }] },
  },
  { kind: "user_message", payload: { content: "shorter" } },
];

const people: AppendEvent[] = [
  {
    kind: "people_projected",
    payload: {
      projectionId: "ppj_01",
      slot: "person",
      kind: "personal",
      grant: "pgr_01",
      rev: 1,
      purpose: "drafting",
      claimRefs: ["pcl_01"],
      withheld: { count: 0, reasons: [] },
      chars: 40,
    },
  },
  { kind: "people_withheld", payload: { slot: "audience", reason: "no-grant" } },
];

async function replayOf(sessionId: string, events: readonly AppendEvent[]) {
  const log = await openEventLog(sessionId, { rootDir: root });
  for (const event of events) await log.append(event);
  await log.close();
  const reopened = await openEventLog(sessionId, { rootDir: root });
  try {
    return await replayMessageHistory(reopened);
  } finally {
    await reopened.close();
  }
}

test("replayMessageHistory ignores people_projected and people_withheld", async () => {
  const plain = await replayOf("sess_00000000000000a1", conversation);
  const [first, ...rest] = conversation;
  const withPeople = await replayOf("sess_00000000000000a2", [
    ...people,
    first as AppendEvent,
    ...people,
    ...rest,
    ...people,
  ]);
  expect(plain).toHaveLength(3);
  expect(withPeople).toEqual(plain);
});
