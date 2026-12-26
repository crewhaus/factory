/**
 * What notifications keep under the Hangar root:
 *
 * - **Each person's own preferences**, `notifications/members/<id>.json`, `<id>` a `prn_`
 *   id, or `owner` when Home has no access records. Rewritten whole (temp, then rename),
 *   0600, read contained to the Hangar root with no link followed, at most 16 KiB, unknown
 *   keys dropped. A person without a file has Home's rules as they are.
 * - **What was sent**, one segmented ledger per person under `notifications/delivered/<id>`
 *   (`home` for Home's webhook), so one person's notices never crowd out another's: one
 *   line per send attempt with ids, codes and times only (never a title, a label, an input,
 *   a question or an address), and the claims, shared by all, that count its attempts and
 *   end them once one worked: `try/<notice>-<n>` before attempt `n`, `sent/<notice>` after a
 *   send that worked. Beside them, what Home remembers between ticks: `state/<key>` for a
 *   condition while it holds, `level/…` for how its count moved and `held/…` for a daily
 *   summary quiet hours hold (`episodes.ts`), and `quota/…` for each test notice a person
 *   sends in a day.
 * - **An email address is used only once confirmed**: Home mails a code to a new address
 *   (as that person's test notice, so the test limits hold), keeps only the code's hash,
 *   and uses the address only after its person enters the code.
 *
 * A notice's id is the first 32 hex digits of SHA-256 over
 * `v1|<reason>|<reason key>|<member>|<sink>`, so the same notice for the same person on the
 * same sink is the same id after any restart.
 */
import { createHash } from "node:crypto";
import { join } from "node:path";
import { isId } from "@crewhaus/control-contract";
import type { Ledger } from "@crewhaus/control-records";
import { type QuietSchedule, validateSchedule } from "@crewhaus/tool-notify/quiet";
import { isValidAddress } from "@crewhaus/tool-notify/smtp";
import { ensureDirContained, openForReadSync, writeFileSafe } from "@crewhaus/tool-safety/fs";
import {
  type NotificationKind,
  type NotificationRule,
  type QuietHours,
  isNotificationKind,
} from "./legacy";

// ---------------------------------------------------------------------------
// Vocabularies
// ---------------------------------------------------------------------------

/** Why a person is told. */
export const NOTICE_REASONS = [
  "decision",
  "assigned",
  "escalated",
  "urgent",
  "signal",
  "digest",
  "test",
] as const;
export type NoticeReason = (typeof NOTICE_REASONS)[number];

/** Where a notice can go. `os`, `webhook` and `email` leave Home; `in-app` and `slack` are ids only. */
export const NOTICE_SINKS = ["in-app", "os", "webhook", "email", "slack"] as const;
export type NoticeSink = (typeof NOTICE_SINKS)[number];

/** The reasons that go out whatever a rule says, and past a group mute. */
export const ALWAYS_TOLD: ReadonlySet<NoticeReason> = new Set(["assigned", "escalated", "urgent"]);

/** The reasons `letUrgentThrough` lets past quiet hours. */
export const URGENT_REASONS: ReadonlySet<NoticeReason> = new Set([
  "decision",
  "assigned",
  "escalated",
  "urgent",
]);

/** The member a Home-wide webhook notice is planned for. */
export const HOME_MEMBER = "home";

/** The record name for the one recipient of a Home with no access records. */
export const OWNER_MEMBER = "owner";

/** The longest harness name a notice carries. */
export const NOTICE_SLUG_MAX = 64;

/**
 * A harness's name as a notice carries it: lower-kebab letters and digits only, at most
 * {@link NOTICE_SLUG_MAX} characters, never starting with a dash. Whatever a spec's
 * `name:` says, a notice shows only this. Pure.
 */
export function closedSlug(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+/, "")
    .slice(0, NOTICE_SLUG_MAX)
    .replace(/-+$/, "");
  return slug === "" ? "harness" : slug;
}

