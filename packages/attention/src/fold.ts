/**
 * One fold, two ways to reach it. The read model folds the harness's decision and run
 * ledgers, and the actions people took on its items, line by line, and refreshes what no
 * ledger holds (its approvals, its review queue, its paused graph runs and its failure
 * messages) only when their files changed. {@link harnessAttention}
 * turns a model into the harness's items; {@link foldHarness} folds the model from the
 * start on the spot, so a harness with no saved projection reads the same items Home's
 * projection gives. {@link assembleInbox} puts several harnesses into one list: groups
 * merged, filtered, decide before fix before consider, newest evidence first.
 *
 * Reads never mutate: nothing here writes, creates or compacts a file.
 */
import { constants, accessSync, statSync } from "node:fs";
import {
  ATTENTION_BANDS,
  type AttentionFreshness,
  type AttentionItem,
  type AttentionOverview,
} from "@crewhaus/control-contract";
import {
  type ResumeItem,
  type ResumeSources,
  attentionActionsLedger,
  decisionsLedger,
  readHarnessIdentity,
  resume,
  runsLedger,
  sourcesBehind,
} from "@crewhaus/control-records";
import { advisorItems } from "./adapters/advisor";
import { approvalBodies, approvalItems, readApprovalsSection } from "./adapters/approvals";
import { checkpointBodies, checkpointItems, readCheckpointsSection } from "./adapters/checkpoints";
import { decisionItems, foldDecisionLine, withStandingDecisions } from "./adapters/decisions";
import { readReviewSection, reviewBodies, reviewItems } from "./adapters/review";
import { foldRunLine, readFailuresSection, runGroups, signaturesOf } from "./adapters/runs";
import { credentialFactsOf } from "./causes";
import { groupAcross } from "./groups";
import {
  foldActionLine,
  hiddenNow,
  idOfItem,
  overlaid,
  overlaidGroup,
  withStandingActions,
} from "./overlays";
import { producedItems } from "./producers";
import { type AttentionReader, DEFAULT_READER, READ_CAPS } from "./read";
import type {
  AdvisorSnapshot,
  AttentionModel,
  Drafted,
  HarnessAttention,
  HarnessFacts,
  ItemContext,
  MetricDecision,
} from "./types";
import { upgraded } from "./upgrade";

/** A model with nothing folded or read. */
export function emptyModel(): AttentionModel {
  return {
    v: 2,
    decisions: {},
    runs: {},
    approvals: { stamp: "", facts: [] },
    review: { stamp: "", facts: [] },
    failures: { stamp: "", facts: [] },
    checkpoints: { stamp: "", facts: [] },
    overlays: {},
  };
}

/** The ledgers the model follows. */
export function modelSources(harnessDir: string): ResumeSources {
  return {
    decisions: decisionsLedger(harnessDir),
    runs: runsLedger(harnessDir),
    attention: attentionActionsLedger(harnessDir),
  };
}

/** Fold one ledger line into the model, in place. */
export function foldModelLine(state: AttentionModel, item: ResumeItem): AttentionModel {
  if (item.kind !== "line") return state;
  const model = upgraded(state);
  if (item.source === "decisions") return foldDecisionLine(model, item.record);
  if (item.source === "runs") return foldRunLine(model, item.record);
  if (item.source === "attention") return foldActionLine(model, item.record);
  return model;
}

/**
 * What no ledger holds, re-read only where its file changed. Answers `state` itself when
 * nothing did, so a projector writes nothing for a harness that did not move.
 */
export function refreshModel(
  saved: AttentionModel,
  harnessDir: string,
  facts: HarnessFacts,
  reader: AttentionReader = DEFAULT_READER,
): AttentionModel {
  const state = upgraded(saved);
  const approvals = readApprovalsSection(harnessDir, facts, reader, state.approvals);
  const review = readReviewSection(harnessDir, reader, state.review);
  const failures = readFailuresSection(harnessDir, state, facts, reader, state.failures);
  const checkpoints = readCheckpointsSection(harnessDir, reader, state.checkpoints);
  if (
    approvals === state.approvals &&
    review === state.review &&
    failures === state.failures &&
    checkpoints === state.checkpoints
  ) {
    return state;
  }
  return { ...state, approvals, review, failures, checkpoints };
}

export type HarnessReadOptions = {
  readonly facts: HarnessFacts;
  readonly reader?: AttentionReader;
  /** The Advisor's findings for this harness, when Home has gathered them. */
  readonly advisor?: AdvisorSnapshot;
};

