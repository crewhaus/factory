/**
 * The agreement a person reads before a harness is generated: what it may do
 * on its own, what it asks first, and what it may spend, one row at a time.
 *
 * Each row has a control, a consequence line computed from the same settings
 * the runtime reads, and the spec paths it writes. The view is two-way: a
 * spec reads back as rows ({@link projectAgreement}) and rows write a spec
 * ({@link agreementToEdits}); a setting this view does not know is shown as
 * written and kept, never dropped.
 *
 * The recommended project agreement is the Prepare preset that publishes on
 * its own only to the one repository a person bound, and only after the
 * project's checks (when it has any) and the acceptance check pass. Merging
 * and deploying always ask; it delegates nothing.
 */
import {
  CLASS_ROWS,
  LOCAL_CHECKS_LINE,
  PRESETS,
  type Preset,
  SHIP_ROW,
} from "@crewhaus/permission-engine/authority";
import type { SpecEdit } from "@crewhaus/spec-patch";
import { parse as parseYaml } from "yaml";

/** The footer every agreement view shows. */
export const AGREEMENT_FOOTER = "Saved as a draft. Nothing runs yet.";

export type AgreementRowId =
  | "preset"
  | "publish"
  | "checks"
  | "local-checks"
  | "ship"
  | "budget"
  | "schedule"
  | "tools"
  | "intent"
  | `as-written:${string}`;

export type AgreementControl =
  | { readonly kind: "preset"; readonly options: readonly Preset[] }
  | { readonly kind: "confirm"; readonly line: string }
  | { readonly kind: "number"; readonly unit: "usd" }
  | { readonly kind: "list" }
  | { readonly kind: "fixed" }
  | { readonly kind: "text" };

export type AgreementRow = {
  readonly id: AgreementRowId;
  readonly label: string;
  readonly control: AgreementControl;
  /** The value the row writes; `null` writes nothing (the setting is absent). */
  readonly value: unknown;
  readonly consequence: string;
  /** The spec paths it reads and writes, dotted. */
  readonly paths: readonly string[];
  /** Whether only an owner sets it beyond its safest value. */
  readonly owner: boolean;
};

type Doc = Record<string, unknown>;

const isObject = (v: unknown): v is Doc => v !== null && typeof v === "object" && !Array.isArray(v);

function docOf(spec: string | Doc): Doc {
  if (typeof spec !== "string") return spec;
  const parsed = parseYaml(spec) as unknown;
  return isObject(parsed) ? parsed : {};
}

function at(doc: Doc, path: readonly string[]): unknown {
  let node: unknown = doc;
  for (const seg of path) {
    if (!isObject(node)) return undefined;
    node = node[seg];
  }
  return node;
}

/** The shapes that keep their tool list under `agent`. Every other one keeps it at the top. */
const AGENT_TOOLS_SHAPES = new Set<unknown>(["channel", "managed", "eval"]);

/** Where a shape keeps its tool list. */
function toolsPath(doc: Doc): readonly string[] {
  return AGENT_TOOLS_SHAPES.has(doc["target"]) ? ["agent", "tools"] : ["tools"];
}

const sorted = (v: unknown): unknown =>
  isObject(v)
    ? Object.fromEntries(
        Object.keys(v)
          .sort()
          .map((k) => [k, sorted(v[k])]),
      )
    : Array.isArray(v)
      ? v.map(sorted)
      : v;

