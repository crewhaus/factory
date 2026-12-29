/**
 * The agreement a person reads before a harness is generated: what it may do
 * on its own, what it asks first, and what it may spend, one row at a time.
 *
 * Each row has a control, a consequence in plain words computed from the same
 * settings the runtime reads, those settings as details, and the spec paths it
 * writes. The view is two-way: a
 * spec reads back as rows ({@link projectAgreement}) and rows write a spec
 * ({@link agreementToEdits}); a setting this view does not know is shown as
 * written and kept, never dropped.
 *
 * The recommended project agreement is the Prepare preset that publishes on
 * its own only to the one repository a person bound, and only after the
 * project's checks (when it has any) and the acceptance check pass. Merging
 * and deploying always ask; it delegates nothing.
 *
 * It stands here, below the compiler, because two packages read it: the
 * creation engine, which writes a harness by it, and the gates of this
 * service, which judge a build by it.
 */
import { createHash } from "node:crypto";
import { yamlFaultWords } from "@crewhaus/errors";
import {
  CLASS_ROWS,
  LOCAL_CHECKS_LINE,
  PRESETS,
  type Preset,
  SHIP_ROW,
} from "@crewhaus/permission-engine/authority";
import {
  type SpecEdit,
  UNBOUNDED_SPEC,
  escalationFor,
  isBoundedTree,
  isCredentialKey,
  maskCredentialTokens,
  securityChangesBetween,
  surfaceFor,
} from "@crewhaus/spec-patch";
import { parse as parseYaml } from "yaml";
import {
  PULL_REQUEST_OPENERS,
  destinationWords,
  joined,
  scheduleDetails,
  scheduleWords,
  toolWords,
  toolsGranted,
} from "./agreement-words";
import { type SpecPath, placesIn, roleOfList, toolListsIn, valueAt } from "./spec-places";
import { reachOfList } from "./tool-reach";

export { toolsGranted };
export {
  type GrantedTool,
  SHAPE_TOOLS,
  TOOLS_OF_A_SHAPE,
  type ToolReach,
  toolByKey,
  toolReach,
} from "./tool-reach";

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
  /** What the value means, in plain words: no cron line, tool name or raw setting. */
  readonly consequence: string;
  /** The same thing as the spec has it: the cron lines, the tool names, the setting itself. */
  readonly details: readonly string[];
  /** The spec paths it reads and writes, dotted. */
  readonly paths: readonly string[];
  /**
   * Whether only an owner sets it beyond its safest value. The spending limit is not one:
   * lowering it is anyone's, and raising or removing it waits for the owner.
   */
  readonly owner: boolean;
};

type Doc = Record<string, unknown>;

const isObject = (v: unknown): v is Doc => v !== null && typeof v === "object" && !Array.isArray(v);

/**
 * A spec's text as a document, by the reader the compiler uses: whoever judges a build reads
 * what the build was made from. Empty for a text that holds no map; throws for one that is no
 * YAML.
 *
 * First consumer: the check of a build before it is activated.
 */
export const specDocOf = (text: string): Doc => docOf(text);

function docOf(spec: string | Doc): Doc {
  if (typeof spec !== "string") return spec;
  let parsed: unknown;
  try {
    parsed = parseYaml(spec);
  } catch (err) {
    throw new Error(`invalid YAML: ${yamlFaultWords(err)}`);
  }
  return isObject(parsed) ? parsed : {};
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

/** What a row's words depend on beside its own value. */
export type Around = {
  /** The preset, which decides whether a named place needs a policy of its own. */
  readonly preset?: unknown;
  /** Whether any repository has a check to run; left out where that is not known. */
  readonly hasChecks?: boolean;
  /** Every tool it has, by its spec key; left out where that is not known. */
  readonly tools?: readonly string[];
};

const strings = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];

/** A repository's checks, and what has to pass before it gets a pull request. */
function gatesOf(binding: unknown): {
  readonly checks: readonly (readonly string[])[];
  readonly required: boolean;
  readonly acceptance: boolean;
} {
  const raw = valueAt(binding, ["checks"]);
  const checks = Array.isArray(raw) ? raw.map(strings).filter((argv) => argv.length > 0) : [];
  const require = valueAt(binding, ["pull_requests", "require"]);
  // With no `require`, the runtime asks for the checks there are, and the acceptance check.
  const needs = Array.isArray(require) ? strings(require) : ["checks", "acceptance"];
  return {
    checks,
    required: checks.length > 0 && needs.includes("checks"),
    acceptance: needs.includes("acceptance"),
  };
}

