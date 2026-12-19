/**
 * The creation area's console modules, keyed by serve path. Each is imported
 * `with { type: "text" }` here, and `../index.ts` already spreads this map.
 */
import createViewJs from "../../assets/js/views/create.js" with { type: "text" };
import { type HangarAsset, asset } from "./asset";

export const creationAssets: Readonly<Record<string, HangarAsset>> = {
  "/assets/js/views/create.js": asset(createViewJs, "/assets/js/views/create.js"),
};
