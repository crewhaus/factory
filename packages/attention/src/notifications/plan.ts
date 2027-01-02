/**
 * Who is told what, and where, now: the delivery planner. Pure: no clock (`now` is an
 * argument), no reads, no writes. It is handed the people who may be told, Home's rules,
 * each person's own record, each harness's items folded once with no viewer, the legacy
 * signals and which sinks can carry anything this tick; it answers the notices due, the
 * ones quiet hours hold, and why the rest are not sent.
 *
 * In order, per person and item:
 * 1. Only a person who may read every harness an item is about hears of it, and an item
 *    marked as about people is told, held, counted and referred to only for someone who may
 *    see it. Home's webhook never carries one.
 * 2. Why: `decision` (a request their class can decide, under the `approval-parked` rule),
 *    `assigned` (they are its assignee), `escalated` (a request waiting past its
 *    escalation time, to a person who holds the class it escalates to), `urgent` (a
 *    producer's immediate item, to a person who may decide in that harness), `signal` (a
 *    rule kind, under its rule) and the daily `digest`. One notice per item per person: the
 *    strongest reason. Runs that fail for one cause are one `signal`, their group's
 *    (`failed-runs.ts`), and another one when another harness starts to fail for it; its
 *    assignee is told as often. While a harness's run ledger cannot be read to its end, what
 *    was told of its runs stands and what is new waits; when that lasts, its readers are told
 *    that alone. The same while its spec cannot be read, but no longer: some harnesses have
 *    none, and their failures are then told by the cause they have without it. `assigned`,
 *    `escalated` and `urgent` always go, whatever a rule or a group mute says: in Home, to the
 *    person's own sinks, and to those of their `approval-parked` rule while it is on; a
 *    cause's assignee also hears of it where the rule of its kind goes.
 * 3. A closed item, one put off, and one the person hid from themselves until a later time,
 *    are not told.
 * 4. Quiet hours (Home's window, and the person's own) hold this computer, email and Slack,
 *    never Home's own list, unless the person lets urgent items through. A daily summary they
 *    hold goes when they end, past midnight too, with what waits then; it is over when
 *    nothing does, when the next day's falls due, or when the person wants none any more.
 * 5. Home's webhook is planned once, for member `home`, from Home's rules and Home's quiet
 *    hours and mutes alone.
 *
 * Every word a notice carries is a closed template: a kind, a harness's name in the registry
 * (its slug, made lower-kebab, or its id when it has none), counts, ids of a known form, dates
 * and a reason. Never a spec's or a dream's free-text name, an item's title, a tool's input, a
 * question, a thread, a person's name or an address.
 */
import {
  ATTENTION_ID_RE,
  type AttentionItem,
  type DecisionClass,
} from "@crewhaus/control-contract";
import { buildDigest, digestToText } from "@crewhaus/tool-notify/digest";
import { quietDecision } from "@crewhaus/tool-notify/quiet";
import { groupAcross } from "../groups";
import { msOf } from "../items";
import { currentFor, hiddenNow, idOfItem, overlaidGroup } from "../overlays";
import type { Drafted, HarnessAttention, ItemOverlay } from "../types";
import {
  CAUSES_PER_HARNESS,
  type CauseRuns,
  type FailedRuns,
  failedRunsOf,
  justEnded,
  together,
} from "./failed-runs";
import {
  CAUSE_LABELS,
  FAILED_RUN_KINDS,
  type HarnessSignal,
  KIND_LABELS,
  type NotificationEvent,
  type NotificationKind,
  RUNS_UNREADABLE,
  RUNS_UNREADABLE_LABEL,
  conditionOf,
  deriveEvents,
  inQuietHours,
  isNotificationKind,
  quietHoursEnd,
} from "./legacy";
import {
  ALWAYS_TOLD,
  HOME_MEMBER,
  type HomeNotifications,
  type MemberRecord,
  type NoticeReason,
  type NoticeSink,
  URGENT_REASONS,
  confirmedEmailOf,
  harnessNameOf,
  noticeIdOf,
} from "./records";

/** A person who may be told, with what Home's access records say they may do. */
export type PlanRecipient = {
  /** A `prn_` id, or `owner` when Home has no access records. */
  readonly id: string;
  /** Home's owner: the one person this computer's notifications reach. */
  readonly owner: boolean;
  /** Whether they hold `permission` on `harness`. */
  may(permission: string, harness: string): boolean;
  /** Whether they may decide at `requiredClass` on `harness`. */
  decides(harness: string, requiredClass: DecisionClass): boolean;
  /** Whether they may see an item marked as about people, by the item's whole `ref`. */
  seesPeople(itemRef: string): boolean;
  /** Who they are in `harness`'s own records, as its overlays name them. */
  actorOn(harness: string): string | undefined;
};

export type PlanHarness = {
  readonly id: string;
  /**
   * The registry's slug, which the words show made lower-kebab again here. When the registry
   * gives none, the words show the harness's id.
   */
  readonly slug?: string;
  readonly groups: readonly string[];
};

/** Which sinks can carry a notice this tick. In Home's own list always can. */
export type SinkReach = {
  readonly os: boolean;
  readonly webhook: boolean;
  readonly email: boolean;
  readonly slack: boolean;
};

/** A daily summary quiet hours held on one of a person's sinks: the local date it was due. */
export type HeldSummary = {
  readonly member: string;
  readonly sink: NoticeSink;
  readonly date: string;
};

/** One harness of a cause that is being told. */
export type HarnessTold = {
  /** Whether it still fails for the cause, as Home last read it whole. */
  readonly open: boolean;
  /** Which rise it came with: a later one is another notice to whoever may read it. */
  readonly rise: number;
  /** The key its failures were told under, by this cause or by one that stood for them before. */
  readonly key: string;
  /**
   * Its newest failure when it came, or when it was told of one stamped ahead of the clock:
   * failures that are all later are another time it fails.
   */
  readonly at: number;
  /** The oldest of its failures then that was stamped ahead of the clock. */
  readonly ahead?: number;
};

/** A condition being told: which time it is that it holds, and what of it was told. */
export type EpisodeSeen = {
  readonly id: string;
  /** The last rise that is told: of its count, or of the harnesses it is about. */
  readonly rise: number;
  /** For the cause of failed runs: its harnesses, those that recovered since included. */
  readonly harnesses?: ReadonlyMap<string, HarnessTold>;
};

/** What Home remembers between ticks, as the planner reads it (`episodes.ts` keeps it). */
export type Remembered = {
  /** The conditions being told, by their key. */
  readonly episodes: ReadonlyMap<string, EpisodeSeen>;
  /** The daily summaries quiet hours held, by person. */
  readonly heldSummaries: ReadonlyMap<string, readonly HeldSummary[]>;
  /** Since when each harness's run ledger could not be read to its end, as this Home saw it. */
  readonly unreadSince?: ReadonlyMap<string, number>;
  /** Since when no spec was found for what a harness's runs fail for, as this Home saw it. */
  readonly specUnreadSince?: ReadonlyMap<string, number>;
};

