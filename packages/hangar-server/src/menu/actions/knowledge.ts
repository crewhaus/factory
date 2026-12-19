/**
 * What the command menu can propose about a harness's knowledge: building its search index
 * again. It runs the versioned API's own operation (`knowledge.reindex`), with its receipt,
 * and is offered only to a caller who may run jobs on that harness.
 *
 * The twin works in the harness's own folder, so it goes there first.
 */
import { twinWord } from "../../twin-word";
import type { MenuActionProvider } from "./types";

export const KNOWLEDGE_ACTIONS: readonly MenuActionProvider[] = [
  {
    verb: "reindex",
    route: "knowledge.reindex",
    operation: "knowledge.reindex",
    permission: "h.job.run",
    cli: (dir) => `cd ${twinWord(dir, "<dir>")} && crewhaus knowledge reindex`,
    label: (name) => `Rebuild search for ${name}`,
  },
];
