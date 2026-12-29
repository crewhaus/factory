/**
 * An owner's rules for Home's assistant (#523, #517): on these harnesses, it may carry out
 * these operations once the member who asked confirms them. The rules are Home's own
 * (`<hangarRoot>/control/`), and never a harness's.
 *
 * - **Turning one on** needs the page as it is now and `Home` typed to confirm, and a person:
 *   never a service or a system actor. A harness is covered by at most one rule that has not
 *   ended. There is no change, pause or resume: a rule is turned off, and another turned on.
 * - **What a rule reads as** is worked out at every read and written nowhere: its end from the
 *   clock, and a suspension from its reason, so it lasts exactly as long as that does. A rule
 *   turned on under another list of operations is suspended, and so is one whose owner no
 *   longer manages Home's settings. Where that can't be told, it allows nothing.
 * - **Using one** takes a claim first: a line for each operation, all of them or none, inside
 *   the rule's daily limit for that member. The limit counts what every assistant rule carried
 *   out for them that day (UTC), from the moment a plan starts, whatever came of it.
 * - **A command under one** may start only while the rule still stands and the assistant may
 *   act: `allows` is asked wherever a receipt's command is checked before it runs. A run that
 *   waits for a daemon is ended by Home (`ruledOut`), since the daemon that starts it asks
 *   nothing. While Home is not running, or the harness is not on Home's list, such a run goes
 *   by the rule's end date (`endOf`), and Home asks again as soon as it can.
 *
 * Who turned a rule on or off is the actor that command's own receipt names, handed on by its
 * effect. Whose use is counted is who Home itself says the member is, on every harness alike.
 */
import { type LocalIdentity, loadAccessSnapshot } from "@crewhaus/access-control";
import {
  type CommandReceipt,
  type DelegationLogLine,
  type DelegationLogView,
  type DelegationPage,
  type DelegationRevisionView,
  type DelegationRuleRow,
  type DelegationRuleView,
  type DelegationSubject,
  type DelegationTerms,
  type DelegationTermsRequest,
  type SuspendReason,
  canonicalJson,
  isId,
  mintId,
  parseActor,
  parseRef,
} from "@crewhaus/control-contract";
import {
  ASSISTANT_CEILING,
  type AssistantTerms,
  type ConsequenceLine,
  assistantTermsProblem,
  commandLineOf,
  effectiveRuleState,
  normalizeAssistantTerms,
  renderConsequences,
} from "@crewhaus/control-contract/delegation";
import {
  CONSEQUENCES_LABEL,
  DELEGATION_TERMS_LABEL,
  type LedgerRecord,
  casAppendForLineLocked,
  casAppendLocked,
  delegationRuleOf,
  delegationsLedger,
  foldStanding,
  keyedDigest,
  logComplete,
  readDelegationLog,
  readDelegations,
  readPage,
  withDelegationLog,
  withLedgerLockOrRefusal,
} from "@crewhaus/control-records";
import { homeActorNow } from "./actor";
import { receiptOf } from "./commands";
import {
  type DelegationHarness,
  type DelegationRefusal,
  PAGE_UNBUILDABLE,
  auditDelegation,
  ceilingDigestOf,
  ruleViewOf,
} from "./delegations";
import { isServiceActor } from "./deployments";
import type { AuditSinkFor } from "./executor";
import { commandsLedgerOf, ensureLedgerKey, readLedgerKey } from "./ledgers";
import { isSpent } from "./unwritten";
import type { ControlDeps } from "./wire";

const DAY_MS = 86_400_000;
/** A rule's lines, as `get` shows them, are at most this many: its latest. */
const LOG_VIEW_LINES = 2000;
/** A rule's history, as `get` shows it, reads at most this many rows. */
const HISTORY_ROWS = 500;

/** What a person types to confirm, and what the page names in a harness's place. */
export const ASSISTANT_RULE_CONFIRM = "Home";

/** What every rule for the assistant is bound to now. */
export const ASSISTANT_CEILING_DIGEST = ceilingDigestOf(ASSISTANT_CEILING);

