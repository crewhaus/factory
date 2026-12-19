/**
 * Generation: a session's answers and agreement become a spec, checked, then written into a
 * new folder and registered, each step recorded as a resource so an interrupted generation
 * resumes into one folder, one spec and one registry entry.
 *
 * The order, every time, under the session's lease: the plan; refuse a hidden value's
 * placeholder, wherever a person's words go; the dry run (a compile that writes nothing); the
 * folder; the spec, its eval files and the background files; the registry entry; the owner's
 * approval. A file that is already there is never replaced and never taken for the session's
 * own: only a file this session recorded, still holding the bytes it recorded, is. Such a
 * file follows the answers: one that changed is put in place of the one before, and one they
 * no longer make is removed. Every file is looked at before the first is written, so a file
 * a person edited stops the generate with nothing changed.
 *
 * Nothing is written or removed through a link: the folder is the one it was recorded as.
 *
 * Nothing here grants a role, merges, deploys or delegates. A creator who is not an owner
 * gets the owner's rows at their safest value, and the values they chose go to the owner as
 * one approval.
 */
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  unlinkSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { compile } from "@crewhaus/compiler";
import type { HangarHarnessEntry, UpsertFields } from "@crewhaus/harness-registry";
import { parseSpec } from "@crewhaus/spec";
import { commitSpec, createSpecFile, specRev } from "@crewhaus/spec-patch/commit";
import { ensureDirContained, writeFileSafe } from "@crewhaus/tool-safety/fs";
import { stringify as toYaml } from "yaml";
import { type ApprovalRef, approvalEdits, approvalRefOf, approvalText } from "./approval";
import { isBelow, isUnder } from "./contained";
import { type GenerationPlan, planOrProblem, unanswered } from "./plan";
import { readDrafts } from "./session/drafts";
import {
  type SETUP_WRITERS,
  fileDigest,
  isRealFolder,
  isThere,
  linkBetween,
  removeEmptyParents,
  startedFolder,
} from "./session/harness-folder";
import {
  type ResourceRow,
  SessionError,
  type SessionHead,
  digestOf,
  moveSession,
  ownsBytes,
  readApprovalSnapshot,
  readResources,
  readSession,
  recordResource,
  transition,
  underLease,
  updateHead,
  writeApprovalSnapshot,
} from "./session/store";

const SPEC_FILE = "crewhaus.yaml";

/** One refusal row, anchored to the setting it is about. */
export type GenerateIssue = {
  readonly path: readonly string[];
  readonly message: string;
  readonly code: string | null;
};

/** The dry run: everything `crewhaus compile` checks. Answers the problems, or none. */
export function dryRun(yaml: string): readonly GenerateIssue[] {
  try {
    compile(yaml, { readme: false });
    return [];
  } catch (err) {
    return [{ path: [], message: (err as Error).message.slice(0, 500), code: "invalid" }];
  }
}

/** Files the owner's approval of the rows a creator chose. Asking twice for one binding answers one id. */
export type FileApproval = (
  input: ApprovalRef & { readonly harnessDir: string },
) => Promise<string>;

export type GenerateOptions = {
  /**
   * Where the harness goes: a folder that does not exist yet, or an empty one. A session that
   * already started one keeps it, and may leave this out.
   */
  readonly dir?: string;
  /** Whether the caller may see folders on this computer, so a refusal may name one. */
  readonly seesFolders?: boolean;
  /** Who a replaced spec is recorded as written by. */
  readonly writer?: (typeof SETUP_WRITERS)[number];
  /** Whether the caller is a Home owner: an owner's rows are written as chosen. */
  readonly owner: boolean;
  /** The registry the new harness is entered in. */
  readonly registry: {
    readonly get: (dirOrId: string) => HangarHarnessEntry | undefined;
    readonly upsert: (fields: UpsertFields) => HangarHarnessEntry;
  };
  /**
   * Refuses text holding a hidden value's placeholder: Home's own check. Run over the
   * person's words and over every spec made from them, before anything is written.
   */
  readonly check: (yaml: string) => readonly GenerateIssue[];
  /** Asks the owner. Without it, a creator whose choices need an owner is refused. */
  readonly fileApproval?: FileApproval;
  /** Takes back what this session asked the owner for, when its settings need nobody now. */
  readonly withdrawApproval?: (asked: {
    readonly crs: string;
    readonly harnessDir: string;
  }) => Promise<void>;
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
      readonly code: "edit_rejected" | "invalid" | "exists";
      /** Set when it is the folder that cannot be used, so a form can say so beside it. */
      readonly field?: "dir";
      readonly issues: readonly GenerateIssue[];
    };

