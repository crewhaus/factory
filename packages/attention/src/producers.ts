/**
 * Producers: how another area adds items of its own kinds without this package knowing
 * it. A producer registers once per process for one kind of the closed vocabulary, with
 * the title templates it uses; the fold calls it after the built-in adapters, with the
 * same facts port. A registration is an object, so a later area may add fields to it (a
 * delivery urgency, say).
 *
 * A producer answers each item with its key; {@link producedItems} serves only what that
 * registration may add. An item is of the producer's own kind and band, about the harness
 * that was read, under a title the producer registered; its ref is derived from its kind
 * and key; a body reaches only a reader of the content; and every command on it is built
 * here from a closed template, so a producer's own words are never a command. A reader
 * without the content gets an item built field by field from closed values
 * ({@link CLOSED_FIELDS}), never a copy of what the producer gave.
 */
import {
  ATTENTION_KINDS,
  ATTENTION_STATES,
  type AttentionBand,
  type AttentionChoice,
  type AttentionEvidence,
  type AttentionItem,
  type AttentionKind,
  type AttentionText,
  CANONICAL_RUN_ID_RE,
  CAUSE_KINDS,
  type CliTwin,
  DECISION_CLASSES,
  type DecisionClass,
  TITLE_TEMPLATES,
  type TwinParams,
  attentionBandOf,
  attentionChoiceDoes,
  isId,
  isPermission,
  isRef,
} from "@crewhaus/control-contract";
import { KEY_SHAPE_RE, attRefOf } from "./ids";
import { msOf, timeOf, twinOf } from "./items";
import type { Drafted, HarnessFacts, ItemContext } from "./types";

/** One way to settle a produced item: its command as a template and its values. */
export type ProducedChoice = {
  readonly id: string;
  readonly needs: DecisionClass;
  /** The command, as a closed template filled in when the item is served. */
  readonly twin?: { readonly template: CliTwin; readonly params: TwinParams };
  /** A ready command is never served: give `twin`. */
  readonly cliTwin?: string | null;
  readonly nullReason?: string;
  /** The permission it needs beyond the one to decide; one that is not a permission is left out. */
  readonly permission?: string;
};

export type ProducedItem = {
  /** What the item is about within its kind: ids, names and digests ({@link KEY_SHAPE_RE}). */
  readonly key: string;
  /** Its ref and band are derived; its choices carry templates, never commands. */
  readonly item: Omit<AttentionItem, "ref" | "band" | "choices"> & {
    readonly ref?: string;
    readonly band?: string;
    readonly choices: readonly ProducedChoice[];
  };
};

export type AttentionProducer = {
  readonly kind: AttentionKind;
  /** The title templates its items use. */
  readonly templates: readonly string[];
  /** Its items for one harness, read-only. */
  fold(harnessDir: string, facts: HarnessFacts, ctx: ItemContext): readonly ProducedItem[];
  /**
   * The `act` choices its items take that are settled by the inbox's own `resolved` line
   * and nothing else (a choice that only sets the item aside). Every other `act` choice on
   * its items is refused unless a writer of its own carries it out. Closed per producer.
   */
  readonly setAside?: readonly string[];
  /**
   * How soon a person hears of a new item: `immediate` or in the `digest`. Read by the
   * delivery planner; an item says nothing of it.
   */
  readonly urgency?: (item: ProducedItem) => "immediate" | "digest";
};

const PRODUCERS = new Map<string, AttentionProducer>();

/** Register a producer for `kind`. Throws for a kind outside the vocabulary or taken. */
export function registerProducer(kind: string, producer: Omit<AttentionProducer, "kind">): void {
  if (!(ATTENTION_KINDS as readonly string[]).includes(kind)) {
    throw new TypeError(`attention: "${kind}" is not an attention kind`);
  }
  if (PRODUCERS.has(kind)) {
    throw new TypeError(`attention: a producer for "${kind}" is already registered`);
  }
  PRODUCERS.set(kind, { ...producer, kind: kind as AttentionKind });
}

/** Every registered producer, in registration order. */
export function producers(): readonly AttentionProducer[] {
  return [...PRODUCERS.values()];
}

/** Said on a choice whose command could not be built from a closed template. */
const NO_COMMAND = "No command does this. Open the item in Home.";

function servedChoice(choice: ProducedChoice, floor: DecisionClass): AttentionChoice {
  const cliTwin =
    choice.twin === undefined ? undefined : twinOf(choice.twin.template, choice.twin.params);
  // A class that is not one reads as the item's own, never lower.
  const needs = isClass(choice.needs) ? choice.needs : floor;
  const base = {
    id: choice.id,
    needs,
    ...(isPermission(choice.permission) ? { permission: choice.permission } : {}),
  };
  return cliTwin !== undefined
    ? { ...base, cliTwin }
    : { ...base, cliTwin: null, nullReason: NO_COMMAND };
}