const bindingsOf = (repositories: unknown): [string, unknown][] =>
  isObject(repositories) ? Object.entries(repositories) : [];

/** Commands, each once, in the order they were first named. */
export function uniqueCommands(commands: readonly (readonly string[])[]): (readonly string[])[] {
  return [...new Map(commands.map((argv) => [JSON.stringify(argv), argv])).values()];
}

/**
 * `repositories` with exactly these checks required. A check stays with the repository that
 * has it, and a new one goes to the binding named `home`, or to the first.
 */
export function withChecks(
  repositories: unknown,
  commands: readonly (readonly string[])[],
  home?: string,
): Readonly<Record<string, unknown>> {
  const asked = uniqueCommands(commands.filter((argv) => argv.length > 0));
  const named = (argv: readonly string[]) => JSON.stringify(argv);
  const bindings = bindingsOf(repositories).map(
    ([name, b]) => [name, isObject(b) ? b : {}, gatesOf(b).checks.map(named)] as const,
  );
  const held = new Set(bindings.flatMap(([, , own]) => own));
  const at = Math.max(
    0,
    bindings.findIndex(([name]) => name === home),
  );
  return Object.fromEntries(
    bindings.map(([name, binding, own], i) => {
      const mine = asked.filter(
        (argv) => own.includes(named(argv)) || (i === at && !held.has(named(argv))),
      );
      const { checks: _, pull_requests: pulls, ...rest } = binding;
      const gate = gateBy(mine);
      const pull_requests = { ...(isObject(pulls) ? pulls : {}), ...gate.pull_requests };
      return [name, { ...rest, ...gate, pull_requests }];
    }),
  );
}

/** The checks a project has to pass now, over every repository bound. */
export function requiredChecks(repositories: unknown): (readonly string[])[] {
  return bindingsOf(repositories).flatMap(([, binding]) => {
    const { checks, required } = gatesOf(binding);
    return required ? checks : [];
  });
}

/** The tool that asks for a repository's checks before it opens a pull request there. */
const GATED_BY = "workspacePublish";

/**
 * What has to pass before a pull request. Only {@link GATED_BY} holds a change back, so
 * without it, or with a tool beside it that opens one at once, the words never say that
 * anything is checked first.
 */
function checksWords(repositories: unknown, tools: readonly string[] | undefined): string {
  const bindings = bindingsOf(repositories);
  const gated = tools === undefined || tools.includes(GATED_BY);
  if (bindings.length === 0) {
    return gated && tools !== undefined
      ? "No repository yet: name one before it can maintain a project"
      : "It works on no repository";
  }
  const repos = joined(bindings.map(([, b]) => String(valueAt(b, ["repo"]) ?? "the repository")));
  if (!gated) {
    return `Nothing is checked before a pull request on ${repos}: it does not have the tool that checks one`;
  }
  if (tools?.some((t) => t !== GATED_BY && PULL_REQUEST_OPENERS.includes(t)) === true) {
    return `A pull request on ${repos} can be opened with nothing checked first: it has a tool that does not wait for the checks`;
  }
  return bindings
    .map(([, binding]) => {
      const { checks, required, acceptance } = gatesOf(binding);
      const repo = String(valueAt(binding, ["repo"]) ?? "the repository");
      if (!required) {
        return acceptance
          ? `Checks are not required: opens a pull request on ${repo} after the acceptance check passes`
          : `Opens a pull request on ${repo} with nothing checked first`;
      }
      const gates = [
        ...checks.map((c) => c.join(" ")),
        ...(acceptance ? ["the acceptance check"] : []),
      ];
      const pass = gates.length === 1 ? "passes" : "pass";
      return `Opens a pull request on ${repo} only after ${joined(gates)} ${pass}`;
    })
    .join("; ");
}

/** Where `publish` lets a harness publish with nobody asked. The preset decides when it has no policy. */
function publishesAlone(publish: unknown, preset: unknown): string[] {
  const own = valueAt(publish, ["policy"]);
  const policy =
    own ??
    (typeof preset === "string" && Object.hasOwn(PRESETS, preset)
      ? PRESETS[preset as Preset].classes.publish
      : undefined);
  return policy === "auto" ? strings(valueAt(publish, ["destinations"])) : [];
}

