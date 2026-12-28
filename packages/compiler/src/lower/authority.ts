import type {
  IrActionClass,
  IrDecisionLevel,
  IrDecisionPolicy,
  IrNode,
  IrPermissions,
} from "@crewhaus/ir";
import {
  type AuthorityBlock,
  type CarriedTools,
  HARNESS_LOADED_DIRS,
  HARNESS_SETUP_ROOT_PATHS,
  WHOLE_DIRECTORY,
  WORK_ITEM_CHECKOUTS,
  expandAuthority,
  mcpServerFiles,
  mcpServerPaths,
  setupFilePath,
} from "@crewhaus/permission-engine/authority";
import { escapeGlobLiteral } from "@crewhaus/tool-permission-matcher";
import { specFileName } from "../spec-file-line";
import { type Landings, type Linked, landingIn } from "./landing";
import { parseDurationToMs } from "./schedule";

/** `permissions.decisions` as the spec holds it. */
type DecisionsLevelBlock = {
  readonly deadline?: string;
  readonly if_unanswered?: IrDecisionLevel["ifUnanswered"];
  readonly escalate?: { readonly after: string; readonly to: "maintainer" | "owner" };
};
type DecisionsBlock = DecisionsLevelBlock & {
  readonly per_class?: Partial<Record<IrActionClass, DecisionsLevelBlock>>;
  readonly questions?: {
    readonly deadline?: string;
    readonly if_unanswered?: "continue-with-suggestion" | "stop";
  };
};

const CLASSES: readonly IrActionClass[] = ["research", "draft", "publish", "ship", "govern"];

function levelOf(block: DecisionsLevelBlock): IrDecisionLevel {
  return {
    ...(block.deadline !== undefined ? { deadlineMs: parseDurationToMs(block.deadline) } : {}),
    ...(block.if_unanswered !== undefined ? { ifUnanswered: block.if_unanswered } : {}),
    ...(block.escalate !== undefined
      ? {
          escalate: {
            afterMs: parseDurationToMs(block.escalate.after),
            toClass: block.escalate.to,
          },
        }
      : {}),
  };
}

/** `permissions.decisions`, lowered: deadlines in milliseconds, per class in class order. */
export function lowerDecisions(block: DecisionsBlock | undefined): Partial<IrDecisionPolicy> {
  if (block === undefined) return {};
  const perClass: Partial<Record<IrActionClass, IrDecisionLevel>> = {};
  for (const cls of CLASSES) {
    const own = block.per_class?.[cls];
    if (own !== undefined) perClass[cls] = levelOf(own);
  }
  const q = block.questions;
  return {
    ...levelOf(block),
    ...(Object.keys(perClass).length > 0 ? { perClass } : {}),
    ...(q !== undefined
      ? {
          questions: {
            ...(q.deadline !== undefined ? { deadlineMs: parseDurationToMs(q.deadline) } : {}),
            ...(q.if_unanswered !== undefined ? { ifUnanswered: q.if_unanswered } : {}),
          },
        }
      : {}),
  };
}

/** Every builtin key a lowered IR carries, at every site, in first-seen order. */
function carriedKeys(sites: ReadonlyArray<{ readonly tools: readonly string[] }>): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const site of sites) {
    for (const key of site.tools) {
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(key);
    }
  }
  return out;
}

/** The directory a path names a file in, as written: `.` for a bare name. */
function directoryOf(file: string): string {
  const separates = (at: number): boolean => file[at] === "/" || file[at] === "\\";
  let at = file.length - 1;
  while (at >= 0 && separates(at)) at -= 1;
  while (at >= 0 && !separates(at)) at -= 1;
  return at < 0 ? "." : at === 0 ? "/" : file.slice(0, at);
}

/** The stdio MCP servers' command lines, as words. */
function stdioServers(
  mcp: Readonly<Record<string, unknown>> | undefined,
): Array<{ readonly command: string; readonly args: readonly string[] }> {
  return Object.values(mcp ?? {}).flatMap((server) => {
    const s = server as { readonly transport?: string; command?: unknown; args?: unknown };
    if (s.transport !== "stdio" || typeof s.command !== "string") return [];
    const args = Array.isArray(s.args)
      ? s.args.filter((a): a is string => typeof a === "string")
      : [];
    return [{ command: s.command, args }];
  });
}

/**
 * The files the spec names for itself, as it writes them: the IR's `learning.exam` dataset
 * and graders. A path outside the workspace satisfies every ask, and a path written above
 * the spec's directory is carried where it lands when that is inside ({@link landingsOf}).
 * The spec's own file is one more, by its name on the disk ({@link specFileName}).
 */
