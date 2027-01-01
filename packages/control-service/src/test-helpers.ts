/** Fixtures for this package's tests. Not compiled, not published. */
import {
  type Dirent,
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { hostname, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import {
  type AccessChange,
  type AccessHandle,
  ensureAccessSetUp,
  localActorOf,
  openAccess,
} from "@crewhaus/access-control";
import { type CommandReceipt, mintId } from "@crewhaus/control-contract";
import {
  type ApproverRead,
  type LeaseProbe,
  type Ledger,
  type RehearsalRow,
  append,
  casAppend,
  deploymentsLedger,
  readApproverProjection,
  rehearsalsLedger,
} from "@crewhaus/control-records";
import {
  type HarnessSupervisor,
  type StartResult,
  type StopResult,
  retainBuild,
} from "@crewhaus/harness-supervisor";
import { specRevision } from "@crewhaus/ir/policy";
import {
  type PendingApproval,
  createPendingApprovalStore,
  generateApprovalId,
  hashApprovalInput,
} from "@crewhaus/session-store";
import { REGISTRY_VERSION } from "@crewhaus/tool-registry-manifest";
import type { AreaRuntime, AuditSinkFor } from "./executor";
import { homeAuthorizeActor } from "./queued-authority";
import type { RevocationHarness } from "./revocation";
import { type ControlDeps, type ControlService, wireControl } from "./wire";

const roots: string[] = [];

export function tempDir(name = "control-service-"): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), name)));
  roots.push(dir);
  return dir;
}

export function removeTempDirs(): void {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
}

/** A spec every check passes: its key is in {@link readyBuild}'s environment file. */
export const READY_SPEC =
  "name: demo\ntarget: channel\nagent:\n  model: claude-sonnet-4-6\n  instructions: Answer.\nbudget:\n  usd: 5\n";

export type ReadyBuild = {
  readonly dep: string;
  readonly digest: string;
  readonly specText: string;
};

/**
 * Compile-like: a build in `dist/` kept with its spec, prepared, and rehearsed, in a harness
 * whose model key is set. Nothing stands between it and an activation. `over` is written over
 * the prepared row; `rehearsal` is the state its rehearsal ended in, or `null` for none.
 */
export async function readyBuild(
  dir: string,
  opts: {
    readonly dep?: string;
    readonly line?: string;
    readonly specText?: string;
    readonly shape?: string;
    readonly rehearsal?: RehearsalRow["state"] | null;
    readonly over?: Readonly<Record<string, unknown>>;
  } = {},
): Promise<ReadyBuild> {
  mkdirSync(join(dir, "dist"), { recursive: true });
  writeFileSync(join(dir, "crewhaus.yaml"), opts.specText ?? READY_SPEC);
  writeFileSync(join(dir, ".env"), "ANTHROPIC_API_KEY=loopback-only\n");
  writeFileSync(join(dir, "dist", "daemon.ts"), `// ${opts.line ?? "bundle"}\n`);
  return keptReady(dir, "dist/daemon.ts", opts);
}

/** The same for the build that is in the harness now, whatever its saved spec says. */
export async function keptReady(
  dir: string,
  entry: string,
  opts: Omit<NonNullable<Parameters<typeof readyBuild>[1]>, "line"> = {},
): Promise<ReadyBuild> {
  const { specText = READY_SPEC, shape = "channel", rehearsal = "completed" } = opts;
  const build = {
    entry,
    bootInputs: [],
    shape,
    specHash: specRevision(specText),
    compiledWith: REGISTRY_VERSION,
  };
  const kept = await retainBuild(dir, build, { specText });
  if (!kept.kept) throw new Error(kept.reason);
  const dep = opts.dep ?? mintId("dep");
  const { digest } = kept;
  const row = { id: dep, state: "prepared", artifact: { digest, ...build }, kept: true };
  const added = await casAppend(deploymentsLedger(dir), dep, null, { ...row, ...opts.over });
  if (!added.ok || !added.applied) throw new Error("the build was not recorded");
  if (rehearsal !== null) plantRehearsal(dir, { deployment: dep, digest, state: rehearsal });
  return { dep, digest, specText };
}