/** A path through its real parents: the nearest folder that exists, then the rest as given. */
function realTarget(path: string): string {
  const abs = resolve(path);
  const rest: string[] = [];
  let at = abs;
  while (!existsSync(at)) {
    const up = dirname(at);
    if (up === at) return abs;
    rest.unshift(basename(at));
    at = up;
  }
  return rest.reduce((dir, name) => join(dir, name), realpathSync(at));
}

/** A full path, as a person gives one. */
function requirePath(given: string): void {
  if (!isAbsolute(given) || given.includes("\u0000")) {
    throw new SessionError("invalid", "Give the harness folder's full path.", "dir");
  }
}

/** `dir`, a real path, refused where no harness goes: a root, the home folder, Home's records. */
function requireOwnFolder(root: string, dir: string): string {
  if (dirname(dir) === dir || dir === realTarget(homedir())) {
    throw new SessionError("invalid", "Pick a folder of its own for the harness.", "dir");
  }
  const home = realTarget(dirname(root));
  if (isUnder(home, dir) || isUnder(dir, home)) {
    throw new SessionError(
      "invalid",
      "That folder holds Home's own records. Pick another one.",
      "dir",
    );
  }
  return dir;
}

/** Why a new harness does not go in a folder: what is there, or where it is. */
export type FolderProblem = {
  readonly code: "file" | "spec" | "not_empty" | "not_allowed";
  readonly message: string;
};

/** What at `dir` keeps a new harness out: a folder is used only while it is empty. */
function occupied(dir: string): FolderProblem | undefined {
  let at = dir;
  while (!isThere(at) && dirname(at) !== at) at = dirname(at);
  if (!lstatSync(at).isDirectory()) {
    return { code: "file", message: "There is a file where the harness goes." };
  }
  if (at !== dir) return undefined;
  let held: readonly string[];
  try {
    held = readdirSync(dir);
  } catch {
    return { code: "not_allowed", message: "That folder cannot be read. Pick another one." };
  }
  if (held.length === 0) return undefined;
  return isThere(join(dir, SPEC_FILE))
    ? {
        code: "spec",
        message: "That folder already has a harness in it. Pick another folder.",
      }
    : {
        code: "not_empty",
        message: "That folder already has files in it. Pick an empty one.",
      };
}

/**
 * Why a new setup could not make its harness in `dir`, by the checks {@link generateHarness}
 * makes; `undefined` when it could. Reads only.
 *
 * First consumer: `POST /api/builders/spec`, whose plan answers what its confirmed call would.
 */
export function newFolderProblem(root: string, dir: string): FolderProblem | undefined {
  try {
    requirePath(dir);
    return occupied(requireOwnFolder(root, realTarget(dir)));
  } catch (err) {
    if (!(err instanceof SessionError)) throw err;
    return { code: "not_allowed", message: err.message };
  }
}

/**
 * Where the harness goes, checked: an absolute path that is not a filesystem root, the home
 * folder, or anywhere among Home's own records. A session that started one folder keeps it.
 */
function targetDir(root: string, crs: string, opts: GenerateOptions): string {
  const given = opts.dir;
  const before = startedFolder(root, crs);
  if (given === undefined) {
    if (before === undefined)
      throw new SessionError("invalid", "Say where the harness goes.", "dir");
    return before;
  }
  requirePath(given);
  if (resolve(given) === before) return before;
  const dir = realTarget(given);
  if (before !== undefined && dir !== before) {
    const where = opts.seesFolders === true ? before : "another folder";
    throw new SessionError(
      "conflict",
      `This setup already started in ${where}. Leave the folder out to go on there.`,
      "dir",
    );
  }
  return requireOwnFolder(root, dir);
}

const conflict = (message: string, field?: "dir"): GenerateAnswer => ({
  ok: false,
  code: "exists",
  ...(field !== undefined ? { field } : {}),
  issues: [{ path: [], message, code: "exists" }],
});

const REPLACED = "The folder this setup started in was replaced.";

/**
 * The spec on disk when an owner already granted exactly what is asked for now: the same
 * settings for the same spec. It is kept, since writing the plan's would undo the grant.
 */
function grantedSpec(root: string, crs: string, path: string, asked: string): string | undefined {
  const sent = readApprovalSnapshot(root, crs);
  const row = readResources(root, crs).find((r) => r.kind === "spec-file" && r.path === path);
  if (sent.state !== "present" || sent.text !== asked || row?.state === "removed") return undefined;
  if (!ownsBytes(row, fileDigest(path))) return undefined;
  const text = readFileSync(path, "utf8");
  return approvalEdits(root, approvalRefOf(asked) as ApprovalRef, text).state === "applied"
    ? text
    : undefined;
}

/**
 * Write one of the session's files inside its folder: create-only, or in place of the bytes
 * `before` names. Whether it was written.
 */