const isClass = (value: unknown): value is DecisionClass =>
  (DECISION_CLASSES as readonly unknown[]).includes(value);

/** A param a reader without the content may see: a number, or an id or a name. */
const PARAM_TEXT_RE = /^[A-Za-z0-9][A-Za-z0-9_.:@/-]{0,127}$/;

/** A param's name, as every template spells one. */
const PARAM_NAME_RE = /^[A-Za-z][A-Za-z0-9]{0,31}$/;

const isTemplate = (value: unknown): value is string =>
  (TITLE_TEMPLATES as readonly unknown[]).includes(value);

/** A closed template with only its closed params, or `undefined` for one that is not closed. */
function closedText(text: AttentionText): AttentionText | undefined {
  if (!isTemplate(text?.template)) return undefined;
  const params: Record<string, string | number> = {};
  for (const [name, value] of Object.entries(text.params ?? {})) {
    if (!PARAM_NAME_RE.test(name)) continue;
    if (typeof value === "number" && Number.isFinite(value)) params[name] = value;
    else if (typeof value === "string" && PARAM_TEXT_RE.test(value)) params[name] = value;
  }
  return { template: text.template, params };
}

/** Evidence a reader without the content may see: a ref, and a label that is one too. */
function closedEvidence(list: readonly AttentionEvidence[]): AttentionEvidence[] {
  const out: AttentionEvidence[] = [];
  for (const e of list) {
    if (typeof e.ref !== "string" || !isRef(e.ref) || !/^[a-z][a-z0-9-]{0,47}$/.test(e.kind)) {
      continue;
    }
    out.push({
      kind: e.kind,
      ref: e.ref,
      label: typeof e.label === "string" && PARAM_TEXT_RE.test(e.label) ? e.label : e.kind,
    });
  }
  return out;
}

const EVIDENCE_REV_RE = /^[0-9a-f]{16}$/;

/** A produced item, and what this package derived for it before it is served. */
type Serving = {
  readonly key: string;
  readonly item: ProducedItem["item"];
  readonly ctx: ItemContext;
  readonly kind: AttentionKind;
  readonly ref: string;
  readonly band: AttentionBand;
  readonly requiredClass: DecisionClass;
  readonly choices: readonly AttentionChoice[];
};

/**
 * What a reader without the content gets of each field: the rule that builds its closed
 * value, or `dropped`. A value that is not one of its field's closed values is left out (or
 * reads as the field's neutral one, where an item must have it). Every field of an item is
 * named here, so one added to the contract does not compile until it has a rule.
 */
const CLOSED_FIELDS: {
  readonly [K in keyof AttentionItem]-?:
    | ((at: Serving) => AttentionItem[K] | undefined)
    | "dropped";
} = {
  ref: (at) => at.ref,
  kind: (at) => at.kind,
  band: (at) => at.band,
  harness: (at) => at.ctx.harness,
  // A producer's item is about one harness.
  harnesses: "dropped",
  source: ({ item, key }) => ({
    kind: "producer",
    id:
      typeof item.source.id === "string" && KEY_SHAPE_RE.test(item.source.id)
        ? item.source.id
        : key,
  }),
  title: ({ item }) => closedText(item.title),
  whyNow: ({ item }) => closedText(item.whyNow),
  affected: ({ item }) => ({
    runs: (item.affected?.runs ?? []).filter(
      (r) => typeof r === "string" && CANONICAL_RUN_ID_RE.test(r),
    ),
    count: finite(item.affected?.count) ?? 0,
  }),
  evidence: ({ item }) => closedEvidence(item.evidence ?? []),
  choices: (at) => at.choices,
  recommendation({ item, choices }) {
    const choiceId = item.recommendation?.choiceId;
    const reason =
      item.recommendation === undefined ? undefined : closedText(item.recommendation.reason);
    return choiceId !== undefined && reason !== undefined && choices.some((c) => c.id === choiceId)
      ? { choiceId, reason }
      : undefined;
  },
  deadline({ item }) {
    const at = timeOf(item.deadline?.at);
    const source = item.deadline?.source;
    return at !== undefined && (source === "agreement" || source === "ttl")
      ? { at, source }
      : undefined;
  },
  ifUnanswered({ item }) {
    const template = item.ifUnanswered?.template;
    return isTemplate(template) && template.startsWith("if-unanswered.") ? { template } : undefined;
  },
  requiredClass: (at) => at.requiredClass,
  state: ({ item }) =>
    (ATTENTION_STATES as readonly unknown[]).includes(item.state) ? item.state : "open",
  resolution: "dropped",
  cause({ item }) {
    const { id, kind, label } = item.cause ?? {};
    return (CAUSE_KINDS as readonly unknown[]).includes(kind) &&
      typeof id === "string" &&
      KEY_SHAPE_RE.test(id) &&
      typeof label === "string" &&
      PARAM_TEXT_RE.test(label)
      ? { id, kind: kind as (typeof CAUSE_KINDS)[number], label }
      : undefined;
  },
  binding({ item }) {
    const digestPrefix = item.binding?.digestPrefix;
    return typeof digestPrefix === "string" && /^[0-9a-f]+$/.test(digestPrefix)
      ? { digestPrefix }
      : undefined;
  },
  evidenceRev: ({ item }) => item.evidenceRev,
  since: ({ item }) => timeOf(item.since),
  asks({ item }) {
    const count = finite(item.asks?.count);
    const refusedAt = timeOf(item.asks?.refusedAt);
    return count === undefined
      ? undefined
      : { count, ...(refusedAt !== undefined ? { refusedAt } : {}) };
  },
  previous: ({ item }) =>
    isRef(item.previous) && item.previous?.startsWith("home/attention/") === true
      ? item.previous
      : undefined,
  body: "dropped",
  bodyWithheld: ({ item }) =>
    item.body !== undefined || item.bodyWithheld === true ? true : undefined,
  // Said of a parked request alone.
  hidden: "dropped",
  // Home withholds the item by this mark, so it is never lost on the way.
  sensitivity: ({ item }) => (item.sensitivity === "people" ? "people" : undefined),
  assignee: ({ item }) => (isId("prn", item.assignee) ? item.assignee : undefined),
  deferral: "dropped",
  snoozedUntil: "dropped",
  previously: "dropped",
  anomalies: "dropped",
  freshness: ({ item, ctx }) => ({
    asOf: timeOf(item.freshness?.asOf) ?? ctx.freshness.asOf,
    mode:
      item.freshness?.mode === "projection" || item.freshness?.mode === "direct-fold"
        ? item.freshness.mode
        : ctx.freshness.mode,
    ...(item.freshness?.stale === true ? { stale: true } : {}),
  }),
};