/**
 * The one name a notice carries for a harness: its registry slug made lower-kebab, else its
 * id as it is. The registry keeps a row's slug as it finds it, so anything but text with a
 * letter or a digit in it is no slug. Pure.
 */
export function harnessNameOf(id: string, slug: unknown): string {
  return typeof slug === "string" && /[a-z0-9]/i.test(slug) ? closedSlug(slug) : id;
}

/** How a person hears about one harness. */
export const HARNESS_CHOICES = ["all", "digest", "off"] as const;
export type HarnessChoice = (typeof HARNESS_CHOICES)[number];

// ---------------------------------------------------------------------------
// Home's shared settings
// ---------------------------------------------------------------------------

/** How Home talks to its mail server. `none` only for a server on this computer. */
export const SMTP_SECURITY = ["tls", "starttls", "none"] as const;
export type SmtpSecurity = (typeof SMTP_SECURITY)[number];

/** Home's mail server, without its password (kept as a secret, never here). */
export type SmtpSettings = {
  readonly host: string;
  readonly port: number;
  readonly from: string;
  readonly security: SmtpSecurity;
  readonly username?: string;
};

/** Home's notification block, shared by everyone, as its settings file holds it. */
export type HomeNotifications = {
  readonly rules: readonly NotificationRule[];
  readonly quietHours: QuietHours;
  readonly mutedGroups: readonly string[];
  readonly webhookUrl: string | null;
  /**
   * Why the webhook URL Home's settings file holds is not used, as a sentence that never
   * quotes it. `webhookUrl` is then null, so nothing is sent there.
   */
  readonly webhookProblem?: string;
  readonly smtp?: SmtpSettings | null;
};

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

/** Whether a mail host is this computer. */
export function isLoopbackHost(host: string): boolean {
  const h = host.toLowerCase();
  return LOOPBACK_HOSTS.has(h) || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h);
}

const HOST_RE =
  /^(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)*[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$|^\[?[0-9A-Fa-f:.]+\]?$/;

/** Home's mail server as given, checked; a problem as a sentence. `null` clears it. */
export function smtpSettingsOf(raw: unknown): SmtpSettings | null | { readonly problem: string } {
  if (raw === null) return null;
  if (!isRecord(raw)) return { problem: "smtp is an object, or null to clear it." };
  const host = raw["host"];
  const port = raw["port"];
  const from = raw["from"];
  const security = raw["security"];
  const username = raw["username"];
  if (typeof host !== "string" || host.length > 253 || !HOST_RE.test(host)) {
    return { problem: "smtp.host is a host name." };
  }
  if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65_535) {
    return { problem: "smtp.port is a port number from 1 to 65535." };
  }
  if (typeof from !== "string" || from.length > 254 || !isValidAddress(from)) {
    return { problem: "smtp.from is one email address." };
  }
  if (!(SMTP_SECURITY as readonly unknown[]).includes(security)) {
    return { problem: `smtp.security is one of: ${SMTP_SECURITY.join(", ")}.` };
  }
  if (security === "none" && !isLoopbackHost(host)) {
    return {
      problem:
        "smtp.security none is only for a mail server on this computer; use tls or starttls.",
    };
  }
  if (username !== undefined && (typeof username !== "string" || username.length > 254)) {
    return { problem: "smtp.username is a short string." };
  }
  return {
    host,
    port,
    from,
    security: security as SmtpSecurity,
    ...(typeof username === "string" && username !== "" ? { username } : {}),
  };
}

// ---------------------------------------------------------------------------
// One person's record
// ---------------------------------------------------------------------------

