/** Where an item came from, and whether that is still there: one answer for Home and the CLI. */
import type { KnowledgeItem } from "@crewhaus/control-contract/knowledge";
import type { FoldedItem } from "./model";

export type WhyItem = Pick<KnowledgeItem, "author" | "origin" | "evidence"> & {
  /** One sentence, for a person. */
  readonly why: string;
};

const day = (iso: string): string => iso.slice(0, 10);

function sentenceOf(item: FoldedItem["item"]): string {
  const { origin, author, evidence, ref } = item;
  if (item.category === "person") {
    return "This is personal data, so where it came from isn't shown.";
  }
  if (ref.backend === "thredz") return "Kept in Thredz.";
  if (origin.kind === "document" && origin.sources !== undefined) {
    return ref.store === "documents"
      ? `Indexed from ${origin.sources.join(", ")}.`
      : `From the sources listed in it: ${origin.sources.join(", ")}.`;
  }
  if (origin.kind === "sync") return `Shared by ${origin.fromHarness ?? "another harness"}.`;
  if (author.kind === "operator") return "Written by a person.";
  if (origin.session === undefined) return "No recorded source.";
  switch (evidence.status) {
    case "available":
      return evidence.evictsAt !== undefined
        ? `From a conversation (${origin.session}), kept until ${day(evidence.evictsAt)}.`
        : `From a conversation (${origin.session}), which is kept.`;
    case "evicted":
      return `From a conversation (${origin.session}) that was removed.`;
    default:
      return `From a conversation (${origin.session}).`;
  }
}

/** Where one item came from. */
export function whyOf(folded: Pick<FoldedItem, "item">): WhyItem {
  const { author, origin, evidence } = folded.item;
  return { why: sentenceOf(folded.item), author, origin, evidence };
}