const finite = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;

/** An item for a reader without the content, built from closed values and nothing else. */
function closedItem(at: Serving): AttentionItem {
  const out: Record<string, unknown> = {};
  for (const [field, rule] of Object.entries(CLOSED_FIELDS)) {
    const value = rule === "dropped" ? undefined : rule(at);
    if (value !== undefined) out[field] = value;
  }
  return out as AttentionItem;
}

/** One produced item as it may be served, or `undefined` when its registration may not add it. */
function producedItem(
  producer: AttentionProducer,
  produced: ProducedItem,
  ctx: ItemContext,
): AttentionItem | undefined {
  const { key, item } = produced;
  const band = attentionBandOf(producer.kind);
  if (
    band === undefined ||
    item.kind !== producer.kind ||
    item.harness !== ctx.harness ||
    item.harnesses !== undefined ||
    typeof key !== "string" ||
    !KEY_SHAPE_RE.test(key) ||
    !producer.templates.includes(item.title.template) ||
    !isTemplate(item.title.template) ||
    !isTemplate(item.whyNow.template) ||
    !EVIDENCE_REV_RE.test(item.evidenceRev) ||
    timeOf(item.since) === undefined
  ) {
    return undefined;
  }
  // A class that is not one reads as the highest, so nobody decides it by a typo.
  const requiredClass: DecisionClass = isClass(item.requiredClass) ? item.requiredClass : "owner";
  // Without the content, only the choices its kind may offer, by id.
  const choices = ctx.content
    ? item.choices
    : item.choices.filter((c) => attentionChoiceDoes(producer.kind, c.id) !== undefined);
  const at: Serving = {
    key,
    item,
    ctx,
    kind: producer.kind,
    ref: attRefOf(ctx.harness, producer.kind, key),
    band,
    requiredClass,
    choices: choices.map((c) => servedChoice(c, requiredClass)),
  };
  if (!ctx.content) return closedItem(at);
  return {
    ...item,
    requiredClass,
    ref: at.ref,
    band,
    // A producer's item is settled by the producer's own writer, never by another source's.
    source: { kind: "producer", id: item.source.id },
    choices: at.choices,
  };
}

/** The registered producer of an item's kind, when one is. */
export function producerOf(kind: string): AttentionProducer | undefined {
  return PRODUCERS.get(kind);
}

/** Every registered producer's items for one harness, each as its registration may add it. */
export function producedItems(facts: HarnessFacts, ctx: ItemContext): Drafted[] {
  const out: Drafted[] = [];
  for (const producer of producers()) {
    for (const produced of producer.fold(ctx.dir, facts, ctx)) {
      const item = producedItem(producer, produced, ctx);
      if (item === undefined) continue;
      const urgency = producer.urgency?.(produced);
      out.push({
        item,
        latestAt: msOf(item.since) ?? 0,
        ...(urgency === "immediate" || urgency === "digest" ? { urgency } : {}),
      });
    }
  }
  return out;
}

/** Forget every registration, for a test that registers its own. */
export function _resetProducersForTest(): void {
  PRODUCERS.clear();
}