/** A person's own notification preferences, on top of Home's. */
export type MemberRecord = {
  readonly v: 1;
  readonly updatedAt: string;
  /** Turn a Home rule on or off for this person only. */
  readonly rules?: ReadonlyArray<{ readonly kind: NotificationKind; readonly enabled: boolean }>;
  readonly mutedGroups?: readonly string[];
  readonly harnesses?: Readonly<Record<string, HarnessChoice>>;
  readonly quiet?: QuietSchedule | null;
  /** Decisions, assignments, escalations and urgent items pass the person's quiet hours. */
  readonly letUrgentThrough?: boolean;
  /** A daily summary at `at` (`HH:MM`) in `timezone`; `null` or absent sends none. */
  readonly digest?: { readonly at: string; readonly timezone: string } | null;
  readonly sinks?: {
    /** This computer: the owner only. `false` turns it off even where Home's rule names it. */
    readonly os?: boolean;
    /** One address, shown only to its owner, used only once confirmed. */
    readonly email?: string | null;
    readonly slack?: boolean;
  };
  /** The person cleared their in-app list at this time. */
  readonly inAppClearedAt?: string;
  /** The address its person confirmed with a code Home mailed to it. */
  readonly emailConfirmed?: string;
  /** The code Home last mailed to `sinks.email`, kept only as its hash, until it is entered. */
  readonly emailCheck?: EmailCheck;
};

/** A confirmation code in flight: the address it went to, its hash, when, and wrong tries. */
export type EmailCheck = {
  readonly address: string;
  readonly hash: string;
  readonly at: string;
  readonly tries: number;
};

/** What a write to a person's record may set: their preferences, never Home's bookkeeping. */
export type MemberPatch = Partial<
  Omit<MemberRecord, "v" | "updatedAt" | "emailConfirmed" | "emailCheck">
>;

/** How long a mailed code can be entered. */
export const EMAIL_CODE_TTL_MS = 60 * 60_000;
/** Wrong codes allowed before a new one has to be sent. */
export const EMAIL_CODE_TRIES = 5;

/** A person's email address when they confirmed it, else `undefined`. Pure. */
export function confirmedEmailOf(record: MemberRecord | undefined): string | undefined {
  const address = record?.sinks?.email;
  return typeof address === "string" && record?.emailConfirmed === address ? address : undefined;
}

/** A code's hash, bound to the person and the address it was mailed to. Pure. */
export function emailCodeHash(member: string, address: string, code: string): string {
  return createHash("sha256")
    .update(`v1|email|${member}|${address.toLowerCase()}|${code}`, "utf8")
    .digest("hex");
}

/** A record holding a newly mailed code for its address. Pure. */
export function withEmailCheck(
  record: MemberRecord,
  member: string,
  address: string,
  code: string,
  now: number,
): MemberRecord {
  return {
    ...record,
    emailCheck: {
      address,
      hash: emailCodeHash(member, address, code),
      at: new Date(now).toISOString(),
      tries: 0,
    },
  };
}

export type EmailConfirmation =
  | { readonly ok: true; readonly record: MemberRecord }
  | {
      readonly ok: false;
      readonly reason: string;
      /** The record with this wrong try counted, to keep; absent when nothing changes. */
      readonly record?: MemberRecord;
    };

/** Confirm a person's address with the code they entered. Pure. */
export function confirmEmail(
  record: MemberRecord | undefined,
  member: string,
  code: string,
  now: number,
): EmailConfirmation {
  const address = record?.sinks?.email;
  const check = record?.emailCheck;
  if (record === undefined || typeof address !== "string") {
    return { ok: false, reason: "Add your email address first." };
  }
  if (record.emailConfirmed === address) return { ok: true, record };
  if (check === undefined || check.address !== address) {
    return { ok: false, reason: "Send a test to your email first: it carries your code." };
  }
  const age = now - Date.parse(check.at);
  if (!(age >= 0 && age <= EMAIL_CODE_TTL_MS) || check.tries >= EMAIL_CODE_TRIES) {
    return {
      ok: false,
      reason: "That code has expired. Send another test to your email for a new one.",
    };
  }
  if (emailCodeHash(member, address, code) !== check.hash) {
    return {
      ok: false,
      reason: "That code does not match the last one Home sent.",
      record: { ...record, emailCheck: { ...check, tries: check.tries + 1 } },
    };
  }
  const { emailCheck: _done, ...rest } = record;
  return { ok: true, record: { ...rest, emailConfirmed: address } };
}