/**
 * The registered harness an id names, with the name its page shows, or nothing. Without a
 * `dir` it is one no rule can cover: it is archived, or its folder can't be found.
 */
export type AssistantHarnessOf = (
  id: string,
) => (Pick<DelegationHarness, "id" | "name"> & { readonly dir?: string }) | undefined;

/** A rule that may be used now, on the harness it was asked for. */
export type ActiveAssistantRule = {
  readonly rule: string;
  readonly revision: number;
  readonly operations: readonly string[];
  readonly daily: number;
};

export type AssistantRuleWrite = { readonly ok: true; readonly view: DelegationRuleView };

export type AssistantRuleDetail = {
  readonly rule: DelegationRuleView;
  readonly terms: DelegationTerms;
  readonly revisions: readonly DelegationRevisionView[];
  readonly log: readonly DelegationLogView[];
  /** The rule covers harnesses, or did something on one, that the reader may not see. */
  readonly partial: boolean;
  /** Older rows or lines were left out. */
  readonly capped: boolean;
  /** Part of what the rules did can't be read, so there may be more lines and uses. */
  readonly unread: boolean;
};

export type AssistantRuleListing = {
  readonly items: readonly DelegationRuleView[];
  /** What could not be read, one sentence each. */
  readonly unreadable: readonly string[];
};

/** Why a run that waits is ended for the rule it waits under, as its `cancelled` row says. */
export type RuledOutReason = "rule-ended" | "rule-unreadable";

/** Whether a reader may see a harness. */
type MayRead = (harness: string) => boolean;

/** One use of a rule: whose, under which command, and what it is about. */
export type AssistantUse = {
  readonly rule: string;
  readonly revision: number;
  /** The stored actor of the plan's own receipt. */
  readonly member: string;
  /** `home/harness/<h>`, at the confirmed plan's digest. */
  readonly subject: DelegationSubject;
};

/**
 * How a use ended: carried out, not known, or not carried out, because the operation was
 * refused or failed, or because the rule no longer stood.
 */
export type AssistantUseEnd = "acted" | "outcome-unknown" | "effect-failed" | "rule-revoked";

export type AssistantRules = {
  list(reader: { readonly mayRead: MayRead }): Promise<AssistantRuleListing>;
  get(
    rule: string,
    reader: { readonly mayRead: MayRead },
  ): Promise<{ readonly ok: true; readonly detail: AssistantRuleDetail } | DelegationRefusal>;
  /** The page as it is now. Creates no key and writes nothing. */
  preview(request: {
    readonly terms: DelegationTermsRequest | undefined;
    readonly harnessOf: AssistantHarnessOf;
  }): Promise<{ readonly ok: true; readonly page: DelegationPage } | DelegationRefusal>;
  enable(request: {
    readonly terms: DelegationTermsRequest | undefined;
    readonly consequencesDigest: string;
    readonly confirm: string;
    readonly harnessOf: AssistantHarnessOf;
    /** The receipt's actor. */
    readonly owner: string;
    readonly cmd: string;
  }): Promise<AssistantRuleWrite | DelegationRefusal>;
  revoke(request: {
    readonly rule: string;
    readonly expect?: number;
    /** The receipt's actor. */
    readonly by: string;
    readonly cmd: string;
  }): Promise<AssistantRuleWrite | DelegationRefusal>;
  /**
   * The rule that lets the assistant act on this harness now, or `undefined`. Read from the
   * records each time: it is asked where something is about to run.
   */
  activeFor(harness: string): Promise<ActiveAssistantRule | undefined>;
  /**
   * Whether a command may still run as far as the rule its receipt names goes: `true` for one
   * that names no rule for the assistant, and otherwise only while the assistant may act and
   * that rule stands at that revision, on that harness, for that operation. Read from the
   * records each time.
   */
  allows(receipt: Pick<CommandReceipt, "authority" | "kind" | "target">): boolean;
  /**
   * Which of these commands, each of which queued a run that waits on this harness, no longer
   * let it start, and why: `rule-ended` where {@link allows} refuses the receipt under the rule
   * it names, `rule-unreadable` where the receipt can't be read, on a harness a rule covers or
   * covered. A rule these records never held is another Home's over the same harness, which
   * ends its own.
   */
  ruledOut(
    harness: { readonly id: string; readonly dir: string },
    cmds: readonly string[],
  ): ReadonlyMap<string, RuledOutReason>;
  /**
   * When (epoch milliseconds) the rule a receipt names ends by its own date: now, where that
   * can't be read. `undefined` for a receipt that names no rule for the assistant.
   */
  endOf(receipt: Pick<CommandReceipt, "authority">): number | undefined;
  /**
   * Whose uses a caller's are: the member, or this computer's own user as Home's own records
   * name them. No file of a harness has a say in it, so one person is one member on all of
   * them. `undefined`: Home has no key to name one with, so it has no rule either.
   */
  memberOf(principal: string | undefined): string | undefined;
  /** How much of the daily limit this member used today; `undefined` when it can't be told. */
  usedToday(member: string): number | undefined;
  /** Take `count` uses for this member, all of them or none, before the first is carried out. */
  claim(
    use: AssistantUse & { readonly count: number; readonly daily: number; readonly cmd: string },
  ): Promise<{ readonly ok: true } | { readonly ok: false; readonly why: "limit" | "unavailable" }>;
  /** Record how one operation ended, under its own receipt when it has one. */
  settle(
    use: AssistantUse & { readonly cmd?: string; readonly ended: AssistantUseEnd },
  ): Promise<void>;
};

