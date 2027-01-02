/**
 * Knowledge: what this harness knows, why it believes it, where it was used, and the workspace
 * it shares. Rows as in `overview.js`. The index is the Summary. `knowledge/wiki` is the list of
 * articles and `knowledge/wiki/<slug>` one of them; `knowledge/memory/<panel>` opens one of the
 * older panels that work on a single store.
 */

export const KNOWLEDGE = Object.freeze({
  id: "knowledge",
  label: "Knowledge",
  describe: "What it knows, why it believes it, and where it was used.",
  index: {
    load: () => import("../views/knowledge-summary.js"),
    render: (m, root, ctx) => m.renderKnowledgeSummary(root, ctx),
  },
  // biome-ignore format: one row per line, so an area appends its row without touching the shell
  views: Object.freeze([
    { id: "memory", label: "Memory", describe: "Everything it knows, and what each part came from.", load: () => Promise.all([import("../views/knowledge-items.js"), import("../views/memory-fabric.js")]), render: ([items, fabric], root, ctx) => (fabric.PANEL_IDS.includes(ctx.route.rest[0]) ? items.renderMemoryTools(root, ctx, fabric) : items.renderKnowledgeItems(root, ctx)), rest: true },
    { id: "wiki", label: "Wiki", describe: "The articles it keeps, and every version of each.", load: () => import("../views/knowledge-wiki.js"), render: (m, root, ctx) => m.renderKnowledgeWiki(root, ctx), capture: ["wikiSlug"], deep: true },
    { id: "thredz", label: "Thredz", describe: "Its shared Thredz workspace: wiki, records, goals and tasks.", load: () => import("../views/thredz.js"), render: (m, root, ctx) => m.renderThredz(root, ctx), rest: true, gate: { shapes: ["cli", "channel", "managed", "crew", "research"], why: "this target's schema admits no thredz: block, so there is no workspace for the manager to proxy", plain: "This kind of harness has no Thredz workspace." } },
    { id: "search", label: "Search", describe: "Find something it knows by a word in it.", load: () => import("../views/knowledge-search.js"), render: (m, root, ctx) => m.renderKnowledgeSearch(root, ctx) },
    { id: "usage", label: "Usage", describe: "What its runs used most, and what none used lately.", load: () => import("../views/knowledge-usage.js"), render: (m, root, ctx) => m.renderKnowledgeUsage(root, ctx) },
  ]),
});