/** The largest record kept. */
export const MEMBER_RECORD_MAX_BYTES = 16 * 1024;

/** Where people's records are, relative to the Hangar root. */
export const MEMBERS_REL = join("notifications", "members");

const MAX_LIST = 200;
const CLOCK_RE = /^([01][0-9]|2[0-3]):[0-5][0-9]$/;
const EMAIL_CODE_RE = /^[0-9]{6}$/;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** Whether `id` names a record: a `prn_` id, or `owner`. */
export function isMemberRecordId(id: unknown): id is string {
  return id === OWNER_MEMBER || isId("prn", id);
}

/** Whether `name` is an IANA time zone this runtime knows. */
export function isTimeZone(name: unknown): name is string {
  if (typeof name !== "string" || name === "" || name.length > 64) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: name });
    return true;
  } catch {
    return false;
  }
}

const groupList = (raw: unknown): string[] | undefined =>
  Array.isArray(raw)
    ? [
        ...new Set(
          raw.filter((g): g is string => typeof g === "string" && g !== "" && g.length <= 64),
        ),
      ]
        .slice(0, MAX_LIST)
        .sort()
    : undefined;

function quietOf(raw: unknown): QuietSchedule | null | undefined {
  if (raw === null) return null;
  if (!isRecord(raw) || !isTimeZone(raw["timezone"]) || !Array.isArray(raw["quietWindows"])) {
    return undefined;
  }
  const windows = raw["quietWindows"].flatMap((w) => {
    if (!isRecord(w) || typeof w["start"] !== "string" || typeof w["end"] !== "string") return [];
    const days = Array.isArray(w["days"])
      ? w["days"].filter((d): d is string => typeof d === "string")
      : undefined;
    return [
      {
        start: w["start"],
        end: w["end"],
        ...(days !== undefined && days.length > 0 ? { days } : {}),
      },
    ];
  });
  const blackout = Array.isArray(raw["blackoutDates"])
    ? raw["blackoutDates"].filter(
        (d): d is string => typeof d === "string" && /^\d{4}-\d{2}-\d{2}$/.test(d),
      )
    : [];
  const schedule = {
    timezone: raw["timezone"],
    quietWindows: windows.slice(0, 14),
    ...(blackout.length > 0 ? { blackoutDates: blackout.slice(0, 60) } : {}),
  } as QuietSchedule;
  return validateSchedule(schedule) === null ? schedule : undefined;
}

function digestOf(raw: unknown): MemberRecord["digest"] | undefined {
  if (raw === null) return null;
  if (!isRecord(raw)) return undefined;
  const at = raw["at"];
  const timezone = raw["timezone"];
  return typeof at === "string" && CLOCK_RE.test(at) && isTimeZone(timezone)
    ? { at, timezone }
    : undefined;
}

function sinksOf(raw: unknown): MemberRecord["sinks"] | undefined {
  if (!isRecord(raw)) return undefined;
  const email = raw["email"];
  return {
    ...(typeof raw["os"] === "boolean" ? { os: raw["os"] } : {}),
    ...(email === null || email === ""
      ? { email: null }
      : typeof email === "string" && email.length <= 254 && isValidAddress(email)
        ? { email }
        : {}),
    ...(typeof raw["slack"] === "boolean" ? { slack: raw["slack"] } : {}),
  };
}

function emailCheckOf(raw: unknown): EmailCheck | undefined {
  if (!isRecord(raw)) return undefined;
  const { address, hash, at, tries } = raw;
  return typeof address === "string" &&
    address.length <= 254 &&
    typeof hash === "string" &&
    /^[0-9a-f]{64}$/.test(hash) &&
    typeof at === "string" &&
    Number.isFinite(Date.parse(at)) &&
    typeof tries === "number" &&
    Number.isInteger(tries) &&
    tries >= 0
    ? { address, hash, at, tries }
    : undefined;
}

