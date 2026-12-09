/**
 * Home's notifications: the ports `@crewhaus/attention/notifications` runs on, and the
 * views Home serves of them.
 *
 * - **Who is told.** Every active member in Home's access records, each through what their
 *   grants let them read (`authorize`), what Home's lists of who may decide name them for,
 *   and who they are in each harness's own records (read once per tick, and only for the
 *   harnesses where someone assigned or snoozed an item). With no access records, the one
 *   person told is Home's owner.
 * - **What each sees.** A person's in-app list is their own delivery ledger, read with their
 *   preferences as they stand now, so muting a group hides what was already delivered.
 *   Home's own block (rules, quiet hours, muted groups, the webhook and the mail server) is
 *   shared; the webhook's URL and the mail server's details are shown only to whoever
 *   manages Home's settings, and no secret is ever answered.
 * - **What each may send.** A test notice goes to the person who asks; Home's webhook is
 *   Home's, so only whoever manages Home's settings tests it. Tests are limited per person
 *   and sink. An email address is used only after its person enters the code Home mailed
 *   to it. A read-only personal token changes no preferences and sends nothing.
 * - **What leaves Home.** A harness is named by its registry slug, lower-kebab letters and
 *   digits, never by its spec's free-text name.
 * - **Secrets.** The webhook's signing secret and the mail server's password are kept under
 *   `<hangarRoot>/secrets/`, each read only after its path is found inside Home's folder and
 *   is no link.
 *
 * The CLI builds the same ports with Home stopped (`crewhaus notify`).
 */