/** A rehearsal of a build, as it ended. */
export function plantRehearsal(
  dir: string,
  of: {
    readonly deployment: string;
    readonly digest: string;
    readonly state: RehearsalRow["state"];
    readonly over?: Partial<RehearsalRow>;
  },
): string {
  const id = mintId("rh");
  const row = (state: RehearsalRow["state"]): RehearsalRow => ({
    id,
    state,
    deployment: of.deployment,
    artifactDigest: of.digest,
    input: { kind: "case", ref: "rehearsal_01", inputDigest: of.digest },
    effects: { captured: 0, local: 0 },
    asks: 0,
    code: "none",
    cost: { usdMicros: 1000, unpriced: false },
    holder: { pid: 1, host: HOST, startedAt: "2026-11-01T00:00:00.000Z", head: "cli" },
    startedAt: "2026-11-01T00:00:00.000Z",
    ...of.over,
  });
  const states = of.state === "running" ? ["running" as const] : ["running" as const, of.state];
  for (const state of states) {
    const written = append(rehearsalsLedger(dir), row(state) as never);
    if (!written.ok) throw new Error(written.reason);
  }
  return id;
}

/** Remove a link to a folder and nothing it leads to. Windows removes one with rmdir. */
export function removeFolderLink(link: string): void {
  if (process.platform === "win32") rmdirSync(link);
  else unlinkSync(link);
}

export const HOST = hostname();
export const NOW = Date.parse("2026-11-11T12:00:00.000Z");
/** A boot long before NOW, so nothing in a test predates it unless the test says so. */
export const BOOTED = NOW - 86_400_000;
export const IDENTITY = { username: "sam", hostname: "laptop" } as const;

/** A probe over a table of pids: absent is gone, `undefined` alive is unanswered. */
export function fakeProbe(
  table: Record<number, { readonly alive: boolean | undefined; readonly start?: number }> = {},
): LeaseProbe & { set(pid: number, row: { alive: boolean | undefined; start?: number }): void } {
  const rows = new Map(Object.entries(table).map(([pid, row]) => [Number(pid), row]));
  return {
    isAlive: (pid) => (rows.has(pid) ? rows.get(pid)?.alive : false),
    startTimeMs: (pid) => rows.get(pid)?.start,
    set: (pid, row) => rows.set(pid, row),
  };
}

export type FakeSupervisor = HarnessSupervisor & {
  readonly calls: string[];
  startAnswer: StartResult;
  stopAnswer: StopResult;
  /** Held before a verb answers, when set. */
  hold?: Promise<void>;
};

export function fakeSupervisor(): FakeSupervisor {
  const calls: string[] = [];
  const sup = {
    calls,
    startAnswer: { ok: true, runId: "run_0000000000000001", pid: 77 } as StartResult,
    stopAnswer: { stopped: true, forced: false } as StopResult,
    hold: undefined as Promise<void> | undefined,
    async adoptIfRunfile() {
      calls.push("adopt");
      return "none" as const;
    },
    async start() {
      calls.push("start");
      await sup.hold;
      return sup.startAnswer;
    },
    async restart() {
      calls.push("restart");
      await sup.hold;
      return sup.startAnswer;
    },
    async stop() {
      calls.push("stop");
      await sup.hold;
      return sup.stopAnswer;
    },
    async drain(request: () => Promise<void>) {
      calls.push("drain");
      await request().catch(() => undefined);
      return sup.stopAnswer;
    },
    close() {
      calls.push("close");
    },
  };
  return sup as unknown as FakeSupervisor;
}

export type Rig = {
  readonly hangarRoot: string;
  readonly harness: string;
  readonly service: ControlService;
  readonly supervisor: FakeSupervisor;
  readonly probe: ReturnType<typeof fakeProbe>;
  readonly warnings: string[];
  readonly clock: { now: number };
};

