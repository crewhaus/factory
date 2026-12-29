/**
 * Command receipts through the API: one receipt, wherever it is kept, and a harness's
 * receipts, newest first, a page at a time over its command ledger. A receipt in Home's
 * own ledger is shown to its own actor and to the owner, and one for a change to a harness
 * also to whoever may read that harness; the list does not hold those, and its `note` says so.
 */
import { HOME_HISTORY_NOTE } from "@crewhaus/control-service";
import type { V1Handler } from "./context";
import { V1Error } from "./errors";
import { receiptFor } from "./host-name";
import { emptyOf, nextCursor, pagingOf, snapshotCursor } from "./lists";
import { commandLedgerOf, harnessOf, liveDirOf, receiptVisible } from "./resolve";

const get: V1Handler = async (ctx) => {
  const id = String(ctx.params["cmd"]);
  const found = commandLedgerOf(ctx.deps, id, ctx.query["harness"]);
  const missing = new V1Error({
    status: 404,
    code: "not_found",
    reason: "command_unknown",
    message: "No command has that id here.",
  });
  if (found === undefined || !receiptVisible(ctx.deps, ctx.access.caller, found)) throw missing;
  return { status: 200, body: receiptFor(found.receipt, ctx.access) };
};

const list: V1Handler = async (ctx) => {
  const entry = harnessOf(ctx);
  const dir = liveDirOf(entry);
  const paging = pagingOf(ctx.query, "commands");
  if (dir === undefined) {
    return {
      status: 200,
      body: {
        items: [],
        snapshotAt: snapshotCursor("commands", []),
        empty: { reason: "unreachable", remedy: "The harness folder is missing." },
        note: HOME_HISTORY_NOTE,
      },
    };
  }
  const page = ctx.deps.control.commands.list(
    { harness: dir },
    { limit: paging.limit, ...(paging.before !== undefined ? { before: paging.before } : {}) },
  );
  return {
    status: 200,
    body: {
      items: page.items.map((receipt) => receiptFor(receipt, ctx.access)),
      ...(page.next !== undefined ? { next: nextCursor("commands", page.next) } : {}),
      snapshotAt: snapshotCursor("commands", page.snapshotAt),
      ...(page.gaps.length > 0
        ? {
            truncated: {
              reason: "unreadable_lines",
              verb: `crewhaus commands list --harness ${entry.id}`,
            },
          }
        : {}),
      ...emptyOf(page.items, "no-data", "Nothing is recorded in this harness's own history yet."),
      note: HOME_HISTORY_NOTE,
    },
    scrubDir: dir,
  };
};

export const COMMAND_HANDLERS: Readonly<Record<string, V1Handler>> = {
  "commands.get": get,
  "commands.list": list,
};
