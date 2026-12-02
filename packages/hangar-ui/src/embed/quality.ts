/**
 * The quality area's console modules, keyed by serve path. Each is imported
 * `with { type: "text" }` here, and `../index.ts` already spreads this map.
 */
import qualityCriteriaJs from "../../assets/js/views/quality-criteria.js" with { type: "text" };
import qualityGradersJs from "../../assets/js/views/quality-graders.js" with { type: "text" };
import qualityIndexJs from "../../assets/js/views/quality-index.js" with { type: "text" };
import qualityModelsJs from "../../assets/js/views/quality-models.js" with { type: "text" };
import qualityProofJs from "../../assets/js/views/quality-proof.js" with { type: "text" };
import { type HangarAsset, asset } from "./asset";

export const qualityAssets: Readonly<Record<string, HangarAsset>> = {
  "/assets/js/views/quality-models.js": asset(
    qualityModelsJs,
    "/assets/js/views/quality-models.js",
  ),
  "/assets/js/views/quality-index.js": asset(qualityIndexJs, "/assets/js/views/quality-index.js"),
  "/assets/js/views/quality-criteria.js": asset(
    qualityCriteriaJs,
    "/assets/js/views/quality-criteria.js",
  ),
  "/assets/js/views/quality-graders.js": asset(
    qualityGradersJs,
    "/assets/js/views/quality-graders.js",
  ),
  "/assets/js/views/quality-proof.js": asset(qualityProofJs, "/assets/js/views/quality-proof.js"),
};