function namedFiles(ir: IrNode): string[] {
  const out: unknown[] = [];
  const exam = (ir as { readonly learning?: { readonly exam?: Record<string, unknown> } }).learning
    ?.exam;
  if (exam !== undefined && exam !== null && typeof exam === "object") {
    out.push(exam["dataset"], exam["graders"]);
  }
  return out.filter((path): path is string => typeof path === "string");
}

/** A directory's entry in one of the setup lists, without its `/**`. */
const directoryNamed = (glob: string): string | undefined =>
  glob.endsWith("/**") ? glob.slice(0, -3) : undefined;

/** The setup at the spec's directory, which every agreement asks for: files and directories. */
const SETUP_FILES: ReadonlySet<string> = new Set(
  HARNESS_SETUP_ROOT_PATHS.filter((name) => directoryNamed(name) === undefined),
);
const SETUP_DIRECTORIES: ReadonlySet<string> = new Set(
  HARNESS_SETUP_ROOT_PATHS.flatMap((name) => directoryNamed(name) ?? []),
);

/**
 * The setup directory that is not carried whole where it lands: the work items' checkouts
 * live under it ({@link WORK_ITEM_CHECKOUTS}), and they are not the setup, since an agent
 * edits an item's files in its checkout. What the runtime loads from it
 * ({@link HARNESS_LOADED_DIRS}) is carried, and so is each other link kept directly in it.
 */
const [STATE_DIRECTORY = "", CHECKOUTS = ""] = WORK_ITEM_CHECKOUTS.split("/");

/** The item's checkout that holds `place`, when it is in one. */
function checkoutOf(place: string): string | undefined {
  const parts = place.split("/");
  if (parts[0] !== STATE_DIRECTORY || parts[1] !== CHECKOUTS) return undefined;
  return parts.slice(0, WORK_ITEM_CHECKOUTS.split("/").length).join("/");
}

/**
 * Whether one of `directories` holds `place`, or is it, each a path as {@link Landings} gives
 * it: names with one `/` between them. {@link STATE_DIRECTORY} does not hold
 * what is in a work item's checkout, which a tool may change on its own.
 */
function heldBy(directories: ReadonlySet<string>, place: string): boolean {
  const inCheckout = checkoutOf(place) !== undefined;
  let end = place.length;
  while (end > 0) {
    const at = place.slice(0, end);
    if (directories.has(at) && !(inCheckout && at === STATE_DIRECTORY)) return true;
    end = place.lastIndexOf("/", end - 1);
  }
  return false;
}

/**
 * The most places the links kept inside the setup's directories are asked about one by one,
 * and the most files of them that are named for a command line.
 */
const NAMED_LANDINGS = 64;
const NAMED_FILES = 1_000;

/**
 * Where the harness's setup and the files the spec names lead inside the spec's directory,
 * as permission globs: each place a link is followed to or through, an absolute path as the
 * relative one it is, and, for an MCP server's file, the directory it lands in, since a
 * program loads what sits beside its script. Some programs collapse a `..` before they open a
 * path and some leave it to the OS, so an MCP path with one is read both ways. The links kept
 * inside `skills/`, an MCP server's directory and the other directories of the setup are
 * followed the same way. {@link WHOLE_DIRECTORY} is among them, beside the places found so
 * far, when there is more than a compile follows, or something it cannot read, and when a link
 * makes a directory of the setup, or an MCP server's, the spec's own directory or one that
 * holds it: what the harness loads from there is then whatever lies in the spec's directory. A
 * script that lies at the top of that directory, or lands there through a link, is carried as
 * that one file. `wholeLink` is the first such link found.
 */