async function writeOwnFile(
  dir: string,
  file: { readonly kind: string; readonly path: string; readonly text: string },
  before: string | undefined,
  opts: GenerateOptions,
): Promise<boolean> {
  const path = join(dir, file.path);
  if (!isRealFolder(dir) || linkBetween(dir, path)) return false;
  if (file.kind === "spec-file") {
    if (before === undefined) return (opts.createSpecFile ?? createSpecFile)(path, file.text).ok;
    const held = readFileSync(path, "utf8");
    if (digestOf(held) !== before) return false;
    const done = await commitSpec(
      { specPath: path },
      { kind: "text", text: file.text },
      {
        expectedRev: specRev(held),
        writer: opts.writer ?? "home.creation",
        actor: { kind: "person" },
      },
    );
    return done.ok;
  }
  const folder = ensureDirContained(dir, dirname(file.path), { symlinks: "refuse" });
  if (!folder.ok || fileDigest(path) !== before) return false;
  return writeFileSafe(dir, file.path, file.text, { overwrite: before !== undefined, mode: 0o644 })
    .ok;
}

/** Every word a person gave the session, as one document for the placeholder check. */
function inputsDocument(root: string, crs: string): string {
  return toYaml(readDrafts(root, crs));
}

/**
 * Generate the session's harness. A resource the session already made is reused: a resume
 * after a crash makes one folder, one spec file and one registry entry. Nothing is written
 * until the plan has passed every check.
 */
export async function generateHarness(
  root: string,
  crs: string,
  opts: GenerateOptions,
): Promise<GenerateAnswer> {
  const command = {
    kind: "creation.generate",
    cmd: opts.cmd,
    did: (answer: GenerateAnswer) => answer.ok,
  } as const;
  return underLease(root, crs, { what: "generating the harness", command }, () =>
    generate(root, crs, opts),
  );
}

