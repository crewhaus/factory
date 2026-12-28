/**
 * What stands between a prepared build and running it, judged from facts a head collected:
 * five checks, in this order, each with a word, a sentence and what puts it right.
 *
 * | Gate | Passes when |
 * |---|---|
 * | `rehearsal` | a rehearsal of exactly this build completed |
 * | `connections` | the keys the build needs are set, and its repositories are connected for what it does |
 * | `authority` | nothing allows more than was agreed, and the owner approved what only they may change |
 * | `decisions` | somebody can make each decision it will ask for |
 * | `spend` | it has a budget in dollars, and its models have a price |
 *
 * Pure: it reads nothing and calls nobody, and passes only on evidence. A fact that could
 * not be read is a reason not to pass. It imports types and `@crewhaus/ir/policy` only, so a
 * head that activates builds loads neither a model adapter nor the compiler for it.
 */
import { sameRevision } from "@crewhaus/ir/policy";

export const CREATION_GATES = Object.freeze([
  "rehearsal",
  "connections",
  "authority",
  "decisions",
  "spend",
] as const);
export type CreationGate = (typeof CREATION_GATES)[number];

/**
 * How a gate stands. Only `passed` and `acknowledged` let a build run; `needs-owner` is one
 * its owner can lift, by activating it themself or by accepting what `ack` names.
 */
export type GateOutcome = "passed" | "acknowledged" | "failed" | "needs-owner" | "not-run";

/** What an owner may accept for one activation, in place of the evidence. */
export const ACKNOWLEDGEMENTS = Object.freeze([
  "rehearsal-unsupported",
  "unbounded-spend",
  "cost-unknown",
] as const);
export type Acknowledgement = (typeof ACKNOWLEDGEMENTS)[number];

/** One thing that is wrong, in words, and the command that puts it right. */
export type GateFinding = {
  readonly code: string;
  readonly say: string;
  readonly verb?: string;
};

export type GateResult = {
  readonly gate: CreationGate;
  readonly result: GateOutcome;
  /** Why, as a closed word; what was accepted, for one that is `acknowledged`. */
  readonly code: string;
  readonly say: string;
  readonly verb?: string;
  /** Each problem of a gate that failed, with its own command: `say` and `verb` sum them up. */
  readonly findings?: readonly Omit<GateFinding, "code">[];
  /** What its owner would have to accept. */
  readonly ack?: readonly Acknowledgement[];
};

export type GateFacts = {
  /** The deployment that would be activated, and its build's digest. */
  readonly deployment: string;
  readonly digest: string;
  readonly shape: { readonly name: string; readonly rehearsable: boolean };
  /** Every rehearsal of this harness, oldest first, or why they cannot be read. */
  readonly rehearsals:
    | readonly { readonly state: string; readonly artifactDigest: string }[]
    | { readonly unreadable: string };
  /** What of its keys, channels and repositories is missing. */
  readonly connections: readonly GateFinding[];
  readonly authority: {
    /** What allows more than was agreed, and what could not be read. */
    readonly findings: readonly GateFinding[];
    /** A decision of the owner's about this harness's settings that still waits. */
    readonly pending?: string;
    /** Settings only an owner may change that differ from the active build's, unapproved. */
    readonly changes: readonly string[];
    /** Whether no build is active: `changes` is then what an owner decides at all. */
    readonly first?: boolean;
  };
  /** Which decisions nobody can make. */
  readonly decisions: readonly GateFinding[];
  readonly spend:
    | {
        /** Whether the build has a budget in dollars that would ever stop it. */
        readonly bounded: boolean;
        /** Its models that have no price. */
        readonly unpriced: readonly string[];
      }
    | { readonly unreadable: string };
  /** Whether the person activating it is the owner, and what they accept. */
  readonly actorIsOwner: boolean;
  readonly acknowledge: readonly Acknowledgement[];
};

const passed = (gate: CreationGate, say: string): GateResult => ({
  gate,
  result: "passed",
  code: "passed",
  say,
});

/** The first finding gives the word and the command; every one is said, and listed. */
const failed = (gate: CreationGate, findings: readonly GateFinding[]): GateResult => {
  const [first] = findings as readonly [GateFinding];
  const verb = findings.find((f) => f.verb !== undefined)?.verb;
  return {
    gate,
    result: "failed",
    code: first.code,
    say: findings.map((f) => f.say).join(" "),
    ...(verb !== undefined ? { verb } : {}),
    findings: findings.map(({ code: _, ...finding }) => finding),
  };
};

/** Stands for every setting of a build whose spec is not known: a difference like any other. */
export const UNREAD_SETTINGS = "settings that can't be read";

