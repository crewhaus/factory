/**
 * What the merge tests (`merges*.test.ts`) share: a steward harness that published one pull
 * request, the rules and commands on it, and the readers of what they left.
 */
import { expect } from "bun:test";
import { rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type DelegationTermsRequest, mintId } from "@crewhaus/control-contract";
import {
  _setIoTapForTest,
  appendDelegationLog,
  casAppend,
  deploymentsLedger,
  foldStates,
  openActionDecision,
  readActionDecisions,
  readDelegationLog,
  readDelegations,
  writeHarnessIdentity,
} from "@crewhaus/control-records";
import type { ApproverRead } from "@crewhaus/control-records";
import { BUILTIN_PROTECTED_PATHS } from "@crewhaus/ir";
import type { MergeMethod } from "@crewhaus/tool-codehost/pulls";
import { runToEnd } from "@crewhaus/tool-safety/run-to-end";
import { writeBindings } from "../../../tool-work/src/workspace/bindings";
import type { CheckRunner } from "../../../tool-work/src/workspace/checks";
// The tool-work package's own test set-up: a harness and a fake host with a real git half.
import {
  type Bench,
  HARNESS,
  REPO,
  SPEC_HASH,
  TEXT,
  TOKEN_VARIABLE,
  bench,
  hostRunner,
} from "../../../tool-work/src/workspace/test-helpers";
import { AREA_RUNTIMES } from "../areas";
import type { DecisionActor } from "../decisions";
import type { DelegationHarness } from "../delegations";
import type { AreaRuntime } from "../executor";
import { commandsLedgerOf } from "../ledgers";
import { type MergeDeps, createMergeAction, mergeRevisionOf, raiseMergeDecisions } from "../merges";
import { IDENTITY, plantReceipt, removeTempDirs, rig } from "../test-helpers";

export const SLOW = 90_000; // real git children, a loopback host and every gate

export const HRN = "hrn_0123456789abcdef";
const POLICY = `sha256:${"1".repeat(64)}`;
export const OWNER_LOCAL: DecisionActor = { kind: "local", identity: IDENTITY };

const benches: Bench[] = [];

/** Every bench stopped and the temp folders gone: each test file calls it after each test. */
export async function cleanUp(): Promise<void> {
  _setIoTapForTest(undefined);
  for (const b of benches.splice(0)) await b.stop();
  removeTempDirs();
}

export const BUILTIN = BUILTIN_PROTECTED_PATHS;

/** The list the ceiling holds unless a test says otherwise. */
export const PRODUCT: readonly string[] = ["src/**/*.ts"];

/** What a pull request writes over its base; `null` removes a file. */
export type Change = Readonly<Record<string, string | null>>;
export const PRODUCT_CHANGE: Change = { "src/dates.ts": "export const parse = 2;\n" };

/** The shipped areas with the runtime area's merge action built over the test's ports. */
export function withMerge(deps: MergeDeps): AreaRuntime[] {
  const m = createMergeAction(deps);
  return AREA_RUNTIMES.map((area) =>
    area.area !== "runtime"
      ? area
      : {
          ...area,
          executors: { ...area.executors, ...m.executors },
          reconcilers: { ...area.reconcilers, ...m.reconcilers },
          delegatedActions: [m.action],
        },
  );
}

export type Steward = Awaited<ReturnType<typeof steward>>;

/**
 * A steward harness that published one pull request: its bindings open them ready for
 * review, its active deployment lets a rule merge into `app`, and the head's checks pass.
 */
