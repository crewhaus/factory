/**
 * The `source-conflict` producer (#520): two things a harness knows disagree about the same
 * named subject, and a person says which one holds.
 *
 * - The item is named by its evidence: the same statements, at the same versions, are always
 *   the same item. So what a person said about them stands, after a new sweep, a compaction or
 *   a rebuilt index, and after another conflict on the same subject came and went.
 * - `prefer-a` and `prefer-b` set the other side aside, through the writer a head lends the act
 *   layer. `keep-both` is the inbox's own line, and `later` puts the item off for a week.
 * - An item names its two sides by ref (an article's only to a reader of the content, because
 *   its ref holds its slug). It says neither what they say nor what they are about: that is
 *   read when one item is opened, by someone who may read it.
 *
 * It reads only the harness's snapshot (`facts.knowledgeConflicts`), which Home's sweep keeps;
 * without one there are no items. It writes nothing.
 */
import { ATTENTION_TWINS, type DecisionClass, parseRef } from "@crewhaus/control-contract";
import type { ConflictSnapshot, KnowledgeConflictFact } from "./conflict-snapshot";
import { attIdOf } from "./ids";
import { type ProducedChoice, type ProducedItem, registerProducer } from "./producers";
import type { ItemContext } from "./types";

const MAINTAINER: DecisionClass = "maintainer";
/** What setting one side aside needs beyond deciding. */
export const CONFLICT_WRITE_PERMISSION = "h.memory.write";

const day = (at: string | undefined): string | undefined => at?.slice(0, 10);

function itemOf(
  conflict: KnowledgeConflictFact,
  found: ConflictSnapshot,
  ctx: ItemContext,
): ProducedItem {
  const { kind, a, b, others, rev } = conflict;
  const key = `conflict:${rev}`;
  const att = attIdOf(ctx.harness, "source-conflict", key);
  const choice = (id: string, permission?: string): ProducedChoice => ({
    id,
    needs: MAINTAINER,
    twin: { template: ATTENTION_TWINS.decide, params: { att, attChoice: id } },
    ...(permission !== undefined ? { permission } : {}),
  });
  const [older, newer] = [day(a.at), day(b.at)];
  const dated = kind === "source";
  return {
    key,
    item: {
      kind: "source-conflict",
      harness: ctx.harness,
      source: { kind: "producer", id: key },
      title: dated
        ? { template: "source-conflict.dated-sources", params: { others } }
        : { template: "source-conflict.knowledge", params: { store: kind, others } },
      whyNow: dated
        ? {
            template: "why.newer-source-disagrees",
            params: {
              ...(older !== undefined ? { older } : {}),
              ...(newer !== undefined ? { newer } : {}),
            },
          }
        : { template: "why.sources-disagree", params: {} },
      affected: { runs: [], count: 0 },
      // An article's ref holds its slug, which is content like its title.
      evidence:
        kind === "wiki" && !ctx.content
          ? []
          : [a, b].map(({ ref }, at) => ({
              kind: dated ? "source" : "knowledge",
              ref,
              label: at === 0 ? "first" : "second",
            })),
      choices: [
        choice("prefer-a", CONFLICT_WRITE_PERMISSION),
        choice("prefer-b", CONFLICT_WRITE_PERMISSION),
        choice("keep-both"),
        choice("later"),
      ],
      requiredClass: MAINTAINER,
      state: "open",
      evidenceRev: rev,
      since: a.at ?? found.at,
      freshness: ctx.freshness,
    },
  };
}

/** Whether both sides are items of the harness that is read: an item names nothing else. */
const isOwn = ({ a, b }: KnowledgeConflictFact, harness: string): boolean =>
  [a, b].every(({ ref }) => {
    const parsed = parseRef(ref);
    return !("error" in parsed) && parsed.scope === harness;
  });

/** One item for each thing a harness knows two answers to. */
export function knowledgeConflictItems(
  found: ConflictSnapshot | undefined,
  ctx: ItemContext,
): ProducedItem[] {
  return (found?.conflicts ?? [])
    .filter((conflict) => isOwn(conflict, ctx.harness))
    .map((conflict) => itemOf(conflict, found as ConflictSnapshot, ctx));
}

let registered = false;

/** Register the producer once per process. */
export function registerConflictProducers(): void {
  if (registered) return;
  registered = true;
  registerProducer("source-conflict", {
    templates: ["source-conflict.knowledge", "source-conflict.dated-sources"],
    // Keeping both changes nothing: the inbox's own line settles it.
    setAside: ["keep-both"],
    urgency: () => "digest",
    fold: (dir, facts, ctx) => knowledgeConflictItems(facts.knowledgeConflicts?.(dir), ctx),
  });
}

/** Forget the registration, for a test that resets the producers. */
export function _resetConflictProducersForTest(): void {
  registered = false;
}
