/**
 * An item's discussion: one file per item under the harness, a line per message, kept for
 * people. Home and the CLI never relay its text to a model; the agent's own read tools can
 * still read the file. The act ledger records that a message was added, never what it says.
 *
 * A message is listed only with its act: a `message` line on the harness's actions ledger
 * for the same item, at the same time and by the same actor, carried out under a command
 * whose receipt names that actor. A line in the file with no such act is not listed.
 */
import { join } from "node:path";
import {
  ATTENTION_ID_RE,
  ATTENTION_MESSAGE_MAX_BYTES,
  type AttentionMessage,
  RECEIPT_VIA,
  type ReceiptVia,
  isStoredActor,
} from "@crewhaus/control-contract";
import { attentionActionsLedger, readPage, readTail } from "@crewhaus/control-records";
import { commandsLedgerOf } from "@crewhaus/control-service";
import { appendContained, ensureDirContained } from "@crewhaus/tool-safety/fs";
import { timeOf } from "../items";
import { idOfItem } from "../overlays";
import { expectProblem, refuse } from "./checks";
import { appendAction } from "./ledger";
import { overlayStateOf } from "./overlay-acts";
import type { ActDeps, ActPlan, ActRequest } from "./types";

/** Where discussions are, relative to the harness. */
export const THREADS_REL = join(".crewhaus", "run", "attention", "threads");

/** At most this many messages of one discussion are read, newest kept. */
export const THREAD_CAPS = { maxLines: 500, maxBytes: 4 * 1024 * 1024 } as const;

const threadRel = (att: string): string => join(THREADS_REL, `${att}.jsonl`);

/** A message's text as it is kept, or why it is not one. */
function textProblem(text: unknown): string | undefined {
  if (typeof text !== "string" || text.trim() === "") return "A message has some text.";
  if (Buffer.byteLength(text, "utf8") > ATTENTION_MESSAGE_MAX_BYTES) {
    return "A message holds at most 8 KiB.";
  }
  return undefined;
}

export function planMessage(
  request: ActRequest & { readonly text: string },
  deps: ActDeps,
): ActPlan {
  const problem = textProblem(request.text);
  if (problem !== undefined) return refuse("invalid", "text", problem);
  const stale = expectProblem(request);
  if (stale !== undefined) return stale;
  const att = idOfItem(request.item);
  if (!ATTENTION_ID_RE.test(att)) return refuse("not_found", "attention_unknown", "No such item.");
  return {
    ok: true,
    async run(cmd) {
      const by = await deps.decisions.storedActorOf(request.dir, request.actor);
      const at = new Date(deps.now()).toISOString();
      const made = ensureDirContained(request.dir, THREADS_REL, { mode: 0o700 });
      const written = made.ok
        ? appendContained(
            request.dir,
            threadRel(att),
            `${JSON.stringify({ v: 1, at, by, via: request.via, text: request.text })}\n`,
            { mode: 0o600, hardLinks: "refuse" },
          )
        : made;
      if (!written.ok) {
        return refuse("unavailable", "not_recorded", `It could not be kept (${written.reason}).`);
      }
      const state = overlayStateOf(request.item);
      const failed = await appendAction(request.dir, request.item, {
        state,
        event: "message",
        at,
        by,
        via: request.via,
        evidenceRev: request.item.evidenceRev,
        ...(cmd !== undefined ? { cmd } : {}),
      });
      return failed ?? { ok: true, event: "message", state: request.item.state };
    },
  };
}

export async function addMessage(
  request: ActRequest & { readonly text: string },
  deps: ActDeps,
  cmd?: string,
) {
  const plan = planMessage(request, deps);
  return plan.ok ? plan.run(cmd) : plan;
}

export type Thread = {
  readonly messages: readonly AttentionMessage[];
  /** Older messages were left out. */
  readonly truncated: boolean;
};

