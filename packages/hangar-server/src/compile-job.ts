/**
 * The compile Home runs for a harness. While a deployment is active and a bundle is in place,
 * the new build is staged: it is kept and recorded, and the files the harness runs from stay
 * as they are until a person activates the new one. Two harnesses compile into their bundle
 * directory instead: one with a `postCompile` hook, which changes what a compile wrote there,
 * and one with no bundle there, which has nothing to leave as it is.
 */
import { join } from "node:path";
import { readSpecHeader } from "@crewhaus/harness-inventory";
import { activeDeployment, readManagerSettings, resolveBundle } from "@crewhaus/harness-supervisor";
import { jobArgv } from "@crewhaus/harness-supervisor/job-kinds";
import { readSpecFile } from "./spec-read";

/** The `target:` the harness's spec declares right now, or undefined when the
 *  spec is absent/unreadable (the registry's cached row is then the answer). */
export function liveTarget(harnessDir: string): string | undefined {
  try {
    const text = readSpecFile(join(harnessDir, "crewhaus.yaml"));
    if (text === undefined) return undefined;
    const header = readSpecHeader(text);
    return header.target !== undefined && header.target !== "" ? header.target : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The command, from the closed vocabulary.
 *
 * First consumers: the job route, and the Advisor's and the inbox's compile.
 */
export function compileJobArgv(harnessDir: string): readonly string[] {
  const active = activeDeployment(harnessDir)?.record["artifact"] as
    | { readonly shape?: unknown }
    | undefined;
  const target = liveTarget(harnessDir) ?? String(active?.shape);
  const staged =
    active !== undefined &&
    resolveBundle(harnessDir, target) !== undefined &&
    readManagerSettings(harnessDir).hooks.postCompile === undefined;
  return staged ? ["compile", "crewhaus.yaml", "--stage"] : jobArgv("compile");
}