/** The consequence line of one row, from its value. */
export function consequences(row: Pick<AgreementRow, "id" | "value">): string {
  const v = row.value;
  switch (row.id) {
    case "preset":
      return typeof v === "string" && Object.hasOwn(PRESETS, v)
        ? PRESETS[v as Preset].describe
        : "No agreement: the harness's own rules decide";
    case "publish": {
      const p = isObject(v) ? v : {};
      const dest = Array.isArray(p["destinations"]) ? (p["destinations"] as string[]) : [];
      if (p["policy"] === "auto" && dest.length > 0) {
        return `Publishes on its own only to ${dest.join(", ")}; anything else asks first`;
      }
      return "Asks before it publishes anything";
    }
    case "checks": {
      const bindings = isObject(v) ? Object.values(v) : [];
      if (bindings.length === 0) return "No repository is bound";
      return bindings
        .map((b) => {
          const binding = isObject(b) ? b : {};
          const checks = Array.isArray(binding["checks"]) ? (binding["checks"] as string[][]) : [];
          const require = at(binding, ["pull_requests", "require"]);
          const needs = Array.isArray(require) ? (require as string[]) : [];
          const repo = String(binding["repo"] ?? "the repository");
          if (needs.includes("checks") && checks.length > 0) {
            return `Opens a pull request on ${repo} only after ${checks.map((c) => c.join(" ")).join(", ")} and the acceptance check pass`;
          }
          return `Checks are not required: opens a pull request on ${repo} after the acceptance check passes`;
        })
        .join("; ");
    }
    case "local-checks":
      return v === "this-computer" ? LOCAL_CHECKS_LINE : "Runs your project's checks in a sandbox";
    case "ship":
      return `${SHIP_ROW.merge}. ${SHIP_ROW.spend}.`;
    case "budget":
      return typeof v === "number"
        ? `Stops when it has spent $${v.toFixed(2)} in model costs`
        : "No spending limit is set";
    case "schedule": {
      const lanes = Array.isArray(v) ? (v as Doc[]) : isObject(v) ? [v] : [];
      if (lanes.length === 0) return "Runs only when someone asks it to";
      return `Runs on its own: ${lanes.map((l) => `${String(l["name"] ?? "schedule")} (${String(l["cron"] ?? l["every"] ?? "")})`).join(", ")}`;
    }
    case "tools": {
      const list = Array.isArray(v) ? (v as string[]) : [];
      return list.length === 0 ? "Uses no tools" : `Can use: ${list.join(", ")}`;
    }
    case "intent": {
      const purpose = isObject(v) ? v["purpose"] : undefined;
      return typeof purpose === "string"
        ? `Its purpose, in its owner's words: ${purpose}`
        : "No purpose is written down";
    }
    default:
      return `Shown as written: ${JSON.stringify(sorted(v))}`;
  }
}

function row(
  id: AgreementRowId,
  label: string,
  control: AgreementControl,
  value: unknown,
  paths: readonly string[],
  owner: boolean,
): AgreementRow {
  return { id, label, control, value, consequence: consequences({ id, value }), paths, owner };
}

const AUTHORITY_KNOWN = new Set(["preset", "classes"]);
const CLASSES_KNOWN = new Set(["research", "draft", "publish", "ship", "govern"]);

/**
 * The rows a spec reads back as. Deterministic. Settings the rows do not cover under
 * `permissions` (other rules, tool placements, a class's own keys) come back as
 * `as-written:` rows, so nothing an author wrote disappears from the view.
 */