/**
 * At most this many of the newest lines of the actions ledger, and of the command ledger,
 * are read to find each message's act. A message whose act lies further back is left out,
 * and the thread says older messages were.
 */
export const MESSAGE_ACT_LINES = 10_000;

/** One key per message an act can stand for: its time and its actor, as both lines wrote them. */
const actKey = (at: string, by: string): string => `${at}\n${by}`;

/**
 * The acts that added messages to item `att`: for each (time, actor), the commands they
 * were carried out under. One capped page of the actions ledger; whether it was capped.
 */
function messageActs(
  dir: string,
  att: string,
): { readonly acts: Map<string, string[]>; readonly capped: boolean } {
  const page = readPage(attentionActionsLedger(dir), { limit: MESSAGE_ACT_LINES });
  const acts = new Map<string, string[]>();
  for (const { record } of page.items) {
    const { id, event, at, by, cmd } = record;
    if (id !== att || event !== "message") continue;
    if (typeof at !== "string" || typeof by !== "string" || typeof cmd !== "string") continue;
    const key = actKey(at, by);
    acts.set(key, [...(acts.get(key) ?? []), cmd]);
  }
  return { acts, capped: page.next !== undefined };
}

/**
 * The actor each of `cmds`' receipts names, from one capped page of the harness's command
 * ledger; whether it was capped.
 */
function receiptActors(
  dir: string,
  cmds: ReadonlySet<string>,
): { readonly actors: Map<string, string>; readonly capped: boolean } {
  const actors = new Map<string, string>();
  if (cmds.size === 0) return { actors, capped: false };
  const page = readPage(commandsLedgerOf(dir), { limit: MESSAGE_ACT_LINES });
  for (const { record } of page.items) {
    const { id, actor } = record;
    if (typeof id !== "string" || !cmds.has(id) || typeof actor !== "string") continue;
    if (!actors.has(id)) actors.set(id, actor);
  }
  return { actors, capped: page.next !== undefined };
}

/**
 * An item's messages, oldest first, newest kept: each line of its discussion that has its
 * act (see the module docblock), each act standing for one line. Reads only: creates
 * nothing.
 */
export function listMessages(dir: string, att: string): Thread {
  if (!ATTENTION_ID_RE.test(att)) return { messages: [], truncated: false };
  const read = readTail(dir, threadRel(att), THREAD_CAPS);
  if (read.state !== "read") return { messages: [], truncated: false };
  const lines: Array<{ readonly raw: string; readonly message: AttentionMessage }> = [];
  for (const record of read.records) {
    const raw = record["at"];
    const at = timeOf(raw);
    const { by, via, text } = record;
    if (typeof raw !== "string" || at === undefined) continue;
    if (!isStoredActor(by) || typeof text !== "string") continue;
    if (!(RECEIPT_VIA as readonly unknown[]).includes(via)) continue;
    lines.push({ raw, message: { at, by: by as string, via: via as ReceiptVia, text } });
  }
  if (lines.length === 0) return { messages: [], truncated: read.truncated };
  const { acts, capped: actsCapped } = messageActs(dir, att);
  const wanted = new Set<string>();
  for (const { raw, message } of lines) {
    for (const cmd of acts.get(actKey(raw, message.by)) ?? []) wanted.add(cmd);
  }
  const { actors, capped: receiptsCapped } = receiptActors(dir, wanted);
  const messages: AttentionMessage[] = [];
  let unproven = false;
  for (const { raw, message } of lines) {
    const key = actKey(raw, message.by);
    const cmds = acts.get(key) ?? [];
    const proof = cmds.findIndex((cmd) => actors.get(cmd) === message.by);
    if (proof < 0) {
      unproven = true;
      continue;
    }
    // One act stands for one line: a second line with the same time and actor needs its own.
    cmds.splice(proof, 1);
    messages.push(message);
  }
  return {
    messages,
    truncated: read.truncated || (unproven && (actsCapped || receiptsCapped)),
  };
}