/** An approver projection in the harness's folder that says Home is at `homeUrl`. */
export function plantHomeUrl(harnessDir: string, harness: string, homeUrl: string): void {
  const at = new Date().toISOString();
  const projection = {
    v: 1,
    epoch: 1,
    generatedAt: at,
    harness,
    owner: mintId("prn"),
    governedSince: at,
    members: [],
    links: [],
    homeUrl,
  };
  const control = join(harnessDir, ".crewhaus", "run", "control");
  mkdirSync(control, { recursive: true });
  writeFileSync(join(control, "approvers.json"), JSON.stringify(projection), { mode: 0o600 });
  // The projection is one that is read, and it does say so.
  const read = readApproverProjection(harnessDir);
  if (read.state !== "present" || read.projection.homeUrl !== homeUrl) {
    throw new Error(`the projection is not read: ${JSON.stringify(read)}`);
  }
}

/** A service over a temp Home and one temp harness, with a fake probe and supervisor. */
export function rig(
  options: {
    readonly mode?: "server" | "resident" | "direct";
    readonly pid?: number;
    readonly probe?: ReturnType<typeof fakeProbe>;
    readonly areas?: readonly AreaRuntime[];
    readonly hostBootedAt?: number;
    readonly hangarRoot?: string;
    readonly harness?: string;
    readonly harnessDirs?: () => readonly string[];
    readonly authorizeActor?: (
      actor: string,
      permission: string,
      target: string,
      credentialRef?: string,
      sessionRef?: string,
    ) => boolean | undefined;
    readonly permissionOf?: (kind: string) => string | undefined;
    readonly approvers?: (harnessDir: string) => ApproverRead;
    readonly audit?: AuditSinkFor;
    readonly registeredHarnesses?: ControlDeps["registeredHarnesses"];
    readonly agreements?: ControlDeps["agreements"];
    readonly observeExternal?: ControlDeps["observeExternal"];
    readonly assistantMayAct?: ControlDeps["assistantMayAct"];
    readonly homeUrl?: string;
  } = {},
): Rig {
  const hangarRoot = options.hangarRoot ?? tempDir("control-service-home-");
  const harness = options.harness ?? tempDir("control-service-harness-");
  const pid = options.pid ?? 1000;
  const probe = options.probe ?? fakeProbe({ [pid]: { alive: true, start: BOOTED + 1000 } });
  const supervisor = fakeSupervisor();
  const warnings: string[] = [];
  const clock = { now: NOW };
  const service = wireControl(
    {
      hangarRoot,
      harnessDirOf: () => harness,
      harnessDirs: options.harnessDirs ?? (() => [harness]),
      supervisorFor: () => supervisor,
      drainRequest: () => async () => undefined,
      identity: IDENTITY,
      now: () => clock.now,
      probe,
      hostBootedAt: () => options.hostBootedAt ?? BOOTED,
      pid,
      host: HOST,
      onWarn: (m) => warnings.push(m),
      ...(options.authorizeActor !== undefined ? { authorizeActor: options.authorizeActor } : {}),
      ...(options.permissionOf !== undefined ? { permissionOf: options.permissionOf } : {}),
      ...(options.approvers !== undefined ? { approvers: options.approvers } : {}),
      ...(options.audit !== undefined ? { audit: options.audit } : {}),
      ...(options.registeredHarnesses !== undefined
        ? { registeredHarnesses: options.registeredHarnesses }
        : {}),
      ...(options.agreements !== undefined ? { agreements: options.agreements } : {}),
      ...(options.observeExternal !== undefined
        ? { observeExternal: options.observeExternal }
        : {}),
      ...(options.assistantMayAct !== undefined
        ? { assistantMayAct: options.assistantMayAct }
        : {}),
      ...(options.homeUrl !== undefined ? { homeUrl: options.homeUrl } : {}),
    },
    {
      mode: options.mode ?? "direct",
      ...(options.areas !== undefined ? { areas: options.areas } : {}),
    },
  );
  HOME_OF.set(harness, hangarRoot);
  return { hangarRoot, harness, service, supervisor, probe, warnings, clock };
}

/** The Home root each rig's harness was made with: the root its projection names by default. */
const HOME_OF = new Map<string, string>();