import { randomInt } from "node:crypto";
import { lstatSync, readdirSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import { type AccessSnapshotRead, type DomainChecker, authorize } from "@crewhaus/access-control";
import type { HarnessAttention } from "@crewhaus/attention";
import {
  type DeliveryLine,
  type DigestContent,
  HOME_MEMBER,
  type HarnessSignal,
  type HomeNotifications,
  MAX_INAPP_DELIVERIES,
  MEMBERS_REL,
  type MemberRecord,
  NOTICE_SINKS,
  type NoticeSink,
  type NotificationPorts,
  type NotificationSenders,
  OS_NOTIFICATION_TITLE,
  OWNER_MEMBER,
  type PlanHarness,
  type PlanRecipient,
  type SendOutcome,
  type TickInput,
  type TickState,
  closedSlug,
  confirmEmail,
  confirmedEmailOf,
  createTickState,
  deliveredTo,
  deliveryCounts,
  digestPreview,
  effectiveMemberRecord,
  isNotificationKind,
  legacyKindOf,
  memberPatchProblem,
  noticeLabel,
  osNotifierArgv,
  patchedRecord,
  readMemberRecord,
  sendTestNotice,
  testLimit,
  withEmailCheck,
  writeMemberRecord,
} from "@crewhaus/attention/notifications";
import { type DecisionClass, isId, memberMayDecide } from "@crewhaus/control-contract";
import type { ApproverRead } from "@crewhaus/control-records";
import { createFileBackend } from "@crewhaus/secrets-manager";
import { standardSecretBytes } from "@crewhaus/tool-notify/sign";
import { resolveContained } from "@crewhaus/tool-safety/fs";
import type { Caller } from "./access";

/** A registered harness, as notifications name and group it. */
export type NotifiedHarness = {
  readonly id: string;
  readonly dir: string;
  readonly specName: string;
  readonly groups: readonly string[];
  /** The registry's slug; a notice carries it made lower-kebab, else the spec name's. */
  readonly slug?: string;
};

/** Whether Home keeps telling people with its window closed. */
export type NotificationService = {
  readonly present: boolean;
  readonly state: string;
  readonly note: string;
  readonly verb: string | null;
};

export type HomeNotificationsDeps = {
  readonly hangarRoot: string;
  readonly now: () => number;
  readonly onWarn?: (message: string) => void;
  /** Home's shared block, as its settings file holds it now. */
  readonly settings: () => HomeNotifications;
  /** Every registered harness whose directory is there. */
  readonly harnesses: () => readonly NotifiedHarness[];
  /** The fleet's conditions (a crash loop, a failed eval gate…), read on a tick only. */
  readonly signals?: () => readonly HarnessSignal[];
  /** One harness's items, folded with no viewer. */
  readonly attentionOf: (harness: NotifiedHarness, now: number) => HarnessAttention;
  /** Home's access records. */
  readonly access: () => AccessSnapshotRead;
  readonly domains?: ReadonlyMap<string, DomainChecker>;
  /** Who may decide on a harness, by its directory. */
  readonly approvers: (harnessDir: string) => ApproverRead;
  /** Who a principal is in a harness's own records, as its overlays name them. */
  readonly actorOf: (harnessDir: string, principal: string) => Promise<string | undefined>;
  /** The actor Home's owner is while Home has no access records. */
  readonly ownerLabel: string;
  readonly senders: NotificationSenders;
  /** `process.platform`, for the OS notifier. */
  readonly platform?: string;
  /** Home's page for what needs a person: it needs sign-in and carries no credential. */
  readonly link: () => string;
  readonly service?: () => NotificationService;
  /** Change Home's shared block; throws a sentence when a field is not well formed. */
  readonly updateSettings?: (patch: Readonly<Record<string, unknown>>) => void;
};

/** One person, as the routes and the CLI ask about them. */
export type NotifiedPerson = {
  /** A `prn_` id, or `owner` while Home has no access records. */
  readonly member: string;
  readonly owner: boolean;
  /** Whether they manage Home's settings, and so Home's webhook. */
  readonly manages: boolean;
};

/** One sink, whether it can carry a notice to a person now, and why not. */
export type SinkRow = {
  readonly sink: NoticeSink;
  readonly available: boolean;
  readonly reason: string | null;
  readonly note?: string;
};

/** One delivery as Home's list and its toasts show it. */
export type ShownDelivery = {
  readonly key: string;
  readonly kind: string;
  readonly harnessId: string;
  readonly specName: string;
  readonly label: string;
  readonly ref: string | null;
  readonly sinks: readonly NoticeSink[];
  readonly at: string;
};

/** Something a tick did not send to a person, with the reason. */
export type ShownSuppressed = {
  readonly key: string;
  readonly kind: string;
  readonly harnessId: string;
  readonly reason: string;
  /** Held by quiet hours, to go when they end; absent for a notice that is not sent. */
  readonly held?: true;
  readonly nextAllowed?: string;
};

/** A person's in-app list, and whether older entries were left out. */
export type ShownList = {
  readonly entries: ShownDelivery[];
  readonly truncated: boolean;
};

/** A refusal a route answers: its status and the sentence. */
export type NotifyRefusal = { readonly status: number; readonly message: string };

/** The webhook's signing secret, under `<hangarRoot>/secrets/`. */
export const WEBHOOK_SIGNING_SECRET = "notifications.webhook-signing";
/** The mail server's password, under `<hangarRoot>/secrets/`. */
export const SMTP_PASSWORD_SECRET = "notifications.smtp-password";
const SECRETS_REL = "secrets";

/** What a person who is not Home's owner hears about this computer's notifications. */
export const OS_OWNER_ONLY = "This computer: only the owner of the machine running Home";
/** What a person who does not manage Home's settings hears about Home's webhook. */
export const WEBHOOK_MANAGERS_ONLY =
  "Home's webhook is shared: only whoever manages Home's settings can test it";
/** What a read-only personal token hears when it asks to change or send anything here. */
export const READ_ONLY_TOKEN =
  "A read-only token cannot change notification preferences or send notices; sign in to Home instead";
/** Why an address that is not confirmed yet carries nothing. */
export const EMAIL_UNCONFIRMED =
  "confirm your address first: send a test to it, then enter the code it carries";
const NO_OS_NOTIFIER =
  "no OS notifier on this platform — macOS uses osascript and Linux notify-send; there is none this manager drives here";

/** How long a delivery stays in `delivered`: two of the console's polls. */
export const DELIVERED_KEPT_MS = 60_000;
const DAY_MS = 86_400_000;

// ---------------------------------------------------------------------------
// Secrets
// ---------------------------------------------------------------------------

export type NotificationSecrets = {
  /** Whether a value is kept. Reads only metadata. */
  has(name: string): boolean;
  /** The value, or `undefined` when none is kept, it is cleared, or its path is unsafe. */
  get(name: string): Promise<string | undefined>;
  /** Keep a value, or clear it with `null`. */
  set(
    name: string,
    value: string | null,
  ): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: string }>;
};