/** The consequence of one row, in plain words, from its value. */
export function consequences(row: Pick<AgreementRow, "id" | "value">, around: Around = {}): string {
  const v = row.value;
  switch (row.id) {
    case "preset":
      return typeof v === "string" && Object.hasOwn(PRESETS, v)
        ? PRESETS[v as Preset].describe
        : "No agreement: the harness's own rules decide";
    case "publish": {
      const places = publishesAlone(v, around.preset);
      return places.length > 0
        ? `Publishes on its own only to ${joined(places.map(destinationWords))}; anything else asks first`
        : "Asks before it publishes anything";
    }
    case "checks":
      return checksWords(v, around.tools);
    case "local-checks":
      if (v === "this-computer") return LOCAL_CHECKS_LINE;
      return around.hasChecks === false
        ? "There are no checks to run"
        : "Runs your project's checks in a sandbox";
    case "ship":
      return `${SHIP_ROW.merge}. ${SHIP_ROW.spend}.`;
    case "budget":
      return typeof v === "number"
        ? `Stops when it has spent $${v.toFixed(2)} in model costs`
        : "No spending limit is set";
    case "schedule":
      return scheduleWords(v);
    case "tools":
      if (!isObject(v)) return toolWords(strings(v));
      // Several lists, each with its own tools: what they grant together. One this view could
      // not place is never "no tools".
      return Object.keys(v).every((path) => LIST_PLACE.test(path)) && grantedIn(v).length > 0
        ? toolWords(grantedIn(v))
        : "Its tools are kept exactly as the spec has them; see the details";
    case "intent": {
      const purpose = isObject(v) ? v["purpose"] : undefined;
      return typeof purpose === "string"
        ? `Its purpose, in its owner's words: ${purpose}`
        : "No purpose is written down";
    }
    default:
      return "Kept exactly as the spec has it; see the details";
  }
}

/** Where a shape this view knows keeps a tool list: a step's, a node's, a role's or an agent's. */
const LIST_PLACE = /^(?:(?:steps|nodes|roles)\.[^.]+\.|agent\.)?(?:sub_agents\.[^.]+\.)?tools$/;

/** A setting as the spec has it, on one line, with anything that names a credential hidden. */
function asWritten(path: string, value: unknown): string {
  const text =
    typeof value === "string"
      ? value
      : JSON.stringify(sorted(value), (key, inner) =>
          isCredentialKey(key) && inner !== null ? "[redacted]" : inner,
        );
  return `${path}: ${maskCredentialTokens(text)}`;
}

/** What a row kept as the spec has it is called: this, and the setting's own place. */
const AS_WRITTEN = "as-written:";

/** The settings behind a row's words, one line each; none for a setting that is absent. */
function detailsOf(row: Pick<AgreementRow, "id" | "value" | "paths">): string[] {
  const { value } = row;
  if (value === null || value === undefined) return [];
  switch (row.id) {
    case "schedule":
      return scheduleDetails(value);
    case "tools":
      return isObject(value)
        ? Object.entries(value).map(([path, list]) => asWritten(path, list))
        : toolsGranted(strings(value));
    case "checks":
      return bindingsOf(value).map(([name, b]) => asWritten(`repositories.${name}`, b));
    default:
      if (row.id.startsWith(AS_WRITTEN)) return [asWritten(row.id.slice(AS_WRITTEN.length), value)];
      return row.paths.slice(0, 1).map((path) => asWritten(path, value));
  }
}

/** Every tool a tools row grants: from one list, or from each of several. */
function grantedIn(value: unknown): string[] {
  const lists = isObject(value) ? Object.values(value) : [value];
  return [...new Set(lists.flatMap((list) => toolsGranted(strings(list))))];
}

/** Whether a spec's checks rows say anything: it has a repository, or the tool that uses one. */
export function aboutProject(rows: readonly Pick<AgreementRow, "id" | "value">[]): boolean {
  const value = (id: AgreementRowId) => rows.find((r) => r.id === id)?.value ?? null;
  return (
    value("checks") !== null ||
    value("local-checks") !== null ||
    grantedIn(value("tools")).includes(GATED_BY)
  );
}

type Undescribed = Omit<AgreementRow, "consequence" | "details">;