/**
 * How long a harness's run ledger stays unreadable before its readers are told so, and how
 * long its failed runs wait for a spec: a file that is away for a moment, or a ledger longer
 * than one read, is read well before that.
 */
export const RUNS_UNREAD_TOLD_MS = 10 * 60_000;

export type PlanInput = {
  readonly now: number;
  readonly home: HomeNotifications;
  readonly recipients: readonly PlanRecipient[];
  /** Each recipient's own record, by id; absent means Home's rules as they are. */
  readonly records: ReadonlyMap<string, MemberRecord>;
  readonly harnesses: readonly PlanHarness[];
  /** Each harness's items, folded with no viewer. */
  readonly attention: readonly HarnessAttention[];
  readonly signals: readonly HarnessSignal[];
  readonly reach: SinkReach;
  /** Absent plans as if nothing was told before. */
  readonly remembered?: Remembered;
};

/** The daily summary's content: counts, refs and words, no item text. */
export type DigestContent = {
  readonly date: string;
  readonly waiting: number;
  readonly byBand: Readonly<Record<string, number>>;
  readonly oldest: Readonly<Record<string, readonly string[]>>;
  readonly resolved: number;
  readonly mergeReady: number;
  readonly text: string;
};

export type PlannedNotice = {
  readonly notice: string;
  readonly reason: NoticeReason;
  /** What the notice is deduplicated on, beside its reason, member and sink. */
  readonly key: string;
  readonly member: string;
  readonly sink: NoticeSink;
  /** An item's kind, a rule kind, `digest` or `test`. */
  readonly kind: string;
  readonly harness?: string;
  readonly harnesses?: readonly string[];
  /** An `att_` id, a run id of a known form, a harness id, or a date. */
  readonly ref: string;
  readonly evidenceRev?: string;
  /** The harness's slug or id the words show, when it is about one. */
  readonly slug: string | null;
  /** The closed words: kind, harness name and counts. */
  readonly label: string;
  /** The key of the condition it tells of. One notice for each time that condition holds. */
  readonly stateKey?: string;
  /** Which time that is. Absent until Home remembers one: such a notice is not sent yet. */
  readonly episode?: string;
  /** The notices this one stands for: once this is sent, those are told too. */
  readonly covers?: readonly string[];
  /** The notices that stand for this one: it goes only when none of them is still to go. */
  readonly after?: readonly string[];
  /** The whole ref of the item it tells of, when that is marked as about people. */
  readonly peopleRef?: string;
  readonly digest?: DigestContent;
  /**
   * A test notice that carries a confirmation code to an address its person has not
   * confirmed yet: the address. Nothing else is ever sent there.
   */
  readonly confirmTo?: string;
};

export type HeldNotice = PlannedNotice & {
  /** When quiet hours end, if they can say. */
  readonly nextAllowed?: string;
};

export type SuppressedReason = "rule-off" | "group-muted" | "harness-off" | "sink-unavailable";

export type SuppressedNotice = {
  readonly member: string;
  readonly kind: string;
  readonly key: string;
  readonly harness: string | null;
  readonly reason: SuppressedReason;
  /** The whole ref of the item it is about, when that is marked as about people. */
  readonly peopleRef?: string;
};

export type Plan = {
  /** When it was made. */
  readonly now: number;
  readonly notices: readonly PlannedNotice[];
  readonly held: readonly HeldNotice[];
  readonly suppressed: readonly SuppressedNotice[];
  /**
   * Every condition that holds this tick, whoever is told of it, with its count if it has one.
   * A count is `partial` when not all of it could be read: it is at least that.
   */
  readonly conditions: readonly {
    readonly key: string;
    readonly count?: number;
    readonly partial?: true;
  }[];
  /** The causes of failed runs that hold, each with the harnesses that fail for it now. */
  readonly causes: readonly OpenCause[];
  /**
   * The harnesses whose run ledger was not read to its end, or whose spec was not read just
   * now: what they fail for is as it was.
   */
  readonly unread: readonly string[];
  /** Those among them whose run ledger it was. */
  readonly runsUnread: readonly string[];
  /** The remembered summaries of the people planned for that need not be remembered any more. */
  readonly overSummaries: readonly HeldSummary[];
};

/** A cause of failed runs that holds, by its item's id. */
export type OpenCause = {
  readonly key: string;
  /** `credential`, `budget`, `deployment`: what kind of cause it is; `more` for several. */
  readonly kind: string;
  readonly harnesses: ReadonlyArray<CauseRuns & { readonly harness: string }>;
};

const OPEN_STATES: ReadonlySet<string> = new Set(["open", "assigned", "deferred"]);
const REASON_RANK: Readonly<Record<string, number>> = {
  escalated: 0,
  assigned: 1,
  urgent: 2,
  decision: 3,
};
const DAY_MS = 86_400_000;

/** The harnesses an item is about. */
export function harnessesOfItem(item: Pick<AttentionItem, "harness" | "harnesses">): string[] {
  return item.harnesses !== undefined
    ? [...item.harnesses]
    : item.harness !== undefined
      ? [item.harness]
      : [];
}

/** The closed words a notice is shown with. Pure. */
export function noticeLabel(input: {
  readonly reason: NoticeReason;
  readonly kind: string;
  readonly slug: string | null;
  /** What it points at: an item's id says a `signal` is about a cause, not about one run. */
  readonly ref?: string;
  readonly member?: string;
  readonly waiting?: number;
}): string {
  const on = input.slug !== null ? `${input.slug}: ` : "";
  switch (input.reason) {
    case "decision":
      return input.member === HOME_MEMBER
        ? `${on}a decision is waiting`
        : `${on}a decision is waiting for you`;
    case "assigned":
      return `${on}an item was assigned to you`;
    case "escalated":
      return `${on}a waiting decision was escalated to you`;
    case "urgent":
      return `${on}an item needs you now`;
    case "signal": {
      if (input.kind === RUNS_UNREADABLE) return `${on}${RUNS_UNREADABLE_LABEL}`;
      if (!isNotificationKind(input.kind)) return `${on}something changed`;
      const cause = ATTENTION_ID_RE.test(input.ref ?? "") ? CAUSE_LABELS[input.kind] : undefined;
      return `${on}${cause ?? KIND_LABELS[input.kind]}`;
    }
    case "digest":
      return input.waiting === undefined
        ? "Your daily summary"
        : `Your daily summary: ${input.waiting} waiting`;
    case "test":
      return "A test notification from Home";
  }
}

const formatters = new Map<string, Intl.DateTimeFormat>();