export async function steward(
  over: {
    readonly heldOut?: readonly (readonly string[])[];
    readonly checks?: readonly (readonly string[])[];
    readonly ceiling?: Record<string, unknown> | null;
    readonly change?: Change;
    /** The files the ceiling lets a merge change; {@link PRODUCT} by default. */
    readonly mayChange?: readonly string[];
    /** The ceiling's own protected paths, after the built-in ones. */
    readonly protectedPaths?: readonly string[];
    /** Files on the base before the pull request is opened. */
    readonly seed?: Readonly<Record<string, string>>;
    /** The head's check runs; one success by default. */
    readonly headChecks?: readonly { status: string; conclusion?: string }[];
    readonly checkRunner?: CheckRunner | null;
    readonly draft?: boolean;
    /** Who may decide, as Home reads it; the harness's own projection by default. */
    readonly approvers?: (harnessDir: string) => ApproverRead;
    /** The repositories the ceiling allows merging into; `app` by default. */
    readonly repositories?: readonly string[];
    /** How the ceiling merges; a squash by default. */
    readonly method?: MergeMethod;
    /** The title the harness gives its pull request, which its commit starts with too. */
    readonly title?: string;
    /** Home's own configured address. */
    readonly homeUrl?: string;
  } = {},
) {
  const b = await bench(undefined, over.seed);
  benches.push(b);
  b.bindings = {
    ...b.bindings,
    repositories: [
      b.binding({
        checks: (over.checks ?? [["true"]]).map((argv) => [...argv]),
        pullRequests: { draft: over.draft === true } as never,
      }),
    ],
  };
  writeBindings(b.dir, { ...b.bindings, specHash: SPEC_HASH });
  writeFileSync(join(b.dir, ".env"), `${TOKEN_VARIABLE}=${b.token}\n`, { mode: 0o600 });
  writeHarnessIdentity(b.dir, { id: HRN, slug: "codebase-steward" });
  const runs: { argv: readonly string[]; worktree: string }[] = [];
  const deps: MergeDeps = {
    now: () => Date.now(),
    engine: {
      env: b.env,
      checkRunner:
        over.checkRunner === undefined
          ? hostRunner(runs as never)
          : over.checkRunner === null
            ? null
            : over.checkRunner,
    },
  };
  const r = rig({
    harness: b.dir,
    areas: withMerge(deps),
    ...(over.approvers !== undefined ? { approvers: over.approvers } : {}),
    ...(over.homeUrl !== undefined ? { homeUrl: over.homeUrl } : {}),
  });
  r.clock.now = Date.now();
  const merge = {
    repositories: [...(over.repositories ?? ["app"])],
    method: over.method ?? "squash",
    maxFiles: 20,
    maxLines: 800,
    mayChange: [...(over.mayChange ?? PRODUCT)],
    protectedPaths: [...BUILTIN, ...(over.protectedPaths ?? [])],
    heldOutChecks: (over.heldOut ?? [["true"]]).map((argv) => [...argv]),
    watchMs: 86_400_000,
  };
  const ceiling = over.ceiling === undefined ? { maxDays: 30, merge } : over.ceiling;
  await activate(b.dir, ceiling);
  const engine = b.engine({ bindings: () => b.bindings });
  /** Publish one more item's change as a pull request whose head has these check runs. */
  const publishChange = async (change: Change) => {
    const wi = await b.item();
    const opened = await engine.open(wi, { actor: HARNESS });
    if (!opened.ok) throw new Error(opened.message);
    for (const [path, text] of Object.entries(change)) {
      const at = join(b.dir, opened.worktree, path);
      if (text === null || text.startsWith("-> ")) rmSync(at, { force: true });
      if (text === null) continue;
      // `-> target` is a symbolic link to `target`.
      if (text.startsWith("-> ")) symlinkSync(text.slice(3), at);
      else b.write(opened.worktree, path, text);
    }
    const text = over.title !== undefined ? { ...TEXT, title: over.title } : TEXT;
    const published = await b.publish(engine, wi, { text });
    if (!published.ok || published.state !== "done") {
      throw new Error(`publish: ${JSON.stringify(published)}`);
    }
    const pr = published.pr as number;
    const head = (b.fake.pullOf(REPO, pr)?.["head"] as { sha: string }).sha;
    for (const run of over.headChecks ?? [{ status: "completed", conclusion: "success" }]) {
      b.fake.addCheckRun(REPO, head, run);
    }
    return { wi, pr, head };
  };
  const { wi, pr, head } = await publishChange(over.change ?? PRODUCT_CHANGE);
  const harness: DelegationHarness = { dir: b.dir, id: HRN, name: "codebase-steward" };
  const raise = () => raiseMergeDecisions(b.dir, { ...deps, submit: r.service.commands.submit });
  return { b, r, deps, wi, pr, head, harness, runs, raise, publishChange, merge };
}

let deployed = 0;
export async function activate(
  dir: string,
  ceiling: Record<string, unknown> | null,
): Promise<void> {
  deployed += 1;
  const id = mintId("dep", { now: Date.now() + deployed });
  const row = {
    id,
    harness: HRN,
    artifact: {
      digest: "d".repeat(64),
      specHash: SPEC_HASH,
      shape: "cli",
      entry: "dist/agent.ts",
    },
    policyRevision: POLICY,
    ...(ceiling !== null ? { delegation: ceiling } : {}),
  };
  await casAppend(deploymentsLedger(dir), id, null, { ...row, state: "prepared" });
  await casAppend(deploymentsLedger(dir), id, "prepared", {
    ...row,
    state: "active",
    activatedAt: new Date().toISOString(),
  });
}

/** Turn a merge rule on as the local owner: the first try learns the page's digest. */
export async function enable(t: Steward, terms: DelegationTermsRequest = {}) {
  const request = {
    action: "merge" as const,
    terms,
    confirm: "codebase-steward",
    actor: OWNER_LOCAL,
  };
  const first = await t.r.service.delegations.enable(t.harness, {
    ...request,
    consequencesDigest: "0".repeat(64),
    cmd: mintId("cmd"),
  });
  if (first.ok || first.code !== "precondition-failed") return first;
  return t.r.service.delegations.enable(t.harness, {
    ...request,
    consequencesDigest: first.page?.consequencesDigest as string,
    cmd: mintId("cmd"),
  });
}

