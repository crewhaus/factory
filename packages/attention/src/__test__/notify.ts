/**
 * Fixtures for the notification tests: people as the planner is handed them, Home's rules,
 * real harnesses folded with no viewer, and ports whose senders record what they were given.
 */
import { join } from "node:path";
import { type AttentionItem, type DecisionClass, classAllows } from "@crewhaus/control-contract";
import {
  createPendingApprovalStore,
  generateApprovalId,
  hashApprovalInput,
} from "@crewhaus/session-store";
import { type ActionLine, appendAction } from "../act/ledger";
import { assembleInbox, foldHarness } from "../fold";
import { DEFAULT_QUIET_HOURS, DEFAULT_RULES, type NotificationRule } from "../notifications/legacy";
import type { PlanHarness, PlanRecipient, SinkReach } from "../notifications/plan";
import type { HomeNotifications, MemberRecord } from "../notifications/records";
import type { NotificationSenders, OutgoingMail, WebhookRequest } from "../notifications/sinks";
import type { NotificationPorts, TickInput } from "../notifications/task";
import type { HarnessAttention } from "../types";
import { MIN, NOW, iso, testFacts } from "./fleet";

export const H = ["hrn_00000000000000a1", "hrn_00000000000000b2", "hrn_00000000000000c3"] as const;
export const PRN = {
  owner: "prn_0000000000000000000000000a",
  maintainer: "prn_0000000000000000000000000b",
  operator: "prn_0000000000000000000000000c",
  viewer: "prn_0000000000000000000000000d",
  other: "prn_0000000000000000000000000e",
} as const;

type Role = "owner" | "maintainer" | "operator" | "viewer";

/** A person as the planner is handed them: a role on the harnesses listed, or on every one. */
export function person(
  id: string,
  role: Role,
  opts: {
    readonly harnesses?: readonly string[];
    readonly owner?: boolean;
    /** Whether they may see items about people; by default they may not. */
    readonly seesPeople?: boolean;
  } = {},
): PlanRecipient {
  const reads = (h: string) => opts.harnesses === undefined || opts.harnesses.includes(h);
  const decideClass: DecisionClass | undefined = role === "viewer" ? undefined : role;
  return {
    id,
    owner: opts.owner ?? role === "owner",
    may: (permission, h) =>
      reads(h) &&
      (permission === "h.read" || (permission === "h.decision.resolve" && role !== "viewer")),
    decides: (h, required) =>
      reads(h) && decideClass !== undefined && classAllows(decideClass, required),
    seesPeople: () => opts.seesPeople ?? false,
    actorOn: () => id,
  };
}

export function home(over: Partial<HomeNotifications> = {}): HomeNotifications {
  return {
    rules: DEFAULT_RULES,
    quietHours: DEFAULT_QUIET_HOURS,
    mutedGroups: [],
    webhookUrl: null,
    ...over,
  };
}

/** Home's rules with `kind` turned on, on these sinks. */
export function ruleOn(
  kind: NotificationRule["kind"],
  sinks: NotificationRule["sinks"],
  rules: readonly NotificationRule[] = DEFAULT_RULES,
): readonly NotificationRule[] {
  return rules.map((r) => (r.kind === kind ? { ...r, enabled: true, sinks } : r));
}

/** Home's rules with every kind off. */
export const allOff: readonly NotificationRule[] = DEFAULT_RULES.map((r) => ({
  ...r,
  enabled: false,
}));

/** A person's record. An email address in it counts as confirmed unless `over` says otherwise. */
export function record(over: Partial<MemberRecord> = {}): MemberRecord {
  const email = over.sinks?.email;
  return {
    v: 1,
    updatedAt: iso(NOW - MIN),
    ...(typeof email === "string" ? { emailConfirmed: email } : {}),
    ...over,
  };
}

export const NO_REACH: SinkReach = { os: false, webhook: false, email: false, slack: false };
export const ALL_REACH: SinkReach = { os: true, webhook: true, email: true, slack: true };

