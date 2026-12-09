/**
 * Generation: a session's answers and agreement become a spec, checked, then written into a
 * new folder and registered, each step recorded as a resource so an interrupted generation
 * resumes into one folder, one spec and one registry entry.
 *
 * The order, every time: refuse a hidden value's placeholder; the dry run (the schema, then
 * lowering); the folder; the spec file (never replacing one); the registry entry. Nothing
 * here grants a role, merges, deploys or delegates. A creator who is not an owner gets the
 * owner's rows at their safest value, and the values they chose go to the owner as one
 * approval.
 */
import { existsSync, mkdirSync } from "node:fs";
import { basename, isAbsolute, join, resolve } from "node:path";
import { lowerWithWarnings } from "@crewhaus/compiler";
import type { HangarHarnessEntry, UpsertFields } from "@crewhaus/harness-registry";
import { parseSpec } from "@crewhaus/spec";
import { type SpecEdit, applySpecEdits } from "@crewhaus/spec-patch";
import { createSpecFile } from "@crewhaus/spec-patch/commit";
import {
  type AgreementRow,
  type AgreementRowId,
  agreementToEdits,
  projectAgreement,
  recommendedProjectAgreement,
  safeOwnerEdits,
} from "./agreement";
import { type Answers, PROJECT_BINDING, argvOf, specFromAnswers } from "./catalog";
import { type AgreementDraft, readAgreement, readAnswers } from "./session/steps";
import {
  SessionError,
  type SessionHead,
  moveSession,
  readResources,
  readSession,
  recordResource,
  transition,
} from "./session/store";

const SPEC_FILE = "crewhaus.yaml";

/** One refusal row, anchored to the setting it is about. */
export type GenerateIssue = {
  readonly path: readonly string[];
  readonly message: string;
  readonly code: string | null;
};

/** The rehearsal case and the examples a generated harness starts with. */
export type GeneratedEvals = {
  readonly rehearsal: { readonly input: string; readonly tags: readonly string[] };
  readonly examples: readonly {
    readonly input: string;
    readonly graders: readonly { readonly kind: string; readonly value?: string }[];
  }[];
};

/** How a generated harness would run, for the step that builds and starts it. */
export type DeploymentPlan = {
  readonly host: "this-computer";
  readonly start: readonly string[];
  readonly autostart: boolean;
  readonly requiredConnections: readonly string[];
  readonly install: readonly string[];
  readonly tenantsRoot: ".crewhaus/tenants";
  readonly credentialNames: readonly string[];
};

export type GenerationPlan = {
  readonly yaml: string;
  readonly shape: string;
  readonly evals: GeneratedEvals;
  readonly deployment: DeploymentPlan;
  /** The owner's rows a creator who is not an owner chose, held for the owner's approval. */
  readonly pending: readonly AgreementRowId[];
  /** The full agreement as chosen: what the owner's approval commits. */
  readonly chosen: readonly AgreementRow[];
};

/** The edits a session's agreement draft makes. */
function agreementEdits(answers: Answers, draft: AgreementDraft, outcome: string): SpecEdit[] {
  const repo = (answers["repo"] ?? "").trim();
  if (outcome === "maintain-project" && repo !== "") {
    const checks =
      draft.checks ??
      (argvOf(answers["checks"] ?? "").length > 0 ? [argvOf(answers["checks"] ?? "")] : []);
    const local = draft.checksOnThisComputer ?? answers["local-checks"] === "yes";
    const edits = recommendedProjectAgreement({
      binding: PROJECT_BINDING,
      repo,
      checks,
      checksOnThisComputer: local,
    });
    if (draft.preset !== undefined && draft.preset !== "prepare") {
      return [...edits, { path: ["permissions", "authority", "preset"], value: draft.preset }];
    }
    return edits;
  }
  return draft.preset !== undefined
    ? [{ path: ["permissions", "authority", "preset"], value: draft.preset }]
    : [];
}

const CREDENTIAL_VAR_RE = /\$\{?([A-Z][A-Z0-9_]{1,63})\}?/g;

/**
 * What a session would generate: the spec, the eval assets and the deployment plan.
 * Deterministic; writes nothing.
 */