export type AssistantRulesDeps = {
  readonly hangarRoot: string;
  readonly identity: LocalIdentity;
  readonly now: () => number;
  readonly authorizeActor?: ControlDeps["authorizeActor"];
  readonly mayAct?: ControlDeps["assistantMayAct"];
  readonly harnessDirOf: (id: string) => string | undefined;
  readonly audit?: AuditSinkFor;
};

const iso = (ms: number): string => new Date(ms).toISOString();
const dayOf = (at: string): string => at.slice(0, 10);

const refusal = (
  code: DelegationRefusal["code"],
  reason: string,
  page?: DelegationPage,
): DelegationRefusal => ({ ok: false, code, reason, ...(page !== undefined ? { page } : {}) });

const NOT_READ = "Home's rules for the assistant can't all be read, so nothing was changed.";
const LOG_UNREAD =
  "Part of what the assistant's rules did cannot be read, so it carries nothing out until it can.";

const hasEnded = (rule: DelegationRuleRow, now: number): boolean => {
  const { state } = effectiveRuleState(rule, now, 0);
  return state !== "active" && state !== "suspended";
};

const sameRow = (a: DelegationRuleRow, b: DelegationRuleRow): boolean =>
  a.state === b.state && a.revision === b.revision && a.at === b.at && a.cmd === b.cmd;

/** What a rule's row says it covers: nothing, where it says something else. */
function termsOf(rule: DelegationRuleRow): AssistantTerms["scope"] {
  const { operations, harnesses, daily } = rule.terms.scope ?? {};
  const names = (value: unknown): readonly string[] =>
    Array.isArray(value) ? (value as readonly string[]) : [];
  return {
    operations: names(operations),
    harnesses: names(harnesses),
    daily: typeof daily === "number" ? daily : 0,
  };
}

/** The harness a line is about. */
function harnessOfLine(line: DelegationLogLine): string | undefined {
  const parsed = line.subject === undefined ? undefined : parseRef(line.subject.ref);
  return parsed !== undefined && !("error" in parsed) && parsed.kind === "harness"
    ? parsed.id
    : undefined;
}

/** The harness a ref names or stands in. */
function harnessOfRef(ref: string): string | undefined {
  const parsed = parseRef(ref);
  if ("error" in parsed) return undefined;
  return parsed.kind === "harness" ? parsed.id : parsed.scope;
}

/** What the page says of these terms, from the action's own templates. */
function linesOf({ scope }: AssistantTerms, names: readonly string[]): ConsequenceLine[] {
  return [
    ...scope.operations.map((id) => ({ template: `does.assistant.op.${id}` })),
    { template: "does.assistant.harnesses", params: { harnesses: names } },
    { template: "does.assistant.daily", params: { count: scope.daily } },
  ];
}

