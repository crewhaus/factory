/**
 * 0.6.0 §7.11 N2 — the fs half of eval-seeded priors. `eval leaderboard
 * --export-priors` writes `<rootDir>/routing/priors.json` (the
 * `@crewhaus/model-plan` `PriorsFile` shape, reward units, pseudo-count
 * capped); this module only READS the raw JSON beside the arms so the pure
 * validator (`loadPriors`) stays fs-free and runtime-core owns the boot
 * warning. A missing file is `undefined`; a file that is not valid JSON is
 * reported as `{ error }` — never thrown, because a corrupt priors file must
 * degrade to cold warm-up, not stop the run.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { RECORD_MAX_BYTES, readRegularText } from "@crewhaus/tool-safety/regular-file";

export const ROUTING_PRIORS_FILE = "priors.json";

/** `<rootDir>/routing/priors.json`. */
export function routingPriorsPath(rootDir: string): string {
  return join(rootDir, "routing", ROUTING_PRIORS_FILE);
}

export type RawRoutingPriors =
  | { readonly ok: true; readonly raw: unknown; readonly path: string }
  | { readonly ok: false; readonly error: string; readonly path: string };

/** Read the priors file as raw JSON (validation is `loadPriors`'s job). */
export function readRoutingPriorsRaw(rootDir: string): RawRoutingPriors | undefined {
  const path = routingPriorsPath(rootDir);
  if (!existsSync(path)) return undefined;
  try {
    return { ok: true, raw: JSON.parse(readRegularText(path, RECORD_MAX_BYTES)), path };
  } catch (err) {
    return {
      ok: false,
      error: `${path} ${err instanceof SyntaxError ? "is not valid JSON" : "can't be read"} (${err instanceof Error ? err.message : String(err)})`,
      path,
    };
  }
}