async function generate(root: string, crs: string, opts: GenerateOptions): Promise<GenerateAnswer> {
  const open = unanswered(root, readSession(root, crs).head, readDrafts(root, crs).answers);
  if (open.length > 0) {
    const asked = open.map((q) => q.text).join(" ");
    throw new SessionError("invalid", `Some questions still need an answer: ${asked}`);
  }
  const words = opts.check(inputsDocument(root, crs));
  if (words.length > 0) return { ok: false, code: "edit_rejected", issues: words };
  const planned = planOrProblem(root, crs, { owner: opts.owner });
  if ("problem" in planned) {
    const { question, message } = planned.problem;
    const path = question === null ? [] : [question];
    return { ok: false, code: "invalid", issues: [{ path, message, code: "invalid" }] };
  }
  const { plan } = planned;
  const dir = targetDir(root, crs, opts);
  for (const text of new Set([plan.yaml, plan.chosenYaml])) {
    const held = opts.check(text);
    if (held.length > 0) return { ok: false, code: "edit_rejected", issues: held };
  }
  const problems = [
    ...dryRun(plan.yaml),
    ...(plan.pending.length > 0 ? dryRun(plan.chosenYaml) : []),
  ];
  if (problems.length > 0) return { ok: false, code: "invalid", issues: problems };
  if (plan.pending.length > 0 && opts.fileApproval === undefined) {
    throw new SessionError(
      "unavailable",
      "An owner has to approve what you chose, and there is no way to ask one here.",
    );
  }

  const move = opts.cmd !== undefined ? { cmd: opts.cmd } : {};
  transition(root, crs, "generate", "working", move);
  const stop = (message: string, field?: "dir"): GenerateAnswer => {
    const needs = { ...move, remedy: "resolve-conflict" as const };
    transition(root, crs, "generate", "needs-user-action", needs);
    return conflict(message, field);
  };
  const ledgered = (kind: string, path: string) =>
    readResources(root, crs).find(
      (r) => r.kind === kind && r.path === path && r.state !== "removed",
    );
  const seam = (kind: string) => opts.afterResource?.(kind);

  // The folder. One that was there before is the person's: it is used only while it is empty.
  const started = startedFolder(root, crs) !== undefined;
  if (started && realTarget(dir) !== dir) return stop(REPLACED);
  const full = started ? undefined : occupied(dir);
  if (full !== undefined) return stop(full.message, "dir");
  if (!isThere(dir)) {
    recordResource(root, crs, { kind: "harness-dir", path: dir, state: "created" });
    seam("harness-dir:created");
    mkdirSync(dir, { recursive: true });
    recordResource(root, crs, { kind: "harness-dir", path: dir, state: "finished" });
    seam("harness-dir:finished");
  } else if (!lstatSync(dir).isDirectory()) {
    return stop(REPLACED);
  }

  const asks = plan.pending.length > 0 && opts.fileApproval !== undefined;
  const asked = asks ? approvalText(crs, plan.yaml, plan.pending, plan.chosen) : undefined;
  const specFile = join(dir, SPEC_FILE);
  const granted = asked !== undefined ? grantedSpec(root, crs, specFile, asked) : undefined;
  const files = [
    { kind: "spec-file" as const, path: SPEC_FILE, text: granted ?? plan.yaml },
    ...plan.files,
  ];
  // Look at every file first: one a person changed stops this before anything is written.
  const paths = new Set(files.map((file) => join(dir, file.path)));
  const stale = readResources(root, crs).filter(
    (r): r is ResourceRow & { readonly path: string } =>
      r.state !== "removed" &&
      (r.kind === "eval-file" || r.kind === "knowledge-file") &&
      r.path !== undefined &&
      isBelow(dir, r.path) &&
      !paths.has(r.path),
  );
  for (const file of [...files, ...stale.map((r) => ({ ...r, path: relative(dir, r.path) }))]) {
    const path = join(dir, file.path);
    if (linkBetween(dir, path)) return stop(`A folder on the way to ${file.path} is a link.`);
    if (!isThere(path)) continue;
    const row = ledgered(file.kind, path);
    // A row with nothing behind it: the session stopped before it wrote this one.
    const never = row?.state === "created" && row.replaces === undefined;
    const ours = ownsBytes(row, fileDigest(path));
    if (!ours && (row === undefined || never)) {
      return stop(`${file.path} is already there and is not the one this setup wrote.`);
    }
    if (!ours) {
      return stop(
        `${file.path} was changed after this setup wrote it. Keep your change and remove the rest with crewhaus create cleanup ${crs}, then start again.`,
      );
    }
  }
  for (const { kind, path } of stale) {
    if (isThere(path)) unlinkSync(path);
    removeEmptyParents(dir, path);
    recordResource(root, crs, { kind, path, state: "removed" });
  }
  for (const file of files) {
    const path = join(dir, file.path);
    const sha256 = digestOf(file.text);
    const row = ledgered(file.kind, path);
    const there = fileDigest(path);
    if (there === sha256 && row?.state === "finished" && row.sha256 === sha256) continue;
    if (there !== sha256) {
      const replaces = there !== undefined ? { replaces: there } : {};
      recordResource(root, crs, { kind: file.kind, path, sha256, ...replaces, state: "created" });
      seam(`${file.kind}:created`);
      if (!(await writeOwnFile(dir, file, there, opts))) {
        return stop(`${file.path} could not be written there.`);
      }
    }
    recordResource(root, crs, { kind: file.kind, path, sha256, state: "finished" });
    seam(`${file.kind}:finished`);
  }

  // The registry entry. A folder that was registered before this session keeps its entry.
  const entered = ledgered("registry-entry", dir);
  let entry = opts.registry.get(dir);
  const { name: specName } = parseSpec(plan.yaml) as unknown as { name: string };
  const follows = entry?.specName === specName && entry.target === plan.shape;
  if (entry === undefined || entered?.state === "created" || (entered && !follows)) {
    if (entry === undefined || (entered !== undefined && !follows)) {
      recordResource(root, crs, { kind: "registry-entry", path: dir, state: "created" });
      seam("registry-entry:created");
      entry = opts.registry.upsert({
        dir,
        specName,
        target: plan.shape,
        origin: "manual",
        originDetail: "creation",
      });
    }
    recordResource(root, crs, { kind: "registry-entry", path: dir, state: "finished" });
    seam("registry-entry:finished");
  }

  let decision: string | undefined;
  if (asked !== undefined && opts.fileApproval !== undefined) {
    writeApprovalSnapshot(root, crs, asked);
    decision = await opts.fileApproval({
      ...(approvalRefOf(asked) as ApprovalRef),
      harnessDir: dir,
    });
    seam("approval:filed");
  } else {
    await opts.withdrawApproval?.({ crs, harnessDir: dir });
  }
  const harness = { id: entry.id, dir };
  updateHead(root, crs, { harness, ...(decision !== undefined ? { approval: decision } : {}) });
  // A step a person passed over is skipped, so nothing in a finished session reads as waiting.
  for (const step of ["context", "discover", "reflect", "agreement"] as const) {
    const state = readSession(root, crs).head.steps[step];
    if (state === "pending" || state === "failed" || state === "needs-user-action") {
      transition(root, crs, step, "skipped", move);
    }
  }
  transition(root, crs, "generate", "succeeded", move);
  const next = moveSession(root, crs, "generated", move);
  return {
    ok: true,
    head: next,
    harness,
    specFile,
    plan,
    ...(decision !== undefined ? { decision } : {}),
  };
}

/** A folder name for a new harness: its name in lower case, with dashes, under `parent`. */
export function harnessFolderFor(parent: string, name: string): string {
  const safe = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
  return join(parent, safe || "my-harness");
}