/** The local date (`YYYY-MM-DD`) and time (`HH:MM`) of `now` in `timezone`. */
export function localDateTime(
  now: number,
  timezone: string,
): { readonly date: string; readonly time: string } {
  let format = formatters.get(timezone);
  if (format === undefined) {
    format = new Intl.DateTimeFormat("en-CA", {
      timeZone: timezone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    });
    formatters.set(timezone, format);
  }
  const parts = Object.fromEntries(
    format.formatToParts(new Date(now)).map((p) => [p.type, p.value]),
  );
  return {
    date: `${parts["year"]}-${parts["month"]}-${parts["day"]}`,
    time: `${parts["hour"]}:${parts["minute"]}`,
  };
}

/** The calendar date before `date` (`YYYY-MM-DD`), however long that day was. */
function dayBefore(date: string): string {
  return new Date(Date.parse(`${date}T00:00:00.000Z`) - DAY_MS).toISOString().slice(0, 10);
}

type Quiet = { readonly quiet: boolean; readonly nextAllowed?: number };

/** Whether a person's outside sinks are held now: Home's window, or their own. */
function quietFor(home: HomeNotifications, record: MemberRecord | undefined, now: number): Quiet {
  const ends: number[] = [];
  let quiet = false;
  if (inQuietHours(home.quietHours, now)) {
    quiet = true;
    const end = quietHoursEnd(home.quietHours, now);
    if (end !== undefined) ends.push(end);
  }
  if (record?.quiet !== undefined && record.quiet !== null) {
    const decision = quietDecision(record.quiet, now);
    if (!("error" in decision) && !decision.allowed) {
      quiet = true;
      const next = msOf(decision.nextAllowed);
      if (next !== undefined) ends.push(next);
    }
  }
  return quiet
    ? { quiet, ...(ends.length > 0 ? { nextAllowed: Math.max(...ends) } : {}) }
    : { quiet };
}

type Effective = {
  readonly enabled: boolean;
  readonly sinks: readonly NoticeSink[];
  readonly muted: ReadonlySet<string>;
};

/** A person's own sinks, beside Home's list: an email address only once it is confirmed. */
function personalSinks(r: PlanRecipient, record: MemberRecord | undefined): NoticeSink[] {
  const out: NoticeSink[] = [];
  if (r.owner && record?.sinks?.os === true) out.push("os");
  if (confirmedEmailOf(record) !== undefined) out.push("email");
  if (record?.sinks?.slack === true) out.push("slack");
  return out;
}

/** Where what is always told goes: a rule turned off, or a group muted, never keeps it back. */
function alwaysSinks(
  home: HomeNotifications,
  r: PlanRecipient,
  record: MemberRecord | undefined,
): NoticeSink[] {
  const rule = effectiveRule(home, "approval-parked", r, record);
  const own = ["in-app" as const, ...personalSinks(r, record)];
  return [...new Set<NoticeSink>([...own, ...(rule.enabled ? rule.sinks : [])])];
}

/** Home's rule for a kind with the person's record on top. */
function effectiveRule(
  home: HomeNotifications,
  kind: NotificationKind,
  r: PlanRecipient,
  record: MemberRecord | undefined,
): Effective {
  const rule = home.rules.find((x) => x.kind === kind);
  const override = record?.rules?.find((x) => x.kind === kind)?.enabled;
  const enabled = override ?? rule?.enabled ?? false;
  const sinks = new Set<NoticeSink>();
  for (const sink of rule?.sinks ?? []) {
    if (sink === "in-app") sinks.add("in-app");
    // The owner's own "no" to this computer wins over Home's rule; saying nothing keeps it.
    if (sink === "os" && r.owner && record?.sinks?.os !== false) sinks.add("os");
  }
  for (const sink of personalSinks(r, record)) sinks.add(sink);
  return {
    enabled,
    sinks: [...sinks],
    muted: new Set([
      ...home.mutedGroups,
      ...(rule?.mutedGroups ?? []),
      ...(record?.mutedGroups ?? []),
    ]),
  };
}

/** How a person hears about these harnesses: the most they asked to hear of any of them. */
function choiceFor(
  record: MemberRecord | undefined,
  harnesses: readonly string[],
): "all" | "digest" | "off" {
  if (record?.harnesses === undefined || harnesses.length === 0) return "all";
  const choices = harnesses.map((h) => record.harnesses?.[h] ?? "all");
  return choices.includes("all") ? "all" : choices.includes("digest") ? "digest" : "off";
}

/** Drops the items about people a reader may not see. */
const without =
  (seesPeople: (itemRef: string) => boolean) =>
  ({ item }: Drafted): boolean =>
    item.sensitivity !== "people" || seesPeople(item.ref);

type Candidate = {
  readonly reason: NoticeReason;
  readonly key: string;
  readonly kind: string;
  readonly harnesses: readonly string[];
  readonly ref: string;
  readonly evidenceRev?: string;
  readonly groups: readonly string[];
  readonly slug: string | null;
  readonly stateKey?: string;
  readonly episode?: string;
  /** The notices it stands for, when it tells of a cause. */
  readonly covers?: ReadonlyArray<readonly [reason: NoticeReason, key: string]>;
  /** The keys of the `signal`s that stand for it. */
  readonly after?: readonly string[];
  readonly peopleRef?: string;
  /** The rule it is under, for a reason a rule governs. */
  readonly rule?: NotificationKind;
  readonly digest?: DigestContent;
};

