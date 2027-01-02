/**
 * The knowledge area's console modules, keyed by serve path: the Knowledge section's pages and
 * the inspector's views of one item. Each new file is imported `with { type: "text" }` here and
 * gets its row, and `../index.ts` already spreads this map.
 */
import knowledgeNamesJs from "../../assets/js/inspect/knowledge-names.js" with { type: "text" };
import knowledgeDialogsJs from "../../assets/js/views/knowledge-dialogs.js" with { type: "text" };
import knowledgeInspectJs from "../../assets/js/views/knowledge-inspect.js" with { type: "text" };
import knowledgeItemsJs from "../../assets/js/views/knowledge-items.js" with { type: "text" };
import knowledgeModelsJs from "../../assets/js/views/knowledge-models.js" with { type: "text" };
import knowledgeSearchJs from "../../assets/js/views/knowledge-search.js" with { type: "text" };
import knowledgeSummaryJs from "../../assets/js/views/knowledge-summary.js" with { type: "text" };
import knowledgeUsageJs from "../../assets/js/views/knowledge-usage.js" with { type: "text" };
import knowledgeWikiJs from "../../assets/js/views/knowledge-wiki.js" with { type: "text" };
import { type HangarAsset, asset } from "./asset";

export const knowledgeAssets: Readonly<Record<string, HangarAsset>> = {
  "/assets/js/inspect/knowledge-names.js": asset(knowledgeNamesJs, "knowledge-names.js"),
  "/assets/js/views/knowledge-dialogs.js": asset(knowledgeDialogsJs, "knowledge-dialogs.js"),
  "/assets/js/views/knowledge-inspect.js": asset(knowledgeInspectJs, "knowledge-inspect.js"),
  "/assets/js/views/knowledge-items.js": asset(knowledgeItemsJs, "knowledge-items.js"),
  "/assets/js/views/knowledge-models.js": asset(knowledgeModelsJs, "knowledge-models.js"),
  "/assets/js/views/knowledge-search.js": asset(knowledgeSearchJs, "knowledge-search.js"),
  "/assets/js/views/knowledge-summary.js": asset(knowledgeSummaryJs, "knowledge-summary.js"),
  "/assets/js/views/knowledge-usage.js": asset(knowledgeUsageJs, "knowledge-usage.js"),
  "/assets/js/views/knowledge-wiki.js": asset(knowledgeWikiJs, "knowledge-wiki.js"),
};