export function projectAgreement(spec: string | Doc): AgreementRow[] {
  const doc = docOf(spec);
  const authority = at(doc, ["permissions", "authority"]);
  const auth = isObject(authority) ? authority : {};
  const classes = isObject(auth["classes"]) ? (auth["classes"] as Doc) : {};
  const publish = isObject(classes["publish"]) ? (classes["publish"] as Doc) : undefined;
  const draft = isObject(classes["draft"]) ? (classes["draft"] as Doc) : {};
  const rows: AgreementRow[] = [
    row(
      "preset",
      "How much it does on its own",
      { kind: "preset", options: ["observe", "prepare", "operate"] },
      typeof auth["preset"] === "string" ? auth["preset"] : null,
      ["permissions.authority.preset"],
      true,
    ),
    row(
      "publish",
      CLASS_ROWS.publish.label,
      { kind: "list" },
      publish === undefined ? null : sorted(publish),
      ["permissions.authority.classes.publish"],
      true,
    ),
    row(
      "checks",
      "Checks before a pull request",
      { kind: "list" },
      isObject(doc["repositories"]) ? sorted(doc["repositories"]) : null,
      ["repositories"],
      true,
    ),
    row(
      "local-checks",
      LOCAL_CHECKS_LINE,
      { kind: "confirm", line: LOCAL_CHECKS_LINE },
      draft["checks_on"] === "this-computer" ? "this-computer" : null,
      ["permissions.authority.classes.draft.checks_on"],
      true,
    ),
    row("ship", CLASS_ROWS.ship.label, { kind: "fixed" }, null, [], false),
    row(
      "budget",
      "Spending limit",
      { kind: "number", unit: "usd" },
      typeof at(doc, ["budget", "usd"]) === "number" ? at(doc, ["budget", "usd"]) : null,
      ["budget.usd"],
      false,
    ),
    row(
      "schedule",
      "When it runs on its own",
      { kind: "list" },
      doc["schedule"] === undefined ? null : sorted(doc["schedule"]),
      ["schedule"],
      false,
    ),
    row(
      "tools",
      "Tools",
      { kind: "list" },
      Array.isArray(at(doc, toolsPath(doc))) ? [...(at(doc, toolsPath(doc)) as string[])] : null,
      [toolsPath(doc).join(".")],
      true,
    ),
    row(
      "intent",
      "What it is for",
      { kind: "text" },
      isObject(doc["intent"]) ? sorted(doc["intent"]) : null,
      ["intent"],
      true,
    ),
  ];
  // What the rows above do not read, shown as written.
  const permissions = isObject(doc["permissions"]) ? (doc["permissions"] as Doc) : {};
  for (const key of Object.keys(permissions).sort()) {
    if (key === "authority") continue;
    rows.push(
      row(
        `as-written:permissions.${key}`,
        `permissions.${key}`,
        { kind: "fixed" },
        sorted(permissions[key]),
        [`permissions.${key}`],
        true,
      ),
    );
  }
  for (const key of Object.keys(auth).sort()) {
    if (AUTHORITY_KNOWN.has(key)) continue;
    rows.push(
      row(
        `as-written:permissions.authority.${key}`,
        `permissions.authority.${key}`,
        { kind: "fixed" },
        sorted(auth[key]),
        [`permissions.authority.${key}`],
        true,
      ),
    );
  }
  for (const key of Object.keys(classes).sort()) {
    if (key === "publish") continue;
    const value = classes[key];
    if (!CLASSES_KNOWN.has(key) || key !== "draft") {
      rows.push(
        row(
          `as-written:permissions.authority.classes.${key}`,
          `permissions.authority.classes.${key}`,
          { kind: "fixed" },
          sorted(value),
          [`permissions.authority.classes.${key}`],
          true,
        ),
      );
      continue;
    }
    const rest = isObject(value)
      ? Object.fromEntries(Object.entries(value).filter(([k]) => k !== "checks_on"))
      : {};
    if (Object.keys(rest).length > 0) {
      rows.push(
        row(
          "as-written:permissions.authority.classes.draft",
          "permissions.authority.classes.draft",
          { kind: "fixed" },
          sorted(rest),
          ["permissions.authority.classes.draft"],
          true,
        ),
      );
    }
  }
  return rows;
}

const split = (dotted: string): string[] => dotted.split(".");

/**
 * The edits that write `rows` to a spec: each row's value at its path, a `null` value
 * removing the setting. The fixed ship row writes nothing. `projectAgreement` of the spec
 * these edits make reads back the same rows.
 */
export function agreementToEdits(rows: readonly AgreementRow[]): SpecEdit[] {
  const edits: SpecEdit[] = [];
  // The authority block is written whole, so a row set to its safest value leaves no
  // empty class behind.
  const authority: Doc = {};
  const classes: Doc = {};
  const draft: Doc = {};
  const AUTH = "as-written:permissions.authority.";
  for (const r of rows) {
    if (r.id === "ship") continue;
    if (r.id === "preset") {
      if (r.value !== null) authority["preset"] = r.value;
    } else if (r.id === "publish") {
      if (r.value !== null) classes["publish"] = r.value;
    } else if (r.id === "local-checks") {
      if (r.value === "this-computer") draft["checks_on"] = "this-computer";
    } else if (r.id.startsWith("as-written:") && r.value === null) {
      // A setting put back to nothing: outside the authority block it is removed by name.
      if (!r.id.startsWith(AUTH)) edits.push({ path: split(r.paths[0] as string) });
    } else if (r.id === `${AUTH}classes.draft`) {
      if (isObject(r.value)) Object.assign(draft, r.value);
    } else if (r.id.startsWith(`${AUTH}classes.`)) {
      classes[r.id.slice(`${AUTH}classes.`.length)] = r.value;
    } else if (r.id.startsWith(AUTH)) {
      authority[r.id.slice(AUTH.length)] = r.value;
    } else if (r.id === "budget" && r.value === null) {
      // A budget is its limit: with none there is no budget block.
      edits.push({ path: ["budget"] });
    } else {
      const path = r.paths[0];
      if (path === undefined) continue;
      edits.push(r.value === null ? { path: split(path) } : { path: split(path), value: r.value });
    }
  }
  if (Object.keys(draft).length > 0) classes["draft"] = draft;
  if (Object.keys(classes).length > 0) authority["classes"] = classes;
  edits.push(
    Object.keys(authority).length > 0
      ? { path: ["permissions", "authority"], value: authority }
      : { path: ["permissions", "authority"] },
  );
  return edits;
}

