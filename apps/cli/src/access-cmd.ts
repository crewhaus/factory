/**
 * `crewhaus access`: who may use this Home, in direct mode. Every verb reads and writes
 * the access records under the Hangar root itself, through `@crewhaus/access-control`, so
 * it works with Home stopped and needs no credential: the OS user who owns the Home acts
 * as its owner. A revocation also settles what the revoked access left (queued work,
 * waiting commands, unused approvals), in this process, through the same control service
 * Home uses, under one receipt. This module parses, prints, and hands each change on.
 *
 * Factored out of the entry file `index.ts` (which runs a top-level argv switch and so
 * cannot be imported by a test without executing the CLI). Side-effect-free on import,
 * the shape of `harness-cmd.ts`: the environment, the clock, the OS identity and the
 * registry are injected, and each verb returns lines and an exit code. Bad arguments throw
 * plain `Error`s; the entry file routes them through `die()`.
 *
 * Reads (`members`, `tokens`) write nothing, and over a Home nobody else has access to
 * they print the single-owner view. Every other verb first makes sure the access records
 * exist, with this OS user as the owner, and refuses another user of this computer.
 */
import { readFileSync } from "node:fs";
import { hostname, userInfo } from "node:os";
import { join } from "node:path";
import {
  type AccessHandle,
  type AccessHarness,
  type Done,
  INVITE_TTL_MS,
  type LocalIdentity,
  type MemberView,
  PROXY_SECRET_HEADER,
  type ProjectionReport,
  type Refusal,
  type RevocationResult,
  type RevocationTarget,
  SERVICE_TOKEN_TTL_MS,
  SETTINGS_FILENAME,
  type Settled,
  type TokenView,
  ensureAccessSetUp,
  isLoopbackAddress,
  listInvites,
  listMembers,
  listTokens,
  loadAccessSnapshot,
  localActorOf,
  openAccess,
  openDeviceRequests,
  parseCidr,
  readOwnerSettings,
  writeOwnerBlock,
} from "@crewhaus/access-control";
import { type ReceiptEffect, isId } from "@crewhaus/control-contract";
import {
  type ControlService,
  NOT_STOPPED_FAILED,
  NOT_STOPPED_NO_RECEIPT,
  NOT_STOPPED_OFFLINE,
  type NotStoppedReason,
  type NotStoppedRun,
  type RevocationPreview,
  type RevocationSettledCounts,
  type RunHome,
  SWEEP_NOT_MADE,
  harnessesAway,
  runsNotChecked,
  runsNotStopped,
  settledCounts,
  sweepWasMade,
} from "@crewhaus/control-service";
import { type HangarRegistry, openHangarRegistry } from "@crewhaus/harness-registry";
import { systemClock } from "@crewhaus/harness-supervisor";
import { formatApprovalAge } from "./approvals-cli";
import { directControl } from "./daemon-cmd";
import { defaultIsPidAlive, readHangarLock, resolveHangarRoot } from "./hangar-cmd";
import { printable } from "./printable";
import { cliRunHome } from "./runs-cmd";
import type { CliFamily } from "./verbs";

export type AccessCommandResult = {
  readonly lines: readonly string[];
  readonly exitCode: 0 | 1;
};

export type AccessCommandOptions = {
  /** Environment for the Hangar root and the registry; tests inject one. Defaults to `process.env`. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Clock (epoch ms); injected by tests. */
  readonly now?: () => number;
  /** The OS user acting; `os.userInfo().username` and `os.hostname()` by default. */
  readonly identity?: LocalIdentity;
  /** Opens the registry for reading; tests inject one. Its writes are always turned off. */
  readonly openRegistry?: (env: Readonly<Record<string, string | undefined>>) => HangarRegistry;
  /** Whether Home's process is alive; tests inject one. */
  readonly isPidAlive?: (pid: number) => boolean;
  /**
   * Asks at a terminal: prints `shown`, then `question [y/N]`, and answers whether the
   * person said yes. Absent, a verb that needs a yes treats the run as having no terminal.
   */
  readonly confirm?: (shown: readonly string[], question: string) => Promise<boolean>;
  /** The control service a revocation settles its leftovers through; tests inject one. */
  readonly control?: () => ControlService;
  /** How a revocation reaches a harness's runs, to stop one; the CLI's own by default. */
  readonly runHome?: (harnessDir: string) => RunHome;
};

const ROLE_WORDS = ["viewer", "operator", "maintainer", "owner"] as const;

const ACCESS_USAGE_LINES: readonly string[] = [
  "usage:",
  "  crewhaus access members [--json]            who has access to this Home, and how",
  "  crewhaus access invite --role <role> (--home | --group <g> | --harness <h>) [--expires <dur>]",
  "                                               a link that works once (24h by default, 7d at most)",
  "  crewhaus access grant --member <name|id> --role <role> (--home | --group <g> | --harness <h>)",
  "       [--expires <dur>] [--create]            give someone a role; --create adds them by name;",
  "                                               only the viewer role takes --expires",
  "  crewhaus access revoke <grt_…|inv_…|crd_…>   take back a grant, an invite or a token",
  "  crewhaus access revoke --member <name|id>    remove someone, with their grants, tokens and links,",
  "                                               and sign them out everywhere",
  "       [--stop-running] [--dry-run]            queued work they started is cancelled and their",
  "                                               unused approvals are asked again; --stop-running",
  "                                               also stops their running runs; --dry-run only",
  "                                               shows what would change",
  "  crewhaus access link <slack:T:U|github:N|proxy:H:V> --member <name|id|me> [--create]",
  "                                               connect an outside account to someone",
  "  crewhaus access unlink <lnk_…|account>       disconnect it",
  "  crewhaus access tokens [--json]              tokens: kind, hint, expiry and state",
  "  crewhaus access mint --service <name> --permission <p>... [--harness <h>...] [--content]",
  "       [--subject] [--expires <dur>]           a service token, shown once (180d at most)",
  "  crewhaus access sync                         rewrite each harness's list of who may approve;",
  "                                               run it after you change a harness's groups",
  "  crewhaus access proxy                        how Home trusts a reverse proxy, if it does",
  "  crewhaus access proxy --header <h> --peer <cidr>... --host <name>... [--socket]",
  "                                               trust a proxy's identity header: from the listed",
  "                                               peers with a secret it sends (shown once), or",
  "                                               over Home's proxy socket with --socket; the",
  "                                               proxy must add each client's address to",
  "                                               X-Forwarded-For",
  "  crewhaus access proxy --off                  stop trusting it",
  "  crewhaus access approve <code> [--deny | --yes]",
  "                                               allow a sign-in from another computer that shows",
  "                                               this code (`crewhaus login` there); it shows the",
  "                                               request and asks first, or allows with --yes",
  "",
  "  Roles: viewer, operator, maintainer, owner. <h> is a harness id or directory, and",
  "  <dur> is like 30m, 24h or 7d. These verbs work with Home stopped; a proxy change",
  "  takes effect when Home next starts.",
];

/**
 * The `access` family in the CLI's verb inventory (`verbs.ts`): each sub-verb
 * and the flags its parser takes. A `values` flag may be repeated; a `value`
 * flag is given once. Every `parseArgs` call below reads its flags from here,
 * and the key order is the order the unknown-verb message lists them in.
 */
