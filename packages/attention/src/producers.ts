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
 * here from a closed template, so a producer's own words are never a command.
 */
import {
  ATTENTION_KINDS,
  type AttentionChoice,
  type AttentionEvidence,
  type AttentionItem,
  type AttentionKind,
  type AttentionText,
  CANONICAL_RUN_ID_RE,
  type CliTwin,
  DECISION_CLASSES,
  type DecisionClass,
  TITLE_TEMPLATES,
  type TwinParams,
  attentionBandOf,
  attentionChoiceDoes,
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
  return cliTwin !== undefined
    ? { id: choice.id, needs, cliTwin }
    : { id: choice.id, needs, cliTwin: null, nullReason: NO_COMMAND };
}

const isClass = (value: unknown): value is DecisionClass =>
  (DECISION_CLASSES as readonly unknown[]).includes(value);

/** A param a reader without the content may see: a number, or an id or a name. */
const PARAM_TEXT_RE = /^[A-Za-z0-9][A-Za-z0-9_.:@/-]{0,127}$/;

function closedText(text: AttentionText): AttentionText {
  const params: Record<string, string | number> = {};
  for (const [name, value] of Object.entries(text.params ?? {})) {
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
    !(TITLE_TEMPLATES as readonly string[]).includes(item.title.template) ||
    !(TITLE_TEMPLATES as readonly string[]).includes(item.whyNow.template) ||
    !EVIDENCE_REV_RE.test(item.evidenceRev) ||
    timeOf(item.since) === undefined
  ) {
    return undefined;
  }
  const { body, bodyWithheld, ...rest } = item;
  const withheld = !ctx.content && (body !== undefined || bodyWithheld === true);
  // A class that is not one reads as the highest, so nobody decides it by a typo.
  const requiredClass: DecisionClass = isClass(item.requiredClass) ? item.requiredClass : "owner";
  // Without the content, only the choices its kind may offer, by id.
  const choices = ctx.content
    ? item.choices
    : item.choices.filter((c) => attentionChoiceDoes(producer.kind, c.id) !== undefined);
  const served = {
    ...rest,
    requiredClass,
    ref: attRefOf(ctx.harness, producer.kind, key),
    band,
    // A producer's item is settled by the producer's own writer, never by another source's.
    source: { kind: "producer" as const, id: item.source.id },
    choices: choices.map((c) => servedChoice(c, requiredClass)),
    ...(ctx.content && body !== undefined ? { body } : {}),
    ...(withheld || (ctx.content && bodyWithheld === true) ? { bodyWithheld: true as const } : {}),
  };
  if (ctx.content) return served;
  // A reader without the content gets the item rebuilt from closed values only.
  return {
    ...served,
    title: closedText(item.title),
    whyNow: closedText(item.whyNow),
    source: {
      kind: "producer",
      id:
        typeof item.source.id === "string" && KEY_SHAPE_RE.test(item.source.id)
          ? item.source.id
          : key,
    },
    evidence: closedEvidence(item.evidence ?? []),
    affected: {
      runs: (item.affected?.runs ?? []).filter(
        (r) => typeof r === "string" && CANONICAL_RUN_ID_RE.test(r),
      ),
      count:
        typeof item.affected?.count === "number" && Number.isFinite(item.affected.count)
          ? item.affected.count
          : 0,
    },
    ...(item.recommendation !== undefined &&
    choices.some((c) => c.id === item.recommendation?.choiceId)
      ? {
          recommendation: {
            choiceId: item.recommendation.choiceId,
            reason: closedText(item.recommendation.reason),
          },
        }
      : {}),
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