export const merges = (t: Steward) =>
  t.b.fake.requests().filter((r) => r.startsWith("PUT ") && r.endsWith("/merge"));
export const mergeRows = (dir: string) => {
  const read = readActionDecisions(dir);
  return read.state === "present" ? read.rows.filter((r) => r.kind === "merge") : [];
};
export const events = (dir: string) => {
  const read = readDelegationLog(dir);
  return read.state === "present" ? read.lines.map((l) => l.event) : [];
};
/** Every command receipt the harness holds. */
export const receiptsOf = (dir: string): readonly Readonly<Record<string, unknown>>[] => {
  const fold = foldStates(commandsLedgerOf(dir));
  return fold.ok ? [...fold.objects.values()].map((o) => o.record as never) : [];
};
export const apply = (t: Steward) =>
  t.r.service.delegations.apply(t.harness, { appliedBy: "sys:scheduler" });

/** The commit a revert's pull request is at: the first one after the harness's own. */
export const revertHead = (t: Steward) =>
  (t.b.fake.pullOf(REPO, t.pr + 1)?.["head"] as { sha: string }).sha;
/** The revert's own checks pass. */
export const greenRevert = (t: Steward) =>
  t.b.fake.addCheckRun(REPO, revertHead(t), { status: "completed", conclusion: "success" });
/** One pass, this long after the last. */
export const later = (t: Steward, ms = 60_000) => {
  t.r.clock.now += ms;
  return apply(t);
};
/** The pass that opens a rollback, then, once the revert's checks pass, the one that ends it. */
export async function rollBack(t: Steward) {
  expect(await apply(t)).toMatchObject({ rolledBack: 0, rollbackFailed: 0 });
  greenRevert(t);
  return later(t);
}

export const gateOf = (dir: string, gate: string) => {
  const read = readDelegationLog(dir);
  const lines = read.state === "present" ? read.lines : [];
  const checked = [...lines].reverse().find((l) => l.event === "checked" && l.gates !== undefined);
  return checked?.gates?.find((g) => g.gate === gate);
};

/** A pending merge decision for this item at a revision the test names. */
export async function plantDecision(t: Steward, revision: string) {
  const opened = await openActionDecision(t.b.dir, {
    kind: "merge",
    subject: { ref: `${HRN}/work/${t.wi}`, revision },
    requiredClass: "maintainer",
    proposedBy: "sys:outcomes",
    now: Date.now(),
  });
  if (!opened.ok) throw new Error(opened.reason);
  return opened.row;
}

/**
 * The steward's pull request merged on the host under a rule, with its watch open and a
 * merge receipt that names `observed`.
 */
export async function watchedWithReceiptNaming(t: Steward, observed: string): Promise<void> {
  const rule = ruleOf(await enable(t));
  await t.raise();
  const row = mergeRows(t.b.dir).find((r) => r.subject.ref.endsWith(t.wi));
  if (row === undefined) throw new Error("no decision");
  const resolved = await t.r.service.decisions.resolveDelegated({
    harnessDir: t.b.dir,
    ref: row.id,
    delegation: { rule, revision: 1 },
    appliedBy: "sys:scheduler",
  });
  expect(resolved.outcome).toBe("decided");
  // A receipt that names another commit.
  const cmd = mintId("cmd");
  plantReceipt(commandsLedgerOf(t.b.dir), {
    id: cmd,
    kind: "work.merge",
    target: `${HRN}/decision/${row.id}`,
    actor: "sys:executor",
    via: "system",
    state: "succeeded",
    startedAt: new Date(Date.now() - 60_000).toISOString(),
    authority: { kind: "delegation", rule, revision: 1 },
    retry: { retryable: true, safety: "reconcile-first" },
    effects: [{ kind: "work.merge", ref: `${HRN}/work/${t.wi}`, status: "done", observed }],
  } as never);
  const plan = { kind: "revert", binding: "app", pr: t.pr, base: "main", method: "squash" };
  for (const event of ["planned", "decided"] as const) {
    await appendDelegationLog(t.b.dir, {
      v: 1,
      at: new Date().toISOString(),
      event,
      rule,
      revision: 1,
      decision: row.id,
      subject: row.subject,
      ...(event === "planned" ? { plan } : { cmd }),
      appliedBy: "sys:scheduler",
    });
  }
  const merged = await fetch(`${t.b.fake.url}/repos/${REPO}/pulls/${t.pr}/merge`, {
    method: "PUT",
    headers: { authorization: `Bearer ${t.b.token}`, "content-type": "application/json" },
    body: JSON.stringify({ sha: t.head, merge_method: "squash" }),
  });
  expect(merged.status).toBe(200);
  await apply(t);
  const lines = readDelegationLog(t.b.dir);
  const evs = lines.state === "present" ? lines.lines.map((l) => [l.event, l.cmd]) : [];
  expect(evs.filter(([e]) => e === "watch-started")).toEqual([["watch-started", cmd]]);
}

