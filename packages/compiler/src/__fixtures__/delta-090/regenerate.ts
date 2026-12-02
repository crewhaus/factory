/**
 * Rewrites `absent-corpus.digests.json`, `schedule-object.digests.json`,
 * `schedule-lanes.present.digests.json`, `schedule-catchup.present.digests.json`,
 * `plugins-strings.digests.json`,
 * `plugins-grants.present.digests.json`, `budget-period.present.digests.json`,
 * `models-price.present.digests.json`, `repositories.present.digests.json`,
 * `authority.present.digests.json` and `authority.present.ir.json`.
 * Run it only for a deliberate emitter change, and append a delta note to this
 * directory's README:
 *
 *   bun packages/compiler/src/__fixtures__/delta-090/regenerate.ts
 */
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { parseSpec } from "@crewhaus/spec";
import { ABSENT_CORPUS } from "../../absent-corpus";
import { AUTHORITY_CLI, AUTHORITY_CORPUS } from "../../authority-corpus";
import { compile, lower } from "../../index";
import { PLUGINS_GRANTS_CORPUS, PLUGINS_STRINGS_CORPUS } from "../../plugins-corpus";
import { REPOSITORIES_CORPUS } from "../../repositories-corpus";
import {
  SCHEDULE_CATCHUP_CORPUS,
  SCHEDULE_LANES_CORPUS,
  SCHEDULE_OBJECT_CORPUS,
} from "../../schedule-corpus";
import { BUDGET_PERIOD_CORPUS, MODELS_PRICE_CORPUS } from "../../spend-corpus";

/** The date the corpus compiles at, so the model-sunset check cannot move a digest. */
export const CORPUS_TODAY = "2026-09-04";

/** `{path: sha256hex}` for every file one spec compiles to, README included. */
export function corpusFileDigests(yaml: string): Record<string, string> {
  const digests: Record<string, string> = {};
  for (const file of compile(yaml, { today: CORPUS_TODAY }).files) {
    digests[file.path] = createHash("sha256").update(file.content).digest("hex");
  }
  return digests;
}

/** `{spec name: {path: sha256hex}}` for every spec of a corpus, in name order. */
export function corpusDigests(
  corpus: Readonly<Record<string, string>>,
): Record<string, Record<string, string>> {
  const all: Record<string, Record<string, string>> = {};
  for (const name of Object.keys(corpus).sort()) {
    all[name] = corpusFileDigests(corpus[name] as string);
  }
  return all;
}

/** The cli agreement spec's lowered permissions: its own rules, the generated ones, the policy. */
export function authorityPermissions(): unknown {
  return (lower(parseSpec(AUTHORITY_CLI), { today: CORPUS_TODAY }) as { permissions?: unknown })
    .permissions;
}

function write(name: string, corpus: Readonly<Record<string, string>>): void {
  const file = new URL(`./${name}`, import.meta.url);
  writeFileSync(file, `${JSON.stringify(corpusDigests(corpus), null, 2)}\n`);
}

if (import.meta.main) {
  write("absent-corpus.digests.json", ABSENT_CORPUS);
  write("schedule-object.digests.json", SCHEDULE_OBJECT_CORPUS);
  write("schedule-lanes.present.digests.json", SCHEDULE_LANES_CORPUS);
  write("schedule-catchup.present.digests.json", SCHEDULE_CATCHUP_CORPUS);
  write("plugins-strings.digests.json", PLUGINS_STRINGS_CORPUS);
  write("plugins-grants.present.digests.json", PLUGINS_GRANTS_CORPUS);
  write("budget-period.present.digests.json", BUDGET_PERIOD_CORPUS);
  write("models-price.present.digests.json", MODELS_PRICE_CORPUS);
  write("repositories.present.digests.json", REPOSITORIES_CORPUS);
  write("authority.present.digests.json", AUTHORITY_CORPUS);
  writeFileSync(
    new URL("./authority.present.ir.json", import.meta.url),
    `${JSON.stringify(authorityPermissions(), null, 2)}\n`,
  );
}
