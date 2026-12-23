/**
 * Where one harness keeps each kind of knowledge, and whether a run kept it here because
 * Thredz could not be reached (the records memory-service leaves beside the run files).
 * Reads only.
 *
 * First consumers: `knowledge.summary`, and saving a local article to Thredz.
 */
import type { KnowledgeBackendView } from "@crewhaus/control-contract";
import { controlPaths } from "@crewhaus/control-records";
import { Shard } from "@crewhaus/knowledge-index";
import { readTextCapped } from "./jsonl";
import { resolveInside } from "./safety";
import { liveSpecName, readHarnessSpec, wikiAuthorityOf } from "./store-layout";
import { scanThredzBlock } from "./thredz";

const MARKERS_MAX_BYTES = 1024 * 1024;

export const UNKNOWN_WIKI_NOTE =
  "Can't read this harness's spec, so its wiki can't be changed from here.";
export const THREDZ_WIKI_NOTE = "This harness keeps its wiki in Thredz.";

/** One start that kept something here instead of in Thredz. */
export type Fallback = { readonly at: string; readonly spec: string; readonly tier: string };

/** Every recorded fallback, oldest first. A line that does not parse is left out. */
export function fallbacksOf(dir: string): readonly Fallback[] {
  const path = resolveInside(dir, controlPaths(dir).knowledgeBackendsFile.split(/[\\/]/));
  if (path === undefined) return [];
  const { text } = readTextCapped(path, MARKERS_MAX_BYTES);
  const out: Fallback[] = [];
  for (const line of text.split("\n")) {
    if (line === "") continue;
    try {
      const row = JSON.parse(line) as Readonly<Record<string, unknown>> | null;
      const at = row?.["at"];
      const spec = row?.["spec"];
      const tier = row?.["tier"];
      if (typeof at !== "string" || Number.isNaN(Date.parse(at))) continue;
      if (typeof spec !== "string" || typeof tier !== "string") continue;
      if (row?.["effective"] === "local") out.push({ at, spec, tier });
    } catch {
      // A line still landing.
    }
  }
  return out.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
}

/** Which store answers for each kind of knowledge, from the harness's spec and its records. */
export function backendsOf(dir: string): readonly KnowledgeBackendView[] {
  const authority = wikiAuthorityOf(dir);
  const spec = liveSpecName(dir);
  const fallbacks = fallbacksOf(dir).filter((row) => row.spec === spec);
  const lastOf = (tier: string): { readonly fellBackAt?: string } => {
    const at =
      authority === "thredz" ? fallbacks.findLast((row) => row.tier === tier)?.at : undefined;
    return at === undefined ? {} : { fellBackAt: at };
  };
  const said = (tier: "wiki" | "goals", thredz: string, local: string): KnowledgeBackendView => {
    if (authority === "unknown") {
      return { tier, backend: "unknown", message: "This harness's spec can't be read." };
    }
    const fell = lastOf(tier);
    const kept = tier === "wiki" ? "articles" : "goals";
    return {
      tier,
      backend: authority,
      ...fell,
      message:
        authority === "local"
          ? local
          : fell.fellBackAt !== undefined
            ? `${thredz} A run could not reach it, so some ${kept} were kept here.`
            : thredz,
    };
  };
  // Goals stay here with `thredz: {goals: false}`, wherever the wiki is.
  const mirrored =
    authority !== "thredz" || scanThredzBlock(readHarnessSpec(dir) ?? "").goalsMirror !== false;
  return [
    { tier: "facts", backend: "local", message: "Facts are kept on this computer." },
    said("wiki", THREDZ_WIKI_NOTE, "The wiki is kept on this computer."),
    mirrored
      ? said(
          "goals",
          "This harness keeps its goals in Thredz too.",
          "Goals are kept on this computer.",
        )
      : { tier: "goals", backend: "local", message: "Goals are kept on this computer." },
  ];
}

/**
 * How many articles a harness keeps in Thredz, as its search index last listed them: `null`
 * when no index lists them, so a count is never a guess and never asks the network.
 *
 * First consumer: the harness Overview's count.
 */
export function thredzArticlesIndexed(hangarRoot: string, hrn: string, dir: string): number | null {
  const shard = Shard.open(hangarRoot, hrn, dir);
  if (shard === undefined || shard.meta.thredz === "off") return null;
  if (shard.meta.truncated || shard.meta.notes.some((note) => note.store === "thredz")) return null;
  const rows = shard.items();
  return rows === undefined
    ? null
    : rows.filter(({ item }) => item.ref.store === "wiki" && item.ref.backend === "thredz").length;
}