/** Every line of every segment of a ledger, in order. */
export function rowsOf(ledger: Ledger): Record<string, unknown>[] {
  if (!("dir" in ledger.records)) throw new Error("segmented ledgers only");
  const dir = join(ledger.root, ledger.records.dir);
  let names: string[];
  try {
    names = readdirSync(dir)
      .filter((n) => /^\d{6}\.jsonl$/.test(n))
      .sort();
  } catch {
    return [];
  }
  return names.flatMap((name) =>
    readFileSync(join(dir, name), "utf8")
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => JSON.parse(line) as Record<string, unknown>),
  );
}

/** Every byte under a directory, path by path: what "nothing changed" compares. */
export function treeBytes(dir: string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (at: string): void => {
    let entries: Dirent[];
    try {
      entries = readdirSync(at, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const path = join(at, entry.name);
      if (entry.isDirectory()) walk(path);
      else out.set(path, readFileSync(path, "latin1"));
    }
  };
  walk(dir);
  return out;
}

/**
 * Plant a receipt as a dead process would have left it: an `accepted` row, then, for any
 * other state, a row in that state (a fold applies only an entry state first).
 */
export function plantReceipt(
  ledger: Ledger,
  receipt: Partial<CommandReceipt> & { id: string },
): void {
  if (receipt.state !== undefined && receipt.state !== "accepted") {
    plantRow(ledger, { ...receipt, state: "accepted" });
  }
  plantRow(ledger, receipt);
}

function plantRow(ledger: Ledger, receipt: Partial<CommandReceipt> & { id: string }): void {
  const row = {
    v: 1,
    kind: "controls.stop",
    target: "home/harness/hrn_0123456789abcdef",
    actor: `local:#${"a".repeat(64)}`,
    via: "cli",
    fingerprint: "f".repeat(64),
    state: "accepted",
    acceptedAt: new Date(NOW - 60_000).toISOString(),
    executor: {
      pid: 999,
      startedAt: new Date(BOOTED + 500).toISOString(),
      host: HOST,
      head: "cli",
    },
    effects: [],
    retry: { retryable: true, safety: "idempotent" },
    ...receipt,
  };
  const answer = append(ledger, row);
  if (!answer.ok) throw new Error(answer.reason);
}

/** A promise a test opens by hand. */
export function deferred(): { readonly promise: Promise<void>; readonly open: () => void } {
  let open: () => void = () => undefined;
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

// ---------------------------------------------------------------------------
// Access, projections and parked approvals
// ---------------------------------------------------------------------------

/** Set Home's access records up with `identity` as the owner's linked local user. */
export async function setUpOwner(
  hangarRoot: string,
  identity: { readonly username: string; readonly hostname: string } = IDENTITY,
): Promise<string> {
  const done = await ensureAccessSetUp(hangarRoot, { localActor: localActorOf(identity) });
  if (!done.ok) throw new Error(done.reason);
  return done.result.owner;
}

type AuthorizeActor = NonNullable<ControlDeps["authorizeActor"]>;

/** A Home with real access records and one registered harness. */
export type AccessHome = {
  readonly r: Rig;
  readonly access: AccessHandle;
  readonly owner: string;
  readonly harnesses: RevocationHarness[];
  readonly harness: RevocationHarness;
};

/** The id {@link accessHome} registers its harness under. */
export const ACCESS_HRN = "hrn_0123456789abcdef";

/**
 * A Home with access records, one registered harness and the authority check Home passes;
 * `authorize` may answer some of its questions itself.
 */
export async function accessHome(
  options: {
    readonly extra?: number;
    readonly target?: string;
    readonly authorize?: (real: AuthorizeActor) => AuthorizeActor;
    /** Whether the list of harnesses can be read now. */
    readonly listed?: () => boolean;
    /** Whether the groups a harness is in can be told now; by default, while the list can be read. */
    readonly grouped?: () => boolean;
    /** The groups the harness is in. */
    readonly groups?: readonly string[];
    readonly assistantMayAct?: ControlDeps["assistantMayAct"];
  } = {},
): Promise<AccessHome> {
  const hangarRoot = tempDir("control-service-access-");
  const harnesses: RevocationHarness[] = [];
  const setUp = await ensureAccessSetUp(hangarRoot, {
    localActor: localActorOf(IDENTITY),
    now: () => NOW,
  });
  if (!setUp.ok) throw new Error(setUp.reason);
  const access = openAccess(hangarRoot, {
    now: () => NOW,
    harnesses: () => harnesses.map((h) => ({ id: h.id, dir: h.dir, groups: h.groups })),
  });
  const listed = options.listed ?? (() => true);
  const grouped = options.grouped ?? listed;
  const real = homeAuthorizeActor({
    hangarRoot,
    groupsOf: (hrn) =>
      grouped() ? (harnesses.find((h) => h.id === hrn)?.groups ?? []) : undefined,
    now: () => NOW,
  });
  const r = rig({
    hangarRoot,
    mode: "server",
    authorizeActor: options.authorize?.(real) ?? real,
    ...(options.assistantMayAct !== undefined ? { assistantMayAct: options.assistantMayAct } : {}),
    registeredHarnesses: () => {
      if (!listed()) throw new Error("the list cannot be read");
      return harnesses;
    },
  });
  const harness: RevocationHarness = {
    id: ACCESS_HRN,
    dir: r.harness,
    groups: options.groups ?? [],
    target: options.target ?? "cli",
  };
  harnesses.push(harness);
  for (let i = 0; i < (options.extra ?? 0); i++) {
    const dir = tempDir("control-service-extra-");
    harnesses.push({ id: `hrn_${(i + 1).toString(16).padStart(16, "0")}`, dir, groups: [] });
  }
  return { r, access, owner: setUp.result.owner, harnesses, harness };
}

/** What an access change answered, or its refusal thrown. */
export function ok<T>(answer: { ok: true; result: T } | { ok: false; reason: string }): T {
  if (!answer.ok) throw new Error(answer.reason);
  return answer.result;
}

/** Add a member with one grant. */
export async function addMember(
  h: AccessHome,
  name: string,
  role = "operator",
  scope = `harness:${ACCESS_HRN}`,
) {
  return ok(
    await h.access.grant({ principal: h.owner }, { member: name, create: true, role, scope }),
  );
}

/**
 * Sign a principal in from a device, as their browser does: the session its commands name.
 * `revoke` signs the device out, and `signOut` ends that one session; neither moves the
 * access revision.
 */
export function signIn(h: AccessHome, principal: string) {
  const [device, session] = [mintId("dev"), mintId("crd")];
  const at = new Date(NOW).toISOString();
  const line = (file: string, row: Record<string, unknown>) =>
    appendFileSync(
      join(h.r.hangarRoot, "access", file),
      `${JSON.stringify({ principal, at, by: principal, ...row })}\n`,
    );
  const deviceJwk = { kty: "EC", crv: "P-256", x: "A".repeat(43), y: "A".repeat(43) };
  const row = {
    id: session,
    device,
    sha256: "a".repeat(64),
    expiresAt: new Date(NOW + 1_000).toISOString(),
  };
  line("devices.jsonl", { id: device, state: "active", deviceJwk });
  line("sessions.jsonl", { ...row, state: "active" });
  return {
    session,
    revoke: () => line("devices.jsonl", { id: device, state: "revoked", revokedAt: at, deviceJwk }),
    signOut: () =>
      line("sessions.jsonl", { ...row, state: "ended", endedAt: at, reason: "signed-out" }),
  };
}

/** Remove a member or a service; the changes that made. */
export async function removeMember(h: AccessHome, who: string): Promise<readonly AccessChange[]> {
  const done = await h.access.removeMember({ principal: h.owner }, who);
  if (!done.ok) throw new Error(done.reason);
  return done.changes;
}

/**
 * Plant a member whose active `local` link is `identity`, as access records hold one:
 * the principal row, the link row and its readable subject. `crewhaus access link`
 * links no local user, so a test that needs one plants it.
 */
export function linkLocalMember(
  hangarRoot: string,
  identity: { readonly username: string; readonly hostname: string },
  by: string,
  principal: string = mintId("prn"),
): string {
  const link = mintId("lnk");
  const at = new Date(NOW).toISOString();
  const dir = join(hangarRoot, "access");
  mkdirSync(dir, { recursive: true });
  appendFileSync(
    join(dir, "principals.jsonl"),
    `${JSON.stringify({ id: principal, kind: "member", state: "active", at, by })}\n`,
  );
  appendFileSync(
    join(dir, "links.jsonl"),
    `${JSON.stringify({
      id: link,
      principal,
      provider: "local",
      subjectRef: "c".repeat(64),
      verifiedVia: "owner",
      state: "active",
      at,
      by,
    })}\n`,
  );
  const subjectsFile = join(dir, "subjects.json");
  const subjects = JSON.parse(readFileSync(subjectsFile, "utf8")) as {
    links: Record<string, string>;
  };
  subjects.links[link] = localActorOf(identity);
  writeFileSync(subjectsFile, `${JSON.stringify(subjects, null, 2)}\n`);
  return principal;
}

/**
 * Write a harness's approver projection: its owner and members by class, and the Hangar
 * root that wrote it (`accessRoot`, a real path). That root is, by default, the Home of
 * the rig the harness was made with; `accessRoot: null` writes a projection that names
 * none.
 */
export function plantProjection(
  harness: string,
  owner: string,
  members: ReadonlyArray<{ readonly principal: string; readonly decide: string }> = [],
  extra: { readonly accessRoot?: string | null } = {},
): void {
  const home = HOME_OF.get(harness);
  const accessRoot =
    extra.accessRoot === null
      ? undefined
      : (extra.accessRoot ?? (home !== undefined ? realpathSync(home) : undefined));
  const control = join(harness, ".crewhaus", "run", "control");
  mkdirSync(control, { recursive: true });
  writeFileSync(
    join(control, "approvers.json"),
    `${JSON.stringify({
      v: 1,
      epoch: 1,
      generatedAt: new Date(NOW).toISOString(),
      harness: "hrn_00000000000000c1",
      owner,
      governedSince: new Date(NOW - 86_400_000).toISOString(),
      members,
      links: [],
      ...(accessRoot !== undefined ? { accessRoot } : {}),
    })}\n`,
  );
}

/** Park a tool approval in the harness's default session root. */
export function park(
  harness: string,
  toolName: string,
  input: unknown,
  overrides: Partial<PendingApproval> = {},
): Promise<PendingApproval> {
  return parkAt(join(harness, ".crewhaus", "sessions"), toolName, input, overrides);
}

/** The same in the store at `rootDir`, such as a managed tenant's session folder. */
export async function parkAt(
  rootDir: string,
  toolName: string,
  input: unknown,
  overrides: Partial<PendingApproval> = {},
): Promise<PendingApproval> {
  const record: PendingApproval = {
    id: generateApprovalId(),
    toolName,
    inputHash: hashApprovalInput(toolName, input),
    input,
    runId: "run_abcd1234",
    sessionId: "sess_00000000000000aa",
    surface: "single-turn",
    createdAt: new Date(NOW).toISOString(),
    ...overrides,
  };
  const store = createPendingApprovalStore({ rootDir, now: () => new Date(NOW) });
  await store.persist(record);
  return record;
}

/** The harness's settings file, parsed; `undefined` when absent. */
export function settingsOf(harness: string): unknown {
  try {
    return JSON.parse(readFileSync(join(harness, ".crewhaus", "settings.json"), "utf8"));
  } catch {
    return undefined;
  }
}

/** Every module a file loads when it is imported, by its path; type-only imports are none. */
export function loadedBy(entry: string): Set<string> {
  const transpiler = new Bun.Transpiler({ loader: "ts" });
  const seen = new Set<string>();
  const queue = [entry];
  for (let at = queue.pop(); at !== undefined; at = queue.pop()) {
    if (seen.has(at) || !at.endsWith(".ts")) continue;
    seen.add(at);
    for (const found of transpiler.scan(readFileSync(at, "utf8")).imports) {
      if (found.kind !== "import-statement" || found.path.startsWith("node:")) continue;
      if (!found.path.startsWith(".") && !found.path.startsWith("@crewhaus/")) continue;
      queue.push(Bun.resolveSync(found.path, dirname(at)));
    }
  }
  return seen;
}

/** The folder of the package a source file is in. */
export const packageOf = (path: string): string =>
  basename(path.split(/[\\/]src[\\/]/)[0] as string);