/** `rows` with the values a person set put in, each with its consequence worked out again. */
export function withValues(
  rows: readonly AgreementRow[],
  values: Readonly<Partial<Record<string, unknown>>>,
): AgreementRow[] {
  return rows.map((r) =>
    Object.hasOwn(values, r.id)
      ? {
          ...r,
          value: values[r.id] ?? null,
          consequence: consequences({ id: r.id, value: values[r.id] ?? null }),
        }
      : r,
  );
}

/** The rows a spec with `preset` applied reads back as: the preset row set, the rest kept. */
export function agreementRows(spec: string | Doc, preset?: Preset): AgreementRow[] {
  const rows = projectAgreement(spec);
  return preset === undefined ? rows : withValues(rows, { preset });
}

/** What a person confirmed about a project: the repository, its checks, where they run. */
export type ProjectAgreementFacts = {
  readonly binding: string;
  /** `owner/name`. */
  readonly repo: string;
  /** Each check an argv list the person confirmed. Empty: no check is required. */
  readonly checks: readonly (readonly string[])[];
  /** Whether the owner confirmed {@link LOCAL_CHECKS_LINE}. */
  readonly checksOnThisComputer: boolean;
};

/**
 * The recommended project agreement as edits: Prepare, publishing on its own only to the
 * bound repository after its checks and the acceptance check pass. `checks_on` is written
 * only when the owner confirmed it; merge and deploy keep asking; nothing is delegated.
 */
export function recommendedProjectAgreement(facts: ProjectAgreementFacts): SpecEdit[] {
  const checks = facts.checks.filter((c) => c.length > 0).map((c) => [...c]);
  return [
    {
      path: ["permissions", "authority"],
      value: {
        preset: "prepare",
        classes: {
          publish: { policy: "auto", destinations: [`github:${facts.repo}`] },
          ...(facts.checksOnThisComputer ? { draft: { checks_on: "this-computer" } } : {}),
        },
      },
    },
    {
      path: ["repositories"],
      value: {
        [facts.binding]: {
          host: "github",
          repo: facts.repo,
          ...(checks.length > 0 ? { checks } : {}),
          pull_requests: { require: checks.length > 0 ? ["checks", "acceptance"] : ["acceptance"] },
        },
      },
    },
  ];
}

/**
 * The safest value of each owner row: what a spec holds until an owner approves more.
 * `seed` is what the template and the answers alone make. A tool list, the checks before a
 * pull request and a setting shown as written are safe as the seed has them, so any change
 * to one waits for the owner.
 */
export function safeOwnerEdits(
  rows: readonly AgreementRow[],
  seed: readonly AgreementRow[],
): {
  readonly edits: SpecEdit[];
  readonly pending: readonly AgreementRowId[];
} {
  const pending: AgreementRowId[] = [];
  // A setting only the seed has is put back: taking a rule away is a change too.
  const removed = seed
    .filter((s) => s.id.startsWith("as-written:") && !rows.some((r) => r.id === s.id))
    .map((s) => ({ ...s, value: null }));
  const safeRows = [...rows, ...removed].map((r) => {
    if (!r.owner) return r;
    const safe = safeValueOf(r, seed);
    if (JSON.stringify(sorted(safe)) === JSON.stringify(sorted(r.value))) return r;
    pending.push(r.id);
    return { ...r, value: safe, consequence: consequences({ id: r.id, value: safe }) };
  });
  return { edits: agreementToEdits(safeRows), pending };
}

/**
 * The safest value an owner row takes: Observe, no destinations, no local checks, no intent,
 * and for the rest what the seed has.
 */
function safeValueOf(r: AgreementRow, seed: readonly AgreementRow[]): unknown {
  switch (r.id) {
    case "preset":
      // No agreement chosen: the harness's own rules decide, and they ask.
      return r.value === null ? null : "observe";
    case "publish":
    case "local-checks":
    case "intent":
      return null;
    default:
      return seed.find((s) => s.id === r.id)?.value ?? null;
  }
}