export const CLI_FAMILY = {
  verb: "access",
  since: "0.9.0",
  sub: {
    members: { flags: { json: "boolean" } },
    invite: {
      flags: {
        role: "value",
        home: "boolean",
        group: "value",
        harness: "value",
        expires: "value",
      },
    },
    grant: {
      flags: {
        member: "value",
        role: "value",
        home: "boolean",
        group: "value",
        harness: "value",
        expires: "value",
        create: "boolean",
      },
    },
    revoke: { flags: { member: "value", "stop-running": "boolean", "dry-run": "boolean" } },
    link: { flags: { member: "value", create: "boolean" } },
    unlink: { flags: {} },
    tokens: { flags: { json: "boolean" } },
    mint: {
      flags: {
        service: "value",
        permission: "values",
        harness: "values",
        content: "boolean",
        subject: "boolean",
        expires: "value",
      },
    },
    sync: { flags: {} },
    approve: { flags: { deny: "boolean", yes: "boolean" } },
    proxy: {
      flags: {
        header: "value",
        peer: "values",
        host: "values",
        socket: "boolean",
        off: "boolean",
      },
    },
  },
} as const satisfies CliFamily;

// ---------------------------------------------------------------------------
// Argument parsing (harness-cmd posture: throw plain Errors)
// ---------------------------------------------------------------------------

type FlagKind = "value" | "values" | "boolean";
type FlagSpec = Readonly<Record<string, FlagKind>>;

type Args = {
  readonly positional: readonly string[];
  readonly values: ReadonlyMap<string, readonly string[]>;
  readonly booleans: ReadonlySet<string>;
};

function parseArgs(verb: string, argv: readonly string[], spec: FlagSpec): Args {
  const positional: string[] = [];
  const values = new Map<string, string[]>();
  const booleans = new Set<string>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string;
    if (!arg.startsWith("--")) {
      positional.push(arg);
      continue;
    }
    const name = arg.slice(2);
    const kind = spec[name];
    if (kind === undefined) {
      const known = Object.keys(spec).map((key) => `--${key}`);
      throw new Error(
        `access ${verb}: unknown flag "${arg}"${known.length > 0 ? ` (expected: ${known.join(", ")})` : ""}`,
      );
    }
    if (kind === "boolean") {
      booleans.add(name);
      continue;
    }
    const value = argv[i + 1];
    if (value === undefined) throw new Error(`access ${verb}: ${arg} needs a value`);
    i++;
    const list = values.get(name) ?? [];
    if (kind === "value" && list.length > 0) {
      throw new Error(`access ${verb}: ${arg} can be given once`);
    }
    list.push(value);
    values.set(name, list);
  }
  return { positional, values, booleans };
}

const one = (args: Args, name: string): string | undefined => args.values.get(name)?.[0];
const many = (args: Args, name: string): readonly string[] => args.values.get(name) ?? [];

function noPositional(verb: string, args: Args, allowed = 0): void {
  if (args.positional.length > allowed) {
    throw new Error(`access ${verb}: unexpected argument "${args.positional[allowed]}"`);
  }
}

function requireValue(verb: string, args: Args, name: string): string {
  const value = one(args, name);
  if (value === undefined) throw new Error(`access ${verb}: --${name} is required`);
  return value;
}

function roleOf(verb: string, raw: string): (typeof ROLE_WORDS)[number] {
  const role = ROLE_WORDS.find((word) => word === raw);
  if (role === undefined) {
    throw new Error(
      `access ${verb}: --role must be one of ${ROLE_WORDS.join(", ")} (got "${raw}")`,
    );
  }
  return role;
}

const UNIT_MS: Readonly<Record<string, number>> = { m: 60_000, h: 3_600_000, d: 86_400_000 };

/** `30m`, `24h`, `7d` in milliseconds. Anything else names the expected form. */
export function parseDuration(raw: string): number {
  const match = /^([1-9][0-9]{0,5})([mhd])$/.exec(raw);
  if (match === null) {
    throw new Error(`--expires takes a duration like 30m, 24h or 7d (got "${raw}")`);
  }
  return Number(match[1]) * (UNIT_MS[match[2] as string] as number);
}

function boundedDuration(raw: string | undefined, maxMs: number, what: string): number | undefined {
  if (raw === undefined) return undefined;
  const ms = parseDuration(raw);
  if (ms > maxMs) throw new Error(`${what} lasts at most ${Math.round(maxMs / 86_400_000)} days`);
  return ms;
}

// ---------------------------------------------------------------------------
// The session: root, identity, registry and handle
// ---------------------------------------------------------------------------

type Session = {
  readonly root: string;
  readonly now: () => number;
  readonly localActor: string;
  readonly username: string;
  readonly registry: () => HangarRegistry;
  readonly access: AccessHandle;
  readonly isPidAlive: (pid: number) => boolean;
};

function defaultIdentity(env: Readonly<Record<string, string | undefined>>): LocalIdentity {
  let username = "";
  try {
    username = userInfo().username;
  } catch {
    username = env["USER"] ?? env["USERNAME"] ?? "";
  }
  return { username, hostname: hostname() };
}

function sessionFor(opts: AccessCommandOptions): Session {
  const env = opts.env ?? process.env;
  const now = opts.now ?? (() => Date.now());
  const identity = opts.identity ?? defaultIdentity(env);
  // This verb never writes the registry: `list()` would persist missing-directory stamps.
  const readOnlyEnv = { ...env, CREWHAUS_NO_REGISTRY: "1" };
  let registry: HangarRegistry | undefined;
  const openRegistry = (): HangarRegistry => {
    registry ??= opts.openRegistry
      ? opts.openRegistry(readOnlyEnv)
      : openHangarRegistry({ env: readOnlyEnv, now });
    return registry;
  };
  const harnesses = (): readonly AccessHarness[] =>
    openRegistry()
      .list()
      .map((entry) => ({ id: entry.id, dir: entry.dir, groups: entry.groups }));
  const root = resolveHangarRoot(env);
  return {
    root,
    now,
    localActor: localActorOf(identity),
    username: identity.username,
    registry: openRegistry,
    access: openAccess(root, { now, harnesses }),
    isPidAlive: opts.isPidAlive ?? defaultIsPidAlive,
  };
}

/** `<hrn_…|dir>` to a registered harness id, through `registry.get` (which persists nothing). */
function harnessIdOf(session: Session, ref: string): string {
  const entry = session.registry().get(ref);
  if (entry === undefined) {
    throw new Error(
      `"${ref}" is not a registered harness: register it with \`crewhaus harness add <dir>\``,
    );
  }
  return entry.id;
}

function harnessName(session: Session, id: string): string {
  try {
    return session.registry().get(id)?.specName ?? id;
  } catch {
    return id;
  }
}

