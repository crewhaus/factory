/**
 * What a compile records: a `prepared` deployment for the bundle it just wrote, so the
 * harness knows what it built and a person can activate it. Taken after everything compile
 * writes into the output directory (the bundle, its manifest, the eval bridge) and before
 * the `--check` smoke, which records too.
 *
 * Only a local bundle written to one of the harness's own bundle directories (`dist`,
 * `build` or the harness root, relative to the spec's directory) is recorded. A compile to
 * any other directory, `--emit-ir`, `--emit-loop` and `--emit-as cf-worker` record
 * nothing. Compile never writes `harness.json`; activation fills the harness in.
 */
import { realpathSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { lower } from "@crewhaus/compiler";
import { mintId } from "@crewhaus/control-contract";
import { casAppend, deploymentsLedger, readHarnessIdentity } from "@crewhaus/control-records";
import { openHangarRegistry } from "@crewhaus/harness-registry";
import {
  BUNDLE_DIR_CANDIDATES,
  bootInputsOf,
  buildLinkMessage,
  collectBuildFiles,
  entryFileFor,
  linkEntriesOf,
  retainBuild,
} from "@crewhaus/harness-supervisor";
import { bundleDigest, intentDigest, policyRevision, specRevision } from "@crewhaus/ir/policy";
import { parseSpec } from "@crewhaus/spec";

function physical(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/**
 * The harness a compile's output directory belongs to, when it is one of that harness's
 * bundle directories: `dist`, `build` or `.` relative to the spec's directory.
 */
export function harnessBundleOf(
  specPath: string,
  outDir: string,
): { readonly harnessDir: string; readonly bundleRel: string } | undefined {
  const harnessDir = physical(dirname(resolve(specPath)));
  // The output directory's own name is taken as written (a link there is still the
  // harness's bundle directory, and is refused by the writer); its parent is resolved.
  const absOut = resolve(outDir);
  const out =
    absOut === resolve(dirname(resolve(specPath)))
      ? harnessDir
      : join(physical(dirname(absOut)), basename(absOut));
  const rel = relative(harnessDir, out).split("\\").join("/");
  const bundleRel = rel === "" ? "." : rel;
  return (BUNDLE_DIR_CANDIDATES as readonly string[]).includes(bundleRel)
    ? { harnessDir, bundleRel }
    : undefined;
}

export type CompileRecordInput = {
  readonly specPath: string;
  readonly outDir: string;
  readonly yamlText: string;
  /** Paths compile wrote, relative to the output directory. */
  readonly written: readonly string[];
  /**
   * The bundle directory this build is for, when `outDir` is a folder it was staged in: the
   * build is kept and recorded as if it lay there, and nothing is recorded unless it is kept.
   */
  readonly stagedFor?: string;
  /** Asked once the build is kept: whether it starts. The answer goes on the record. */
  readonly startCheck?: () => Promise<"passed" | "failed">;
  /** The receipt of the command that prepares it. */
  readonly preparedCmd?: string;
  readonly compiledWith?: string;
  /** The registry row's id for a directory, when it is registered. */
  readonly registryIdOf?: (dir: string) => string | undefined;
  readonly now?: () => number;
};

function defaultRegistryIdOf(dir: string): string | undefined {
  try {
    return openHangarRegistry()
      .list()
      .find((entry) => entry.dir === dir)?.id;
  } catch {
    return undefined;
  }
}

/**
 * The build's delegation ceiling as the deployment record keeps it: `{delegation}` when
 * the spec declares `permissions.delegation`, nothing when it does not.
 */
function delegationCeilingOf(ir: unknown): {
  readonly delegation?: Readonly<Record<string, unknown>>;
} {
  const permissions = (ir as { permissions?: { delegation?: unknown } } | undefined)?.permissions;
  const ceiling = permissions?.delegation;
  if (typeof ceiling !== "object" || ceiling === null) return {};
  return { delegation: { ...(ceiling as Record<string, unknown>) } };
}

/**
 * The build's decision policy as the deployment record keeps it: `{decisionPolicy}` when
 * the spec declares `permissions.authority` or `permissions.decisions`, nothing when it
 * declares neither. Home, the CLI and the attention producers read the ACTIVE agreement
 * from here, without lowering a saved spec.
 */
function decisionPolicyOf(ir: unknown): {
  readonly decisionPolicy?: Readonly<Record<string, unknown>>;
} {
  const permissions = (ir as { permissions?: { decisionPolicy?: unknown } } | undefined)
    ?.permissions;
  const policy = permissions?.decisionPolicy;
  if (typeof policy !== "object" || policy === null) return {};
  return { decisionPolicy: { ...(policy as Record<string, unknown>) } };
}

export type CompileRecordAnswer =
  | {
      readonly recorded: true;
      readonly id: string;
      readonly digest: string;
      /** Why no copy of the build is kept, when none is. */
      readonly notKept?: string;
      readonly startCheck?: "passed" | "failed";
    }
  | { readonly recorded: false; readonly reason: string };

/**
 * Keep the build compile just wrote, then append its `prepared` row, which says whether a
 * copy is kept. A failure to record is reported, never thrown: the bundle on disk is still
 * the compile's answer. A build whose files hold a link is not recorded, and the reason names
 * the link.
 *
 * First consumers: `crewhaus compile` (`runCompile`) and `compile --stage`.
 */
export async function recordCompiledBundle(
  input: CompileRecordInput,
): Promise<CompileRecordAnswer> {
  const { stagedFor } = input;
  const owner = harnessBundleOf(input.specPath, stagedFor ?? input.outDir);
  if (owner === undefined) {
    return { recorded: false, reason: "not one of the harness's bundle directories" };
  }
  const { harnessDir, bundleRel } = owner;
  let ir: ReturnType<typeof lower>;
  let spec: ReturnType<typeof parseSpec>;
  try {
    spec = parseSpec(input.yamlText);
    // Lowered as the bundle beside it was: the spec's own file name is part of the agreement.
    ir = lower(spec, { specFile: input.specPath });
  } catch (err) {
    return { recorded: false, reason: err instanceof Error ? err.message : String(err) };
  }
  const entryName = entryFileFor(ir.target);
  const entry = bundleRel === "." ? entryName : `${bundleRel}/${entryName}`;
  const within = (file: string): string => (bundleRel === "." ? file : `${bundleRel}/${file}`);
  const files = [...new Set(input.written.map((f) => within(f.split("\\").join("/"))))].sort();
  const bootInputs = bootInputsOf(harnessDir, ir);
  const artifactFiles = { entry, files, bootInputs };
  const collected = collectBuildFiles(
    harnessDir,
    artifactFiles,
    stagedFor !== undefined ? { bundleAt: input.outDir } : {},
  );
  if (!Array.isArray(collected)) return { recorded: false, reason: collected.unreadable };
  // A build runs from regular files only, so a build every start would refuse is not recorded.
  const [link] = linkEntriesOf(collected);
  if (link !== undefined) return { recorded: false, reason: buildLinkMessage(link) };
  const taken = { digest: bundleDigest(collected) };

  const registryId = (input.registryIdOf ?? defaultRegistryIdOf)(harnessDir);
  const identity = readHarnessIdentity(harnessDir);
  const harness = registryId ?? (identity.state === "present" ? identity.identity.id : undefined);
  const intent = intentDigest((spec as unknown as { intent?: unknown }).intent);
  const now = input.now ?? (() => Date.now());
  const artifact = {
    digest: taken.digest,
    specHash: specRevision(input.yamlText),
    ...(input.compiledWith !== undefined ? { compiledWith: input.compiledWith } : {}),
    shape: ir.target,
    ...artifactFiles,
  };
  const kept = await retainBuild(harnessDir, artifact, {
    specText: input.yamlText,
    now,
    ...(stagedFor !== undefined ? { from: input.outDir } : {}),
  });
  if (!kept.kept && stagedFor !== undefined) return { recorded: false, reason: kept.reason };
  const startCheck = await input.startCheck?.();
  const id = mintId("dep", { now: now() });
  const answer = await casAppend(deploymentsLedger(harnessDir), id, null, {
    id,
    state: "prepared",
    ...(harness !== undefined ? { harness } : {}),
    artifact,
    kept: kept.kept && kept.digest === taken.digest,
    ...(startCheck !== undefined ? { startCheck } : {}),
    ...(input.preparedCmd !== undefined ? { preparedCmd: input.preparedCmd } : {}),
    policyRevision: policyRevision(ir),
    // The agreement's delegation ceiling, read later from the active record only.
    ...delegationCeilingOf(ir),
    // The agreement's decision policy, read later from the active record the same way.
    ...decisionPolicyOf(ir),
    ...(intent !== undefined ? { intentDigest: intent } : {}),
    preparedAt: new Date(now()).toISOString(),
  });
  if (!answer.ok) return { recorded: false, reason: answer.reason };
  if (!answer.applied) return { recorded: false, reason: "the deployment could not be recorded" };
  return {
    recorded: true,
    id,
    digest: taken.digest,
    ...(kept.kept ? {} : { notKept: kept.reason }),
    ...(startCheck !== undefined ? { startCheck } : {}),
  };
}