/** Settings as a person looks for them: a list once, however many of its lines changed. */
const settingNames = (paths: readonly string[]): string =>
  [...new Set(paths.map((path) => path.replace(/(?:\.\d+)+$/, "")))].join(", ");

/** Whether the owner accepted every one of these. */
const accepts = (facts: GateFacts, asks: readonly Acknowledgement[]): boolean =>
  facts.actorIsOwner && asks.every((ask) => facts.acknowledge.includes(ask));

function rehearsalGate(facts: GateFacts): GateResult {
  const { rehearsals, shape } = facts;
  const gate = "rehearsal";
  const verb = `crewhaus rehearse run --deployment ${facts.deployment}`;
  if ("unreadable" in rehearsals) {
    return failed(gate, [
      { code: "unreadable", say: `The rehearsals can't be read: ${rehearsals.unreadable}.` },
    ]);
  }
  const own = rehearsals.filter((r) => sameRevision(r.artifactDigest, facts.digest));
  if (own.some((r) => r.state === "completed")) return passed(gate, "Rehearsed.");
  if (!shape.rehearsable) {
    const ack = ["rehearsal-unsupported"] as const;
    const why = shape.name === "" ? "" : ` (its shape is ${shape.name})`;
    const say = `This harness can't be rehearsed${why}.`;
    if (accepts(facts, ack)) return { gate, result: "acknowledged", code: ack[0], say };
    return {
      gate,
      result: "needs-owner",
      code: ack[0],
      say: `${say} Its owner can activate it without one.`,
      ack,
    };
  }
  const last = own.at(-1)?.state;
  if (last === "running") {
    return { gate, result: "not-run", code: "running", say: "Its rehearsal is still running." };
  }
  if (last === "failed" || last === "cancelled") {
    return { gate, result: "failed", code: last, say: "Its rehearsal did not finish.", verb };
  }
  return { gate, result: "not-run", code: "missing", say: "This build was not rehearsed.", verb };
}

function authorityGate(facts: GateFacts): GateResult {
  const { findings, pending, changes, first } = facts.authority;
  const gate = "authority";
  if (findings.length > 0) return failed(gate, findings);
  // Whoever asks, an owner included: they said they would decide it, and have not.
  if (pending !== undefined) {
    return {
      gate,
      result: "needs-owner",
      code: "decision-waits",
      say: `The owner has not decided the settings in ${pending} yet.`,
      verb: `crewhaus approvals show ${pending}`,
    };
  }
  if (changes.length > 0 && !facts.actorIsOwner) {
    const names = settingNames(changes);
    const say = changes.includes(UNREAD_SETTINGS)
      ? "What this build changes can't be told: the settings of the build that runs now are not known."
      : first === true
        ? `These settings in crewhaus.yaml need the owner: ${names}.`
        : `These settings in crewhaus.yaml changed since the build that runs now, and need the owner: ${names}.`;
    return {
      gate,
      result: "needs-owner",
      code: "owner-settings",
      say: `${say} Ask the owner to activate this build, or to approve them.`,
    };
  }
  return passed(gate, "It may do what was agreed, and no more.");
}

function spendGate(facts: GateFacts): GateResult {
  const { spend } = facts;
  const gate = "spend";
  if ("unreadable" in spend) {
    return failed(gate, [
      { code: "unreadable", say: `Its budget can't be read: ${spend.unreadable}.` },
    ]);
  }
  const { bounded, unpriced } = spend;
  const ack: Acknowledgement[] = [
    ...(bounded ? [] : (["unbounded-spend"] as const)),
    ...(unpriced.length > 0 ? (["cost-unknown"] as const) : []),
  ];
  if (ack.length === 0) return passed(gate, "Its budget is set.");
  const code = ack.length > 1 ? "spend-unknown" : (ack[0] as string);
  const say = [
    ...(bounded ? [] : ["It has no budget in dollars that would stop it (budget.usd)."]),
    ...(unpriced.length > 0 ? [`No price is known for ${unpriced.join(", ")}.`] : []),
  ].join(" ");
  if (accepts(facts, ack)) return { gate, result: "acknowledged", code, say };
  return { gate, result: "needs-owner", code, say, ack };
}

/** Every gate's answer, in {@link CREATION_GATES}' order. */
export function evaluateGates(facts: GateFacts): readonly GateResult[] {
  return [
    rehearsalGate(facts),
    facts.connections.length > 0
      ? failed("connections", facts.connections)
      : passed("connections", "Its keys are set."),
    authorityGate(facts),
    facts.decisions.length > 0
      ? failed("decisions", facts.decisions)
      : passed("decisions", "Someone can decide what it asks."),
    spendGate(facts),
  ];
}