function scopeOf(verb: string, session: Session, args: Args): string {
  const chosen = [
    args.booleans.has("home") ? "home" : undefined,
    one(args, "group") !== undefined ? "group" : undefined,
    one(args, "harness") !== undefined ? "harness" : undefined,
  ].filter((value) => value !== undefined);
  if (chosen.length !== 1) {
    throw new Error(`access ${verb}: choose one of --home, --group <name> or --harness <id|dir>`);
  }
  if (args.booleans.has("home")) return "home";
  const group = one(args, "group");
  if (group !== undefined) {
    if (
      !session
        .registry()
        .listGroups()
        .some((def) => def.name === group)
    ) {
      throw new Error(`no group named "${group}": see \`crewhaus harness group\``);
    }
    return `group:${group}`;
  }
  return `harness:${harnessIdOf(session, one(args, "harness") as string)}`;
}

function scopeText(session: Session, scope: string): string {
  if (scope === "home") return "all of this Home";
  if (scope.startsWith("group:")) return `the group "${scope.slice("group:".length)}"`;
  return harnessName(session, scope.slice("harness:".length));
}

const dayOf = (iso: string): string => iso.slice(0, 10);

// ---------------------------------------------------------------------------
// Output helpers
// ---------------------------------------------------------------------------

function refused(answer: Refusal, before: readonly string[] = []): AccessCommandResult {
  return { lines: [...before, answer.reason], exitCode: 1 };
}

/** The lines a change ends with: one per harness whose approver list could not be updated. */
function projectionLines(session: Session, report: ProjectionReport): string[] {
  if (report.failed.length === 0) return [];
  return [
    ...report.failed.map(
      (failure) =>
        `Could not update who may approve on ${harnessName(session, failure.harness)}: ${failure.reason}.`,
    ),
    "The change is recorded. Once that is fixed, run `crewhaus access sync`.",
  ];
}

function finish(
  session: Session,
  done: Done<unknown>,
  lines: readonly string[],
): AccessCommandResult {
  const tail = projectionLines(session, done.projections);
  return { lines: [...lines, ...tail], exitCode: tail.length > 0 ? 1 : 0 };
}

function jsonLines(value: unknown): string[] {
  return JSON.stringify(value, null, 2).split("\n");
}

/** Set up the records if needed, and answer the principal this OS user acts as. */
async function actingPrincipal(
  session: Session,
): Promise<{ principal: string; lines: string[] } | Refusal> {
  const setup = await ensureAccessSetUp(session.root, {
    localActor: session.localActor,
    now: session.now,
    ...(session.username !== "" ? { displayName: session.username } : {}),
  });
  if (!setup.ok) return setup;
  const principal = setup.result.localPrincipal;
  if (principal === undefined) {
    return {
      ok: false,
      code: "not-authorized",
      reason: "This Home belongs to another user on this computer.",
    };
  }
  const lines = setup.result.created.includes("owner")
    ? ["Access is set up for this Home, with you as its owner."]
    : [];
  return { principal, lines };
}

/**
 * Make an invite as this OS user, setting access up first when nobody has signed in yet,
 * so a Home whose owner never opened a browser still has an owner to invite as.
 *
 * First consumers: `crewhaus hangar --lan` and `crewhaus hangar qr`, whose QR code carries one.
 */
export async function inviteAsLocalUser(
  opts: AccessCommandOptions,
  input: { readonly role: string; readonly scope: string; readonly ttlMs: number },
): Promise<
  | { readonly ok: true; readonly code: string; readonly expiresAt: string }
  | { readonly ok: false; readonly reason: string }
> {
  const session = sessionFor(opts);
  const acting = await actingPrincipal(session);
  if ("ok" in acting) return { ok: false, reason: acting.reason };
  const done = await session.access.createInvite({ principal: acting.principal }, input);
  if (!done.ok) return { ok: false, reason: done.reason };
  return { ok: true, code: done.result.code, expiresAt: done.result.invite.expiresAt };
}