function harnessesOf(raw: unknown): Record<string, HarnessChoice> | undefined {
  if (!isRecord(raw)) return undefined;
  const out: Record<string, HarnessChoice> = {};
  for (const [id, choice] of Object.entries(raw).slice(0, MAX_LIST)) {
    if (isId("hrn", id) && (HARNESS_CHOICES as readonly unknown[]).includes(choice)) {
      out[id] = choice as HarnessChoice;
    }
  }
  return out;
}

function rulesOf(raw: unknown): MemberRecord["rules"] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const byKind = new Map<NotificationKind, boolean>();
  for (const item of raw) {
    if (
      isRecord(item) &&
      isNotificationKind(item["kind"]) &&
      typeof item["enabled"] === "boolean"
    ) {
      byKind.set(item["kind"], item["enabled"]);
    }
  }
  return [...byKind.entries()].map(([kind, enabled]) => ({ kind, enabled }));
}

/**
 * The fields of a record (or a patch) that are well formed, and nothing else: unknown keys
 * and malformed values are dropped. Pure.
 */
export function cleanMemberFields(raw: Readonly<Record<string, unknown>>): MemberPatch {
  return cleanFields(raw);
}

/** A stored record's fields: a person's own, and Home's bookkeeping beside them. Pure. */
function cleanRecordFields(
  raw: Readonly<Record<string, unknown>>,
): Omit<MemberRecord, "v" | "updatedAt"> {
  const confirmed = raw["emailConfirmed"];
  const check = emailCheckOf(raw["emailCheck"]);
  return {
    ...cleanFields(raw),
    ...(typeof confirmed === "string" && confirmed.length <= 254
      ? { emailConfirmed: confirmed }
      : {}),
    ...(check !== undefined ? { emailCheck: check } : {}),
  };
}

function cleanFields(raw: Readonly<Record<string, unknown>>): MemberPatch {
  const rules = rulesOf(raw["rules"]);
  const mutedGroups = groupList(raw["mutedGroups"]);
  const harnesses = harnessesOf(raw["harnesses"]);
  const quiet = quietOf(raw["quiet"]);
  const digest = digestOf(raw["digest"]);
  const sinks = sinksOf(raw["sinks"]);
  const cleared = raw["inAppClearedAt"];
  return {
    ...(rules !== undefined ? { rules } : {}),
    ...(mutedGroups !== undefined ? { mutedGroups } : {}),
    ...(harnesses !== undefined ? { harnesses } : {}),
    ...(quiet !== undefined ? { quiet } : {}),
    ...(typeof raw["letUrgentThrough"] === "boolean"
      ? { letUrgentThrough: raw["letUrgentThrough"] }
      : {}),
    ...(digest !== undefined ? { digest } : {}),
    ...(sinks !== undefined ? { sinks } : {}),
    ...(typeof cleared === "string" && Number.isFinite(Date.parse(cleared))
      ? { inAppClearedAt: new Date(Date.parse(cleared)).toISOString() }
      : {}),
  };
}

/**
 * Why a person's write is refused, as a sentence, or `undefined`: each field present must
 * be well formed (a field set to `null` clears it), and only Home's owner may turn on this
 * computer's notifications. Pure.
 */