export function planGeneration(
  root: string,
  crs: string,
  opts: { readonly owner: boolean },
): GenerationPlan {
  const { head } = readSession(root, crs);
  if (head.outcome === null)
    throw new SessionError("invalid", "Pick what you want help with first.");
  const answers = readAnswers(root, crs).value;
  const draft = readAgreement(root, crs).value;
  const made = specFromAnswers(head.outcome, answers, agreementEdits(answers, draft, head.outcome));
  const chosen = projectAgreement(made.yaml);
  let yaml = made.yaml;
  let pending: readonly AgreementRowId[] = [];
  if (!opts.owner) {
    const safe = safeOwnerEdits(chosen);
    pending = safe.pending;
    if (safe.pending.length > 0) yaml = applySpecEdits(yaml, safe.edits).yaml;
  }
  const purpose = (answers["purpose"] ?? answers["topic"] ?? answers["task"] ?? "").trim();
  const credentialNames = [
    ...new Set([...yaml.matchAll(CREDENTIAL_VAR_RE)].map((m) => m[1] as string)),
  ].sort();
  return {
    yaml,
    shape: made.shape,
    pending,
    chosen,
    evals: {
      rehearsal: { input: purpose === "" ? "Say what you can do." : purpose, tags: ["rehearsal"] },
      examples: [
        {
          input: purpose === "" ? "Say what you can do." : purpose,
          graders: [{ kind: "non-empty" }, { kind: "rubric", value: "Answers what was asked." }],
        },
      ],
    },
    deployment: {
      host: "this-computer",
      start: made.shape === "cli" || made.shape === "research" ? ["run"] : ["daemon", "start"],
      autostart: made.shape !== "cli" && made.shape !== "research",
      requiredConnections: (answers["repo"] ?? "").trim() !== "" ? [PROJECT_BINDING] : [],
      install: [],
      tenantsRoot: ".crewhaus/tenants",
      credentialNames,
    },
  };
}

/** The dry run: the schema, then lowering. Answers the problems, or none. */
export function dryRun(yaml: string): readonly GenerateIssue[] {
  try {
    const spec = parseSpec(yaml);
    lowerWithWarnings(spec);
    return [];
  } catch (err) {
    return [{ path: [], message: (err as Error).message.slice(0, 500), code: "invalid" }];
  }
}

export type GenerateOptions = {
  /** Where the harness goes: a new folder, or an empty one. */
  readonly dir: string;
  /** Whether the caller is a Home owner: an owner's rows are written as chosen. */
  readonly owner: boolean;
  /** The registry the new harness is entered in. */
  readonly registry: {
    readonly get: (dirOrId: string) => HangarHarnessEntry | undefined;
    readonly upsert: (fields: UpsertFields) => HangarHarnessEntry;
  };
  /**
   * Refuses a spec holding a hidden value's placeholder: Home's own check. Run before the dry
   * run and again before the spec is written.
   */
  readonly check?: (yaml: string) => readonly GenerateIssue[];
  /** Files the owner's approval of the rows a non-owner chose; answers its id. */
  readonly fileApproval?: (input: {
    readonly harnessDir: string;
    readonly crs: string;
    readonly rows: readonly AgreementRowId[];
    readonly chosen: readonly AgreementRow[];
  }) => Promise<string>;
  readonly cmd?: string;
  /** A test seam: runs after each resource is recorded. */
  readonly afterResource?: (kind: string) => void;
  /** A test seam: the create-only writer. */
  readonly createSpecFile?: typeof createSpecFile;
};

export type GenerateAnswer =
  | {
      readonly ok: true;
      readonly head: SessionHead;
      readonly harness: { readonly id: string; readonly dir: string };
      readonly specFile: string;
      readonly plan: GenerationPlan;
      readonly decision?: string;
    }
  | {
      readonly ok: false;
      readonly code: "edit_rejected" | "invalid";
      readonly issues: readonly GenerateIssue[];
    };

/**
 * Generate the session's harness. A resource the session already made is reused: a resume
 * after a crash makes one folder, one spec file and one registry entry.
 */
