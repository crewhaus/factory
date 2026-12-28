/**
 * What a harness's active agreement lets it do (#517), as Setup › Authority and
 * `crewhaus permissions classes` show it: the five classes with their policy, their limits
 * and what happens otherwise; the preset; each class's deadline in words; whether the
 * project's checks may run on this computer; and the settings-layer allows that outrank
 * the agreement's asks. Read from the ACTIVE deployment's record: an edit allows nothing
 * until a person activates it. Reads only; answers `{present, note, verb}` honestly.
 */
import { realpathSync } from "node:fs";
import type { PermissionRule } from "@crewhaus/permission-engine";
import { loadSettingsRules } from "@crewhaus/permission-engine";
import {
  type AuthorityClassRow,
  type AuthorityDecisionRow,
  FALLBACK_NOTE,
  type GeneratedRule,
  authorityView,
  conflictsWith,
  generatedRuleClass,
} from "@crewhaus/permission-engine/authority";
import { activeAgreement } from "./agreement";

export type AuthorityRead = {
  readonly present: boolean;
  readonly note: string;
  readonly verb: string;
  readonly policyRevision?: string;
  readonly preset?: { readonly id: string; readonly label: string; readonly describe: string };
  readonly rows: readonly AuthorityClassRow[];
  readonly decisions: readonly AuthorityDecisionRow[];
  /** `null` when the deployment record cannot be read: unknown, never "off". */
  readonly checksOnThisComputer: boolean | null;
  readonly conflicts: ReadonlyArray<{
    readonly setting: string;
    readonly agreement: string;
    readonly class: string;
  }>;
  readonly fallbackNote: string;
};

/** The directory as the permission gate names it, its links followed. */
function realDirectory(dir: string): string {
  try {
    return realpathSync(dir);
  } catch {
    return dir;
  }
}

/** The active agreement of the harness at `harnessDir`, for a person to read. */
export function readAuthority(harnessDir: string, verb: string): AuthorityRead {
  const active = activeAgreement(harnessDir);
  if (active.state === "unreadable") {
    return {
      present: false,
      note: `The deployment record cannot be read (${active.reason}), so what the agreement allows is unknown.`,
      verb,
      ...authorityView(undefined),
      checksOnThisComputer: null,
      conflicts: [],
      fallbackNote: FALLBACK_NOTE,
    };
  }
  if (active.state === "none") {
    return {
      present: false,
      note: "No agreement is active: the harness's own permission rules decide. Add permissions.authority to its spec, compile it and activate the build.",
      verb,
      ...authorityView(undefined),
      conflicts: [],
      fallbackNote: FALLBACK_NOTE,
    };
  }
  let settings: readonly PermissionRule[] = [];
  try {
    settings = loadSettingsRules(harnessDir);
  } catch {
    settings = [];
  }
  const asks: GeneratedRule[] = active.policy.ask.map((pattern) => ({
    type: "alwaysAsk",
    pattern,
    class: generatedRuleClass(pattern, active.policy),
    allows: "Asks first",
  }));
  const conflicts = conflictsWith(settings, asks, realDirectory(harnessDir)).map((c) => ({
    setting: `${c.setting.type} ${c.setting.pattern}`,
    agreement: `${c.agreement.type} ${c.agreement.pattern}`,
    class: c.agreement.class,
  }));
  return {
    present: true,
    note: "The active agreement: what this harness does on its own, and what it asks first.",
    verb,
    policyRevision: active.policyRevision,
    ...authorityView(active.policy, active.policy.limits ?? {}),
    conflicts,
    fallbackNote: FALLBACK_NOTE,
  };
}