function landingsOf(
  land: Landings,
  files: readonly string[],
  own: string | undefined,
  servers: ReturnType<typeof stdioServers>,
): { readonly globs: readonly string[]; readonly wholeLink?: string } {
  const places = { files: new Set<string>(), directories: new Set<string>() };
  // The directories an ask already covers whole, as written, and the real ones to look into.
  const written = new Set(SETUP_DIRECTORIES);
  const real = new Set<string>();
  let wholeLink: string | undefined;
  const directory = (dir: string, options: { readonly opened?: boolean } = {}): void => {
    const led = land.of(dir, options);
    for (const place of [...led.through, ...led.at]) places.directories.add(place);
    for (const place of led.crossed) places.files.add(place);
    wholeLink ??= led.coversAll;
    const inSetup = setupFilePath(dir);
    const relative = inSetup !== undefined && !inSetup.startsWith("/");
    if (relative) written.add(inSetup);
    if (relative || led.at.length > 0) for (const place of led.real) real.add(place);
  };
  const file = (
    path: string,
    options: {
      readonly opened?: boolean;
      readonly siblings?: boolean;
      readonly name?: boolean;
    } = {},
  ): void => {
    const led = land.of(path, options);
    for (const place of [...led.through, ...led.crossed, ...led.at]) places.files.add(place);
    if (options.siblings !== true) return;
    for (const place of led.at) {
      const dir = directoryOf(place);
      if (dir === ".") continue;
      places.directories.add(dir);
      directory(dir);
    }
  };
  for (const path of files) file(path);
  if (own !== undefined) file(own, { name: true });
  for (const { command, args } of servers) {
    const paths = mcpServerPaths(command, args);
    for (const path of paths.files) {
      file(path, { opened: true, siblings: true });
      directory(directoryOf(path), { opened: true });
    }
    for (const mod of paths.modules) {
      file(`${mod}.py`, { siblings: true });
      directory(mod);
    }
  }
  for (const name of SETUP_FILES) file(name);
  for (const name of SETUP_DIRECTORIES) if (name !== STATE_DIRECTORY) directory(name);
  for (const name of HARNESS_LOADED_DIRS) directory(directoryNamed(name) ?? name);
  const state = land.linkedIn(STATE_DIRECTORY, CHECKOUTS);
  for (const place of state.files) places.files.add(place);
  for (const place of state.directories) places.directories.add(place);

  const below = land.linkedBelow(real);
  const kept = linkedPlaces(below, new Set([...written, ...places.directories]));
  wholeLink ??= state.coversAll ?? below.coversAll;
  const whole = wholeLink !== undefined || kept.whole || land.incomplete();
  const out = new Set<string>(whole ? [WHOLE_DIRECTORY] : []);
  for (const place of [...places.files, ...kept.files]) {
    if (!SETUP_FILES.has(place) && !heldBy(SETUP_DIRECTORIES, place)) {
      out.add(escapeGlobLiteral(place));
    }
  }
  for (const place of [...places.directories, ...kept.directories]) {
    if (!heldBy(SETUP_DIRECTORIES, place)) out.add(`${escapeGlobLiteral(place)}/**`);
  }
  return { globs: [...out], ...(wholeLink !== undefined ? { wholeLink } : {}) };
}

/**
 * The places the links kept inside the setup's directories lead to, without those a directory
 * of `carried` or of their own already holds. Past {@link NAMED_LANDINGS} the directory at the
 * top of each stands for it too, a file still named since a command line is read for a file's
 * name; `whole` when those directories, or the files, are too many as well. The top of a place
 * in a work item's checkout is that checkout.
 */
function linkedPlaces(
  linked: Pick<Linked, "files" | "directories">,
  carried: ReadonlySet<string>,
): Pick<Linked, "files" | "directories"> & { readonly whole: boolean } {
  const uncovered = (place: string): boolean => !heldBy(carried, place);
  const directories = new Set([...linked.directories].filter(uncovered));
  for (const place of [...directories]) {
    if (heldBy(directories, directoryOf(place))) directories.delete(place);
  }
  const files = new Set(
    [...linked.files].filter((place) => uncovered(place) && !heldBy(directories, place)),
  );
  if (files.size + directories.size <= NAMED_LANDINGS) return { files, directories, whole: false };
  const tops = new Set<string>();
  for (const place of [...directories, ...files]) {
    const top = checkoutOf(place) ?? place.split("/")[0] ?? place;
    if (top !== place || directories.has(place)) tops.add(top);
  }
  const alone = [...files].filter((place) => directoryOf(place) === ".").length;
  const whole = tops.size + alone > NAMED_LANDINGS || files.size > NAMED_FILES;
  return {
    files: new Set([...files].sort().slice(0, NAMED_FILES)),
    // Asking about every write covers them.
    directories: whole ? new Set() : tops,
    whole,
  };
}

/**
 * What {@link carriedToolsOf} answered for an IR that has its agreement, so that whoever shows
 * the agreement's rules shows the ones they were written from, and no link is read twice.
 */
const answered = new WeakMap<
  IrNode,
  { readonly specFile: string | undefined; readonly carried: CarriedTools }
>();

