/**
 * The runtime area's console modules, keyed by serve path. Each is imported
 * `with { type: "text" }` here, and `../index.ts` already spreads this map.
 */
import availabilityViewJs from "../../assets/js/views/availability.js" with { type: "text" };
import budgetViewJs from "../../assets/js/views/budget.js" with { type: "text" };
import recoveryViewJs from "../../assets/js/views/recovery.js" with { type: "text" };
import workDeliveryJs from "../../assets/js/views/work-delivery.js" with { type: "text" };
import workViewJs from "../../assets/js/views/work.js" with { type: "text" };
import { type HangarAsset, asset } from "./asset";

export const runtimeAssets: Readonly<Record<string, HangarAsset>> = {
  "/assets/js/views/work.js": asset(workViewJs, "/assets/js/views/work.js"),
  "/assets/js/views/work-delivery.js": asset(workDeliveryJs, "/assets/js/views/work-delivery.js"),
  "/assets/js/views/budget.js": asset(budgetViewJs, "/assets/js/views/budget.js"),
  "/assets/js/views/recovery.js": asset(recoveryViewJs, "/assets/js/views/recovery.js"),
  "/assets/js/views/availability.js": asset(availabilityViewJs, "/assets/js/views/availability.js"),
};