/** Rows with their words and details worked out, each from its value and the rows beside it. */
function described(rows: readonly Undescribed[]): AgreementRow[] {
  const value = (id: AgreementRowId) => rows.find((r) => r.id === id)?.value;
  const around: Around = {
    preset: value("preset"),
    hasChecks: bindingsOf(value("checks")).some(([, b]) => gatesOf(b).checks.length > 0),
    tools: grantedIn(value("tools")),
  };
  return rows.map((r) => ({ ...r, consequence: consequences(r, around), details: detailsOf(r) }));
}

function row(
  id: AgreementRowId,
  label: string,
  control: AgreementControl,
  value: unknown,
  paths: readonly string[],
  owner: boolean,
): Undescribed {
  return { id, label, control, value, paths, owner };
}

/** The label of every setting the rows do not have words for. */
const AS_WRITTEN_LABEL = "A setting kept as written";

const dotted = (path: SpecPath): string => path.join(".");

/**
 * The tools row, from every list the shape has. One list can be set here. Several (one per
 * step, node or role) are changed in the spec, and so is a list in a shape the table does not
 * know: the row's value is then each list where it is, so a tool that moves from one step to
 * another is another value.
 */
function toolsRow(doc: Doc): Undescribed {
  const places = placesIn(doc);
  if (places === undefined) {
    const found = toolListsIn(doc);
    const value = Object.fromEntries(found.map((path) => [dotted(path), valueAt(doc, path)]));
    return row("tools", "Tools", { kind: "fixed" }, value, found.map(dotted), true);
  }
  const lists = places.tools
    .map((path) => [dotted(path), valueAt(doc, path)] as const)
    .filter((entry): entry is readonly [string, unknown[]] => Array.isArray(entry[1]));
  const [only] = lists;
  const value =
    only === undefined
      ? null
      : places.oneList
        ? [...only[1]]
        : Object.fromEntries(lists.map(([path, list]) => [path, [...list]]));
  const control: AgreementControl = { kind: places.oneList ? "list" : "fixed" };
  return row("tools", "Tools", control, value, places.tools.map(dotted), true);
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
  const authority = valueAt(doc, ["permissions", "authority"]);
  const auth = isObject(authority) ? authority : {};
  const classes = isObject(auth["classes"]) ? (auth["classes"] as Doc) : {};
  const publish = isObject(classes["publish"]) ? (classes["publish"] as Doc) : undefined;
  const draft = isObject(classes["draft"]) ? (classes["draft"] as Doc) : {};
  const rows: Undescribed[] = [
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
      "Where the checks run",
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
      typeof valueAt(doc, ["budget", "usd"]) === "number" ? valueAt(doc, ["budget", "usd"]) : null,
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
    toolsRow(doc),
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
        AS_WRITTEN_LABEL,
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
        AS_WRITTEN_LABEL,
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
          AS_WRITTEN_LABEL,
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
          AS_WRITTEN_LABEL,
          { kind: "fixed" },
          sorted(rest),
          Object.keys(rest)
            .sort()
            .map((k) => `permissions.authority.classes.draft.${k}`),
          true,
        ),
      );
    }
  }
  return described(rows);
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
    // A tool list in several places is changed in the spec, never from here.
    if (r.id === "ship" || (r.id === "tools" && r.control.kind === "fixed")) continue;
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

/** `rows` with the values a person set put in, each with its words worked out again. */
export function withValues(
  rows: readonly AgreementRow[],
  values: Readonly<Partial<Record<string, unknown>>>,
): AgreementRow[] {
  return described(
    rows.map((r) => (Object.hasOwn(values, r.id) ? { ...r, value: values[r.id] ?? null } : r)),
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

/** A binding's settings that ask for these checks, and always for the acceptance check. */
export function gateBy(checks: readonly (readonly string[])[]): {
  readonly checks?: readonly (readonly string[])[];
  readonly pull_requests: { readonly require: readonly string[] };
} {
  return checks.length > 0
    ? { checks, pull_requests: { require: ["checks", "acceptance"] } }
    : { pull_requests: { require: ["acceptance"] } };
}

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
          ...gateBy(checks),
        },
      },
    },
  ];
}

/** Whether one of two dotted paths is the other, or holds it. */
const overlaps = (a: string, b: string): boolean =>
  a === b || a.startsWith(`${b}.`) || b.startsWith(`${a}.`);

/**
 * Every setting two specs differ in that only an owner may change, as dotted paths. Throws
 * for a text that cannot be read, so it is never taken for one unchanged.
 *
 * First consumers: {@link safeOwnerEdits}, and the check of a build before it is activated.
 */
