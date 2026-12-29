/**
 * Agreement revisions: after every spec commit that changes what the agreement reads, one
 * content-free row in the harness's `agreement-revisions.jsonl` (control-records) names the
 * rows that changed, the spec revision, the policy revision the committed spec lowers to,
 * and who committed it.
 *
 * The hook is registered by a composition root (Home's server, the CLI), never by importing
 * a library.
 */
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { lowerWithWarnings } from "@crewhaus/compiler";
import { isStoredActor } from "@crewhaus/control-contract";
import { agreementRevisionsFileOf, appendAgreementRevision } from "@crewhaus/control-records";
import type { AgreementRowId } from "@crewhaus/control-service/agreement-view";
import { policyRevision } from "@crewhaus/ir/policy";
import { parseSpec } from "@crewhaus/spec";
import { type PostCommitEvent, registerPostCommitHook } from "@crewhaus/spec-patch/commit";
import {
  LOG_MAX_BYTES,
  RECORD_MAX_BYTES,
  readRegularText,
} from "@crewhaus/tool-safety/regular-file";

/**
 * The agreement row a changed setting belongs to, or `undefined` when it is not one: the same
 * ids the agreement view's rows have.
 */
export function agreementRowOf(field: string): AgreementRowId | undefined {
  const [top, sub, ...rest] = field.split(".");
  switch (top) {
    case "permissions": {
      if (sub === undefined) return "preset";
      if (sub !== "authority") return `as-written:permissions.${sub}`;
      const [part, name, setting] = rest;
      if (part === undefined || part === "preset") return "preset";
      if (part !== "classes") return `as-written:permissions.authority.${part}`;
      if (name === undefined || name === "publish") return "publish";
      if (name === "draft" && setting === "checks_on") return "local-checks";
      return `as-written:permissions.authority.classes.${name}`;
    }
    case "repositories":
      return "checks";
    case "budget":
      return "budget";
    case "schedule":
      return "schedule";
    case "tools":
      return "tools";
    case "steps":
    case "nodes":
    case "roles":
      // A whole step, node or role brings its tools with it.
      return rest.length === 0 || rest.includes("tools") ? "tools" : undefined;
    case "intent":
      return "intent";
    case "agent":
      return sub === undefined ||
        sub === "tools" ||
        (sub === "sub_agents" && rest.includes("tools"))
        ? "tools"
        : undefined;
    default:
      return undefined;
  }
}

/** The agreement rows a commit's changed fields touch, sorted, each once. */
export function agreementRowsOf(fields: readonly string[]): AgreementRowId[] {
  const rows = new Set<AgreementRowId>();
  for (const field of fields) {
    const row = agreementRowOf(field);
    if (row !== undefined) rows.add(row);
  }
  return [...rows].sort();
}

function specIn(dir: string): { readonly text: string; readonly specFile: string } | undefined {
  for (const name of ["crewhaus.yaml", "crewhaus.yml"]) {
    const specFile = resolve(dir, name);
    if (existsSync(specFile)) {
      return { text: readRegularText(specFile, RECORD_MAX_BYTES), specFile };
    }
  }
  return undefined;
}

/**
 * The policy revision a spec's text lowers to, or `null` when it does not lower. `specFile` is
 * the path the text was read from, so that the revision is the one a compile there records, or
 * `undefined` for a text that is in no file.
 */
export function policyRevisionOfText(
  text: string | undefined,
  specFile: string | undefined,
): string | null {
  if (text === undefined) return null;
  try {
    const { ir } = lowerWithWarnings(parseSpec(text), specFile !== undefined ? { specFile } : {});
    return policyRevision(ir);
  } catch {
    return null;
  }
}

function countRows(harnessDir: string): number {
  try {
    return readRegularText(join(harnessDir, agreementRevisionsFileOf(harnessDir)), LOG_MAX_BYTES)
      .split("\n")
      .filter((l) => l.trim() !== "").length;
  } catch {
    return 0;
  }
}

/** Record one commit's agreement revision, when it changed an agreement row. */
export function recordAgreementRevision(
  event: PostCommitEvent,
  opts: { readonly cmd?: string; readonly now?: () => Date } = {},
): boolean {
  const rows = agreementRowsOf(event.fields ?? event.paths);
  if (rows.length === 0) return false;
  const by = event.actor.by;
  const spec = specIn(event.specDir);
  appendAgreementRevision(event.specDir, {
    at: (opts.now ?? (() => new Date()))().toISOString(),
    rev: countRows(event.specDir) + 1,
    specRev: event.toRev,
    rows,
    policyRevision: policyRevisionOfText(spec?.text, spec?.specFile),
    actor: typeof by === "string" && isStoredActor(by) ? by : null,
    cmd: opts.cmd ?? null,
  });
  return true;
}

let unregister: (() => void) | undefined;

/** Register the agreement-revisions hook once per process. Answers the function that removes it. */
export function registerAgreementRevisionsHook(): () => void {
  if (unregister === undefined) {
    const off = registerPostCommitHook((event) => {
      recordAgreementRevision(event);
    });
    unregister = () => {
      off();
      unregister = undefined;
    };
  }
  return unregister;
}