export function memberPatchProblem(
  raw: unknown,
  who: { readonly owner: boolean },
): string | undefined {
  if (!isRecord(raw)) return "mine is an object.";
  const known = new Set([
    "rules",
    "mutedGroups",
    "harnesses",
    "quiet",
    "letUrgentThrough",
    "digest",
    "sinks",
    "emailCode",
  ]);
  for (const key of Object.keys(raw)) {
    if (!known.has(key)) return `mine.${key} is not a preference.`;
  }
  const code = raw["emailCode"];
  if (code !== undefined && (typeof code !== "string" || !EMAIL_CODE_RE.test(code))) {
    return "mine.emailCode is the six digits Home mailed to you.";
  }
  const cleaned = cleanMemberFields(raw);
  const check = (field: keyof MemberPatch, sentence: string): string | undefined =>
    Object.hasOwn(raw, field) && !Object.hasOwn(cleaned, field) ? sentence : undefined;
  const problem =
    check("rules", "mine.rules is a list of {kind, enabled}.") ??
    check("mutedGroups", "mine.mutedGroups is a list of group names.") ??
    check("harnesses", "mine.harnesses maps harness ids to all, digest or off.") ??
    check(
      "quiet",
      "mine.quiet is {timezone, quietWindows: [{start, end, days?}]} in an IANA time zone, or null.",
    ) ??
    check("letUrgentThrough", "mine.letUrgentThrough is true or false.") ??
    check("digest", "mine.digest is {at: HH:MM, timezone} in an IANA time zone, or null.") ??
    check("sinks", "mine.sinks is an object.");
  if (problem !== undefined) return problem;
  const sinks = raw["sinks"];
  if (isRecord(sinks)) {
    const email = sinks["email"];
    if (email !== undefined && email !== null && email !== "" && cleaned.sinks?.email !== email) {
      return "mine.sinks.email is one email address.";
    }
    if (sinks["os"] === true && !who.owner) {
      return "This computer: only the owner of the machine running Home";
    }
  }
  return undefined;
}

/**
 * A record with `patch` on top: each preference given replaces, `null` clears. Home's
 * bookkeeping is never taken from a patch; a code in flight for an address the patch
 * changes is dropped. Pure.
 */
export function patchedRecord(
  current: MemberRecord | undefined,
  patch: MemberPatch,
  now: number,
): MemberRecord {
  const merged: Record<string, unknown> = { ...(current ?? {}) };
  for (const [key, value] of Object.entries(cleanFields(patch as Record<string, unknown>))) {
    if (key === "sinks" && isRecord(value)) {
      merged["sinks"] = { ...(isRecord(merged["sinks"]) ? merged["sinks"] : {}), ...value };
    } else {
      merged[key] = value;
    }
  }
  const cleaned = cleanRecordFields(merged);
  const { emailCheck, ...rest } = cleaned;
  const keepCheck = emailCheck !== undefined && emailCheck.address === cleaned.sinks?.email;
  return {
    ...rest,
    ...(keepCheck ? { emailCheck } : {}),
    v: 1,
    updatedAt: new Date(now).toISOString(),
  };
}

export type MemberRecordRead =
  | { readonly state: "present"; readonly record: MemberRecord }
  | { readonly state: "absent" }
  | { readonly state: "unreadable"; readonly reason: string };

const recordRel = (id: string): string => join(MEMBERS_REL, `${id}.json`);

/**
 * A person's record, read contained to the Hangar root with no link followed: absent when
 * there is none, unreadable (and so Home's rules alone) when it is larger than 16 KiB or not
 * a record. Writes nothing.
 */
export function readMemberRecord(hangarRoot: string, id: string): MemberRecordRead {
  if (!isMemberRecordId(id)) return { state: "unreadable", reason: "not a member id" };
  const read = openForReadSync(hangarRoot, recordRel(id), {
    maxBytes: MEMBER_RECORD_MAX_BYTES,
    followLeafSymlink: false,
  });
  if (!read.ok) {
    return read.code === "not-found"
      ? { state: "absent" }
      : { state: "unreadable", reason: read.reason };
  }
  if (read.truncated) return { state: "unreadable", reason: "larger than 16 KiB" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(read.text);
  } catch {
    return { state: "unreadable", reason: "not JSON" };
  }
  if (!isRecord(parsed) || parsed["v"] !== 1)
    return { state: "unreadable", reason: "not a record" };
  const updatedAt = parsed["updatedAt"];
  return {
    state: "present",
    record: {
      ...cleanRecordFields(parsed),
      v: 1,
      updatedAt:
        typeof updatedAt === "string" && Number.isFinite(Date.parse(updatedAt))
          ? updatedAt
          : new Date(0).toISOString(),
    },
  };
}

/**
 * The record that applies to a recipient: their own; for Home's owner under a `prn_` id
 * with none of their own, the `owner` record kept from before Home had access records.
 */