/** Home's notification secrets, kept by the secrets file backend under its folder. */
export function notificationSecrets(hangarRoot: string): NotificationSecrets {
  const backend = createFileBackend({ rootDir: join(hangarRoot, SECRETS_REL) });
  /** The secret's place: inside Home's folder, and no link. `absent` when nothing is there. */
  const placeOf = (name: string): "file" | "absent" | "unsafe" => {
    const at = resolveContained(hangarRoot, `${SECRETS_REL}/${name}`, { followLeaf: false });
    if (!at.ok) return at.code === "not-found" ? "absent" : "unsafe";
    let root: string;
    try {
      root = realpathSync(hangarRoot);
    } catch {
      return "unsafe";
    }
    const rel = relative(root, at.real);
    if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) return "unsafe";
    try {
      const stats = lstatSync(at.real);
      if (stats.isSymbolicLink() || !stats.isFile()) return "unsafe";
      return stats.size > 0 ? "file" : "absent";
    } catch {
      return "absent";
    }
  };
  return {
    has: (name) => placeOf(name) === "file",
    get: async (name) => {
      if (placeOf(name) !== "file") return undefined;
      try {
        const value = await backend.get(name);
        return value === "" ? undefined : value;
      } catch {
        return undefined;
      }
    },
    set: async (name, value) => {
      if (placeOf(name) === "unsafe") {
        return { ok: false, reason: "Home's secrets folder is not where it should be." };
      }
      // The file backend cannot remove a secret: an empty value is none.
      if (value === null && placeOf(name) === "absent") return { ok: true };
      try {
        await backend.rotate(name, { newValue: value ?? "" });
        return { ok: true };
      } catch (err) {
        return { ok: false, reason: err instanceof Error ? err.message : String(err) };
      }
    },
  };
}

