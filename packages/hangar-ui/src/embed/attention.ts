/**
 * The attention area's console modules, keyed by serve path. Each is imported
 * `with { type: "text" }` here, and `../index.ts` already spreads this map.
 */
import attentionActsJs from "../../assets/js/views/attention-acts.js" with { type: "text" };
import attentionViewJs from "../../assets/js/views/attention.js" with { type: "text" };
// Setup › Authority reads the agreement through this area's two routes.
import authorityViewJs from "../../assets/js/views/authority.js" with { type: "text" };
import { type HangarAsset, asset } from "./asset";

export const attentionAssets: Readonly<Record<string, HangarAsset>> = {
  "/assets/js/views/attention-acts.js": asset(
    attentionActsJs,
    "/assets/js/views/attention-acts.js",
  ),
  "/assets/js/views/attention.js": asset(attentionViewJs, "/assets/js/views/attention.js"),
  "/assets/js/views/authority.js": asset(authorityViewJs, "/assets/js/views/authority.js"),
};