export async function generateHarness(
  root: string,
  crs: string,
  opts: GenerateOptions,
): Promise<GenerateAnswer> {
  const { head } = readSession(root, crs);
  if (head.state !== "open")
    throw new SessionError("illegal", "This session already generated its harness.");
  if (!isAbsolute(opts.dir))
    throw new SessionError("invalid", "The harness folder is an absolute path.");
  const dir = resolve(opts.dir);
  const plan = planGeneration(root, crs, { owner: opts.owner });
  const placeholder = opts.check?.(plan.yaml) ?? [];
  if (placeholder.length > 0) return { ok: false, code: "edit_rejected", issues: placeholder };
  const problems = dryRun(plan.yaml);
  if (problems.length > 0) return { ok: false, code: "invalid", issues: problems };

  const step = head.steps["generate"];
  const move = opts.cmd !== undefined ? { cmd: opts.cmd } : {};
  if (step !== "working") transition(root, crs, "generate", "working", move);
  const made = (kind: string, key: string) =>
    readResources(root, crs).some(
      (r) => r.kind === kind && (r.path ?? r.id) === key && r.state === "finished",
    );
  const specFile = join(dir, SPEC_FILE);

  if (!made("harness-dir", dir)) {
    recordResource(root, crs, { kind: "harness-dir", path: dir, state: "created" });
    opts.afterResource?.("harness-dir:created");
    mkdirSync(dir, { recursive: true });
    recordResource(root, crs, { kind: "harness-dir", path: dir, state: "finished" });
    opts.afterResource?.("harness-dir:finished");
  }
  if (!made("spec-file", specFile)) {
    const again = opts.check?.(plan.yaml) ?? [];
    if (again.length > 0) return { ok: false, code: "edit_rejected", issues: again };
    recordResource(root, crs, { kind: "spec-file", path: specFile, state: "created" });
    opts.afterResource?.("spec-file:created");
    if (!existsSync(specFile)) {
      const created = (opts.createSpecFile ?? createSpecFile)(specFile, plan.yaml);
      if (!created.ok) {
        transition(root, crs, "generate", "needs-user-action", {
          ...move,
          remedy: "resolve-conflict",
        });
        return {
          ok: false,
          code: "invalid",
          issues: [{ path: [], message: created.reason, code: created.code }],
        };
      }
    }
    recordResource(root, crs, { kind: "spec-file", path: specFile, state: "finished" });
    opts.afterResource?.("spec-file:finished");
  }
  let entry = opts.registry.get(dir);
  if (!made("registry-entry", dir) || entry === undefined) {
    recordResource(root, crs, { kind: "registry-entry", path: dir, state: "created" });
    opts.afterResource?.("registry-entry:created");
    entry = opts.registry.upsert({
      dir,
      specName: (parseSpec(plan.yaml) as unknown as { name: string }).name,
      target: plan.shape,
      origin: "manual",
      originDetail: "creation",
    });
    recordResource(root, crs, { kind: "registry-entry", path: dir, state: "finished" });
    opts.afterResource?.("registry-entry:finished");
  }
  let decision: string | undefined;
  if (plan.pending.length > 0 && opts.fileApproval !== undefined) {
    decision = await opts.fileApproval({
      harnessDir: dir,
      crs,
      rows: plan.pending,
      chosen: plan.chosen,
    });
  }
  transition(root, crs, "generate", "succeeded", move);
  const next = moveSession(root, crs, "generated", { ...move, harness: { id: entry.id, dir } });
  return {
    ok: true,
    head: next,
    harness: { id: entry.id, dir },
    specFile,
    plan,
    ...(decision !== undefined ? { decision } : {}),
  };
}

/** The edits that write an owner's approved rows over a generated spec. */
export function approvedRowEdits(chosen: readonly AgreementRow[]): SpecEdit[] {
  return agreementToEdits(chosen);
}

/** A folder name for a new harness: the spec name, under `parent`. */
export function harnessFolderFor(parent: string, name: string): string {
  const safe =
    basename(name)
      .replace(/[^a-z0-9-]/g, "-")
      .replace(/^-+|-+$/g, "") || "my-harness";
  return join(parent, safe);
}