export function ownersChanges(before: string | Doc, after: string | Doc): string[] {
  const [was, now] = [docOf(before), docOf(after)];
  const found = [
    ...securityChangesBetween(was, now),
    ...escalationFor(was, now)
      .filter((e) => e.needs === "h.spec.edit.security")
      .flatMap((e) => e.paths),
  ];
  return [...new Set(found)];
}

/** The frozen text of an approval's rows: what its digest is taken over. */
export const approvalSnapshotText = (snapshot: {
  readonly v: 1;
  readonly crs: string;
  readonly specRev: string;
  readonly rows: readonly { readonly id: string; readonly value: unknown }[];
}): string => `${JSON.stringify(snapshot, null, 2)}\n`;

/** Whether a dotted path is `at`, or lies in it. */
const holds = (at: string, path: string): boolean => path === at || path.startsWith(`${at}.`);

/**
 * Which of these settings the owner's approvals do not cover. Each value that changed belongs
 * to one row, the most specific that holds it, and that row has to be approved: a row above it
 * says nothing of it, and a setting no row holds is covered by none. An approval counts as
 * long as this spec gives each of its rows the very value that was approved: its digest is
 * over those values, so one changed since is not the one the owner saw.
 *
 * First consumer: the check of a build before it is activated.
 */
export function changesOutside(
  changes: readonly string[],
  spec: string | Doc,
  approvals: readonly {
    readonly crs: string;
    readonly specRev: string;
    readonly rows: readonly string[];
    readonly rowsDigest: string;
  }[],
): string[] {
  const rows = projectAgreement(docOf(spec));
  const approved = new Set(
    approvals
      .filter(({ crs, specRev, rows: ids, rowsDigest }) => {
        const now = ids.map((id) => ({ id, value: rows.find((r) => r.id === id)?.value ?? null }));
        const text = approvalSnapshotText({ v: 1, crs, specRev, rows: now });
        return `sha256:${createHash("sha256").update(text).digest("hex")}` === rowsDigest;
      })
      .flatMap((approval) => approval.rows),
  );
  const places = rows
    .flatMap((r) => r.paths.map((path) => ({ id: r.id, path })))
    .sort((a, b) => b.path.length - a.path.length);
  // A place that holds another changed one is named with it, and is no value of its own.
  const values = changes.filter((path) => !changes.some((c) => c !== path && holds(path, c)));
  return values.filter((path) => {
    const own = places.find((place) => holds(place.path, path));
    return own === undefined || !approved.has(own.id);
  });
}

/**
 * The most a first activation may spend, in dollars, before its owner is asked: enough to try
 * a harness out. A period's own limit counts the same.
 */
export const PLAIN_BUDGET_USD = 25;

/** The agreement that lets a harness do nothing on its own. */
const isSafest = (authority: unknown): boolean =>
  JSON.stringify(authority) === JSON.stringify({ preset: "observe" });

/**
 * What of one setting an owner decides is as safe as leaving it out, or `undefined` for none
 * of it. These are the only exceptions: which one model answers, tools that only read or stay
 * in the harness, a sub-agent that is held to its parent's rules or fewer, and permissions
 * that let nothing through that would have asked.
 */
function plainPart(path: SpecPath, value: unknown): unknown {
  const key = path.at(-1);
  switch (key) {
    case "model":
      return typeof value === "string" ? value : undefined;
    case "tools": {
      if (!Array.isArray(value) || strings(value).length !== value.length) return undefined;
      const { tools, unknown } = reachOfList(strings(value));
      const isPlain =
        (unknown.length === 0 || roleOfList(path) === "sub-agent") &&
        !tools.some((tool) => tool.reachesOut) &&
        !value.some((name) => String(name).startsWith("mcp__"));
      return isPlain ? value : undefined;
    }
    case "inherit_bypass":
      return value === false ? value : undefined;
    case "permissions": {
      if (value === "inherit" || value === "scoped") return value;
      if (!isObject(value)) return undefined;
      const { mode, authority } = value;
      const kept = {
        ...(mode === "default" || mode === "plan" ? { mode } : {}),
        ...(isSafest(authority) ? { authority } : {}),
      };
      return Object.keys(kept).length > 0 || Object.keys(value).length === 0 ? kept : undefined;
    }
    default:
      return undefined;
  }
}

/**
 * The spec with every setting an owner decides left out but for its {@link plainPart}: what
 * {@link ownersChanges} would call a change is found by the same table.
 */
