/**
 * What every `knowledge.*` operation starts from: the harness, what its reader may see, and
 * the one answer for an item that is not there. An item a caller may not read, one that does
 * not exist and personal data asked for by its own id all answer alike.
 */
import { createHash } from "node:crypto";
import { canonicalJson } from "@crewhaus/control-contract";
import {
  type KnowledgeItem,
  parseKnowledgeId,
  unversionedKnowledgeId,
} from "@crewhaus/control-contract/knowledge";
import type { HangarHarnessEntry } from "@crewhaus/harness-registry";
import {
  type HarnessReadOptions,
  type ItemReader,
  type ReadItem,
  readItem,
} from "@crewhaus/knowledge-index";
import { permissionMessage } from "../access";
import { HarnessGate } from "../search-gate";
import { runCounts } from "../search-providers";
import { type WikiAuthority, wikiAuthorityOf } from "../store-layout";
import type { V1Context } from "./context";
import { V1Error } from "./errors";
import { harnessOf, liveDirOr409 } from "./resolve";

/** A harness one request is about, and what the caller may read of it. */
export type KnowledgeAt = {
  readonly entry: HangarHarnessEntry;
  readonly dir: string;
  readonly target: string;
  readonly ledger: { readonly harness: string };
  readonly scrubDir: string;
  readonly content: boolean;
};

export function atOf(ctx: V1Context, entry: HangarHarnessEntry, dir: string): KnowledgeAt {
  return {
    entry,
    dir,
    target: `home/harness/${entry.id}`,
    ledger: { harness: dir },
    scrubDir: dir,
    content: ctx.access.canReadContent(entry.id),
  };
}

export function knowledgeAt(ctx: V1Context): KnowledgeAt {
  const entry = harnessOf(ctx);
  return atOf(ctx, entry, liveDirOr409(entry));
}

/** What this caller may see of one harness beside reading it. Opens nothing until asked. */
export function shownTo(ctx: V1Context, at: Pick<KnowledgeAt, "entry" | "dir">): HarnessGate {
  return new HarnessGate(ctx.deps, ctx.access, { hrn: at.entry.id, dir: at.dir });
}

/**
 * How one request reads a harness's stores. What a conversation keeps of its own is left out
 * of every list, count and answer for a caller who may not read that conversation.
 */
export function readOptions(
  ctx: V1Context,
  at: Pick<KnowledgeAt, "entry" | "dir" | "content">,
): HarnessReadOptions & ItemReader & { readonly hangarRoot: string } {
  const harness = { id: at.entry.id, dir: at.dir };
  const shown = shownTo(ctx, at);
  const thredz = ctx.deps.knowledgeThredz?.(harness);
  return {
    harnessDir: at.dir,
    hrn: at.entry.id,
    harnessName: at.entry.specName,
    hangarRoot: ctx.deps.hangarRoot,
    now: () => new Date(ctx.deps.now()),
    countsRun: runCounts(ctx.deps.hangarRoot, harness, ctx.deps.now()),
    ...(thredz !== undefined ? { thredz } : {}),
    canReadContent: at.content,
    allowItem: (item) => shown.item(item),
  };
}

/** The one answer for an item that is not there for this caller. It names nothing. */
export function itemNotFound(): V1Error {
  return new V1Error({
    status: 404,
    code: "not_found",
    reason: "item_unknown",
    message: "This harness has no item by that id.",
  });
}

/** The item the path names, as its store has it now, or 404. */
export async function itemAt(ctx: V1Context, at: KnowledgeAt): Promise<ReadItem> {
  const id = ctx.params["item"] ?? "";
  if (parseKnowledgeId(id) === undefined) throw itemNotFound();
  const item = await readItem(readOptions(ctx, at), unversionedKnowledgeId(id));
  if (item === undefined) throw itemNotFound();
  return item;
}

/** The permission each thing an item offers needs in Home. */
const OFFER_NEEDS: Readonly<Record<string, string>> = {
  correct: "h.memory.write",
  forget: "h.memory.write",
  mark: "h.memory.write",
  revise: "h.memory.write",
  archive: "h.memory.write",
  rollback: "h.memory.write",
  signals: "h.memory.write",
  trash: "h.memory.write",
  "revise-fields": "h.memory.write",
  "save-to-thredz": "h.memory.write",
  clear: "h.memory.write",
  restore: "h.memory.write",
  retire: "h.feedback.write",
  erase: "h.retention.manage",
};

/** What a local article offers only where the harness's own wiki is the local one. */
const LOCAL_WIKI_OFFERS: ReadonlySet<string> = new Set(["revise", "archive", "rollback"]);

/** A local article of a harness that keeps its wiki in Thredz can be sent there, unless it is personal. */
function savedOffer(
  { ref, category }: Pick<KnowledgeItem, "ref" | "category">,
  authority: () => WikiAuthority,
): KnowledgeItem["operations"] {
  const mayBeSent = ref.store === "wiki" && ref.backend === "local" && ref.partition === undefined;
  return mayBeSent && category !== "person" && authority() === "thredz"
    ? [{ op: "save-to-thredz", supported: true, cliTwin: null }]
    : [];
}

/**
 * What one request may offer on an item: each thing with the permission it needs, and the
 * reason when this caller, or this harness, cannot do it.
 */
export function offersFor(
  ctx: V1Context,
  at: Pick<KnowledgeAt, "entry" | "dir">,
): <T extends Pick<KnowledgeItem, "ref" | "operations" | "category">>(item: T) => T {
  const held = new Map<string, boolean>();
  const may = (permission: string): boolean => {
    let answer = held.get(permission);
    if (answer === undefined) {
      answer = ctx.access.authorize(permission, { harness: at.entry.id }).allow;
      held.set(permission, answer);
    }
    return answer;
  };
  let kept: WikiAuthority | undefined;
  const wikiAt = (): WikiAuthority => {
    kept ??= wikiAuthorityOf(at.dir);
    return kept;
  };
  return (item) => ({
    ...item,
    operations: [...item.operations, ...savedOffer(item, wikiAt)].map((offer) => {
      const needs = OFFER_NEEDS[offer.op];
      if (needs === undefined) return offer;
      const no = (reason: string) => ({
        op: offer.op,
        supported: false,
        reason,
        cliTwin: null,
        needs,
      });
      if (!offer.supported) return { ...offer, needs };
      if (item.ref.store === "wiki" && item.ref.backend === "local") {
        const authority = wikiAt();
        if (authority !== "local" && LOCAL_WIKI_OFFERS.has(offer.op)) {
          return no(
            authority === "thredz"
              ? "This harness keeps its wiki in Thredz, and does not read this copy."
              : "This harness's spec can't be read, so its wiki can't be changed from here.",
          );
        }
      }
      return may(needs) ? { ...offer, needs } : no(permissionMessage(needs, "harness"));
    }),
  });
}

/** What names an item as it is now: its version, else what its state says. */
export function revisionOfItem(item: ReadItem["item"]): string {
  if (item.version !== undefined) return String(item.version);
  const { lifecycle, status, updatedAt, supersededBy, category } = item;
  const text = canonicalJson({
    lifecycle,
    status: status ?? null,
    updatedAt: updatedAt ?? null,
    supersededBy: supersededBy ?? null,
    category: category ?? null,
  });
  return createHash("sha256").update(text).digest("hex").slice(0, 12);
}