type Page = {
  readonly page: DelegationPage;
  readonly terms: AssistantTerms;
  readonly hmac?: CryptoKey;
};

export function createAssistantRules(deps: AssistantRulesDeps): AssistantRules {
  const { hangarRoot, now } = deps;
  const ledger = delegationsLedger(hangarRoot, "workspace");
  const readRules = () => readDelegations(hangarRoot, "workspace");
  /** Every line of what the rules did, and whether a part of them can't be read. */
  const readUses = (): {
    readonly lines: readonly DelegationLogLine[];
    readonly unread: boolean;
  } => {
    const log = readDelegationLog(hangarRoot, { scope: "workspace" });
    return log.state === "present"
      ? { lines: log.lines, unread: !logComplete(log.anomalies) }
      : { lines: [], unread: false };
  };

  /** Why this actor never turns a rule on or off, or `undefined`. */
  const personless = (actor: string): string | undefined => {
    const form = parseActor(actor)?.form;
    return (form === "principal" && !isServiceActor(hangarRoot, actor)) || form === "stored-local"
      ? undefined
      : "A rule for the assistant is turned on and off by a person.";
  };

  /**
   * Whether the owner who turned a rule on still manages Home's settings: a member by the
   * access records as they are now, and this computer's own user while the records link them
   * to no one else. `undefined`: it can't be told.
   */
  const ownerHolds = (owner: string, cmd: string): boolean | undefined => {
    try {
      if (!isId("prn", owner)) {
        const own = homeActorNow(hangarRoot, deps.identity);
        return own === undefined ? undefined : own === owner;
      }
      const read = loadAccessSnapshot(hangarRoot);
      if (read.state === "present" && read.snapshot.owner === owner) return true;
      return deps.authorizeActor?.(owner, "home.settings.manage", `home/cmd/${cmd}`);
    } catch {
      return undefined;
    }
  };

  /** Why a rule that would be active allows nothing now; `unknown` is no suspension. */
  const heldBack = (
    rule: DelegationRuleRow,
  ):
    | Extract<SuspendReason, "ceiling-changed" | "owner-authority-changed">
    | "unknown"
    | undefined => {
    if (
      rule.ceilingDigest !== ASSISTANT_CEILING_DIGEST ||
      rule.policyRevision !== ASSISTANT_CEILING_DIGEST ||
      assistantTermsProblem(rule.terms) !== undefined
    ) {
      return "ceiling-changed";
    }
    const holds = ownerHolds(rule.owner, rule.cmd);
    return holds === true ? undefined : holds === false ? "owner-authority-changed" : "unknown";
  };

  /** The rule that stands over this harness now, read from the records. */
  const standingOver = (harness: string): ActiveAssistantRule | undefined => {
    const read = readRules();
    if (read.state !== "present" || read.anomalies.length > 0) return undefined;
    const rule = read.rows.find(
      (row) =>
        row.action === "assistant" &&
        effectiveRuleState(row, now(), 0).state === "active" &&
        termsOf(row).harnesses.includes(harness),
    );
    if (rule === undefined || heldBack(rule) !== undefined) return undefined;
    const { operations, daily } = termsOf(rule);
    return { rule: rule.id, revision: rule.revision, operations, daily };
  };

  const allows: AssistantRules["allows"] = ({ authority, kind, target }) => {
    if (authority?.kind !== "assistant-rule") return true;
    try {
      if (deps.mayAct?.() === false) return false;
      const harness = harnessOfRef(target);
      const rule = harness === undefined ? undefined : standingOver(harness);
      return (
        rule !== undefined &&
        rule.rule === authority.rule &&
        rule.revision === authority.revision &&
        // The plan's own command, or an operation the rule names.
        (kind === "assistant.act" || rule.operations.includes(kind))
      );
    } catch {
      return false;
    }
  };

  /**
   * Whether the rules were read whole and none of them is one `isIt` finds. False where a part
   * can't be read: what is asked about may be in it.
   */
  const neverHeld = (
    read: ReturnType<typeof readRules>,
    isIt: (row: DelegationRuleRow) => boolean,
  ): boolean =>
    read.state === "absent" ||
    (read.state === "present" && read.anomalies.length === 0 && !read.rows.some(isIt));

  /** The harnesses of these that a rule which has not ended covers. */
  const coveredBy = (
    rules: readonly DelegationRuleRow[],
    harnesses: readonly string[],
  ): readonly string[] => {
    const taken = new Set(
      rules
        .filter((rule) => rule.action === "assistant" && !hasEnded(rule, now()))
        .flatMap((rule) => termsOf(rule).harnesses),
    );
    return harnesses.filter((id) => taken.has(id));
  };

  const alreadyCovered = (
    ids: readonly string[],
    harnessOf: AssistantHarnessOf,
  ): DelegationRefusal => {
    const names = ids.map((id) => harnessOf(id)?.name ?? id).join(", ");
    return refusal(
      "conflict",
      `A rule already covers ${names}. Turn that rule off first, or leave ${ids.length === 1 ? "it" : "them"} out.`,
    );
  };

  /** The rule as a reader sees it: every use counted, the last one only where they may read. */
  const viewOf = (
    rule: DelegationRuleRow,
    lines: readonly DelegationLogLine[],
    mayRead: MayRead,
  ): DelegationRuleView => {
    const { lastAction: _hidden, ...view } = ruleViewOf(rule, lines, now());
    const { lastAction } = ruleViewOf(
      rule,
      lines.filter((line) => mayRead(harnessOfLine(line) ?? "")),
      now(),
    );
    const held = view.state === "active" ? heldBack(rule) : undefined;
    return {
      ...view,
      ...(lastAction !== undefined ? { lastAction } : {}),
      ...(held !== undefined && held !== "unknown"
        ? { state: "suspended" as const, suspendedReason: held }
        : {}),
    };
  };

  /** The page from the terms and the harnesses as they are now. */
  const pageFor = async (
    request: DelegationTermsRequest | undefined,
    harnessOf: AssistantHarnessOf,
    key: "read" | "ensure",
  ): Promise<Page | DelegationRefusal> => {
    const problem = assistantTermsProblem(request);
    if (problem !== undefined) return refusal("invalid", problem);
    const terms = normalizeAssistantTerms(request as DelegationTermsRequest);
    const names: string[] = [];
    for (const id of terms.scope.harnesses) {
      const harness = harnessOf(id);
      if (harness?.name === undefined || harness.id !== id) {
        return refusal("invalid", `Home has no harness by the id ${id}.`);
      }
      if (harness.dir === undefined) {
        return refusal(
          "invalid",
          `${harness.name} is archived or its folder can't be found, so a rule can't cover it.`,
        );
      }
      names.push(harness.name);
    }
    let drawn: ReturnType<typeof renderConsequences>;
    try {
      drawn = renderConsequences({
        action: "assistant",
        harness: { id: "home", name: ASSISTANT_RULE_CONFIRM },
        terms,
        ceiling: { digest: ASSISTANT_CEILING_DIGEST, policyRevision: ASSISTANT_CEILING_DIGEST },
        requiredGates: [],
        host: linesOf(terms, names),
        endsOn: dayOf(iso(now() + terms.days * DAY_MS)),
      });
    } catch {
      return refusal("invalid", PAGE_UNBUILDABLE);
    }
    const read =
      key === "ensure"
        ? await ensureLedgerKey("workspace", hangarRoot)
        : await readLedgerKey("workspace", hangarRoot);
    if (read.state === "unreadable") return refusal("unavailable", read.reason);
    const hmac = read.state === "present" ? read.hmac : undefined;
    return {
      page: {
        action: "assistant",
        title: drawn.title,
        sections: drawn.sections,
        text: drawn.text,
        ...(hmac !== undefined
          ? {
              consequencesDigest: await keyedDigest(hmac, CONSEQUENCES_LABEL, [
                canonicalJson(drawn.material),
              ]),
            }
          : { note: "Turning it on sets up Home's key first." }),
        confirmName: ASSISTANT_RULE_CONFIRM,
        verb: `crewhaus ${commandLineOf(drawn.argv)}`,
      },
      terms,
      ...(hmac !== undefined ? { hmac } : {}),
    };
  };

  /** One audit record beside a change, on each covered harness that is live and keeps a log. */
  const auditChange = async (event: "enable" | "revoke", rule: DelegationRuleRow) => {
    for (const id of termsOf(rule).harnesses) {
      const dir = deps.harnessDirOf(id);
      if (dir === undefined) continue;
      await auditDelegation(deps.audit, dir, {
        event,
        rule: rule.id,
        revision: rule.revision,
        cmd: rule.cmd,
        actor: rule.by ?? rule.owner,
        outcome: rule.state,
      });
    }
  };

  const everything: MayRead = () => true;

  const lineOf = (use: AssistantUse): Omit<DelegationLogLine, "event"> => ({
    v: 1,
    at: iso(now()),
    rule: use.rule,
    revision: use.revision,
    subject: use.subject,
    appliedBy: use.member,
  });

  /** Today's uses of one member, over every rule the lines name. */
  const usesToday = (lines: readonly DelegationLogLine[], member: string): number => {
    const today = dayOf(iso(now()));
    return lines.filter(
      (line) => line.event === "planned" && line.appliedBy === member && dayOf(line.at) === today,
    ).length;
  };

  return {
    async list({ mayRead }) {
      const read = readRules();
      const unreadable =
        read.state === "unreadable"
          ? [
              `The assistant's rules cannot be read, so it carries nothing out until they can: ${read.reason}`,
            ]
          : read.state === "present" && read.anomalies.length > 0
            ? [
                "Part of the assistant's rules cannot be read, so it carries nothing out until it can.",
              ]
            : [];
      const { lines, unread } = readUses();
      if (unread) unreadable.push(LOG_UNREAD);
      const rows = read.state === "present" ? read.rows : [];
      const items: DelegationRuleView[] = [];
      for (const row of [...rows].sort((a, b) => (a.id < b.id ? 1 : -1))) {
        if (row.action === "assistant") items.push(viewOf(row, lines, mayRead));
      }
      return { items, unreadable };
    },

    async get(id, { mayRead }) {
      const read = readRules();
      if (read.state === "unreadable") return refusal("unavailable", read.reason);
      if (read.state === "present" && read.unread?.has(id)) {
        return refusal("unavailable", "What was last changed about this rule can't be read.");
      }
      const row = read.state === "present" ? read.rows.find((r) => r.id === id) : undefined;
      if (row === undefined || row.action !== "assistant") {
        return refusal("not-found", "Home has no rule for the assistant by that id.");
      }
      const { lines, unread } = readUses();
      const own = lines.filter((line) => line.rule === id);
      const seen = own.filter((line) => mayRead(harnessOfLine(line) ?? ""));
      const harnesses = termsOf(row).harnesses.filter(mayRead);
      const history = readPage(ledger, { limit: HISTORY_ROWS });
      const revisions = [...history.items].reverse().flatMap((item): DelegationRevisionView[] => {
        const one = delegationRuleOf(item.record);
        return one === undefined || one.id !== id
          ? []
          : [
              {
                revision: one.revision,
                state: one.state,
                at: one.at,
                days: one.terms.days,
                ...(one.reason !== undefined ? { reason: one.reason } : {}),
              },
            ];
      });
      return {
        ok: true,
        detail: {
          rule: viewOf(row, lines, mayRead),
          terms: { ...row.terms, scope: { ...row.terms.scope, harnesses } },
          revisions,
          log: seen.slice(-LOG_VIEW_LINES).map((line) => ({
            at: line.at,
            event: line.event,
            revision: line.revision,
            ...(line.cmd !== undefined ? { cmd: line.cmd } : {}),
            ...(line.reason !== undefined ? { reason: line.reason } : {}),
          })),
          partial: harnesses.length < termsOf(row).harnesses.length || seen.length < own.length,
          capped: seen.length > LOG_VIEW_LINES || history.next !== undefined,
          unread,
        },
      };
    },

    async preview({ terms, harnessOf }) {
      const drawn = await pageFor(terms, harnessOf, "read");
      if ("ok" in drawn) return drawn;
      // Said before the page is read; it is asked again, under the lock, as one is turned on.
      const read = readRules();
      const rows = read.state === "present" ? read.rows : [];
      const taken = coveredBy(rows, drawn.terms.scope.harnesses);
      return taken.length > 0 ? alreadyCovered(taken, harnessOf) : { ok: true, page: drawn.page };
    },

    async enable({ terms: asked, consequencesDigest, confirm, harnessOf, owner, cmd }) {
      const no = personless(owner);
      if (no !== undefined) return refusal("forbidden", no);
      const drawn = await pageFor(asked, harnessOf, "ensure");
      if ("ok" in drawn) return drawn;
      const { page, terms, hmac } = drawn;
      const digest = page.consequencesDigest;
      if (hmac === undefined || digest === undefined || digest !== consequencesDigest) {
        return refusal(
          "precondition-failed",
          "What turning this rule on means has changed: read the page again.",
          page,
        );
      }
      if (confirm !== ASSISTANT_RULE_CONFIRM) {
        return refusal("invalid", `Type ${ASSISTANT_RULE_CONFIRM} to confirm.`);
      }
      const at = now();
      const { harnesses } = terms.scope;
      const row: DelegationRuleRow = {
        v: 1,
        at: iso(at),
        id: mintId("rule", { now: at }),
        state: "enabled",
        kind: "delegate",
        action: "assistant",
        revision: 1,
        scope: { harnesses },
        terms,
        termsDigest: await keyedDigest(hmac, DELEGATION_TERMS_LABEL, [canonicalJson(terms)]),
        ceilingDigest: ASSISTANT_CEILING_DIGEST,
        policyRevision: ASSISTANT_CEILING_DIGEST,
        consequencesDigest: digest,
        expiresAt: iso(at + terms.days * DAY_MS),
        owner,
        by: owner,
        cmd,
      };
      if (ownerHolds(owner, cmd) === false) {
        return refusal("forbidden", "Only someone who manages Home's settings can do this.");
      }
      const written = await withLedgerLockOrRefusal(
        ledger,
        async (): Promise<DelegationRefusal | undefined> => {
          const read = readRules();
          if (
            read.state === "unreadable" ||
            (read.state === "present" && read.anomalies.length > 0)
          ) {
            return refusal("unavailable", NOT_READ);
          }
          const taken = coveredBy(read.state === "present" ? read.rows : [], harnesses);
          if (taken.length > 0) return alreadyCovered(taken, harnessOf);
          const cas = await casAppendForLineLocked(
            ledger,
            row.id,
            null,
            row as unknown as LedgerRecord,
          );
          return cas.ok && cas.applied
            ? undefined
            : refusal(
                "unavailable",
                "The rule is not on, since it can't be written down now. Turn it on again.",
              );
        },
      );
      if (written !== undefined) {
        return "path" in written ? refusal("unavailable", written.reason) : written;
      }
      await auditChange("enable", row);
      return { ok: true, view: viewOf(row, [], everything) };
    },

    async revoke({ rule: id, expect, by, cmd }) {
      const no = personless(by);
      if (no !== undefined) return refusal("forbidden", no);
      const done = await withLedgerLockOrRefusal(
        ledger,
        async (): Promise<DelegationRuleRow | DelegationRefusal> => {
          const read = readRules();
          if (read.state === "unreadable") return refusal("unavailable", read.reason);
          if (read.state === "present" && read.unread?.has(id)) {
            return refusal("unavailable", "What was last changed about this rule can't be read.");
          }
          const current = read.state === "present" ? read.rows.find((r) => r.id === id) : undefined;
          if (current === undefined || current.action !== "assistant") {
            return refusal("not-found", "Home has no rule for the assistant by that id.");
          }
          if (hasEnded(current, now())) {
            return refusal("conflict", "This rule has already ended.");
          }
          if (expect !== undefined && expect !== current.revision) {
            return refusal("conflict", "This rule has changed since; read it again.");
          }
          const { reason: _reason, ...kept } = current;
          const next: DelegationRuleRow = { ...kept, at: iso(now()), state: "revoked", by, cmd };
          // What stops a rule stands once it is claimed, also while its line can't be written.
          return isSpent(
            await casAppendLocked(ledger, id, current.state, next as unknown as LedgerRecord),
          )
            ? next
            : refusal("unavailable", "The rule is still on: this can't be written down now.");
        },
      );
      if ("path" in done) return refusal("unavailable", done.reason);
      if ("ok" in done) return done;
      await auditChange("revoke", done);
      return { ok: true, view: viewOf(done, readUses().lines, everything) };
    },

    activeFor: async (harness) => standingOver(harness),

    allows,

    ruledOut({ id, dir }, cmds) {
      const out = new Map<string, RuledOutReason>();
      const rules = readRules();
      // Where no rule ever covered the harness, no receipt there is under one of this Home's.
      if (cmds.length === 0 || neverHeld(rules, (row) => termsOf(row).harnesses.includes(id))) {
        return out;
      }
      const fold = foldStanding(commandsLedgerOf(dir));
      for (const cmd of cmds) {
        const found = fold.ok ? fold.objects.get(cmd) : undefined;
        if (found === undefined) {
          out.set(cmd, "rule-unreadable");
          continue;
        }
        const receipt = receiptOf(found.record);
        const { authority } = receipt;
        if (authority?.kind !== "assistant-rule") continue;
        if (neverHeld(rules, (row) => row.id === authority.rule)) continue;
        if (!allows(receipt)) out.set(cmd, "rule-ended");
      }
      return out;
    },

    endOf({ authority }) {
      if (authority?.kind !== "assistant-rule") return undefined;
      const read = readRules();
      const rule =
        read.state === "present" ? read.rows.find((row) => row.id === authority.rule) : undefined;
      const ends = Date.parse(rule?.expiresAt ?? "");
      return Number.isFinite(ends) ? ends : now();
    },

    memberOf: (principal) => principal ?? homeActorNow(hangarRoot, deps.identity),

    usedToday(member) {
      const { lines, unread } = readUses();
      return unread ? undefined : usesToday(lines, member);
    },

    async claim(use) {
      const line = { ...lineOf(use), event: "planned" as const, cmd: use.cmd };
      try {
        const answer = await withDelegationLog(
          hangarRoot,
          ({ lines, append, complete }): "limit" | "unavailable" | "taken" => {
            if (!complete) return "unavailable";
            if (usesToday(lines, use.member) + use.count > use.daily) return "limit";
            for (let i = 0; i < use.count; i += 1) if (!append(line).ok) return "unavailable";
            return "taken";
          },
          "workspace",
        );
        return answer === "taken"
          ? { ok: true }
          : { ok: false, why: answer === "limit" ? "limit" : "unavailable" };
      } catch {
        return { ok: false, why: "unavailable" };
      }
    },

    async settle(use) {
      const { ended } = use;
      const line: DelegationLogLine = {
        ...lineOf(use),
        ...(ended === "acted" || ended === "outcome-unknown"
          ? { event: ended }
          : { event: "refused", reason: ended }),
        ...(use.cmd !== undefined ? { cmd: use.cmd } : {}),
      };
      try {
        await withDelegationLog(hangarRoot, ({ append }) => append(line), "workspace");
      } catch {
        // The operation's own receipt says how it ended; the claim counts all the same.
      }
      const harness = harnessOfLine(line);
      const dir = harness === undefined ? undefined : deps.harnessDirOf(harness);
      if (ended !== "acted" || dir === undefined) return;
      await auditDelegation(deps.audit, dir, {
        event: "act",
        rule: use.rule,
        revision: use.revision,
        ...(use.cmd !== undefined ? { cmd: use.cmd } : {}),
        actor: use.member,
        outcome: "acted",
      });
    },
  };
}