/** Park one request through the store's own writer, with what an agreement stamps. */
export async function parkRequest(
  dir: string,
  opts: {
    readonly at?: number;
    readonly tool?: string;
    readonly input?: unknown;
    readonly kind?: "tool" | "input";
    readonly requiredClass?: DecisionClass;
    readonly escalation?: { readonly at: string; readonly toClass: DecisionClass };
    /** The mark a request about people carries on its record. */
    readonly sensitivity?: "people";
  } = {},
): Promise<string> {
  const at = opts.at ?? NOW - 10 * MIN;
  const store = createPendingApprovalStore({
    rootDir: join(dir, ".crewhaus", "sessions"),
    now: () => new Date(at),
  });
  const id = generateApprovalId();
  const tool = opts.tool ?? "Bash";
  const input = opts.input ?? { command: "ls" };
  await store.persist({
    id,
    toolName: tool,
    inputHash: hashApprovalInput(tool, input),
    input,
    runId: `run_${String(at).slice(-16).padStart(16, "0")}`,
    sessionId: `sess_${"a".repeat(16)}`,
    surface: "daemon",
    createdAt: iso(at),
    ...(opts.kind !== undefined ? { kind: opts.kind } : {}),
    ...(opts.requiredClass !== undefined ? { requiredClass: opts.requiredClass } : {}),
    ...(opts.escalation !== undefined ? { escalation: opts.escalation } : {}),
    ...(opts.sensitivity !== undefined ? { sensitivity: opts.sensitivity } : {}),
  } as never);
  return id;
}

/** Decide one request through the store. */
export async function decideRequest(dir: string, id: string, at: number): Promise<void> {
  const store = createPendingApprovalStore({
    rootDir: join(dir, ".crewhaus", "sessions"),
    now: () => new Date(at),
  });
  await store.resolve(id, "grant", "ana", { via: "cli" });
}

/** Each harness folded with no viewer, as the planner reads it. */
export function foldAll(dirs: readonly string[], now: number, content = false): HarnessAttention[] {
  return dirs.map((dir, i) =>
    foldHarness(dir, testFacts(), now, {
      harness: H[i] as string,
      content,
      ...(content ? { requestShown: () => true } : {}),
    }),
  );
}

/** `n` harnesses read whole that nothing is wrong with: no item, and no group for any run. */
export function readWhole(n: number): HarnessAttention[] {
  return H.slice(0, n).map((harness) => ({
    harness,
    items: [],
    groups: [],
    decisions: [],
    freshness: { asOf: iso(NOW), mode: "projection" },
    overlays: {},
  }));
}

/** Every item across these harnesses, open and settled. */
export function itemsOf(dirs: readonly string[], now: number): AttentionItem[] {
  return [...assembleInbox(foldAll(dirs, now), now, { state: "all" }).all];
}

/** Write one act about an item, as the act writer does. */
export async function act(
  dir: string,
  item: AttentionItem,
  line: Omit<ActionLine, "evidenceRev" | "via"> & { readonly via?: ActionLine["via"] },
): Promise<void> {
  const failed = await appendAction(dir, item, {
    via: "cli",
    evidenceRev: item.evidenceRev,
    ...line,
  } as ActionLine);
  if (failed !== undefined) throw new Error(failed.message);
}

export function harnessesOf(n: number, groups: readonly string[] = []): PlanHarness[] {
  return H.slice(0, n).map((id, i) => ({ id, slug: `harness-${"abc"[i]}`, groups: [...groups] }));
}

/** Senders that record what they were handed, and answer as told. */
export type Recorded = {
  readonly os: Array<readonly string[]>;
  readonly webhook: WebhookRequest[];
  readonly email: OutgoingMail[];
  readonly slack: unknown[];
  calls(): number;
};

export function recordingSenders(
  answer: (sink: string) => { ok: true } | { ok: false; error: string } = () => ({ ok: true }),
): { readonly senders: NotificationSenders; readonly recorded: Recorded } {
  const recorded: Recorded = {
    os: [],
    webhook: [],
    email: [],
    slack: [],
    calls() {
      return this.os.length + this.webhook.length + this.email.length + this.slack.length;
    },
  };
  return {
    recorded,
    senders: {
      os: async (argv) => {
        recorded.os.push(argv);
        return answer("os");
      },
      webhook: async (request) => {
        recorded.webhook.push(request);
        return answer("webhook");
      },
      email: async (mail) => {
        recorded.email.push(mail);
        return answer("email");
      },
      slack: {
        sendDirect: async (member, notice) => {
          recorded.slack.push({ member, notice });
          return answer("slack");
        },
      },
    },
  };
}

/** A refresh that finds everything as the tick gathered it. */
export const unchanged: NotificationPorts["refresh"] = async (gathered, _member, at) => ({
  ...gathered,
  now: at,
});

/** A tick's input around a plan input. */
export function tickInput(
  over: Partial<TickInput> & Pick<TickInput, "recipients" | "attention" | "harnesses">,
): TickInput {
  return {
    home: home(),
    records: new Map(),
    signals: [],
    reach: ALL_REACH,
    link: "https://home.example.test/#/needs-you",
    ...over,
  };
}
