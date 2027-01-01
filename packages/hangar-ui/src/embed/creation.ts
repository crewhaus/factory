/**
 * The creation area's console modules, keyed by serve path. Each is imported
 * `with { type: "text" }` here, and `../index.ts` already spreads this map.
 */
import createBuildJs from "../../assets/js/views/create-build.js" with { type: "text" };
import createViewJs from "../../assets/js/views/create.js" with { type: "text" };
import projectLiveJs from "../../assets/js/views/project-live.js" with { type: "text" };
import projectReportsJs from "../../assets/js/views/project-reports.js" with { type: "text" };
import projectSourcesJs from "../../assets/js/views/project-sources.js" with { type: "text" };
import { type HangarAsset, asset } from "./asset";

export const creationAssets: Readonly<Record<string, HangarAsset>> = {
  "/assets/js/views/create.js": asset(createViewJs, "/assets/js/views/create.js"),
  "/assets/js/views/create-build.js": asset(createBuildJs, "/assets/js/views/create-build.js"),
  "/assets/js/views/project-live.js": asset(projectLiveJs, "/assets/js/views/project-live.js"),
  "/assets/js/views/project-sources.js": asset(
    projectSourcesJs,
    "/assets/js/views/project-sources.js",
  ),
  "/assets/js/views/project-reports.js": asset(
    projectReportsJs,
    "/assets/js/views/project-reports.js",
  ),
};