/** Why a signing secret cannot be kept, or `undefined`. */
export function signingSecretProblem(value: string): string | undefined {
  try {
    if (standardSecretBytes(value).length < 16) {
      return "The signing secret is at least 16 bytes: a whsec_ secret, or a long random string.";
    }
  } catch (err) {
    return err instanceof Error ? `The signing secret: ${err.message}.` : "Not a signing secret.";
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Home's notifications
// ---------------------------------------------------------------------------

export type HomeNotificationsService = {
  /** What the tick runs on, and what it keeps between ticks. */
  readonly ports: NotificationPorts;
  readonly state: TickState;
  readonly secrets: NotificationSecrets;
  /** The person a caller is; `manages` is whether they hold `home.settings.manage`. */
  personOf(caller: Caller, manages: boolean): NotifiedPerson;
  /** Why a caller may change no preferences and send nothing (a read-only token), or `undefined`. */
  readOnlyRefusal(caller: Caller): NotifyRefusal | undefined;
  /** The person the access records name `principal`, for the CLI. */
  personNamed(principal: string | undefined): NotifiedPerson;
  /** A person's own preferences: theirs, or for Home's owner the record kept before access records. */
  recordOf(person: NotifiedPerson): MemberRecord | undefined;
  /** Where a notice can reach a person now, and why not. */
  sinkRows(person: NotifiedPerson): SinkRow[];
  /** A person's in-app list, with their preferences as they stand now. Reads only. */
  inApp(person: NotifiedPerson, canRead: (harness: string) => boolean): ShownList;
  /** What reached a person (and, for a settings manager, Home's webhook) in the last minute. */
  recent(
    person: NotifiedPerson,
    canRead: (harness: string) => boolean,
    withHome: boolean,
  ): ShownDelivery[];
  /** What the last tick held or did not send to a person. */
  suppressed(
    person: NotifiedPerson,
    canRead: (harness: string) => boolean,
    withHome: boolean,
  ): ShownSuppressed[];
  /** Why a write to a person's own preferences is refused, or `undefined`. Pure. */
  mineProblem(person: NotifiedPerson, raw: unknown): string | undefined;
  /**
   * Write a person's own preferences: the fields given replace, `null` clears. An
   * `emailCode` confirms their address; a wrong one is refused, and counted.
   */
  writeMine(
    person: NotifiedPerson,
    raw: Readonly<Record<string, unknown>>,
  ):
    | { readonly ok: true; readonly record: MemberRecord }
    | { readonly ok: false; readonly reason: string; readonly status?: number };
  /** Empty a person's in-app list. */
  clear(
    person: NotifiedPerson,
  ): { readonly ok: true } | { readonly ok: false; readonly reason: string };
  /** Why a test notice cannot go to a person on a sink now, or `undefined`. Reads only. */
  testRefusal(person: NotifiedPerson, sink: NoticeSink): NotifyRefusal | undefined;
  /**
   * Send a person one test notice on a sink. On email to an address not confirmed yet, the
   * notice carries a new code for it, and only the code's hash is kept.
   */
  sendTest(person: NotifiedPerson, sink: NoticeSink): Promise<SendOutcome>;
  /** A person's daily summary as it would go now. Writes nothing. */
  digest(person: NotifiedPerson): Promise<DigestContent | undefined>;
  /** Sent and failed counts for a person since `since`; `truncated` when they are a floor. */
  counts(
    person: NotifiedPerson,
    since: number,
  ): { readonly sent: number; readonly failed: number; readonly truncated: boolean };
  /** How many people have set their own preferences. Reads only. */
  recordCount(): number;
  /** How many people the tick tells. */
  recipientCount(): number;
  readonly service: () => NotificationService;
  /** Home's shared block as it stands. */
  settingsNow(): HomeNotifications;
  /** Change Home's shared block; throws a sentence when a field is not well formed. */
  updateSettings(patch: Readonly<Record<string, unknown>>): void;
};

const ALWAYS_SHOWN = new Set(["assigned", "escalated", "urgent", "digest", "test"]);

/** Home's notifications over its ports. */
export function createHomeNotifications(deps: HomeNotificationsDeps): HomeNotificationsService {
  const warn = deps.onWarn ?? (() => {});
  const platform = deps.platform ?? process.platform;
  const secrets = notificationSecrets(deps.hangarRoot);
  const state = createTickState();
  let lastRecipients = 0;
  let warnedUnreadable = false;

  const osCan = (): boolean =>
    deps.senders.os !== undefined &&
    osNotifierArgv(platform, OS_NOTIFICATION_TITLE, "probe") !== undefined;

  const ownerOfRead = (read: AccessSnapshotRead): string | undefined =>
    read.state === "present" ? read.snapshot.owner : undefined;
  /** Home has no access records yet: no file, or none that names an owner. */
  const unclaimed = (read: AccessSnapshotRead): boolean =>
    read.state === "absent" || (read.state === "present" && read.snapshot.owner === undefined);

  const personNamed = (principal: string | undefined): NotifiedPerson => {
    const read = deps.access();
    if (unclaimed(read)) return { member: OWNER_MEMBER, owner: true, manages: true };
    if (read.state !== "present") return { member: OWNER_MEMBER, owner: false, manages: false };
    if (principal === undefined || !isId("prn", principal)) {
      return { member: OWNER_MEMBER, owner: false, manages: false };
    }
    const manages = authorize(
      read.snapshot,
      { principal },
      "home.settings.manage",
      { scope: "home" },
      { now: deps.now(), ...(deps.domains !== undefined ? { domains: deps.domains } : {}) },
    ).allow;
    return { member: principal, owner: ownerOfRead(read) === principal, manages };
  };

  const personOf = (caller: Caller, manages: boolean): NotifiedPerson => {
    const member = isId("prn", caller.principal) ? caller.principal : OWNER_MEMBER;
    if (caller.actor === null) return { member, owner: true, manages };
    return { member, owner: ownerOfRead(deps.access()) === caller.principal, manages };
  };

  const readOnlyRefusal = (caller: Caller): NotifyRefusal | undefined => {
    const credential =
      caller.actor !== null && "credential" in caller.actor ? caller.actor.credential : undefined;
    if (credential === undefined) return undefined;
    const read = deps.access();
    const row =
      read.state === "present"
        ? read.snapshot.tokens.find((token) => token.id === credential)
        : undefined;
    return row?.readOnly === true ? { status: 403, message: READ_ONLY_TOKEN } : undefined;
  };

  const recordOf = (person: NotifiedPerson): MemberRecord | undefined =>
    effectiveMemberRecord(deps.hangarRoot, person.member, person.owner);

  /** The people a tick tells, each with what they may read and decide. */
  const recipientsOf = async (
    harnesses: readonly NotifiedHarness[],
    attention: readonly HarnessAttention[],
    now: number,
    only?: string,
  ): Promise<PlanRecipient[]> => {
    const read = deps.access();
    const byId = new Map(harnesses.map((h) => [h.id, h]));
    const projections = new Map<string, ApproverRead>();
    const approversOf = (harness: string): ApproverRead | undefined => {
      const h = byId.get(harness);
      if (h === undefined) return undefined;
      let found = projections.get(h.dir);
      if (found === undefined) {
        found = deps.approvers(h.dir);
        projections.set(h.dir, found);
      }
      return found;
    };
    // Only where someone assigned or snoozed an item does it matter who a person is there.
    const named = attention
      .filter((a) =>
        Object.values(a.overlays).some((o) => o.assignee !== undefined || o.snoozes !== undefined),
      )
      .flatMap((a) => {
        const h = byId.get(a.harness);
        return h === undefined ? [] : [h];
      });
    const actorsOf = async (principal: string): Promise<Map<string, string>> => {
      const out = new Map<string, string>();
      for (const h of named) {
        try {
          const actor = await deps.actorOf(h.dir, principal);
          if (actor !== undefined) out.set(h.id, actor);
        } catch {
          // Who they are there cannot be read: their snoozes and assignments there are not.
        }
      }
      return out;
    };
    if (read.state === "unreadable") {
      if (!warnedUnreadable) {
        warn(
          `notifications: Home's access records cannot be read, so no one is told (${read.reason})`,
        );
        warnedUnreadable = true;
      }
      return [];
    }
    warnedUnreadable = false;
    if (unclaimed(read) || read.state !== "present") {
      if (only !== undefined && only !== OWNER_MEMBER) return [];
      const actors = await actorsOf(deps.ownerLabel);
      return [
        {
          id: OWNER_MEMBER,
          owner: true,
          may: () => true,
          decides: () => true,
          actorOn: (h) => actors.get(h),
        },
      ];
    }
    const snapshot = read.snapshot;
    const out: PlanRecipient[] = [];
    for (const principal of snapshot.principals) {
      if (principal.kind !== "member" || principal.state !== "active") continue;
      if (only !== undefined && principal.id !== only) continue;
      const id = principal.id;
      const owner = snapshot.owner === id;
      const held = new Map<string, boolean>();
      const may = (permission: string, harness: string): boolean => {
        const key = `${permission}\u0000${harness}`;
        let allowed = held.get(key);
        if (allowed === undefined) {
          allowed = authorize(
            snapshot,
            { principal: id },
            permission,
            { scope: "harness", harness, groups: byId.get(harness)?.groups ?? [] },
            { now, ...(deps.domains !== undefined ? { domains: deps.domains } : {}) },
          ).allow;
          held.set(key, allowed);
        }
        return allowed;
      };
      const decides = (harness: string, requiredClass: DecisionClass): boolean => {
        const approvers = approversOf(harness);
        if (approvers?.state === "present") {
          return memberMayDecide(approvers.projection, id, requiredClass, now);
        }
        // No list of who decides: Home's owner decides, as everywhere else.
        return owner;
      };
      const actors = await actorsOf(id);
      out.push({ id, owner, may, decides, actorOn: (h) => actors.get(h) });
    }
    return out;
  };

  /** The one name a notice carries for a harness: never its spec's free text. */
  const noticeSlugOf = (h: NotifiedHarness): string => closedSlug(h.slug ?? h.specName);

  const planHarnesses = (harnesses: readonly NotifiedHarness[]): PlanHarness[] =>
    harnesses.map((h) => ({ id: h.id, slug: noticeSlugOf(h), groups: h.groups }));

  const foldAll = (harnesses: readonly NotifiedHarness[], now: number): HarnessAttention[] =>
    harnesses.flatMap((h) => {
      try {
        return [deps.attentionOf(h, now)];
      } catch (err) {
        warn(
          `notifications: the items of ${h.id} could not be read (${err instanceof Error ? err.message : String(err)})`,
        );
        return [];
      }
    });

  const reachOf = (current: HomeNotifications): TickInput["reach"] => ({
    os: osCan(),
    webhook: current.webhookUrl !== null && deps.senders.webhook !== undefined,
    email: current.smtp !== undefined && current.smtp !== null && deps.senders.email !== undefined,
    slack: deps.senders.slack !== undefined,
  });

  /** Home's webhook and mail server, with their secrets, as a tick or a test sends with. */
  const outsideOf = async (
    current: HomeNotifications,
  ): Promise<Pick<TickInput, "webhook" | "smtp">> => {
    const signing =
      current.webhookUrl !== null ? await secrets.get(WEBHOOK_SIGNING_SECRET) : undefined;
    const smtp = current.smtp ?? null;
    const login = smtp !== null ? await secrets.get(SMTP_PASSWORD_SECRET) : undefined;
    return {
      ...(current.webhookUrl !== null
        ? { webhook: { url: current.webhookUrl, ...(signing !== undefined ? { signing } : {}) } }
        : {}),
      ...(smtp !== null
        ? { smtp: { settings: smtp, ...(login !== undefined ? { login } : {}) } }
        : {}),
    };
  };

  const recordsOf = (recipients: readonly PlanRecipient[]): Map<string, MemberRecord> => {
    const records = new Map<string, MemberRecord>();
    for (const r of recipients) {
      const record = effectiveMemberRecord(deps.hangarRoot, r.id, r.owner);
      if (record !== undefined) records.set(r.id, record);
    }
    return records;
  };

  const gather = async (now: number): Promise<TickInput> => {
    const current = deps.settings();
    const harnesses = deps.harnesses();
    const attention = foldAll(harnesses, now);
    const recipients = await recipientsOf(harnesses, attention, now);
    lastRecipients = recipients.length;
    return {
      home: current,
      recipients,
      records: recordsOf(recipients),
      harnesses: planHarnesses(harnesses),
      attention,
      signals: deps.signals?.() ?? [],
      reach: reachOf(current),
      link: deps.link(),
      ...(await outsideOf(current)),
    };
  };

  const ports: NotificationPorts = {
    hangarRoot: deps.hangarRoot,
    gather,
    senders: deps.senders,
    platform,
    onWarn: warn,
  };

  const sinkRows = (person: NotifiedPerson): SinkRow[] => {
    const current = deps.settings();
    const record = recordOf(person);
    const os: SinkRow = !person.owner
      ? { sink: "os", available: false, reason: OS_OWNER_ONLY }
      : osCan()
        ? { sink: "os", available: true, reason: null }
        : { sink: "os", available: false, reason: NO_OS_NOTIFIER };
    const webhook: SinkRow = !person.manages
      ? { sink: "webhook", available: false, reason: WEBHOOK_MANAGERS_ONLY }
      : deps.senders.webhook === undefined
        ? {
            sink: "webhook",
            available: false,
            reason: "this manager was built with no webhook sink",
          }
        : current.webhookUrl === null
          ? { sink: "webhook", available: false, reason: "no webhook URL is configured" }
          : {
              sink: "webhook",
              available: true,
              reason: null,
              ...(secrets.has(WEBHOOK_SIGNING_SECRET)
                ? {}
                : { note: "unsigned: set a signing secret so a receiver can check each request" }),
            };
    const email: SinkRow =
      deps.senders.email === undefined
        ? { sink: "email", available: false, reason: "this manager was built with no mail sender" }
        : current.smtp === undefined || current.smtp === null
          ? {
              sink: "email",
              available: false,
              reason: "Home has no mail server set; whoever manages Home's settings can set one",
            }
          : typeof record?.sinks?.email !== "string"
            ? { sink: "email", available: false, reason: "add your email address first" }
            : confirmedEmailOf(record) === undefined
              ? { sink: "email", available: false, reason: EMAIL_UNCONFIRMED }
              : { sink: "email", available: true, reason: null };
    const slack: SinkRow =
      deps.senders.slack === undefined
        ? { sink: "slack", available: false, reason: "Connect Slack in Home first" }
        : { sink: "slack", available: true, reason: null };
    return [{ sink: "in-app", available: true, reason: null }, os, webhook, email, slack];
  };

  /** The registry's names and groups, for the words a list shows. */
  const registryOf = () => {
    const byId = new Map(deps.harnesses().map((h) => [h.id, h]));
    const slugOf = (ids: readonly string[]): string | null => {
      const names = ids.map((id) => {
        const h = byId.get(id);
        return h !== undefined ? noticeSlugOf(h) : id;
      });
      if (names.length === 0) return null;
      return names.length === 1 ? (names[0] as string) : `${names[0]} and ${names.length - 1} more`;
    };
    const groupsOf = (ids: readonly string[]): string[] => [
      ...new Set(ids.flatMap((id) => byId.get(id)?.groups ?? [])),
    ];
    return { slugOf, groupsOf };
  };

  const harnessesOfLine = (line: DeliveryLine): readonly string[] =>
    line.harnesses ?? (line.harness !== undefined ? [line.harness] : []);

  const shown = (
    line: DeliveryLine,
    sinks: readonly NoticeSink[],
    slugOf: (ids: readonly string[]) => string | null,
  ): ShownDelivery => {
    const harnesses = harnessesOfLine(line);
    const slug = slugOf(harnesses);
    return {
      key: `${line.reason}|${line.ref}${line.evidenceRev !== undefined ? `|${line.evidenceRev}` : ""}`,
      kind: legacyKindOf(line.reason, line.kind),
      harnessId: harnesses[0] ?? "",
      specName: slug ?? "",
      label: noticeLabel({ reason: line.reason, kind: line.kind, slug, member: line.member }),
      ref: line.ref,
      sinks,
      at: line.at,
    };
  };

  const visible = (line: DeliveryLine, canRead: (harness: string) => boolean): boolean =>
    harnessesOfLine(line).every((h) => canRead(h));

  /** Whether a person's preferences, as they stand now, still show a line. */
  const stillWanted = (
    line: DeliveryLine,
    record: MemberRecord | undefined,
    current: HomeNotifications,
    groupsOf: (ids: readonly string[]) => string[],
  ): boolean => {
    const harnesses = harnessesOfLine(line);
    const choices = harnesses.map((h) => record?.harnesses?.[h] ?? "all");
    if (choices.length > 0 && choices.every((c) => c === "off")) return false;
    if (ALWAYS_SHOWN.has(line.reason)) return true;
    if (choices.length > 0 && !choices.includes("all")) return false;
    const kind = line.reason === "decision" ? "approval-parked" : line.kind;
    if (!isNotificationKind(kind)) return true;
    const rule = current.rules.find((r) => r.kind === kind);
    const enabled = record?.rules?.find((r) => r.kind === kind)?.enabled ?? rule?.enabled ?? false;
    if (!enabled) return false;
    const muted = new Set([
      ...current.mutedGroups,
      ...(rule?.mutedGroups ?? []),
      ...(record?.mutedGroups ?? []),
    ]);
    return !groupsOf(harnesses).some((g) => muted.has(g));
  };

  const inApp = (person: NotifiedPerson, canRead: (harness: string) => boolean): ShownList => {
    const record = recordOf(person);
    const current = deps.settings();
    const { slugOf, groupsOf } = registryOf();
    const cleared = Date.parse(record?.inAppClearedAt ?? "");
    const read = deliveredTo(deps.hangarRoot, person.member, {
      limit: MAX_INAPP_DELIVERIES,
      ...(Number.isFinite(cleared) ? { after: cleared } : {}),
    });
    return {
      entries: read.lines
        .filter((line) => visible(line, canRead) && stillWanted(line, record, current, groupsOf))
        .map((line) => shown(line, ["in-app"], slugOf)),
      truncated: read.truncated,
    };
  };

  const recent = (
    person: NotifiedPerson,
    canRead: (harness: string) => boolean,
    withHome: boolean,
  ): ShownDelivery[] => {
    const after = deps.now() - DELIVERED_KEPT_MS;
    const { slugOf } = registryOf();
    const lines = [
      ...deliveredTo(deps.hangarRoot, person.member, { after, sinks: NOTICE_SINKS }).lines,
      ...(withHome
        ? deliveredTo(deps.hangarRoot, HOME_MEMBER, { after, sinks: ["webhook"] }).lines
        : []),
    ].filter((line) => visible(line, canRead));
    // One delivery per notice and tick, with every sink that carried it.
    const grouped = new Map<string, { line: DeliveryLine; sinks: Set<NoticeSink> }>();
    for (const line of lines) {
      const key = [line.reason, line.kind, line.ref, line.evidenceRev ?? "", line.at].join("|");
      const found = grouped.get(key);
      if (found === undefined) grouped.set(key, { line, sinks: new Set([line.sink]) });
      else found.sinks.add(line.sink);
    }
    return [...grouped.values()]
      .sort((a, b) => (a.line.at < b.line.at ? 1 : a.line.at > b.line.at ? -1 : 0))
      .map(({ line, sinks }) =>
        shown(
          line,
          NOTICE_SINKS.filter((s) => sinks.has(s)),
          slugOf,
        ),
      );
  };

  const suppressed = (
    person: NotifiedPerson,
    canRead: (harness: string) => boolean,
    withHome: boolean,
  ): ShownSuppressed[] => {
    const last = state.last;
    if (last === undefined) return [];
    const mine = (member: string): boolean =>
      member === person.member || (withHome && member === HOME_MEMBER);
    const readable = (harness: string | null | undefined): boolean =>
      harness === null || harness === undefined || canRead(harness);
    return [
      ...last.suppressed
        .filter((s) => mine(s.member) && readable(s.harness))
        .map((s) => ({ key: s.key, kind: s.kind, harnessId: s.harness ?? "", reason: s.reason })),
      ...last.heldRows
        .filter(
          (h) =>
            mine(h.member) &&
            (h.harnesses ?? (h.harness !== undefined ? [h.harness] : [])).every(readable),
        )
        .map((h) => ({
          key: h.key,
          kind: legacyKindOf(h.reason, h.kind),
          harnessId: h.harness ?? h.harnesses?.[0] ?? "",
          reason: "quiet-hours",
          held: true as const,
          ...(h.nextAllowed !== undefined ? { nextAllowed: h.nextAllowed } : {}),
        })),
    ];
  };

  const mineProblem = (person: NotifiedPerson, raw: unknown): string | undefined =>
    memberPatchProblem(raw, { owner: person.owner });

  const writeMine = (
    person: NotifiedPerson,
    raw: Readonly<Record<string, unknown>>,
  ):
    | { readonly ok: true; readonly record: MemberRecord }
    | { readonly ok: false; readonly reason: string; readonly status?: number } => {
    const now = deps.now();
    const { emailCode, ...fields } = raw;
    let next = patchedRecord(recordOf(person), fields as Parameters<typeof patchedRecord>[1], now);
    if (typeof emailCode === "string") {
      const confirmed = confirmEmail(next, person.member, emailCode, now);
      if (!confirmed.ok) {
        // A wrong code is counted, so guessing ends; the rest of the write is not kept.
        if (confirmed.record !== undefined) {
          writeMemberRecord(deps.hangarRoot, person.member, confirmed.record);
        }
        return { ok: false, reason: confirmed.reason, status: 400 };
      }
      next = confirmed.record;
    }
    return writeMemberRecord(deps.hangarRoot, person.member, next);
  };

  const clear = (person: NotifiedPerson) => {
    const written = writeMine(person, { inAppClearedAt: new Date(deps.now()).toISOString() });
    return written.ok ? { ok: true as const } : written;
  };

  const testRefusal = (person: NotifiedPerson, sink: NoticeSink): NotifyRefusal | undefined => {
    if (sink === "os" && !person.owner) return { status: 403, message: OS_OWNER_ONLY };
    if (sink === "webhook" && !person.manages) {
      return { status: 403, message: WEBHOOK_MANAGERS_ONLY };
    }
    const row = sinkRows(person).find((r) => r.sink === sink);
    if (row === undefined) return { status: 400, message: `There is no ${sink} sink.` };
    // An address waiting for its code: the test is what carries the code to it.
    const confirming = sink === "email" && row.reason === EMAIL_UNCONFIRMED;
    if (!row.available && !confirming) {
      return { status: 409, message: row.reason ?? `${sink} is not available.` };
    }
    const limit = testLimit(deps.hangarRoot, person.member, sink, deps.now());
    return limit !== undefined ? { status: 429, message: limit } : undefined;
  };

  const sendTest = async (person: NotifiedPerson, sink: NoticeSink): Promise<SendOutcome> => {
    const now = deps.now();
    const current = deps.settings();
    let record = recordOf(person);
    const input = (): TickInput => ({
      home: current,
      recipients: [],
      records: new Map(record !== undefined ? [[person.member, record]] : []),
      harnesses: [],
      attention: [],
      signals: [],
      reach: reachOf(current),
      link: deps.link(),
    });
    const outside = await outsideOf(current);
    const address = record?.sinks?.email;
    if (
      sink === "email" &&
      record !== undefined &&
      typeof address === "string" &&
      confirmedEmailOf(record) === undefined
    ) {
      const limit = testLimit(deps.hangarRoot, person.member, sink, now);
      if (limit !== undefined) return { state: "limited", error: limit };
      const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
      const kept = writeMemberRecord(
        deps.hangarRoot,
        person.member,
        withEmailCheck(record, person.member, address, code, now),
      );
      if (!kept.ok) return { state: "failed", attempt: 0, error: kept.reason };
      record = kept.record;
      return await sendTestNotice(ports, { ...input(), ...outside }, person.member, sink, now, {
        label: `Your code to confirm this address for Home's notifications: ${code}`,
        confirmTo: address,
      });
    }
    return await sendTestNotice(ports, { ...input(), ...outside }, person.member, sink, now);
  };

  const digest = async (person: NotifiedPerson): Promise<DigestContent | undefined> => {
    const now = deps.now();
    const current = deps.settings();
    const harnesses = deps.harnesses();
    const attention = foldAll(harnesses, now);
    const recipients = await recipientsOf(harnesses, attention, now, person.member);
    return digestPreview(
      {
        now,
        home: current,
        recipients,
        records: recordsOf(recipients),
        harnesses: planHarnesses(harnesses),
        attention,
        signals: [],
        reach: reachOf(current),
      },
      person.member,
    );
  };

  const recordCount = (): number => {
    const at = resolveContained(deps.hangarRoot, MEMBERS_REL);
    if (!at.ok) return 0;
    try {
      return readdirSync(at.real).filter((name) => {
        const id = name.endsWith(".json") ? name.slice(0, -5) : "";
        return id !== "" && readMemberRecord(deps.hangarRoot, id).state === "present";
      }).length;
    } catch {
      return 0;
    }
  };

  return {
    ports,
    state,
    secrets,
    personOf,
    readOnlyRefusal,
    personNamed,
    recordOf,
    sinkRows,
    inApp,
    recent,
    suppressed,
    mineProblem,
    writeMine,
    clear,
    testRefusal,
    sendTest,
    digest,
    counts: (person, since) => deliveryCounts(deps.hangarRoot, person.member, since),
    recordCount,
    recipientCount: () => lastRecipients,
    settingsNow: () => deps.settings(),
    updateSettings: (patch) => {
      if (deps.updateSettings === undefined)
        throw new Error("Home's settings cannot be changed here.");
      deps.updateSettings(patch);
    },
    service:
      deps.service ??
      (() => ({
        present: false,
        state: "absent",
        note: "Install the service to get notifications while Home's window is closed",
        verb: "crewhaus hangar install",
      })),
  };
}

/**
 * A person's own preferences as they read them back: no bookkeeping fields, and, beside an
 * email address, whether it is confirmed.
 */
export function mineOf(record: MemberRecord | undefined): Record<string, unknown> {
  if (record === undefined) return {};
  const {
    v: _v,
    updatedAt: _at,
    inAppClearedAt: _cleared,
    emailConfirmed: _confirmed,
    emailCheck: _check,
    ...mine
  } = record;
  return typeof mine.sinks?.email === "string"
    ? { ...mine, emailConfirmed: confirmedEmailOf(record) !== undefined }
    : mine;
}

/** Sent and failed counts for the last day. */
export function lastDay(service: HomeNotificationsService, person: NotifiedPerson, now: number) {
  return service.counts(person, now - DAY_MS);
}