export function effectiveMemberRecord(
  hangarRoot: string,
  id: string,
  owner: boolean,
): MemberRecord | undefined {
  const own = readMemberRecord(hangarRoot, id);
  if (own.state === "present") return own.record;
  if (owner && id !== OWNER_MEMBER && own.state === "absent") {
    const kept = readMemberRecord(hangarRoot, OWNER_MEMBER);
    if (kept.state === "present") return kept.record;
  }
  return undefined;
}

export type MemberRecordWrite =
  | { readonly ok: true; readonly record: MemberRecord }
  | { readonly ok: false; readonly reason: string };

/** Write a person's record whole: 0600, temp then rename, never through a link. */
export function writeMemberRecord(
  hangarRoot: string,
  id: string,
  record: MemberRecord,
): MemberRecordWrite {
  if (!isMemberRecordId(id)) return { ok: false, reason: "not a member id" };
  const text = `${JSON.stringify(record)}\n`;
  if (Buffer.byteLength(text) > MEMBER_RECORD_MAX_BYTES) {
    return { ok: false, reason: "These preferences are larger than 16 KiB." };
  }
  const dir = ensureDirContained(hangarRoot, MEMBERS_REL, { mode: 0o700 });
  if (!dir.ok) return { ok: false, reason: dir.reason };
  const written = writeFileSafe(hangarRoot, recordRel(id), text, { overwrite: true, mode: 0o600 });
  return written.ok ? { ok: true, record } : { ok: false, reason: written.reason };
}

// ---------------------------------------------------------------------------
// The delivery ledger
// ---------------------------------------------------------------------------

const LEDGER_MEMBER_RE = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * What was sent to one person (`member`; Home's webhook by default), under the Hangar
 * root. Every person's ledger shares one set of claims.
 */
export function notificationsLedger(hangarRoot: string, member: string = HOME_MEMBER): Ledger {
  return {
    root: hangarRoot,
    records: {
      dir: join("notifications", "delivered", LEDGER_MEMBER_RE.test(member) ? member : "unknown"),
    },
    lock: join("notifications", "lock"),
    claims: join("notifications", "claims"),
  };
}

/** One send attempt, as the ledger keeps it: ids, codes and times only. */
export type DeliveryLine = {
  readonly v: 1;
  readonly at: string;
  readonly notice: string;
  readonly reason: NoticeReason;
  readonly kind: string;
  readonly harness?: string;
  readonly harnesses?: readonly string[];
  readonly ref: string;
  /** Present on a line about an item about people, `ref`: a list asks again who may see it. */
  readonly people?: true;
  readonly evidenceRev?: string;
  readonly member: string;
  readonly sink: NoticeSink;
  readonly outcome: "sent" | "failed";
  readonly attempt: number;
};

/** A notice's id: the same notice to the same person on the same sink is the same id. */
export function noticeIdOf(
  reason: NoticeReason,
  key: string,
  member: string,
  sink: NoticeSink,
): string {
  return createHash("sha256")
    .update(`v1|${reason}|${key}|${member}|${sink}`, "utf8")
    .digest("hex")
    .slice(0, 32);
}

/** The claim that keeps a condition's episode while it holds: its key, hashed to a claim name. */
export function stateClaimOf(key: string): string {
  return `state/${createHash("sha256").update(`v1|state|${key}`, "utf8").digest("hex").slice(0, 32)}`;
}

/** How many attempts a notice gets before it is given up. */
export const MAX_ATTEMPTS = 3;

export const tryClaimOf = (notice: string, attempt: number): string => `try/${notice}-${attempt}`;

/** The claim for a person's `n`th test notice on a sink on one UTC date. */
export function quotaClaimOf(member: string, sink: NoticeSink, date: string, n: number): string {
  const hash = createHash("sha256")
    .update(`v1|quota|${member}|${sink}|${date}`, "utf8")
    .digest("hex")
    .slice(0, 32);
  return `quota/${hash}-${n}`;
}
export const sentClaimOf = (notice: string): string => `sent/${notice}`;