/** Plan this tick. Pure. */
export function planNotices(input: PlanInput): Plan {
  const { now, home } = input;
  const harnessById = new Map(input.harnesses.map((h) => [h.id, h]));
  const attentionById = new Map(input.attention.map((a) => [a.harness, a]));
  const notices: PlannedNotice[] = [];
  const held: HeldNotice[] = [];
  const suppressed: SuppressedNotice[] = [];

  const slugOf = (harnesses: readonly string[]): string | null => {
    const names = harnesses.map((h) => harnessNameOf(h, harnessById.get(h)?.slug));
    if (names.length === 0) return null;
    return names.length === 1 ? (names[0] as string) : `${names[0]} and ${names.length - 1} more`;
  };
  const groupsOf = (harnesses: readonly string[]): string[] => [
    ...new Set(harnesses.flatMap((h) => harnessById.get(h)?.groups ?? [])),
  ];

  // A group is folded over the harnesses a person may read, so it names and counts only
  // those: one fold per set of harnesses, shared by everyone who reads that set. Whoever
  // uses a fold filters what it answers, and never keeps the filtered list here.
  const folds = new Map<string, Drafted[]>();
  const draftedOver = (ids: readonly string[]): Drafted[] => {
    const key = ids.join(",");
    const known = folds.get(key);
    if (known !== undefined) return known;
    const set = new Set(ids);
    const part = input.attention.filter((a) => set.has(a.harness));
    const drafted = [
      ...part.flatMap((a) => a.items),
      ...groupAcross(part, now).map((d) => overlaidGroup(d, part, now)),
    ];
    folds.set(key, drafted);
    return drafted;
  };
  const openOf = (drafted: readonly Drafted[]): Drafted[] =>
    drafted.filter(({ item }) => OPEN_STATES.has(item.state) && !hiddenNow(item));

  /** Until when `r` hid this item from themselves in every harness it is about. */
  const snoozedFor = (item: AttentionItem, r: PlanRecipient): boolean => {
    const id = idOfItem(item);
    const harnesses = harnessesOfItem(item);
    return (
      harnesses.length > 0 &&
      harnesses.every((h) => {
        const overlay = attentionById.get(h)?.overlays[id];
        if (!currentFor(item, overlay)) return false;
        const actor = r.actorOn(h);
        const until = actor === undefined ? undefined : overlay.snoozes?.[actor];
        return (msOf(until) ?? 0) > now;
      })
    );
  };

  /** Keep why a candidate is not sent to someone. */
  const suppress = (member: string, candidate: Candidate, reason: SuppressedReason): void => {
    suppressed.push({
      member,
      kind: candidate.kind,
      key: candidate.key,
      harness: candidate.harnesses[0] ?? null,
      reason,
      ...(candidate.peopleRef !== undefined ? { peopleRef: candidate.peopleRef } : {}),
    });
  };

  /** Two causes can stand for failures told under one key: that is one notice. */
  const planned = new Set<string>();
  const emit = (
    r: { readonly id: string },
    candidate: Candidate,
    sinks: readonly NoticeSink[],
    quiet: Quiet,
    letThrough: boolean,
  ): void => {
    for (const sink of sinks) {
      const reachable = sink === "in-app" || input.reach[sink];
      if (!reachable) {
        // Said once for a cause, whatever number of keys it is told under.
        if ((candidate.after ?? []).length === 0) suppress(r.id, candidate, "sink-unavailable");
        continue;
      }
      const id = noticeIdOf(candidate.reason, candidate.key, r.id, sink);
      if (planned.has(id)) continue;
      planned.add(id);
      const notice: PlannedNotice = {
        notice: id,
        reason: candidate.reason,
        key: candidate.key,
        member: r.id,
        sink,
        kind: candidate.kind,
        ...(candidate.harnesses.length === 1
          ? { harness: candidate.harnesses[0] as string }
          : candidate.harnesses.length > 1
            ? { harnesses: [...candidate.harnesses] }
            : {}),
        ref: candidate.ref,
        ...(candidate.evidenceRev !== undefined ? { evidenceRev: candidate.evidenceRev } : {}),
        slug: candidate.slug,
        label: noticeLabel({
          reason: candidate.reason,
          kind: candidate.kind,
          slug: candidate.slug,
          ref: candidate.ref,
          member: r.id,
          ...(candidate.digest !== undefined ? { waiting: candidate.digest.waiting } : {}),
        }),
        ...(candidate.stateKey !== undefined ? { stateKey: candidate.stateKey } : {}),
        ...(candidate.episode !== undefined ? { episode: candidate.episode } : {}),
        ...(candidate.covers !== undefined && candidate.covers.length > 0
          ? {
              covers: candidate.covers.map(([reason, key]) => noticeIdOf(reason, key, r.id, sink)),
            }
          : {}),
        ...(candidate.after !== undefined && candidate.after.length > 0
          ? { after: candidate.after.map((key) => noticeIdOf("signal", key, r.id, sink)) }
          : {}),
        ...(candidate.peopleRef !== undefined ? { peopleRef: candidate.peopleRef } : {}),
        ...(candidate.digest !== undefined ? { digest: candidate.digest } : {}),
      };
      const holdable = sink !== "in-app";
      if (holdable && quiet.quiet && !letThrough) {
        held.push({
          ...notice,
          ...(quiet.nextAllowed !== undefined
            ? { nextAllowed: new Date(quiet.nextAllowed).toISOString() }
            : {}),
        });
        continue;
      }
      notices.push(notice);
    }
  };

  const itemCandidate = (d: Drafted, reason: NoticeReason): Candidate => {
    const { item } = d;
    const harnesses = harnessesOfItem(item);
    const escalated = reason === "escalated" && d.escalation !== undefined;
    return {
      reason,
      key: `${idOfItem(item)}|${item.evidenceRev}${escalated ? `|${d.escalation?.at}` : ""}`,
      kind: item.kind,
      harnesses,
      ref: idOfItem(item),
      evidenceRev: item.evidenceRev,
      groups: groupsOf(harnesses),
      slug: slugOf(harnesses),
      ...(item.sensitivity === "people" ? { peopleRef: item.ref } : {}),
      ...(reason === "decision" ? { rule: "approval-parked" as const } : {}),
    };
  };

  /** The key of a condition's notices: the condition, which time it holds, and which rise. */
  const keyOfState = (stateKey: string): Pick<Candidate, "key" | "stateKey" | "episode"> => {
    const episode = input.remembered?.episodes.get(stateKey);
    return episode === undefined
      ? { key: stateKey, stateKey }
      : { key: `${stateKey}|${episode.id}|${episode.rise}`, stateKey, episode: episode.id };
  };
  const signalCandidate = (e: NotificationEvent): Candidate => ({
    reason: "signal",
    key: e.key,
    ...(e.stateKey !== undefined ? keyOfState(e.stateKey) : {}),
    kind: e.kind,
    harnesses: [e.harnessId],
    ref: e.ref ?? e.harnessId,
    groups: e.groups,
    slug: slugOf([e.harnessId]),
    rule: e.kind,
  });

  // Only a harness whose run ledger was read to its end says what it fails for, or that it
  // recovered. For any other, what was told stays told, and what is new waits for a tick that
  // reads it: a group of it may be about people. Its other ledgers have no part in that.
  const ledgerRead = input.attention.filter((a) => a.runsBehind !== true);
  // So it does while the spec, which says what a failure is for, was not read for a moment. A
  // harness that stays without one is told of by the causes it has so.
  const whole = new Set(
    ledgerRead
      .filter(({ harness, specUnread }) => {
        const since = input.remembered?.specUnreadSince?.get(harness) ?? now;
        return specUnread !== true || now - since >= RUNS_UNREAD_TOLD_MS;
      })
      .map((a) => a.harness),
  );
  const everyHarness = input.attention.map((a) => a.harness);
  /** The kinds each harness could not be asked about this time. */
  const unasked = new Map(
    input.signals.flatMap((s) => (s.unread === undefined ? [] : [[s.harnessId, s.unread]])),
  );
  const named = [
    ...input.harnesses.map((h) => h.id),
    ...everyHarness,
    ...input.signals.map((s) => s.harnessId),
  ];
  const unread = new Set(named.filter((h) => !whole.has(h)));
  const runsRead = new Set(ledgerRead.map((a) => a.harness));
  const runsUnread = new Set(named.filter((h) => !runsRead.has(h)));

  // A run some group holds is told with the group, or not at all. One that ended just now may
  // still find its group, and so may one of a harness that was not read: a later tick decides.
  const failed = failedRunsOf(input.attention, now);
  const events = deriveEvents(input.signals).filter(
    (e) =>
      e.exit === undefined || !(unread.has(e.harnessId) || failed.covers(e) || justEnded(e, now)),
  );

  const kindsOf = (item: AttentionItem) => failed.kinds(item, harnessesOfItem(item));
  /** The rule kinds of several items, the newest failure's first. */
  const kindsAmong = (items: readonly Drafted[]): NotificationKind[] => [
    ...new Set([...items].sort((a, b) => b.latestAt - a.latestAt).flatMap((d) => kindsOf(d.item))),
  ];
  const episodes = input.remembered?.episodes ?? new Map<string, EpisodeSeen>();
  const { causes, more } = openCausesOf(
    draftedOver(everyHarness.filter((h) => whole.has(h))),
    failed,
    episodes,
    (harness, id) => attentionById.get(harness)?.overlays[id],
  );
  for (const [key, { harnesses }] of episodes) {
    if (causes.has(key) || harnesses === undefined) continue;
    const kept = [...harnesses].some(([h, { open }]) => open && unread.has(h));
    if (kept) causes.set(key, { key, kind: "", harnesses: [] });
  }
  const failing = new Set(
    [...causes.values()].flatMap((c) => c.harnesses.map((h) => `${c.key}|${h.harness}`)),
  );
  /** Whether a cause is told for this harness: it fails for it now, or did when last read. */
  const toldIn = (key: string, harness: string): boolean =>
    unread.has(harness)
      ? episodes.get(key)?.harnesses?.get(harness)?.open === true
      : failing.has(`${key}|${harness}`);

  /**
   * How a cause's item stands: `told` as a notice of its own, one of the `more` its harness is
   * told of at once, `waits` for a harness to be read, or `over` for Home, whatever a reader of
   * some of its harnesses still sees.
   */
  const standingOf = (item: AttentionItem): "told" | "more" | "waits" | "over" => {
    const id = idOfItem(item);
    const harnesses = harnessesOfItem(item);
    if (harnesses.some((h) => toldIn(id, h))) return "told";
    if (harnesses.some((h) => more.get(h)?.has(id))) return "more";
    return harnesses.some((h) => unread.has(h)) ? "waits" : "over";
  };

  type Heard = (harness: string) => boolean;
  type KeysOfCause = Pick<Candidate, "stateKey" | "episode"> & {
    readonly keys: readonly [string, ...string[]];
    /** The older rises each of these keys stands for, by key. */
    readonly older: ReadonlyMap<string, readonly string[]>;
  };
  /**
   * The keys of a cause's notices to someone who hears of `heard`, the newest first. Of what
   * was told as one cause the newest rise of a harness that still fails stands for the older
   * ones: another harness's part in it neither tells them again nor shows, and when that one
   * recovers, an older key tells nothing twice. Harnesses that were told of as two causes
   * before they came to share this one keep a key each, so that what one of them still has to
   * tell goes.
   */
  const keysOfCause = (id: string, heard: Heard): KeysOfCause => {
    const episode = episodes.get(id);
    const toldAs = new Map<string, HarnessTold[]>();
    for (const [harness, told] of episode?.harnesses ?? []) {
      if (!heard(harness)) continue;
      const as = told.key.slice(0, told.key.lastIndexOf("|"));
      toldAs.set(as, [...(toldAs.get(as) ?? []), told]);
    }
    const older = new Map<string, readonly string[]>();
    const newest: HarnessTold[] = [];
    for (const all of toldAs.values()) {
      const [first] = all.filter(({ open }) => open).sort((a, b) => b.rise - a.rise);
      if (first === undefined) continue;
      newest.push(first);
      const before = all.filter(({ rise }) => rise < first.rise).map(({ key }) => key);
      older.set(first.key, [...new Set(before)]);
    }
    const [first, ...others] = newest
      .sort((a, b) => b.rise - a.rise || (a.key < b.key ? 1 : -1))
      .map(({ key }) => key);
    return episode === undefined || first === undefined
      ? { keys: [id], older, stateKey: id }
      : { keys: [first, ...others], older, stateKey: id, episode: episode.id };
  };
  /** What the first of `keys` stands for beside itself, each with its own older rises. */
  const standsFor = (keys: readonly string[], older: KeysOfCause["older"]): readonly string[] => [
    ...keys.slice(1),
    ...keys.flatMap((key) => older.get(key) ?? []),
  ];

  /**
   * A cause's notices: one, unless it stands for what was told as two. The first of them then
   * stands for the others, and each of those goes only when none before it is still to go.
   */
  const causeCandidates = (d: Drafted, kind: NotificationKind, heard: Heard): Candidate[] => {
    // Its runs are not in the key, so one more failure is no other notice.
    const { evidenceRev: _runs, ...candidate } = itemCandidate(d, "signal");
    const { keys, older, ...state } = keysOfCause(candidate.ref, heard);
    return keys.map((key, i) => ({
      ...candidate,
      ...state,
      key,
      kind,
      rule: kind,
      covers: standsFor(keys.slice(i), older).map((each) => ["signal", each]),
      after: keys.slice(0, i),
    }));
  };
  /** The one notice for what `harness` fails for beside the causes it is told of one by one. */
  const moreCandidates =
    (harness: string, items: readonly Drafted[]) =>
    (kind: NotificationKind): Candidate[] => {
      const {
        keys: [key],
        older: _one,
        ...state
      } = keysOfCause(moreKeyOf(harness), () => true);
      const newest = items.reduce((a, b) => (b.latestAt > a.latestAt ? b : a));
      const { evidenceRev: _runs, ...candidate } = itemCandidate(newest, "signal");
      const of = { harnesses: [harness], groups: groupsOf([harness]), slug: slugOf([harness]) };
      return [{ ...candidate, ...state, ...of, key, kind, rule: kind }];
    };
  /** The one notice that a harness's run records cannot be read, of nothing they hold. */
  const unreadableCandidates =
    (harness: string) =>
    (kind: NotificationKind): Candidate[] => [
      {
        reason: "signal",
        ...keyOfState(unreadableKeyOf(harness)),
        kind: RUNS_UNREADABLE,
        harnesses: [harness],
        ref: harness,
        groups: groupsOf([harness]),
        slug: slugOf([harness]),
        rule: kind,
      },
    ];
  /** The harnesses whose run records have stayed unreadable. */
  const unreadable = input.harnesses
    .map((h) => h.id)
    .filter((h) => {
      const since = input.remembered?.unreadSince?.get(h);
      return runsUnread.has(h) && since !== undefined && now - since >= RUNS_UNREAD_TOLD_MS;
    });

  /**
   * How an assignee is told of an item. Of a cause, once for each time it is told of at all:
   * one more failure is no other notice. `undefined` while its harnesses could not be read.
   */
  const assignedCandidate = (d: Drafted, heard: Heard): Candidate | undefined => {
    const candidate = itemCandidate(d, "assigned");
    if (kindsOf(d.item).length === 0) return candidate;
    const { evidenceRev: _runs, ...rest } = candidate;
    const standing = standingOf(d.item);
    if (standing === "waits") return undefined;
    if (standing !== "told") return { ...rest, key: `${rest.ref}|${d.item.since}` };
    const { keys, older, ...state } = keysOfCause(rest.ref, heard);
    const keyOf = (key: string) => `${key}|${rest.ref}`;
    const others = standsFor(keys, older);
    const covers: Candidate["covers"] = [
      ...[keys[0], ...others].map((key) => ["signal", key] as const),
      ...others.map((key) => ["assigned", keyOf(key)] as const),
    ];
    return {
      ...rest,
      ...state,
      key: keyOf(keys[0]),
      ...(state.episode !== undefined ? { covers } : {}),
    };
  };

  const mutedIn = (harness: string, muted: ReadonlySet<string>): boolean =>
    groupsOf([harness]).some((g) => muted.has(g));

  /**
   * The first of these kinds whose rule is on for `r` and does not mute these harnesses for
   * them. A cause is muted where every harness it names is: any other one is still told of.
   */
  const ruleFor = (
    r: PlanRecipient,
    record: MemberRecord | undefined,
    harnesses: readonly string[],
    kinds: readonly NotificationKind[],
  ): (Effective & { readonly kind: NotificationKind }) | undefined => {
    for (const kind of kinds) {
      const rule = effectiveRule(home, kind, r, record);
      if (rule.enabled && !harnesses.every((h) => mutedIn(h, rule.muted))) return { ...rule, kind };
    }
    return undefined;
  };

  /** Tell `r` of what these harnesses fail for, under the rule {@link ruleFor} finds. */
  const tellCause = (
    r: PlanRecipient,
    record: MemberRecord | undefined,
    harnesses: readonly string[],
    kinds: readonly NotificationKind[],
    candidatesOf: (kind: NotificationKind, heard: Heard) => readonly Candidate[],
    quiet: Quiet,
  ): void => {
    const newest = kinds[0];
    if (newest === undefined) return;
    const reads: Heard = (h) => r.may("h.read", h);
    const suppressAll = (reason: SuppressedReason): void => {
      const [first] = candidatesOf(newest, reads);
      if (first !== undefined) suppress(r.id, first, reason);
    };
    if (choiceFor(record, harnesses) !== "all") {
      suppressAll("harness-off");
      return;
    }
    const rule = ruleFor(r, record, harnesses, kinds);
    if (rule === undefined) {
      suppressAll(effectiveRule(home, newest, r, record).enabled ? "group-muted" : "rule-off");
      return;
    }
    const heard: Heard = (h) =>
      reads(h) && choiceFor(record, [h]) === "all" && !mutedIn(h, rule.muted);
    for (const candidate of candidatesOf(rule.kind, heard)) {
      emit(r, candidate, rule.sinks, quiet, false);
    }
  };

  const summaryCandidate = (content: DigestContent): Candidate => ({
    reason: "digest",
    key: content.date,
    kind: "digest",
    harnesses: [],
    ref: content.date,
    groups: [],
    slug: null,
    digest: content,
  });

  /**
   * Tell `r` of the daily summary quiet hours held, on the sinks they held it on and `r` still
   * has, once they end: under the key of the day it was due, with what waits now. While that
   * day lasts it is that day's own summary. Answers the held ones that are over.
   */
  const tellHeldSummary = (
    r: PlanRecipient,
    record: MemberRecord | undefined,
    drafted: readonly Drafted[],
    quiet: Quiet,
  ): readonly HeldSummary[] => {
    const held = input.remembered?.heldSummaries.get(r.id) ?? [];
    const digest = record?.digest;
    if (held.length === 0 || digest === undefined || digest === null) return held;
    const local = localDateTime(now, digest.timezone);
    const itsDay = local.time >= digest.at;
    const due = itsDay ? local.date : dayBefore(local.date);
    const waits = held.filter((h) => h.date === due);
    if (waits.length === 0) return held;
    const content = digestFor(r, record, drafted, input, due, now, snoozedFor);
    if (content.waiting === 0 && !quiet.quiet) return held;
    if (content.waiting > 0 && !itsDay) {
      const own = personalSinks(r, record).filter((s) => s !== "os");
      const sinks = own.filter((s) => waits.some((h) => h.sink === s));
      emit(r, summaryCandidate(content), sinks, quiet, false);
    }
    return held.filter((h) => h.date !== due);
  };

  const overSummaries: HeldSummary[] = [];
  const conditions: Array<Plan["conditions"][number]> = [
    ...events.flatMap(({ stateKey, count, kind, harnessId }) => {
      if (stateKey === undefined) return [];
      const partial = unasked.get(harnessId)?.includes(kind) === true;
      const counted = count !== undefined ? { count } : {};
      return [{ key: stateKey, ...counted, ...(partial ? { partial: true as const } : {}) }];
    }),
    ...[...causes.keys()].map((key) => ({ key })),
    ...unreadable.map((harness) => ({ key: unreadableKeyOf(harness) })),
  ];
  // A condition of a harness that could not be asked about it this time is as it was.
  const holding = new Set(conditions.map(({ key }) => key));
  for (const key of episodes.keys()) {
    const condition = conditionOf(key);
    if (condition === undefined || holding.has(key)) continue;
    const { what, harness } = condition;
    const stands =
      what === RUNS_UNREADABLE
        ? runsUnread.has(harness)
        : unasked.get(harness)?.some((kind) => kind === what) === true;
    if (stands) conditions.push({ key });
  }

  // ---- each person ----
  for (const r of input.recipients) {
    const record = input.records.get(r.id);
    const quiet = quietFor(home, record, now);
    const letUrgent = record?.letUrgentThrough === true;
    const drafted = draftedOver(
      input.attention.map((a) => a.harness).filter((h) => r.may("h.read", h)),
    ).filter(without((itemRef) => r.seesPeople(itemRef)));

    /** What each harness fails for beside the causes it is told of one by one. */
    const rest = new Map<string, Drafted[]>();
    for (const d of openOf(drafted)) {
      const { item } = d;
      const harnesses = harnessesOfItem(item);
      if (harnesses.length === 0 || !harnesses.every((h) => r.may("h.read", h))) continue;
      if (snoozedFor(item, r)) continue;
      const first = harnesses[0] as string;
      const reasons: NoticeReason[] = [];
      const assignee = item.assignee;
      if (
        assignee !== undefined &&
        (assignee === r.id || harnesses.some((h) => r.actorOn(h) === assignee))
      ) {
        reasons.push("assigned");
      }
      if (
        d.escalation !== undefined &&
        item.band === "decide" &&
        now >= (msOf(d.escalation.at) ?? Number.POSITIVE_INFINITY) &&
        r.decides(first, d.escalation.toClass)
      ) {
        reasons.push("escalated");
      }
      if (d.urgency === "immediate" && harnesses.every((h) => r.may("h.decision.resolve", h))) {
        reasons.push("urgent");
      }
      if (
        item.band === "decide" &&
        r.may("h.decision.resolve", first) &&
        r.decides(first, item.requiredClass)
      ) {
        reasons.push("decision");
      }
      const reason = reasons.sort((a, b) => (REASON_RANK[a] ?? 9) - (REASON_RANK[b] ?? 9))[0];
      if (reason === undefined) {
        const standing = standingOf(item);
        if (standing === "told") {
          const candidatesOf = (kind: NotificationKind, heard: Heard) =>
            causeCandidates(d, kind, heard);
          tellCause(r, record, harnesses, kindsOf(item), candidatesOf, quiet);
        } else if (standing === "more") {
          for (const h of harnesses) {
            if (more.get(h)?.has(idOfItem(item))) rest.set(h, [...(rest.get(h) ?? []), d]);
          }
        }
        continue;
      }
      const candidate =
        reason === "assigned"
          ? assignedCandidate(d, (h) => r.may("h.read", h) && choiceFor(record, [h]) !== "off")
          : itemCandidate(d, reason);
      if (candidate === undefined) continue;
      const choice = choiceFor(record, harnesses);
      // A harness turned off is off for every reason; one kept for the summary still
      // tells what is always told.
      if (choice !== "off" && ALWAYS_TOLD.has(reason)) {
        // It stands for the cause's own notice, so it goes wherever that one would.
        const own = choice === "all" ? ruleFor(r, record, harnesses, kindsOf(item)) : undefined;
        const sinks = new Set([...alwaysSinks(home, r, record), ...(own?.sinks ?? [])]);
        emit(r, candidate, [...sinks], quiet, letUrgent);
        continue;
      }
      if (choice !== "all") {
        suppress(r.id, candidate, "harness-off");
        continue;
      }
      const rule = effectiveRule(home, "approval-parked", r, record);
      if (!rule.enabled) {
        suppress(r.id, candidate, "rule-off");
        continue;
      }
      if (candidate.groups.some((g) => rule.muted.has(g))) {
        suppress(r.id, candidate, "group-muted");
        continue;
      }
      emit(r, candidate, rule.sinks, quiet, letUrgent && URGENT_REASONS.has(reason));
    }
    for (const [harness, items] of rest) {
      const kinds = kindsAmong(items);
      tellCause(r, record, [harness], kinds, moreCandidates(harness, items), quiet);
    }
    for (const h of unreadable) {
      if (!r.may("h.read", h)) continue;
      tellCause(r, record, [h], FAILED_RUN_KINDS, unreadableCandidates(h), quiet);
    }

    for (const e of events) {
      if (!r.may("h.read", e.harnessId)) continue;
      const candidate = signalCandidate(e);
      if (choiceFor(record, [e.harnessId]) !== "all") {
        suppress(r.id, candidate, "harness-off");
        continue;
      }
      const rule = effectiveRule(home, e.kind, r, record);
      if (!rule.enabled) {
        suppress(r.id, candidate, "rule-off");
        continue;
      }
      if (e.groups.some((g) => rule.muted.has(g))) {
        suppress(r.id, candidate, "group-muted");
        continue;
      }
      emit(r, candidate, rule.sinks, quiet, false);
    }

    const digest = record?.digest;
    if (digest !== undefined && digest !== null) {
      const local = localDateTime(now, digest.timezone);
      if (local.time >= digest.at) {
        const content = digestFor(r, record, drafted, input, local.date, now, snoozedFor);
        if (content.waiting > 0 || content.resolved > 0) {
          emit(
            r,
            summaryCandidate(content),
            ["in-app", ...personalSinks(r, record).filter((s) => s !== "os")],
            quiet,
            false,
          );
        }
      }
    }
    overSummaries.push(...tellHeldSummary(r, record, drafted, quiet));
  }

  // ---- Home's webhook ----
  const homeQuiet: Quiet = inQuietHours(home.quietHours, now)
    ? (() => {
        const end = quietHoursEnd(home.quietHours, now);
        return { quiet: true, ...(end !== undefined ? { nextAllowed: end } : {}) };
      })()
    : { quiet: false };
  const homeRule = (kind: NotificationKind) => home.rules.find((x) => x.kind === kind);
  const homeMuted = (kind: NotificationKind, groups: readonly string[]) =>
    groups.some(
      (g) => home.mutedGroups.includes(g) || (homeRule(kind)?.mutedGroups ?? []).includes(g),
    );
  const webhookOn = (kind: NotificationKind) =>
    homeRule(kind)?.enabled === true && (homeRule(kind)?.sinks ?? []).includes("webhook");
  const homeMember = { id: HOME_MEMBER };
  const homes = openOf(draftedOver(everyHarness).filter(without(() => false)));
  if (webhookOn("approval-parked")) {
    for (const d of homes) {
      if (d.item.band !== "decide") continue;
      const candidate = itemCandidate(d, "decision");
      if (homeMuted("approval-parked", candidate.groups)) continue;
      emit(homeMember, candidate, ["webhook"], homeQuiet, false);
    }
  }
  /** The first of these kinds the webhook is told of for one of these harnesses at least. */
  const webhookKind = (kinds: readonly NotificationKind[], harnesses: readonly string[]) =>
    kinds.find((k) => webhookOn(k) && !harnesses.every((h) => homeMuted(k, groupsOf([h]))));
  const homeRest = new Map<string, Drafted[]>();
  for (const d of homes) {
    const harnesses = harnessesOfItem(d.item);
    const kinds = kindsOf(d.item);
    if (kinds.length === 0) continue;
    const standing = standingOf(d.item);
    if (standing === "more") {
      for (const h of harnesses) {
        if (more.get(h)?.has(idOfItem(d.item))) homeRest.set(h, [...(homeRest.get(h) ?? []), d]);
      }
    }
    const kind = webhookKind(kinds, harnesses);
    if (standing !== "told" || kind === undefined) continue;
    for (const candidate of causeCandidates(d, kind, (h) => !homeMuted(kind, groupsOf([h])))) {
      emit(homeMember, candidate, ["webhook"], homeQuiet, false);
    }
  }
  for (const [harness, items] of homeRest) {
    const kind = webhookKind(kindsAmong(items), [harness]);
    if (kind === undefined) continue;
    for (const candidate of moreCandidates(harness, items)(kind)) {
      emit(homeMember, candidate, ["webhook"], homeQuiet, false);
    }
  }
  for (const harness of unreadable) {
    const kind = webhookKind(FAILED_RUN_KINDS, [harness]);
    if (kind === undefined) continue;
    for (const candidate of unreadableCandidates(harness)(kind)) {
      emit(homeMember, candidate, ["webhook"], homeQuiet, false);
    }
  }
  for (const e of events) {
    if (!webhookOn(e.kind) || homeMuted(e.kind, e.groups)) continue;
    emit(homeMember, signalCandidate(e), ["webhook"], homeQuiet, false);
  }

  return {
    now,
    notices,
    held,
    suppressed,
    conditions,
    causes: [...causes.values()],
    unread: [...unread],
    runsUnread: [...runsUnread],
    overSummaries,
  };
}