function memberRef(ref: string, me: string): string {
  return ref === "me" ? me : ref;
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

const ONLY_YOU = "Only you have access to this Home.";

const PROVIDER_NAMES: Readonly<Record<string, string>> = {
  slack: "Slack",
  github: "GitHub",
  proxy: "proxy sign-in",
};

function memberLine(session: Session, member: MemberView, tokens: readonly TokenView[]): string {
  const name = member.displayName ?? member.id;
  if (member.kind === "service") {
    const live = tokens.filter((token) => token.principal === member.id && token.live).length;
    return `${name} (service): ${live === 1 ? "1 token" : `${live} tokens`}`;
  }
  const roles = member.grants.map((grant) => {
    const until = grant.expiresAt === undefined ? "" : ` until ${dayOf(grant.expiresAt)}`;
    const ended = grant.live ? "" : " (expired)";
    return `${grant.role} on ${scopeText(session, grant.scope)}${until}${ended}`;
  });
  const providers = [
    ...new Set(
      member.links
        .filter((link) => link.provider !== "local")
        .map((link) => PROVIDER_NAMES[link.provider] ?? link.provider),
    ),
  ];
  const who = member.homeOwner ? `${name} (Home's owner)` : name;
  const linked = providers.length > 0 ? `; linked: ${providers.join(", ")}` : "";
  return `${who}: ${roles.length > 0 ? roles.join(", ") : "no role"}${linked}`;
}

function membersVerb(session: Session, argv: readonly string[]): AccessCommandResult {
  const args = parseArgs("members", argv, CLI_FAMILY.sub.members.flags);
  noPositional("members", args);
  const json = args.booleans.has("json");
  const read = loadAccessSnapshot(session.root);
  if (read.state === "unreadable") {
    return { lines: [`The access records cannot be read: ${read.reason}.`], exitCode: 1 };
  }
  if (read.state === "absent") {
    return json
      ? { lines: jsonLines({ members: [], invites: [], singleOwner: true }), exitCode: 0 }
      : { lines: [ONLY_YOU], exitCode: 0 };
  }
  const now = session.now();
  const members = listMembers(read.snapshot, now);
  const invites = listInvites(read.snapshot, now).filter((invite) => invite.live);
  const tokens = listTokens(read.snapshot, now);
  const singleOwner =
    members.length === 1 && members[0]?.homeOwner === true && invites.length === 0;
  if (json) return { lines: jsonLines({ members, invites, singleOwner }), exitCode: 0 };
  if (singleOwner) {
    const owner = members[0] as MemberView;
    const linked = owner.links.some((link) => link.provider !== "local");
    return {
      lines: linked ? [ONLY_YOU, memberLine(session, owner, tokens)] : [ONLY_YOU],
      exitCode: 0,
    };
  }
  const lines = members.map((member) => memberLine(session, member, tokens));
  for (const invite of invites) {
    lines.push(
      `Open invite: ${invite.role} on ${scopeText(session, invite.scope)}, until ${dayOf(invite.expiresAt)}`,
    );
  }
  lines.push("", "`crewhaus access members --json` shows the ids `revoke` takes.");
  return { lines, exitCode: 0 };
}

function tokensVerb(session: Session, argv: readonly string[]): AccessCommandResult {
  const args = parseArgs("tokens", argv, CLI_FAMILY.sub.tokens.flags);
  noPositional("tokens", args);
  const json = args.booleans.has("json");
  const read = loadAccessSnapshot(session.root);
  if (read.state === "unreadable") {
    return { lines: [`The access records cannot be read: ${read.reason}.`], exitCode: 1 };
  }
  const tokens = read.state === "present" ? listTokens(read.snapshot, session.now()) : [];
  if (json) return { lines: jsonLines({ tokens }), exitCode: 0 };
  const shown = tokens.filter((token) => token.kind === "service");
  if (shown.length === 0) {
    return {
      lines: ["No access tokens yet. Home's own sign-in token is managed by `crewhaus hangar`."],
      exitCode: 0,
    };
  }
  return {
    lines: shown.map((token) => {
      const state = token.live ? "active" : token.state === "revoked" ? "revoked" : "expired";
      const until = token.expiresAt === undefined ? "" : `, until ${dayOf(token.expiresAt)}`;
      return `${token.displayName ?? token.principal} (service): ${token.prefixHint ?? "chs_"}…, ${state}${until}`;
    }),
    exitCode: 0,
  };
}

// ---------------------------------------------------------------------------
// Changes
// ---------------------------------------------------------------------------

async function inviteVerb(session: Session, argv: readonly string[]): Promise<AccessCommandResult> {
  const args = parseArgs("invite", argv, CLI_FAMILY.sub.invite.flags);
  noPositional("invite", args);
  const role = roleOf("invite", requireValue("invite", args, "role"));
  const ttlMs = boundedDuration(one(args, "expires"), INVITE_TTL_MS.max, "an invite");
  const scope = scopeOf("invite", session, args);
  const acting = await actingPrincipal(session);
  if ("ok" in acting) return refused(acting);
  const done = await session.access.createInvite(
    { principal: acting.principal },
    { role, scope, ...(ttlMs !== undefined ? { ttlMs } : {}) },
  );
  if (!done.ok) return refused(done, acting.lines);
  const path = `/invite#c=${done.result.code}`;
  const lock = readHangarLock(session.root);
  const running =
    lock !== undefined && lock.url !== "" && session.isPidAlive(lock.pid)
      ? `${lock.url.replace(/\/+$/, "")}${path}`
      : undefined;
  return finish(session, done, [
    ...acting.lines,
    `Invite for a ${role} on ${scopeText(session, scope)}. It works once, until ${dayOf(done.result.invite.expiresAt)}:`,
    running ?? path,
    ...(running === undefined ? ["Home is not running: open this path on Home's address."] : []),
    "This is the only time the link is shown.",
  ]);
}

async function grantVerb(session: Session, argv: readonly string[]): Promise<AccessCommandResult> {
  const args = parseArgs("grant", argv, CLI_FAMILY.sub.grant.flags);
  noPositional("grant", args);
  const ref = requireValue("grant", args, "member");
  const role = roleOf("grant", requireValue("grant", args, "role"));
  const ttlMs = boundedDuration(one(args, "expires"), Number.MAX_SAFE_INTEGER, "a grant");
  const scope = scopeOf("grant", session, args);
  const acting = await actingPrincipal(session);
  if ("ok" in acting) return refused(acting);
  const done = await session.access.grant(
    { principal: acting.principal },
    {
      member: memberRef(ref, acting.principal),
      create: args.booleans.has("create"),
      role,
      scope,
      ...(ttlMs !== undefined ? { expiresAt: new Date(session.now() + ttlMs).toISOString() } : {}),
    },
  );
  if (!done.ok) return refused(done, acting.lines);
  const { grant, displayName, createdMember } = done.result;
  const name = displayName ?? done.result.principal;
  const until = grant.expiresAt === undefined ? "" : ` until ${dayOf(grant.expiresAt)}`;
  return finish(session, done, [
    ...acting.lines,
    ...(createdMember ? [`Added ${name} as a member.`] : []),
    `${name} is now ${role === "operator" || role === "owner" ? "an" : "a"} ${role} on ${scopeText(session, scope)}${until}.`,
    `To undo: crewhaus access revoke ${grant.id}`,
  ]);
}

const plural = (n: number, one: string, many: string): string => (n === 1 ? one : many);

/**
 * What a revocation settled, or would settle, in words: one line per kind of thing, none
 * for nothing. With `stopRunning`, `runningRuns` are the ones a preview would ask to stop;
 * what a revocation did not stop has lines of its own ({@link notStoppedLines}). Pure.
 *
 * First consumer: `access revoke`, after the change and with `--dry-run`.
 */
export function revocationLines(
  counts: Omit<RevocationSettledCounts, "unknown"> & {
    readonly unknown: number;
    readonly deviceRequests?: number;
  },
  mode: "done" | "preview",
  stopRunning = false,
): string[] {
  const done = mode === "done";
  const lines: string[] = [];
  const { queuedRuns: q, acceptedCommands: c, unusedGrants: g } = counts;
  if (q > 0) {
    const runs = `${q} queued ${plural(q, "run", "runs")}`;
    lines.push(done ? `Cancelled ${runs}.` : `Would cancel ${runs}.`);
  }
  if (c > 0) {
    const commands = `${c} waiting ${plural(c, "command", "commands")}`;
    lines.push(done ? `Refused ${commands}.` : `Would refuse ${commands}.`);
  }
  if (g > 0) {
    lines.push(
      `${g} ${plural(g, "approval", "approvals")} ${done ? "will" : "would"} be asked again.`,
    );
  }
  if ((counts.deviceRequests ?? 0) > 0) {
    const d = counts.deviceRequests ?? 0;
    lines.push(`${d} ${plural(d, "sign-in", "sign-ins")} they allowed would not be completed.`);
  }
  if (counts.stoppedRuns > 0) {
    const s = counts.stoppedRuns;
    lines.push(`Asked ${s} running ${plural(s, "run", "runs")} to stop.`);
  }
  if (counts.runningRuns > 0 && stopRunning) {
    const r = counts.runningRuns;
    lines.push(`Would ask ${r} running ${plural(r, "run", "runs")} to stop.`);
  } else if (counts.runningRuns > 0) {
    const r = counts.runningRuns;
    lines.push(
      `Still running: ${r} ${plural(r, "run", "runs")}. Add --stop-running to stop ${plural(r, "it", "them")}.`,
    );
  }
  if (counts.standingRules > 0) {
    const n = counts.standingRules;
    lines.push(
      `${n} standing ${plural(n, "rule", "rules")} they made ${plural(n, "stays", "stay")}: review with \`crewhaus approvals rules --dir <harness>\`.`,
    );
  }
  if (counts.unknown > 0) {
    const u = counts.unknown;
    lines.push(
      `Couldn't read ${u} ${plural(u, "harness", "harnesses")}; Home checks ${plural(u, "it", "them")} again when it runs.`,
    );
  }
  return lines;
}

/**
 * The harnesses whose folder is not there, so nothing in them was looked at. Pure.
 *
 * First consumer: `access revoke`.
 */
export function awayLines(harnesses: readonly string[]): string[] {
  const n = harnesses.length;
  if (n === 0) return [];
  const more = n > NOT_STOPPED_SHOWN ? ` and ${n - NOT_STOPPED_SHOWN} more` : "";
  return [
    `Couldn't look at ${n} ${plural(n, "harness", "harnesses")}, ${plural(n, "its folder is", "their folders are")} not there: ${harnesses.slice(0, NOT_STOPPED_SHOWN).join(", ")}${more}.`,
    `Home looks at the runs that wait there once ${plural(n, "it is", "they are")} back.`,
  ];
}

/** Why runs that were to be stopped were not, in words. */
const NOT_STOPPED_WORDS: Readonly<Record<NotStoppedReason, (many: boolean) => string>> = {
  [NOT_STOPPED_NO_RECEIPT]: () =>
    "a stop needs a record in Home's command history, and none could be written",
  [NOT_STOPPED_OFFLINE]: (many) => `this command can't reach what runs ${many ? "them" : "it"}`,
  [NOT_STOPPED_FAILED]: () => "the stop didn't go through",
};

/** The most runs named under one reason, and the most harnesses not looked at. */
const NOT_STOPPED_SHOWN = 10;

/**
 * The runs `--stop-running` did not stop: one line per reason, then for each the command that
 * asks Home to stop it. Home stops what it started or what a daemon of the harness holds; a
 * run it cannot stop is answered so. Pure.
 *
 * First consumer: `access revoke --stop-running`.
 */
export function notStoppedLines(runs: readonly NotStoppedRun[]): string[] {
  return (Object.keys(NOT_STOPPED_WORDS) as NotStoppedReason[]).flatMap((why) => {
    const those = runs.filter((run) => run.why === why);
    const n = those.length;
    if (n === 0) return [];
    return [
      `Couldn't stop ${n} running ${plural(n, "run", "runs")}: ${NOT_STOPPED_WORDS[why](n > 1)}.`,
      ...those
        .slice(0, NOT_STOPPED_SHOWN)
        .map(
          ({ run, harness }) =>
            `  crewhaus runs cancel ${run} --harness ${harness} --server <home>`,
        ),
      ...(n > NOT_STOPPED_SHOWN ? [`  and ${n - NOT_STOPPED_SHOWN} more`] : []),
    ];
  });
}

/**
 * What `--stop-running` could not even look at: every harness whose running runs could not
 * be told, or, with `harnesses` absent, all of them. Home stops no running run when it
 * settles the rest later, so the command that asks it to stop one is given. Pure.
 *
 * First consumer: `access revoke --stop-running`.
 */
export function notCheckedLines(harnesses: readonly string[] | undefined): string[] {
  const n = harnesses?.length ?? 0;
  if (harnesses !== undefined && n === 0) return [];
  const where = harnesses === undefined ? "" : ` on ${n} ${plural(n, "harness", "harnesses")}`;
  return [
    `Couldn't check which runs are still running${where}. Ask Home to stop each that shouldn't be:`,
    ...(harnesses ?? ["<harness>"])
      .slice(0, NOT_STOPPED_SHOWN)
      .map((harness) => `  crewhaus runs cancel <run> --harness ${harness} --server <home>`),
    ...(n > NOT_STOPPED_SHOWN ? [`  and ${n - NOT_STOPPED_SHOWN} more`] : []),
    ...(n > 0 ? ["Home settles what waits there when it next runs."] : []),
  ];
}

/** `prn_…` or a member's display name, as a principal id; `undefined` when none matches one. */
function principalNamed(session: Session, ref: string): string | undefined {
  if (isId("prn", ref)) return ref;
  const read = loadAccessSnapshot(session.root);
  if (read.state !== "present") return undefined;
  const key = ref.normalize("NFC").trim().toLowerCase();
  const matches = listMembers(read.snapshot, session.now()).filter(
    (m) => (m.displayName ?? "").normalize("NFC").trim().toLowerCase() === key,
  );
  return matches.length === 1 ? matches[0]?.id : undefined;
}

function previewLines(preview: RevocationPreview, stopRunning: boolean): string[] {
  const lines = revocationLines(
    {
      queuedRuns: preview.queuedRuns,
      acceptedCommands: preview.acceptedCommands,
      unusedGrants: preview.unusedGrants,
      deviceRequests: preview.deviceRequests,
      runningRuns: preview.runningRuns.length,
      stoppedRuns: 0,
      standingRules: preview.standingRules.length,
      unknown: preview.unknown.length,
    },
    "preview",
    stopRunning,
  );
  return [
    "Nothing was changed. Revoking this would:",
    ...(lines.length > 0 ? lines.map((line) => `  ${line}`) : ["  take back the access only."]),
  ];
}

/** The workspace command kind a revocation is recorded as. */
function revokeKindOf(target: string): string {
  const prefix = target.slice(0, 4);
  return prefix === "grt_"
    ? "access.grants.revoke"
    : prefix === "inv_"
      ? "access.invites.revoke"
      : prefix === "crd_"
        ? "access.tokens.revoke"
        : "access.members.remove";
}

async function revokeVerb(
  session: Session,
  argv: readonly string[],
  opts: AccessCommandOptions,
): Promise<AccessCommandResult> {
  const args = parseArgs("revoke", argv, CLI_FAMILY.sub.revoke.flags);
  const positional = args.positional[0];
  // A member or service may be named by its `prn_…` id in place of --member.
  const member =
    one(args, "member") ??
    (positional !== undefined && isId("prn", positional) ? positional : undefined);
  if (one(args, "member") !== undefined) {
    noPositional("revoke", args);
  } else {
    noPositional("revoke", args, 1);
    if (positional === undefined) {
      throw new Error("access revoke: name a grant, invite or token id, or --member <name|id>");
    }
  }
  const stopRunning = args.booleans.has("stop-running");
  const dryRun = args.booleans.has("dry-run");
  const acting = await actingPrincipal(session);
  if ("ok" in acting) return refused(acting);
  const actor = { principal: acting.principal };
  const control =
    opts.control ??
    (() =>
      directControl({
        ...(opts.env !== undefined ? { env: opts.env } : {}),
        clock: { ...systemClock, now: session.now },
        ...(opts.identity !== undefined ? { identity: opts.identity } : {}),
      }));
  if (dryRun) {
    const target =
      member !== undefined
        ? principalNamed(session, memberRef(member, acting.principal))
        : (positional as string);
    if (target === undefined) {
      return { lines: [...acting.lines, `No one here is named "${member ?? ""}".`], exitCode: 1 };
    }
    const preview = await control().revocations.preview(target, acting.principal);
    if ("refused" in preview) return { lines: [...acting.lines, preview.refused], exitCode: 1 };
    return { lines: [...acting.lines, ...previewLines(preview, stopRunning)], exitCode: 0 };
  }
  const target: RevocationTarget =
    member !== undefined
      ? { member: memberRef(member, acting.principal) }
      : { id: positional as string };
  // The access change comes first and stands on its own: it needs only Home's access
  // records, so a control ledger that cannot be written never keeps access in place.
  const done = await session.access.settleRevocation(actor, target);
  if (!done.ok) return refused(done, acting.lines);
  const runHome =
    opts.runHome ??
    cliRunHome({ ...(opts.env !== undefined ? { env: opts.env } : {}) }, session.now);
  const sweepOptions = {
    actor: acting.principal,
    stopRunning,
    runHomeOf: (harness: { readonly dir: string }) => runHome(harness.dir),
  };
  // Then one receipt records it with what it left settled, with Home running or not.
  let effects: readonly ReceiptEffect[] = [];
  let recorded = false;
  let settledHere = false;
  let service: ControlService | undefined;
  try {
    const svc = control();
    service = svc;
    const submitted = await svc.commands.submit<readonly ReceiptEffect[]>(
      {
        kind: revokeKindOf("id" in target ? target.id : "prn_"),
        actor: acting.principal,
        ledger: "workspace",
        via: "cli",
        ...("member" in target && isId("prn", target.member)
          ? { target: `home/principal/${target.member}` }
          : {}),
        ...(stopRunning ? { body: { stopRunning: true } } : {}),
      },
      async (receipt) => {
        let left: readonly ReceiptEffect[];
        try {
          left = (
            await svc.revocations.sweep({ changes: done.changes }, { ...sweepOptions, receipt })
          ).effects;
        } catch {
          // The access is gone all the same; the record says that what it left was not looked at.
          left = SWEEP_NOT_MADE;
        }
        return { settle: { state: "succeeded" as const, effects: [...left] }, value: left };
      },
    );
    if (submitted.ok) {
      recorded = true;
      effects = (!submitted.replayed ? submitted.value : undefined) ?? submitted.receipt.effects;
      settledHere = sweepWasMade(effects);
    }
  } catch {
    // Settled below without a receipt, or by Home.
  }
  if (!recorded && service !== undefined) {
    try {
      effects = (await service.revocations.sweep({ changes: done.changes }, sweepOptions)).effects;
      settledHere = true;
    } catch {
      // Home settles it: its catch-up sweeps whenever the access records move.
    }
  }
  const later = stopRunning
    ? "what it left waiting is settled when Home next runs."
    : "what it left is settled when Home next runs.";
  const unrecorded = recorded
    ? settledHere
      ? []
      : [`Couldn't look at the harnesses; ${later}`]
    : [
        settledHere
          ? "Couldn't write the record of this revocation in Home's command history."
          : `Couldn't write the record of this revocation; ${later}`,
      ];
  // What `--stop-running` did not stop has lines of its own, and is no plain success.
  const notStopped = runsNotStopped(effects);
  // Neither is a harness whose running runs it could not tell, nor a sweep that never ran.
  const notChecked = !stopRunning ? [] : settledHere ? runsNotChecked(effects) : undefined;
  const left = notStopped.length > 0 || notChecked === undefined || notChecked.length > 0;
  // One whose folder is not there may be gone for good: it is named, and the exit stays.
  const away = harnessesAway(effects);
  const counts = settledCounts(settledHere ? effects : []);
  const settled = [
    ...revocationLines(
      {
        ...counts,
        runningRuns: counts.runningRuns - notStopped.length,
        unknown: counts.unknown - away.length - (notChecked?.length ?? 0),
      },
      "done",
    ),
    ...notStoppedLines(notStopped),
    ...notCheckedLines(notChecked),
    ...awayLines(away),
    ...unrecorded,
  ];
  const ended = (lines: readonly string[]): AccessCommandResult => {
    const result = finish(session, done, lines);
    return left ? { ...result, exitCode: 1 } : result;
  };
  if (done.result.kind === "remove") {
    const removed = done.result.removed;
    const { grants, tokens, links, invites, devices, sessions } = removed.revoked;
    const parts = [
      plural(grants, "1 grant", `${grants} grants`),
      plural(tokens, "1 token", `${tokens} tokens`),
      plural(links, "1 link", `${links} links`),
      ...(invites > 0 ? [plural(invites, "1 open invite", `${invites} open invites`)] : []),
    ];
    const signedOut =
      removed.signIn === "unavailable"
        ? ["Couldn't record their sign-ins as ended; their sessions are refused all the same."]
        : devices + sessions > 0
          ? ["They're signed out everywhere."]
          : [];
    return ended([
      ...acting.lines,
      `Removed ${member}: ${parts.join(", ")} revoked, and their name and linked accounts erased.`,
      ...signedOut,
      ...settled,
    ]);
  }
  const result = done.result.revoked;
  const line =
    result.kind === "grant"
      ? `Revoked the ${result.grant.role} role on ${scopeText(session, result.grant.scope)}.`
      : result.kind === "invite"
        ? "Withdrew the invite. Its link no longer works."
        : `Revoked the token ${result.token.prefixHint ?? "chs_"}….`;
  return ended([...acting.lines, line, ...settled]);
}

async function linkVerb(session: Session, argv: readonly string[]): Promise<AccessCommandResult> {
  const args = parseArgs("link", argv, CLI_FAMILY.sub.link.flags);
  noPositional("link", args, 1);
  const subject = args.positional[0];
  if (subject === undefined) {
    throw new Error(
      "access link: name the account: slack:<team>:<user>, github:<numeric id> or proxy:<header>:<value>",
    );
  }
  const ref = requireValue("link", args, "member");
  const acting = await actingPrincipal(session);
  if ("ok" in acting) return refused(acting);
  const done = await session.access.link(
    { principal: acting.principal },
    { subject, member: memberRef(ref, acting.principal), create: args.booleans.has("create") },
  );
  if (!done.ok) return refused(done, acting.lines);
  const name = done.result.displayName ?? done.result.principal;
  return finish(session, done, [
    ...acting.lines,
    ...(done.result.createdMember ? [`Added ${name} as a member.`] : []),
    `Linked ${subject} to ${name}.`,
  ]);
}

async function unlinkVerb(session: Session, argv: readonly string[]): Promise<AccessCommandResult> {
  const args = parseArgs("unlink", argv, CLI_FAMILY.sub.unlink.flags);
  noPositional("unlink", args, 1);
  const ref = args.positional[0];
  if (ref === undefined)
    throw new Error("access unlink: name a link id (lnk_…) or a linked account");
  const acting = await actingPrincipal(session);
  if ("ok" in acting) return refused(acting);
  const done = await session.access.unlink({ principal: acting.principal }, ref);
  if (!done.ok) return refused(done, acting.lines);
  return finish(session, done, [
    ...acting.lines,
    "Unlinked. That account no longer acts for anyone here.",
  ]);
}

async function mintVerb(session: Session, argv: readonly string[]): Promise<AccessCommandResult> {
  const args = parseArgs("mint", argv, CLI_FAMILY.sub.mint.flags);
  noPositional("mint", args);
  const service = requireValue("mint", args, "service");
  const permissions = many(args, "permission");
  if (permissions.length === 0) throw new Error("access mint: give at least one --permission");
  const ttlMs = boundedDuration(one(args, "expires"), SERVICE_TOKEN_TTL_MS.max, "a service token");
  const harnesses = many(args, "harness").map((ref) => harnessIdOf(session, ref));
  const acting = await actingPrincipal(session);
  if ("ok" in acting) return refused(acting);
  const done = await session.access.mintServiceToken(
    { principal: acting.principal },
    {
      service,
      permissions,
      harnesses,
      contentRead: args.booleans.has("content"),
      subjectAssert: args.booleans.has("subject"),
      ...(ttlMs !== undefined ? { ttlMs } : {}),
    },
  );
  if (!done.ok) return refused(done, acting.lines);
  const { token, secret, createdService } = done.result;
  return finish(session, done, [
    ...acting.lines,
    ...(createdService ? [`Added the service ${service}.`] : []),
    `Token for ${service}, shown this once and kept only as a hash:`,
    secret,
    ...(token.expiresAt !== undefined ? [`It works until ${dayOf(token.expiresAt)}.`] : []),
    ...(harnesses.length === 0 ? ["It names no harness, so it can act on none."] : []),
  ]);
}

async function syncVerb(session: Session, argv: readonly string[]): Promise<AccessCommandResult> {
  const args = parseArgs("sync", argv, CLI_FAMILY.sub.sync.flags);
  noPositional("sync", args);
  const read = loadAccessSnapshot(session.root);
  if (read.state === "absent") {
    return { lines: [`${ONLY_YOU} There is nothing to sync.`], exitCode: 0 };
  }
  if (read.state === "unreadable") {
    return { lines: [`The access records cannot be read: ${read.reason}.`], exitCode: 1 };
  }
  const acting = await actingPrincipal(session);
  if ("ok" in acting) return refused(acting);
  const done = await session.access.sync({ principal: acting.principal });
  if (!done.ok) return refused(done, acting.lines);
  const { written, unchanged, failed } = done.result;
  const governed = written.length + unchanged.length + failed.length;
  const lines = [
    ...acting.lines,
    governed === 0
      ? "No harness has anyone else who may approve, so there is nothing to write."
      : failed.length === 0
        ? `Updated ${written.length} of ${governed} approver lists; the rest were current.`
        : `Updated ${written.length} of ${governed} approver lists.`,
  ];
  return finish(session, done, lines);
}

// ---------------------------------------------------------------------------
// proxy
// ---------------------------------------------------------------------------

const HEADER_RE = /^[A-Za-z0-9-]{1,64}$/;
const HOST_RE =
  /^(?=.{1,253}$)[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/;

/** The `access` block of the Hangar settings file as it is now, or `{}`. */
function accessBlockOf(root: string): Record<string, unknown> {
  try {
    const raw = JSON.parse(readFileSync(join(root, SETTINGS_FILENAME), "utf8")) as unknown;
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return {};
    const access = (raw as Record<string, unknown>)["access"];
    return typeof access === "object" && access !== null && !Array.isArray(access)
      ? { ...(access as Record<string, unknown>) }
      : {};
  } catch {
    return {};
  }
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Buffer.from(digest).toString("hex");
}

/**
 * `crewhaus access proxy`: print, set or remove `access.trustedProxy` in the Hangar
 * settings. Only this Home's owner may change it, and Home reads it when it starts.
 */
async function proxyVerb(session: Session, argv: readonly string[]): Promise<AccessCommandResult> {
  const args = parseArgs("proxy", argv, CLI_FAMILY.sub.proxy.flags);
  noPositional("proxy", args);
  const header = one(args, "header");
  const peers = many(args, "peer");
  const hosts = many(args, "host");
  const writing =
    header !== undefined || peers.length > 0 || hosts.length > 0 || args.booleans.has("socket");
  if (!writing && !args.booleans.has("off")) {
    const read = readOwnerSettings(session.root);
    if (!read.ok) return { lines: [read.reason], exitCode: 1 };
    const proxy = read.settings.trustedProxy;
    if (proxy === undefined) {
      return {
        lines: ["Home trusts no reverse proxy: it signs every browser in itself."],
        exitCode: 0,
      };
    }
    return {
      lines: [
        `Home trusts the ${proxy.header} header from a reverse proxy:`,
        `  peers  ${proxy.peers.length > 0 ? proxy.peers.join(", ") : "(none)"}`,
        `  names  ${proxy.hosts.length > 0 ? proxy.hosts.join(", ") : "(none)"}`,
        `  proof  ${proxy.socket === true ? `Home's proxy socket (${join(session.root, "proxy.sock")})` : `the ${PROXY_SECRET_HEADER} header it sends`}`,
      ],
      exitCode: 0,
    };
  }
  if (writing && args.booleans.has("off")) {
    throw new Error(
      "access proxy: --off cannot be combined with --header, --peer, --host or --socket",
    );
  }
  const acting = await actingPrincipal(session);
  if ("ok" in acting) return refused(acting);
  const before = accessBlockOf(session.root);
  if (args.booleans.has("off")) {
    const { trustedProxy: _gone, ...rest } = before;
    writeOwnerBlock(session.root, "access", Object.keys(rest).length > 0 ? rest : undefined);
    return {
      lines: [
        ...acting.lines,
        "Home no longer trusts a reverse proxy. Restart Home for this to take effect.",
      ],
      exitCode: 0,
    };
  }
  if (header === undefined || !HEADER_RE.test(header)) {
    throw new Error("access proxy: --header names the header your proxy sets, like X-Auth-User");
  }
  const socket = args.booleans.has("socket");
  if (socket && process.platform === "win32") {
    throw new Error(
      "access proxy: --socket needs a unix socket, which Home does not create on Windows",
    );
  }
  if (!socket && peers.length === 0) {
    throw new Error(
      "access proxy: give the proxy's address with --peer <cidr> (127.0.0.1/32 for one on this computer)",
    );
  }
  for (const peer of peers) {
    if (parseCidr(peer) === undefined)
      throw new Error(`access proxy: --peer "${peer}" is not a CIDR block`);
  }
  for (const host of hosts) {
    if (!HOST_RE.test(host)) throw new Error(`access proxy: --host "${host}" is not a host name`);
  }
  const secret = socket
    ? undefined
    : Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
  const trustedProxy: Record<string, unknown> = {
    header: header.toLowerCase(),
    peers: [...peers],
    hosts: hosts.map((host) => host.toLowerCase()),
    ...(secret !== undefined ? { secretDigest: await sha256Hex(secret) } : {}),
    ...(socket ? { socket: true } : {}),
  };
  writeOwnerBlock(session.root, "access", { ...before, trustedProxy });
  const check = readOwnerSettings(session.root);
  if (!check.ok) {
    writeOwnerBlock(session.root, "access", Object.keys(before).length > 0 ? before : undefined);
    return { lines: [`Nothing was changed: ${check.reason}`], exitCode: 1 };
  }
  const lines = [
    ...acting.lines,
    `Home will trust the ${header.toLowerCase()} header as the person signing in, and only from your proxy.`,
  ];
  if (secret !== undefined) {
    lines.push(
      "Configure the proxy to send this header on every request it passes to Home:",
      `  ${PROXY_SECRET_HEADER}: ${secret}`,
      "It is shown this once; Home keeps only a hash of it.",
    );
  } else {
    lines.push(`Point the proxy at Home's proxy socket: ${join(session.root, "proxy.sock")}`);
  }
  lines.push(
    "It must also add each client's address to X-Forwarded-For, as nginx does with",
    "  proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;",
    "Home shows the last address there when another computer asks to sign in.",
    "Each person still needs a link: `crewhaus access link proxy:<header>:<name> --member <name>`.",
    "Restart Home for this to take effect.",
  );
  return { lines, exitCode: 0 };
}

/**
 * Said before a sign-in is allowed, word for word what Home's device page says.
 *
 * First consumer: `access approve`.
 */
export const DEVICE_WARNING =
  "Allow only a sign-in you just started yourself, on a computer in front of you. Never allow a code someone sent you.";

/**
 * One y/N question at the terminal, after the lines it is about. Only a typed yes is a yes:
 * input that ends (Ctrl-D, a closed pipe) and Ctrl-C both answer no.
 *
 * First consumer: the entry file, which hands it to `runAccessCommand` only when both
 * stdin and stdout are a terminal.
 */
export async function terminalConfirm(
  shown: readonly string[],
  question: string,
  streams: {
    readonly input?: NodeJS.ReadableStream;
    readonly output?: NodeJS.WritableStream;
  } = {},
): Promise<boolean> {
  const { createInterface } = await import("node:readline");
  const input = streams.input ?? process.stdin;
  const output = streams.output ?? process.stdout;
  for (const line of shown) output.write(`${printable(line)}\n`);
  const rl = createInterface({ input, output });
  try {
    return await new Promise<boolean>((resolve) => {
      rl.once("close", () => resolve(false));
      rl.once("SIGINT", () => resolve(false));
      rl.question(printable(`${question} [y/N] `), (answer) =>
        resolve(/^y(es)?$/i.test(answer.trim())),
      );
    });
  } finally {
    rl.close();
  }
}

/** Said beside a request that came from this computer: anything here could have asked. */
export const SAME_COMPUTER_CAVEAT =
  "Any program on this computer can ask from here, agents included.";

/**
 * What Home observed about a waiting sign-in: where it came from, and how long ago. A
 * request from this computer (Home's own socket, or a loopback address) says on the same
 * line that any program here could have made it.
 *
 * First consumer: `access approve`.
 */
export function observedLine(
  from: { readonly via: "direct" | "proxy" | "home"; readonly address?: string },
  createdAt: string,
  now: number,
): string {
  const ago = `${formatApprovalAge(createdAt, now)} ago`;
  if (from.via === "home")
    return `Asked on this Home's own computer, ${ago}. ${SAME_COMPUTER_CAVEAT}`;
  if (from.via === "proxy") {
    return from.address !== undefined
      ? `Asked through your proxy, which reports ${from.address}, ${ago}.`
      : `Asked through your proxy, ${ago}.`;
  }
  if (from.address !== undefined && isLoopbackAddress(from.address)) {
    return `Asked from ${from.address}, ${ago}. ${SAME_COMPUTER_CAVEAT}`;
  }
  return from.address !== undefined
    ? `Asked from ${from.address}, ${ago}.`
    : `Asked over the network, ${ago}.`;
}

/**
 * `access approve <code> [--deny | --yes]`: allow (or deny) a sign-in from another
 * computer, as the member this OS user is linked to, here on Home's computer. Before it
 * allows anything it shows the request (where Home saw it come from, when, the name it
 * gave, what it may do and for how long) and a warning, then allows only on a yes at a
 * terminal or with `--yes`; with neither, nothing is allowed and it exits 1. `--deny`
 * needs no yes. The token is the member's, minted only when the waiting `crewhaus login`
 * collects it.
 */
async function approveVerb(
  session: Session,
  argv: readonly string[],
  confirm?: AccessCommandOptions["confirm"],
): Promise<AccessCommandResult> {
  const args = parseArgs("approve", argv, CLI_FAMILY.sub.approve.flags);
  noPositional("approve", args, 1);
  const code = args.positional[0];
  if (code === undefined) throw new Error("access approve: name the code the other computer shows");
  const deny = args.booleans.has("deny");
  const yes = args.booleans.has("yes");
  if (deny && yes) throw new Error("access approve: give --deny or --yes, not both");
  const acting = await actingPrincipal(session);
  if ("ok" in acting) return refused(acting);
  const devices = openDeviceRequests(session.root, { now: session.now });
  const looked = await devices.lookup(acting.principal, code);
  if (!looked.ok) return { lines: [...acting.lines, looked.message], exitCode: 1 };
  const request = looked.request;
  if (deny) {
    const decided = await devices.decide({ caller: acting.principal, code, choice: "deny" });
    if (!decided.ok) return { lines: [...acting.lines, decided.message], exitCode: 1 };
    return { lines: [...acting.lines, "Denied the sign-in."], exitCode: 0 };
  }
  const shown = [
    "A sign-in is waiting:",
    `  ${observedLine(request.requestedFrom, request.createdAt, session.now())}`,
    request.clientName !== undefined
      ? `  Name it gave: "${request.clientName}"`
      : "  It gave no name.",
    request.readOnly
      ? "  It can only read."
      : "  It can do what you can do here, except manage who has access or allow sign-ins.",
    `  Its access lasts ${request.tokenDays} days.`,
    DEVICE_WARNING,
  ];
  let printed = false;
  if (!yes) {
    if (confirm === undefined) {
      return {
        lines: [
          ...acting.lines,
          ...shown,
          "Nothing was allowed: run it at a terminal to confirm, or add --yes.",
        ],
        exitCode: 1,
      };
    }
    if (!(await confirm([...acting.lines, ...shown], "Allow it?"))) {
      return { lines: ["Nothing was allowed."], exitCode: 1 };
    }
    printed = true;
  }
  const decided = await devices.decide({ caller: acting.principal, code, choice: "allow" });
  const before = printed ? [] : [...acting.lines, ...shown];
  if (!decided.ok) return { lines: [...before, decided.message], exitCode: 1 };
  return {
    lines: [
      ...before,
      `Allowed the sign-in. Its token lasts ${request.tokenDays} days, and the other computer collects it now.`,
    ],
    exitCode: 0,
  };
}

/**
 * Run one `crewhaus access` verb. Bare `access`, `--help` and `-h` print usage.
 */
export async function runAccessCommand(
  argv: readonly string[],
  opts: AccessCommandOptions = {},
): Promise<AccessCommandResult> {
  const verb = argv[0] ?? "";
  if (verb === "" || verb === "--help" || verb === "-h" || verb === "help") {
    return { lines: ACCESS_USAGE_LINES, exitCode: 0 };
  }
  const rest = argv.slice(1);
  if (rest.includes("--help") || rest.includes("-h"))
    return { lines: ACCESS_USAGE_LINES, exitCode: 0 };
  const session = sessionFor(opts);
  switch (verb) {
    case "members":
      return membersVerb(session, rest);
    case "tokens":
      return tokensVerb(session, rest);
    case "invite":
      return inviteVerb(session, rest);
    case "grant":
      return grantVerb(session, rest);
    case "revoke":
      return revokeVerb(session, rest, opts);
    case "link":
      return linkVerb(session, rest);
    case "unlink":
      return unlinkVerb(session, rest);
    case "mint":
      return mintVerb(session, rest);
    case "approve":
      return approveVerb(session, rest, opts.confirm);
    case "sync":
      return syncVerb(session, rest);
    case "proxy":
      return proxyVerb(session, rest);
    default:
      throw new Error(
        `access: unknown verb "${verb}" (expected: ${Object.keys(CLI_FAMILY.sub).join(", ")})`,
      );
  }
}
