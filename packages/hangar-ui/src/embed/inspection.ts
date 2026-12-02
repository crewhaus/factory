/**
 * The inspection area's console modules, keyed by serve path: a run's Summary,
 * Timeline, Why did this happen?, Context used, Raw records, Play back and Run
 * again. Each is imported `with { type: "text" }` here, and `../index.ts` already
 * spreads this map.
 */
import runCommonJs from "../../assets/js/inspect/run/common.js" with { type: "text" };
import runContextJs from "../../assets/js/inspect/run/context.js" with { type: "text" };
import runModelsJs from "../../assets/js/inspect/run/models.js" with { type: "text" };
import runPlaybackJs from "../../assets/js/inspect/run/playback.js" with { type: "text" };
import runRawJs from "../../assets/js/inspect/run/raw.js" with { type: "text" };
import runAgainJs from "../../assets/js/inspect/run/run-again.js" with { type: "text" };
import runSummaryJs from "../../assets/js/inspect/run/summary.js" with { type: "text" };
import runTimelineJs from "../../assets/js/inspect/run/timeline.js" with { type: "text" };
import runWhyJs from "../../assets/js/inspect/run/why.js" with { type: "text" };
import { type HangarAsset, asset } from "./asset";

export const inspectionAssets: Readonly<Record<string, HangarAsset>> = {
  "/assets/js/inspect/run/common.js": asset(runCommonJs, "common.js"),
  "/assets/js/inspect/run/context.js": asset(runContextJs, "context.js"),
  "/assets/js/inspect/run/models.js": asset(runModelsJs, "models.js"),
  "/assets/js/inspect/run/playback.js": asset(runPlaybackJs, "playback.js"),
  "/assets/js/inspect/run/raw.js": asset(runRawJs, "raw.js"),
  "/assets/js/inspect/run/run-again.js": asset(runAgainJs, "run-again.js"),
  "/assets/js/inspect/run/summary.js": asset(runSummaryJs, "summary.js"),
  "/assets/js/inspect/run/timeline.js": asset(runTimelineJs, "timeline.js"),
  "/assets/js/inspect/run/why.js": asset(runWhyJs, "why.js"),
};
