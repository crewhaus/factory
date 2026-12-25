/**
 * Which successes are a Home's: checked against every operation's own response schema, so a
 * new operation that may answer without a receipt, or with something that is no object,
 * is noticed here.
 */
import { describe, expect, test } from "bun:test";
import {
  OPERATIONS,
  type OperationRow,
  PROTOCOL_HEADER,
  PROTOCOL_ID,
} from "@crewhaus/control-contract";
import { SCHEMAS } from "@crewhaus/control-contract/schemas";
import { RECEIPT_MAY_BE_ABSENT, notHomesAnswer, receiptExit } from "./home-answer";

const HRN = "hrn_0123456789abcdef";
const ORIGIN = "https://home.example";
const RECEIPT = { id: "cmd_01m9d71tf97bs89yc8be9e9zsg", state: "succeeded" };

const rowOf = (id: string): OperationRow => {
  const row = OPERATIONS.find((op) => op.id === id);
  if (row === undefined) throw new Error(`no operation ${id}`);
  return row;
};

const ask = (id: string, body: unknown, type = "application/json") =>
  notHomesAnswer(
    rowOf(id),
    { body, headers: new Headers({ "content-type": type, [PROTOCOL_HEADER]: PROTOCOL_ID }) },
    { origin: ORIGIN, params: { h: HRN } },
  );

type Issue = {
  readonly path: readonly (string | number)[];
  readonly unionErrors?: readonly { readonly issues: readonly Issue[] }[];
};

/** Whether a schema refused `{}` for its missing receipt, in every member of a union. */
const demandsReceipt = (issues: readonly Issue[]): boolean =>
  issues.some(
    (issue) =>
      issue.path[0] === "receipt" ||
      (issue.unionErrors ?? []).some(() =>
        (issue.unionErrors ?? []).every((error) => demandsReceipt(error.issues)),
      ),
  );

describe("the operation table", () => {
  test("no operation answers with anything but an object", () => {
    for (const row of OPERATIONS) {
      const schema = SCHEMAS[row.response];
      if (schema === undefined) throw new Error(`${row.id}: no schema ${row.response}`);
      for (const value of [undefined, null, "text", 7, true, []]) {
        expect([row.id, value, schema.safeParse(value).success]).toEqual([row.id, value, false]);
      }
    }
  });

  test("the operations that may answer without a receipt are the ones listed", () => {
    const writes = OPERATIONS.filter((row) => row.receipt !== "none");
    expect(writes.length).toBeGreaterThan(50);
    const free = writes.filter((row) => {
      const parsed = SCHEMAS[row.response]?.safeParse({});
      return parsed?.success !== false || !demandsReceipt(parsed.error.issues);
    });
    expect(free.map((row) => row.id).sort()).toEqual(Object.keys(RECEIPT_MAY_BE_ABSENT).sort());
  });

  test("three operations answer with a stream, and none of them writes", () => {
    const streams = (OPERATIONS as readonly OperationRow[]).filter((row) => row.stream === "sse");
    expect(streams.map((row) => `${row.id} ${row.receipt}`).sort()).toEqual([
      "events.fleet none",
      "events.harness none",
      "runs.events none",
    ]);
  });
});

