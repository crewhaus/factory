/**
 * `crewhaus permissions classes` and `crewhaus permissions preview` (#517): the CLI twins of
 * Setup › Authority.
 *
 *   crewhaus permissions classes [--harness <h>] [--json]
 *   crewhaus permissions preview [--harness <h>] [--preset observe|prepare|operate] [--json]
 *
 * `classes` reads the harness's ACTIVE agreement from its deployment record: each class's
 * policy, its limits and what happens otherwise, the preset, each class's deadline, whether
 * the project's checks may run on this computer, and the settings that outrank the
 * agreement. `preview` computes every permission the saved spec's agreement creates (with
 * another preset, when one is named), which rule each overrides or is overridden by, and
 * writes nothing. Editing is the owner's spec edit, saved, not active, until activated.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { previewAgreement } from "@crewhaus/compile-service";
import { AUTHORITY_PRESET_IDS } from "@crewhaus/control-contract";
import { readAuthority } from "@crewhaus/control-service";
import { type PermissionRule, loadSettingsRules } from "@crewhaus/permission-engine";
import { displayPattern } from "./approvals-cmd";
import { resolveHarnessDir } from "./deploy-activate-cmd";
import { printable } from "./printable";

export type AuthorityCmdOptions = {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly cwd?: string;
};

export type AuthorityCmdResult = { readonly lines: readonly string[]; readonly exitCode: number };

export const AUTHORITY_USAGE: readonly string[] = [
  "usage: crewhaus permissions classes [--harness <h>] [--json]",
  "       crewhaus permissions preview [--harness <h>] [--preset observe|prepare|operate] [--json]",
];

type Flags = ReadonlyMap<string, string | true>;

/** The flags each sub-verb takes. */
const FLAGS: Readonly<Record<"classes" | "preview", ReadonlySet<string>>> = {
  classes: new Set(["harness", "json", "help"]),
  preview: new Set(["harness", "preset", "json", "help"]),
};
const VALUE_FLAGS: ReadonlySet<string> = new Set(["harness", "preset"]);

function parse(verb: "classes" | "preview", argv: readonly string[]): Flags {
  const flags = new Map<string, string | true>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string;
    if (arg === "-h") {
      flags.set("help", true);
      continue;
    }
    if (!arg.startsWith("--")) throw new Error(`permissions ${verb}: unexpected argument "${arg}"`);
    const name = arg.slice(2);
    if (!FLAGS[verb].has(name)) throw new Error(`permissions ${verb}: unknown flag --${name}`);
    if (VALUE_FLAGS.has(name)) {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) {
        throw new Error(`permissions ${verb}: --${name} needs a value`);
      }
      flags.set(name, value);
      i++;
    } else {
      flags.set(name, true);
    }
  }
  return flags;
}

/** `crewhaus permissions classes`. */
export function permissionsClasses(
  argv: readonly string[],
  options: AuthorityCmdOptions = {},
): AuthorityCmdResult {
  const flags = parse("classes", argv);
  if (flags.has("help")) return { lines: AUTHORITY_USAGE, exitCode: 0 };
  const { dir, registryId } = resolveHarnessDir(flags.get("harness"), options);
  const verb = `crewhaus permissions classes --harness ${registryId ?? dir}`;
  const read = readAuthority(dir, verb);
  if (flags.has("json")) return { lines: [JSON.stringify(read, null, 2)], exitCode: 0 };
  const lines: string[] = [];
  if (!read.present) {
    lines.push(read.note);
  } else {
    if (read.preset !== undefined) {
      lines.push(`Preset: ${read.preset.label} — ${read.preset.describe}`);
    }
    for (const row of read.rows) {
      lines.push(`${row.label}: ${row.policyText}`);
      for (const limit of row.limits) lines.push(`  ${limit}`);
      lines.push(`  Otherwise: ${row.otherwise}`);
    }
    if (read.decisions.length > 0) {
      lines.push("Decisions:");
      for (const d of read.decisions) lines.push(`  ${d.class}: ${d.text}`);
      lines.push(`  ${read.fallbackNote}`);
    }
    lines.push(
      read.checksOnThisComputer
        ? "Runs your project's checks on this computer: yes"
        : "Runs your project's checks on this computer: no (a sandbox only)",
    );
    for (const c of read.conflicts) {
      lines.push(
        `Conflict: the setting ${displayPattern(c.setting)} decides before the agreement's ${displayPattern(c.agreement)} (${c.class}).`,
      );
    }
  }
  return { lines: lines.map(printable), exitCode: 0 };
}

/** The harness's settings-layer rules, or none when its file cannot be read. */
function settingsOf(dir: string): readonly PermissionRule[] {
  try {
    return loadSettingsRules(dir);
  } catch {
    return [];
  }
}

/** `crewhaus permissions preview`. */
export function permissionsPreview(
  argv: readonly string[],
  options: AuthorityCmdOptions = {},
): AuthorityCmdResult {
  const flags = parse("preview", argv);
  if (flags.has("help")) return { lines: AUTHORITY_USAGE, exitCode: 0 };
  const preset = flags.get("preset");
  if (preset !== undefined && !(AUTHORITY_PRESET_IDS as readonly unknown[]).includes(preset)) {
    return {
      lines: ['permissions preview: --preset is "observe", "prepare" or "operate"'],
      exitCode: 2,
    };
  }
  const { dir } = resolveHarnessDir(flags.get("harness"), options);
  let text: string;
  try {
    text = readFileSync(join(dir, "crewhaus.yaml"), "utf8");
  } catch {
    return { lines: [`permissions preview: no crewhaus.yaml in ${dir}`], exitCode: 2 };
  }
  const answer = previewAgreement(text, {
    ...(typeof preset === "string"
      ? { preset: preset as (typeof AUTHORITY_PRESET_IDS)[number] }
      : {}),
    existing: settingsOf(dir),
  });
  if (flags.has("json")) return { lines: [JSON.stringify(answer, null, 2)], exitCode: 0 };
  const lines: string[] = [];
  if (answer.rows.length === 0) {
    lines.push("The agreement creates no permission for the tools this spec carries.");
  }
  for (const row of answer.rows) {
    lines.push(
      `${row.rule.type} ${displayPattern(row.rule.pattern)}  (${row.class}: ${row.allows})`,
    );
    for (const o of row.overrides ?? []) lines.push(`  overrides ${displayPattern(o)}`);
    for (const o of row.overriddenBy ?? []) lines.push(`  overridden by ${displayPattern(o)}`);
  }
  for (const c of answer.conflicts) {
    lines.push(
      `Conflict: the setting ${displayPattern(c.setting)} decides before the agreement's ${displayPattern(c.agreement)}.`,
    );
  }
  for (const note of answer.notes) lines.push(note);
  return { lines: lines.map(printable), exitCode: 0 };
}