/** When a person set aside what these runs fail for, if the newest of them failed since. */
function setAsideBefore(runs: CauseRuns, overlay: ItemOverlay | undefined): number | undefined {
  if (overlay?.state !== "resolved" || overlay.how === undefined) return undefined;
  const at = msOf(overlay.at);
  return at !== undefined && runs.newest !== undefined && runs.newest >= at ? at : undefined;
}

/** The condition that a harness fails for more causes than it is told of one by one. */
const moreKeyOf = (harness: string): string => `more-causes:${harness}`;
/** The condition that a harness's run ledger has stayed unreadable. */
const unreadableKeyOf = (harness: string): string => `${RUNS_UNREADABLE}:${harness}`;

/**
 * The causes that open items stand for, by the item's id, with the harnesses that fail for
 * each; and by harness, what is left once {@link CAUSES_PER_HARNESS} are taken: those it is
 * told of already, then those with its newest failures. What is left is one more cause, under
 * {@link moreKeyOf}, so it is told again as any other is. `overlayOf` is what people did about
 * an item in one harness.
 */
function openCausesOf(
  drafted: readonly Drafted[],
  failed: FailedRuns,
  episodes: Remembered["episodes"],
  overlayOf: (harness: string, id: string) => ItemOverlay | undefined,
): {
  readonly causes: Map<string, OpenCause>;
  readonly more: ReadonlyMap<string, ReadonlySet<string>>;
} {
  type Failing = OpenCause["harnesses"][number];
  type Found = Failing & { readonly key: string; readonly kind: string };
  const byHarness = new Map<string, Found[]>();
  for (const { item } of drafted) {
    if (!OPEN_STATES.has(item.state)) continue;
    for (const harness of harnessesOfItem(item)) {
      const runs = failed.open(item, harness);
      if (runs === undefined) continue;
      const found = byHarness.get(harness) ?? [];
      const key = idOfItem(item);
      const setAside = setAsideBefore(runs, overlayOf(harness, key));
      found.push({
        ...runs,
        harness,
        key,
        kind: item.cause?.kind ?? "",
        ...(setAside !== undefined ? { setAside } : {}),
      });
      byHarness.set(harness, found);
    }
  }
  const causes = new Map<string, OpenCause & { readonly harnesses: Failing[] }>();
  const more = new Map<string, Set<string>>();
  for (const [harness, found] of byHarness) {
    const told = new Set(
      found.map(({ key }) => key).filter((k) => episodes.get(k)?.harnesses?.get(harness)?.open),
    );
    found.sort(
      (a, b) =>
        Number(told.has(b.key)) - Number(told.has(a.key)) ||
        b.latest - a.latest ||
        (a.key < b.key ? -1 : 1),
    );
    for (const { key, kind, ...runs } of found.slice(0, CAUSES_PER_HARNESS)) {
      const cause = causes.get(key) ?? { key, kind, harnesses: [] };
      cause.harnesses.push(runs);
      causes.set(key, cause);
    }
    const left = found.slice(CAUSES_PER_HARNESS);
    if (left.length === 0) continue;
    more.set(harness, new Set(left.map(({ key }) => key)));
    const key = moreKeyOf(harness);
    causes.set(key, { key, kind: "more", harnesses: [{ ...together(left), harness }] });
  }
  return { causes, more };
}