/**
 * What the lowered IR carries that an agreement writes rules for: the tools of `sites` (the
 * IR's tool sites, `toolSitesOf`), its MCP servers with the files they start from, its
 * repositories, and the files the spec names for itself. The one place this is worked out:
 * the compiled rules, the decision policy and the preview all read it from here. With an
 * absolute `specFile`, each file is also carried where its links lead inside the spec's
 * directory; with a bare name or none, no file is read.
 */
export function carriedToolsOf(
  ir: IrNode,
  sites: ReadonlyArray<{ readonly tools: readonly string[] }>,
  specFile?: string,
): CarriedTools {
  const known = answered.get(ir);
  if (known !== undefined && known.specFile === specFile) return known.carried;
  const repositories =
    "repositories" in ir
      ? ((
          ir as { readonly repositories?: ReadonlyArray<{ repo: string; server: { api: string } }> }
        ).repositories ?? [])
      : [];
  const mcp = (ir as { readonly mcp_servers?: Readonly<Record<string, unknown>> }).mcp_servers;
  const servers = stdioServers(mcp);
  const named = namedFiles(ir);
  const own = specFileName(specFile);
  const land = landingIn(specFile);
  const setupFiles = new Set(
    named.flatMap((path) => {
      const file = setupFilePath(path);
      return file === undefined ? [] : [escapeGlobLiteral(file)];
    }),
  );
  if (own !== undefined) setupFiles.add(escapeGlobLiteral(own));
  const landed = land !== undefined ? landingsOf(land, named, own, servers) : undefined;
  for (const glob of landed?.globs ?? []) setupFiles.add(glob);
  return {
    tools: carriedKeys(sites),
    mcpServers: Object.keys(mcp ?? {}),
    mcpServerFiles: [
      ...new Set(servers.flatMap(({ command, args }) => mcpServerFiles(command, args))),
    ].sort(),
    ...(setupFiles.size > 0 ? { setupFiles: [...setupFiles].sort() } : {}),
    ...(landed?.wholeLink !== undefined ? { wholeDirectoryLink: landed.wholeLink } : {}),
    githubRepositories: repositories
      .filter((r) => r.server.api === "https://api.github.com")
      .map((r) => r.repo),
    otherHostRepositories: repositories.some((r) => r.server.api !== "https://api.github.com"),
  };
}

type SpecPermissions = {
  readonly authority?: AuthorityBlock;
  readonly decisions?: DecisionsBlock;
};

/**
 * The IR with the agreement applied (#514, #517): `permissions.authority`'s generated rules
 * after the spec's own, and `permissions.decisionPolicy`. The same IR, untouched, when the
 * spec declares neither key, so a spec without them lowers to the same bytes. `sites` are
 * the IR's tool sites (`toolSitesOf`); `specFile` is the path the spec was read from, when
 * it was read from a file.
 */
export function withAuthority(
  ir: IrNode,
  spec: object,
  sites: ReadonlyArray<{ readonly tools: readonly string[] }>,
  specFile?: string,
): IrNode {
  const p = (spec as { readonly permissions?: SpecPermissions }).permissions;
  if (p?.authority === undefined && p?.decisions === undefined) return ir;
  if (!("permissions" in ir)) return ir;
  const permissions = (ir as { readonly permissions: IrPermissions }).permissions;
  const carried = p.authority === undefined ? undefined : carriedToolsOf(ir, sites, specFile);
  const expanded =
    p.authority === undefined || carried === undefined
      ? undefined
      : expandAuthority(p.authority, carried);
  const decisionPolicy: IrDecisionPolicy = {
    ...(expanded?.policy.preset !== undefined ? { preset: expanded.policy.preset } : {}),
    classOf: expanded?.policy.classOf ?? {},
    raises: expanded?.policy.raises ?? {},
    classPolicy: expanded?.policy.classPolicy ?? {},
    allow: expanded?.policy.allow ?? [],
    ask: expanded?.policy.ask ?? [],
    ...(expanded?.policy.limits !== undefined ? { limits: expanded.policy.limits } : {}),
    ...lowerDecisions(p.decisions),
    ...(expanded?.policy.localChecks === true ? { localChecks: true as const } : {}),
    ...(expanded?.policy.setupFiles !== undefined
      ? { setupFiles: expanded.policy.setupFiles }
      : {}),
  };
  const agreed = {
    ...ir,
    permissions: {
      ...permissions,
      rules: [
        ...permissions.rules,
        ...(expanded?.rules ?? []).map((r) => ({ type: r.type, pattern: r.pattern })),
      ],
      decisionPolicy,
    },
  } as IrNode;
  if (carried !== undefined) answered.set(agreed, { specFile, carried });
  return agreed;
}