/** One harness's items from its model. Reads only bodies, and only for a content reader. */
export function harnessAttention(
  saved: AttentionModel,
  ctx: ItemContext,
  options: HarnessReadOptions,
): HarnessAttention {
  const model = withStandingActions(withStandingDecisions(upgraded(saved), ctx.dir), ctx.dir);
  const reader = options.reader ?? DEFAULT_READER;
  const items: Drafted[] = [];
  const decisions: MetricDecision[] = [];

  const pendingIds = new Set<string>();
  if (ctx.content) {
    for (const fact of model.approvals.facts) {
      if (fact.decision === undefined && fact.supersededBy === undefined) pendingIds.add(fact.id);
    }
  }
  const bodies = ctx.content
    ? approvalBodies(ctx.dir, options.facts, reader, pendingIds)
    : undefined;
  const approvals = approvalItems(model.approvals, ctx, bodies);
  items.push(...approvals.items);
  decisions.push(...approvals.decisions);

  const dec = decisionItems(model, ctx, options.facts);
  items.push(...dec.items);
  decisions.push(...dec.decisions);

  const hasOpenReview = model.review.facts.some((fact) => fact.status === "open");
  const reviews = ctx.content && hasOpenReview ? reviewBodies(ctx, reader) : undefined;
  items.push(...reviewItems(model.review, ctx, reviews));

  const prompts = ctx.content ? checkpointBodies(ctx.dir, reader, model.checkpoints) : undefined;
  items.push(...checkpointItems(model.checkpoints, ctx, prompts));

  if (options.advisor !== undefined) items.push(...advisorItems(options.advisor, ctx));

  items.push(...producedItems(options.facts, ctx));

  const failing = Object.values(model.runs).some((row) => row.state === "failed");
  const credential = failing ? credentialFactsOf(ctx.dir, ctx.harness, options.facts) : undefined;
  const groups =
    credential !== undefined
      ? runGroups(model, { harness: ctx.harness, credential, signatures: signaturesOf(model) })
      : [];
  const truncated =
    model.runsTruncated === true ||
    model.approvals.truncated === true ||
    model.review.truncated === true ||
    model.failures.truncated === true ||
    model.checkpoints.truncated === true;
  return {
    harness: ctx.harness,
    items: items.map((drafted) =>
      overlaid(drafted, model.overlays[idOfItem(drafted.item)], ctx.now, ctx.viewer),
    ),
    groups,
    ...(model.approvals.unreachable === true ? { unreachable: true as const } : {}),
    ...(truncated ? { truncated: true as const } : {}),
    ...(options.advisor === undefined ? { advisorUnchecked: true as const } : {}),
    decisions,
    freshness: ctx.freshness,
    ...((ctx.runsBehind ?? ctx.freshness.stale === true) ? { runsBehind: true as const } : {}),
    ...(credential?.specUnread === true ? { specUnread: true as const } : {}),
    overlays: model.overlays,
    ...(ctx.viewer !== undefined ? { viewer: ctx.viewer } : {}),
  };
}

/**
 * Whether a harness's folder can be listed and entered. One that cannot looks like a harness
 * with no records, so a read of it says `stale`: nothing it does not show is over.
 */
export function folderReadable(harnessDir: string): boolean {
  try {
    accessSync(harnessDir, constants.R_OK | constants.X_OK);
    // A file in its place can look as if it could be entered.
    return statSync(harnessDir).isDirectory();
  } catch {
    return false;
  }
}

/** The model of one harness folded from the start, in memory, under the read caps. */
export function foldModel(
  harnessDir: string,
  facts: HarnessFacts,
  reader: AttentionReader = DEFAULT_READER,
): { readonly model: AttentionModel; readonly stale: boolean; readonly runsBehind: boolean } {
  const sources = modelSources(harnessDir);
  const answer = resume(sources, undefined, READ_CAPS);
  let model = emptyModel();
  for (const item of answer.items) model = foldModelLine(model, item);
  model = refreshModel(model, harnessDir, facts, reader);
  const shut = !folderReadable(harnessDir);
  return {
    model,
    // It stopped at a cap, or at a file or folder it could not open.
    stale: answer.stopped || shut,
    runsBehind: shut || sourcesBehind(sources, answer).includes("runs"),
  };
}

export type FoldHarnessOptions = {
  readonly harness: string;
  readonly content?: boolean;
  readonly reader?: AttentionReader;
  /** The member reading, as a stored actor. */
  readonly viewer?: string;
  /** {@link ItemContext.requestShown}; absent, every request counts as private. */
  readonly requestShown?: ItemContext["requestShown"];
};

/**
 * One harness's items folded on the spot (`freshness.mode: "direct-fold"`): for a harness
 * with no saved projection, and for the CLI without Home. The Advisor's findings come from
 * `facts.advisorSnapshot` when it has one.
 */