/**
 * A person's daily summary as it would go now, whatever the time it is set for (in their
 * own time zone, or UTC while they set none); `undefined` when nothing waits for them and
 * nothing closed. Pure.
 */
export function digestPreview(input: PlanInput, member: string): DigestContent | undefined {
  const r = input.recipients.find((x) => x.id === member);
  if (r === undefined) return undefined;
  const record = input.records.get(member);
  const timezone = record?.digest?.timezone ?? "UTC";
  const records = new Map(input.records);
  records.set(member, {
    ...(record ?? { v: 1 as const, updatedAt: new Date(input.now).toISOString() }),
    digest: { at: "00:00", timezone },
  });
  const plan = planNotices({ ...input, recipients: [r], records, signals: [] });
  return [...plan.notices, ...plan.held].find((n) => n.reason === "digest")?.digest;
}

/** A person's daily summary: what waits for them, by band and harness, and what closed. */
function digestFor(
  r: PlanRecipient,
  record: MemberRecord | undefined,
  drafted: readonly Drafted[],
  input: PlanInput,
  date: string,
  now: number,
  snoozedFor: (item: AttentionItem, r: PlanRecipient) => boolean,
): DigestContent {
  const slugOf = new Map(input.harnesses.map((h) => [h.id, harnessNameOf(h.id, h.slug)]));
  const readable = drafted.filter(({ item }) => {
    const harnesses = harnessesOfItem(item);
    return (
      harnesses.length > 0 &&
      harnesses.every((h) => r.may("h.read", h)) &&
      choiceFor(record, harnesses) !== "off"
    );
  });
  const waiting = readable.filter(
    ({ item }) => OPEN_STATES.has(item.state) && !hiddenNow(item) && !snoozedFor(item, r),
  );
  const since = now - DAY_MS;
  const resolved = readable.filter(
    ({ item }) => item.state === "resolved" && (msOf(item.resolution?.at) ?? 0) >= since,
  ).length;
  const byBand: Record<string, number> = {};
  const oldest: Record<string, string[]> = {};
  for (const { item } of [...waiting].sort(
    (a, b) => (msOf(a.item.since) ?? 0) - (msOf(b.item.since) ?? 0),
  )) {
    byBand[item.band] = (byBand[item.band] ?? 0) + 1;
    const refs = oldest[item.band] ?? [];
    if (refs.length < 3) refs.push(idOfItem(item));
    oldest[item.band] = refs;
  }
  const mergeReady = waiting.filter(({ item }) => item.kind === "merge-ready").length;
  const digest = buildDigest(
    waiting.map(({ item }) => {
      const first = harnessesOfItem(item)[0] ?? "";
      return { key: `${item.band} in ${slugOf.get(first) ?? first}` };
    }),
    { maxGroups: 12, sort: "key" },
  );
  const lines = [
    digestToText(digest, `Your CrewHaus summary for ${date}`),
    ...Object.entries(oldest).map(
      ([band, refs]) => `Oldest waiting to ${band}: ${refs.join(", ")}`,
    ),
    `Resolved since your last summary: ${resolved}`,
    ...(mergeReady > 0
      ? [`${mergeReady} pull request${mergeReady === 1 ? "" : "s"} ready for review`]
      : []),
  ];
  return {
    date,
    waiting: waiting.length,
    byBand,
    oldest,
    resolved,
    mergeReady,
    text: lines.join("\n"),
  };
}