function safestStart(node: unknown, path: readonly string[]): unknown {
  if (Array.isArray(node)) return node.map((item, i) => safestStart(item, [...path, String(i)]));
  if (!isObject(node)) return node;
  return Object.fromEntries(
    Object.entries(node).flatMap(([key, value]) => {
      const surface = surfaceFor([...path, key]);
      // A whole step, node or role is judged by what is in it.
      if (surface === undefined || surface.exact === true) {
        return [[key, safestStart(value, [...path, key])]];
      }
      const plain = plainPart([...path, key], value);
      return plain === undefined ? [] : [[key, plain]];
    }),
  );
}

/** A budget no larger than what a first activation may spend, which stops when it is spent. */
function plainBudget(budget: unknown): unknown {
  if (!isObject(budget)) return budget;
  const { on_exceed: _, ...rest } = budget;
  const capped = (limit: Doc): Doc =>
    typeof limit["usd"] === "number"
      ? { ...limit, usd: Math.min(limit["usd"], PLAIN_BUDGET_USD) }
      : limit;
  const { period } = rest;
  return { ...capped(rest), ...(isObject(period) ? { period: capped(period) } : {}) };
}

/**
 * Every setting of a spec that only an owner decides, against the safest start: none of them
 * set, and the observe preset. What a harness's first activation asks its owner for. It is
 * found as a later change is ({@link ownersChanges}), so a setting that needs the owner then
 * needs them now.
 *
 * First consumer: the check of a build before it is activated.
 */
export function ownersSettings(spec: string | Doc): string[] {
  const doc = docOf(spec);
  if (!isBoundedTree(doc)) throw new Error(UNBOUNDED_SPEC);
  const start = safestStart(doc, []) as Doc;
  const budget = plainBudget(doc["budget"]);
  return ownersChanges({ ...start, ...(budget !== undefined ? { budget } : {}) }, doc);
}

/**
 * The edits that put what a creator chose back to what they may set alone, and the rows that
 * wait for an owner. `baseline` is the spec the same session makes with nothing of an owner's
 * chosen: see `planGeneration`.
 *
 * A row waits when its value is not its safe one and it is an owner's row, or it changes a
 * setting the spec editor asks an owner for. So a higher or removed spending limit waits and
 * a lower one does not, by the editor's own rule.
 */
export function safeOwnerEdits(
  chosen: string | Doc,
  baseline: string | Doc,
): {
  readonly edits: SpecEdit[];
  readonly pending: readonly AgreementRowId[];
} {
  const [before, after] = [docOf(baseline), docOf(chosen)];
  const rows = projectAgreement(after);
  const seed = projectAgreement(before);
  const changed = ownersChanges(before, after);
  const pending: AgreementRowId[] = [];
  // A setting only the baseline has is put back: taking a rule away is a change too.
  const removed = seed
    .filter((s) => s.id.startsWith("as-written:") && !rows.some((r) => r.id === s.id))
    .map((s) => ({ ...s, value: null }));
  const safe: Record<string, unknown> = {};
  const all = [...rows, ...removed];
  for (const r of all) {
    const value = safeValueOf(r, seed);
    if (JSON.stringify(sorted(value)) === JSON.stringify(sorted(r.value))) continue;
    if (!r.owner && !r.paths.some((p) => changed.some((c) => overlaps(p, c)))) continue;
    pending.push(r.id);
    safe[r.id] = value;
  }
  return { edits: agreementToEdits(withValues(all, safe)), pending };
}

/**
 * The safest value a row takes: Observe, no destinations, no local checks, no intent, and
 * for the rest what the baseline has.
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

/** A spec without its agreement, when that is the safest one or there is none left. */
function besideSafeAgreement(doc: Doc): Doc {
  const permissions = doc["permissions"];
  if (!isObject(permissions)) return doc;
  const { authority, ...others } = permissions;
  if (authority !== undefined && !isSafest(authority)) return doc;
  const { permissions: _, ...rest } = doc;
  return Object.keys(others).length > 0 ? { ...rest, permissions: others } : rest;
}

/**
 * What a spec about to be written for a creator still changes that only an owner may, as
 * dotted paths. Empty when every such setting is held: the agreement at its safest, and
 * everything beside it as the baseline has it.
 */
export function ownersChangesLeft(
  written: string | Doc,
  baseline: string | Doc,
): readonly string[] {
  return ownersChanges(docOf(baseline), besideSafeAgreement(docOf(written)));
}