describe("notHomesAnswer", () => {
  test("a write needs a receipt with an id and a state; a read needs an object", () => {
    expect(ask("controls.stop", { receipt: RECEIPT })).toBeUndefined();
    expect(ask("runs.list", { items: [] })).toBeUndefined();
    for (const body of [
      ...[undefined, null, "<html>", 7, true, [], [{ receipt: RECEIPT }]],
      ...[{}, { receipt: "yes" }, { receipt: { id: RECEIPT.id } }, { receipt: [RECEIPT] }],
    ]) {
      expect([body, ask("controls.stop", body)?.code]).toEqual([body, "unsupported_protocol"]);
    }
    for (const body of [undefined, null, "<html>", 7, true, []]) {
      expect([body, ask("runs.list", body)?.code]).toEqual([body, "unsupported_protocol"]);
    }
  });

  test("an answer that does not name Home's protocol is not Home's, whatever it holds", () => {
    const cases = [
      ["controls.stop", { receipt: RECEIPT }],
      ["runs.list", { items: [] }],
      ["auth.signOut", { ok: true }],
      ["access.tokens.mint", { issued: {} }],
      ["events.fleet", "event: x\ndata: {}\n\n"],
    ] as const;
    for (const named of [undefined, "", "crewhaus.hangar.v2", PROTOCOL_ID, ` ${PROTOCOL_ID} `]) {
      const isHome = named?.trim() === PROTOCOL_ID;
      for (const [id, body] of cases) {
        const headers = new Headers({ "content-type": "text/event-stream" });
        if (named !== undefined) headers.set(PROTOCOL_HEADER, named);
        const said = notHomesAnswer(rowOf(id), { body, headers }, { origin: ORIGIN });
        expect([named, id, said === undefined]).toEqual([named, id, isHome]);
      }
    }
  });

  test("a retire's plan passes without a receipt; a retire that ran does not", () => {
    expect(ask("controls.retire", { dryRun: true, steps: [] })).toBeUndefined();
    expect(ask("controls.retire", { dryRun: false, steps: [] })).toBeDefined();
    expect(ask("controls.retire", { steps: [] })).toBeDefined();
    expect(ask("controls.retire", { dryRun: false, receipt: RECEIPT })).toBeUndefined();
  });

  test("a credential Home issued passes without a receipt", () => {
    expect(ask("access.tokens.mint", { issued: { alg: "x" } })).toBeUndefined();
    expect(ask("access.tokens.mint", { issued: "x" })).toBeDefined();
    expect(ask("auth.acceptInvite", { issued: {} })).toBeUndefined();
    expect(ask("auth.acceptInvite", { ok: true, tabOnly: true })).toBeUndefined();
    expect(ask("auth.acceptInvite", { ok: true })).toBeDefined();
  });

  test("a stream is known by its content type", () => {
    const events = "event: x\ndata: {}\n\n";
    for (const type of ["text/event-stream", "Text/Event-Stream; charset=utf-8"]) {
      expect(ask("events.fleet", events, type)).toBeUndefined();
    }
    expect(ask("events.fleet", "<html>", "text/html")).toBeDefined();
    expect(ask("events.fleet", {}, "application/json")).toBeDefined();
    // Home opens a stream with a line of its own, so an empty one is not Home's.
    for (const body of [undefined, null, {}]) {
      expect(ask("events.fleet", body, "text/event-stream")).toBeDefined();
    }
  });

  test("what it says names the Home, and where to look only when that shows the command", () => {
    const said = (
      id: string,
      from: Parameters<typeof notHomesAnswer>[2],
      body: unknown = undefined,
    ) => notHomesAnswer(rowOf(id), { body, headers: new Headers() }, from)?.message;
    const undone = `Home at ${ORIGIN} answered without a receipt, so this may not have been done. Check the address`;
    const look = `${undone}, then look with crewhaus commands list --harness ${HRN} --server ${ORIGIN}`;
    expect(said("runs.list", { origin: ORIGIN })).toBe(
      `Home at ${ORIGIN} did not answer as a Home. Check the address.`,
    );
    expect(said("controls.stop", { origin: ORIGIN, params: { h: HRN } })).toBe(look);
    expect(said("work.accept", { origin: ORIGIN, params: { ref: `${HRN}/work/wi_1` } })).toBe(look);
    expect(said("runs.cancel", { origin: ORIGIN, query: { harness: HRN } })).toBe(look);
    // A word that is no harness id is not repeated.
    expect(said("controls.stop", { origin: ORIGIN, params: { h: `${HRN}; rm` } })).toBe(
      `${undone}.`,
    );
    // Kept in Home's own history, which a harness's list does not show.
    expect(rowOf("connections.bind").receipt).toBe("workspace");
    expect(said("connections.bind", { origin: ORIGIN, params: { h: HRN } })).toBe(`${undone}.`);
    // One that was sent to do something, and writes no receipt.
    expect(said("auth.signOut", { origin: ORIGIN })).toBe(
      `Home at ${ORIGIN} did not answer as a Home. This may not have been done. Check the address.`,
    );
    expect(said("auth.signOut", {})).toBe(
      "Home on this computer did not answer as a Home. This may not have been done.",
    );
    // It holds a receipt, so only that it is not Home's is said.
    expect(said("connections.bind", { origin: ORIGIN }, { receipt: RECEIPT })).toBe(
      `Home at ${ORIGIN} did not answer as a Home, so this may not have been done. Check the address.`,
    );
    expect(said("runs.list", {})).toBe("Home on this computer did not answer as a Home.");
    expect(said("controls.stop", { params: { h: HRN } })).toBe(
      "Home on this computer did not answer as a Home. This may not have been done.",
    );
  });
});

test("a receipt's exit is 0 while it is on its way or done, else what Home said", () => {
  const exitOf = (state: string, code?: string) =>
    receiptExit({
      ...RECEIPT,
      state,
      ...(code !== undefined ? { outcome: { code, message: "m" } } : {}),
    } as unknown as Parameters<typeof receiptExit>[0]);
  expect(["succeeded", "accepted", "running"].map((state) => exitOf(state))).toEqual([0, 0, 0]);
  expect(exitOf("rejected", "disabled")).toBe(38);
  expect(exitOf("rejected", "forbidden")).toBe(55);
  expect(exitOf("rejected")).toBe(55);
  expect(exitOf("failed", "conflict")).toBe(53);
  expect(exitOf("failed", "toString")).toBe(1);
  expect(exitOf("failed")).toBe(1);
});