export function foldHarness(
  harnessDir: string,
  facts: HarnessFacts,
  now: number,
  options: FoldHarnessOptions,
): HarnessAttention {
  const reader = options.reader ?? DEFAULT_READER;
  const { model, stale, runsBehind } = foldModel(harnessDir, facts, reader);
  const freshness: AttentionFreshness = {
    asOf: new Date(now).toISOString(),
    mode: "direct-fold",
    ...(stale ? { stale: true } : {}),
  };
  const advisor = facts.advisorSnapshot?.(harnessDir);
  return harnessAttention(
    model,
    {
      harness: options.harness,
      dir: harnessDir,
      now,
      content: options.content ?? false,
      freshness,
      runsBehind,
      ...(options.viewer !== undefined ? { viewer: options.viewer } : {}),
      ...(options.requestShown !== undefined ? { requestShown: options.requestShown } : {}),
    },
    { facts, reader, ...(advisor !== undefined ? { advisor } : {}) },
  );
}

export type InboxFilter = {
  /**
   * `open` (the default) keeps what still needs a person now: what is put off or hidden
   * from the viewer waits until its time. `all` keeps everything.
   */
  readonly state?: "open" | "all";
  readonly kind?: string;
  readonly band?: string;
  /** Only what is assigned to this member. */
  readonly assignee?: string;
};

export type Inbox = {
  readonly items: readonly AttentionItem[];
  /** Harnesses whose session root lies outside them. */
  readonly unreachable: readonly string[];
  /** Harnesses some source of which stopped at its caps. */
  readonly truncated: readonly string[];
  /** Harnesses with no Advisor findings gathered yet. */
  readonly advisorUnchecked: readonly string[];
  /** Every item before the filter, open ones and settled. */
  readonly all: readonly AttentionItem[];
  readonly decisions: readonly MetricDecision[];
};

const OPEN_STATES = new Set(["open", "assigned", "deferred"]);

/**
 * Several harnesses as one list. Callers pass only the harnesses the caller may read, so
 * a group never names or counts one it may not. Pure.
 */
export function assembleInbox(
  perHarness: readonly HarnessAttention[],
  now: number,
  filter: InboxFilter = {},
): Inbox {
  const drafted: Drafted[] = perHarness.flatMap((h) => h.items);
  drafted.push(...groupAcross(perHarness, now).map((d) => overlaidGroup(d, perHarness, now)));
  const band = new Map<string, number>(ATTENTION_BANDS.map((b, i) => [b, i]));
  drafted.sort(
    (a, b) =>
      (band.get(a.item.band) ?? 9) - (band.get(b.item.band) ?? 9) ||
      b.latestAt - a.latestAt ||
      (a.item.ref < b.item.ref ? -1 : a.item.ref > b.item.ref ? 1 : 0),
  );
  const all = drafted.map((d) => d.item);
  const items = all.filter(
    (item) =>
      (filter.state === "all" || (OPEN_STATES.has(item.state) && !hiddenNow(item))) &&
      (filter.assignee === undefined || item.assignee === filter.assignee) &&
      (filter.kind === undefined || item.kind === filter.kind) &&
      (filter.band === undefined || item.band === filter.band),
  );
  return {
    items,
    all,
    unreachable: perHarness.filter((h) => h.unreachable === true).map((h) => h.harness),
    truncated: perHarness.filter((h) => h.truncated === true).map((h) => h.harness),
    advisorUnchecked: perHarness.filter((h) => h.advisorUnchecked === true).map((h) => h.harness),
    decisions: perHarness.flatMap((h) => h.decisions),
  };
}

/** A placeholder harness id, for counts in a harness that has none of its own yet. */
const COUNTING_HARNESS = "hrn_0000000000000000";

/**
 * The harness's own id, which its items' ids (and so what people did about them) derive
 * from; the placeholder where it has none, so nothing was ever done about its items.
 */
function countingHarnessOf(harnessDir: string): string {
  const read = readHarnessIdentity(harnessDir);
  return read.state === "present" ? read.identity.id : COUNTING_HARNESS;
}

/** How many open items a harness's model holds, by band: its overview row's counts. */
export function overviewOf(
  model: AttentionModel,
  harnessDir: string,
  now: number,
  options: HarnessReadOptions,
): AttentionOverview {
  const freshness: AttentionFreshness = { asOf: new Date(now).toISOString(), mode: "projection" };
  const one = harnessAttention(
    model,
    { harness: countingHarnessOf(harnessDir), dir: harnessDir, now, content: false, freshness },
    options,
  );
  const inbox = assembleInbox([one], now);
  const count = (b: string) => inbox.items.filter((item) => item.band === b).length;
  return {
    decide: count("decide"),
    fix: count("fix"),
    consider: count("consider"),
    ...(one.unreachable === true ? { unreachable: true as const } : {}),
  };
}
