/**
 * A harness that holds people's records, for a test of what a run of it may see: one
 * conversation that used a person's profile, and the key those records are sealed with in an
 * environment file, spelled as no program reads it. Test-only.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { HARNESS_KEY_ENV } from "@crewhaus/people/vault";

const TOUCHED = join(".crewhaus", "run", "control", "people", "touched.jsonl");

/** Plant them; answers what reads the records back, for "nothing was written". */
export function plantPeopleRecords(dir: string): { readonly read: () => string } {
  const at = join(dir, TOUCHED);
  mkdirSync(dirname(at), { recursive: true });
  writeFileSync(at, '{"session":"sess_0000000000000001","kind":"projected"}\n');
  const odd = HARNESS_KEY_ENV.toLowerCase().replace(/^c/, "C");
  writeFileSync(join(dir, ".env.local"), `${odd}=from-a-file\n`);
  return { read: () => readFileSync(at, "utf8") };
}