export function ruleOf(answer: Awaited<ReturnType<typeof enable>>): string {
  if (!answer.ok) throw new Error(`${answer.code}: ${answer.reason}`);
  return answer.rule?.id as string;
}

/** Write the bindings again as a boot of the build with this revision does, or of an unknown one. */
export const boot = (t: Steward, specHash: string | undefined = SPEC_HASH) =>
  writeBindings(t.b.dir, {
    ...t.b.bindings,
    ...(specHash !== UNSTAMPED ? { specHash } : {}),
  });
export const UNSTAMPED = "no stamp";

/** Decide the item's one merge decision as the owner; answers its id. */
export async function grant(t: Steward): Promise<string> {
  const id = mergeRows(t.b.dir).at(-1)?.id as string;
  const granted = await t.r.service.decisions.resolve({
    harnessDir: t.b.dir,
    ref: id,
    choice: "grant",
    actor: OWNER_LOCAL,
  } as never);
  expect(granted).toMatchObject({ outcome: "decided" });
  return id;
}

/** A person's command on a decision or a work item, as a terminal submits it. */
export const command = (
  t: Steward,
  kind: "work.merge" | "work.revert",
  target: string,
  actor?: string,
) =>
  t.r.service.commands.submit({
    kind,
    ...(actor !== undefined ? { actor } : {}),
    target: `${HRN}/${target}`,
    ledger: { harness: t.b.dir },
    via: "cli",
    idempotency: mintId("cmd"),
  });

/** The revision a merge of this head into the base's tip is decided at. */
export const revisionAt = (t: Steward, head = t.head) =>
  mergeRevisionOf("main", t.b.fake.branchSha(REPO, "main") as string, head);

/** Grant the item's pending merge decision as the local owner, then submit a person's merge. */
export async function personMerge(t: Steward) {
  const row = mergeRows(t.b.dir).find((r) => r.state === "pending");
  if (row === undefined) throw new Error("no pending decision");
  const granted = await t.r.service.decisions.resolve({
    harnessDir: t.b.dir,
    ref: row.id,
    choice: "grant",
    actor: OWNER_LOCAL,
  } as never);
  expect(granted).toMatchObject({ outcome: "decided" });
  return t.r.service.commands.submit({
    kind: "work.merge",
    target: `${HRN}/decision/${row.id}`,
    ledger: { harness: t.b.dir },
    via: "cli",
    idempotency: mintId("cmd"),
  });
}

export function gitIn(cwd: string, args: string[]): string {
  const done = runToEnd({
    cmd: ["git", ...args],
    cwd,
    timeoutMs: Number.POSITIVE_INFINITY,
    maxOutputBytes: 16 * 1024 * 1024,
  });
  if (done.exitCode !== 0 || done.truncated) {
    throw new Error(`git ${args.join(" ")}: ${done.spawnError ?? done.stderr}`);
  }
  return done.stdout.trim();
}

/** Resume a rule as the local owner: the first try learns the digest of the page as it is now. */
export async function resume(t: Steward, ruleId: string) {
  const rows = readDelegations(t.b.dir);
  const rule = rows.state === "present" ? rows.rows.find((r) => r.id === ruleId) : undefined;
  const req = {
    rule: ruleId,
    expect: rule?.revision as number,
    confirm: "codebase-steward",
    actor: OWNER_LOCAL,
  };
  const first = await t.r.service.delegations.resume(t.harness, {
    ...req,
    consequencesDigest: "0".repeat(64),
    cmd: mintId("cmd"),
  } as never);
  return t.r.service.delegations.resume(t.harness, {
    ...req,
    consequencesDigest: (first as { page?: { consequencesDigest?: string } }).page
      ?.consequencesDigest as string,
    cmd: mintId("cmd"),
  } as never);
}

/** The gates of the last pass that evaluated this item's decision. */
export const gatesFor = (dir: string, wi: string) => {
  const read = readDelegationLog(dir);
  const lines = read.state === "present" ? read.lines : [];
  const mine = lines.filter((l) => l.subject?.ref === `${HRN}/work/${wi}`);
  const gates = mine.filter((l) => l.gates !== undefined).at(-1)?.gates ?? [];
  return (gate: string) => gates.find((g) => g.gate === gate);
};

/** Checks as lines of words. */
export const argvs = (...lines: readonly string[]) => lines.map((line) => line.split(" "));
