/**
 * The people seam: a person's profile notes, in a conversation the person let this
 * harness use them in, put in front of the model as one `<people_context>` block.
 *
 * runtime-core imports neither people package. The harness hands the loop a
 * {@link PeopleSeam} (the closure precedent of `memory`): `project()` answers the
 * notes the grant allows for this call, already selected and rendered as lines;
 * this module classifies them, records the conversation as touched, and builds the
 * block. Each model call rebuilds it, after the volatile recalled block and before
 * the continuity tail, with no cache marker, so a revocation or an edited note
 * reaches the very next call.
 *
 * The block is sent only inside a locality fence at least as narrow as the
 * projection's own grant, and only once its use is recorded, in this order: the
 * `touched.jsonl` row, the block built, the run ledger's sensitivity mark (once per
 * run and person), the `people_projected` line when the set of notes changes, and the
 * content-free `people_context` bus event. A row, mark or line that could not be
 * written withholds the block for that call, as does a loop with no run a mark can go
 * on; the next call tries again. So the line and the event name only notes that are
 * sent, and a run that was sent notes carries its mark.
 */
import { classifyBoundary } from "@crewhaus/boundary-classifier";
import { recordRunSensitivity } from "@crewhaus/control-records";
import type { PeopleProjectedPayload, PeopleWithheldPayload } from "@crewhaus/event-log";
import {
  type LocalityFence,
  type RunContext,
  currentLocality,
  fenceCovers,
  tagPeopleContent,
} from "@crewhaus/run-context";
import type { RunMarkPlace } from "./run-ledger";
import { redactSplitInjections } from "./split-injections";

/** One note the grant allows, rendered as the line the model reads. */
export type PeopleItem = {
  /** The note's id (`pcl_…`): the projection names notes by id only. */
  readonly ref: string;
  /** The line, without its bullet. */
  readonly text: string;
  /** The heading the line sits under (an area, or a persona heading). */
  readonly group?: string;
  /**
   * The heading is one of the product's own area names, not a person's words, so it is
   * not tagged into the people lineage. Only a reader that compared the heading with that
   * closed list sets it; absent, the heading is tagged.
   */
  readonly fixedGroup?: true;
};

/** What `project()` answers: the notes for this call, and the grant they came under. */
export type PeopleProjection = {
  /** Stable for a set of notes: a new id means the set changed. */
  readonly projectionId: string;
  /** The profile (`psn_…`). */
  readonly person: string;
  readonly grant: string;
  readonly rev: number;
  readonly slot: string;
  /** What the slot is for (`asker`, `subject`, `persona`, …). */
  readonly kind: string;
  readonly purpose: string;
  readonly domains: readonly string[];
  /**
   * Where this projection's grant lets its notes go. The block is sent only when the
   * fence armed around the call is at least this narrow; otherwise it is withheld.
   */
  readonly processing: LocalityFence;
  readonly items: readonly PeopleItem[];
  /** Notes selection left out, by reason code (never their text). */
  readonly withheld?: { readonly count: number; readonly reasons: readonly string[] };
};

/** The option a harness passes the loop as `people`. */
export type PeopleSeam = {
  /**
   * The notes for this call, or `undefined` for none. Called once per model call;
   * when nothing changed it costs one `stat` and decrypts nothing.
   */
  readonly project: (input: {
    readonly sessionId: string;
    readonly runId?: string;
  }) => Promise<PeopleProjection | undefined>;
  /** The run row's pseudonym for the person, keyed under their `subject:<hrn>` key. */
  readonly subjectRef?: string;
  /**
   * Where the grant lets the notes go, armed for the whole loop (inside any fence
   * already around it, never wider). A projection whose own `processing` is narrower
   * than the armed fence is withheld.
   */
  readonly fence: LocalityFence;
  /** Whether this conversation has used a profile. */
  readonly touched: () => boolean;
  /**
   * Write the `touched.jsonl` row for these conversations. Answers whether it was
   * written: a conversation whose row could not be written sends no notes.
   */
  readonly markTouched: (input: {
    readonly sessions: readonly string[];
    readonly run?: string;
    readonly projection: PeopleProjection;
  }) => Promise<boolean>;
};

/** A local-layers-only classifier: a person's notes are never sent to a model to be judged. */
const LOCAL_LAYERS_ONLY = async (): Promise<undefined> => undefined;

const TAG = "people_context";

function escapeClose(text: string): string {
  return text.replace(/<\/\s*people_context\s*>/gi, "<\\/people_context>");
}

/** The block built for one call, and what it left out. */
export type PeopleBlock = {
  readonly text: string | undefined;
  readonly admitted: readonly string[];
  readonly withheld: number;
  readonly reasons: readonly string[];
};

/**
 * Build the block from a projection: each note classified at TrustOrigin `people`
 * with the local layers only, then the admitted notes joined (an injection split
 * across two of them), the closing tag escaped, and the notes still admitted, then the
 * headings they are sent under, tagged into the run's people lineage right before the
 * block is built. A heading every admitted note under it marks as the product's own
 * ({@link PeopleItem.fixedGroup}) is not tagged.
 */
export async function buildPeopleBlock(
  projection: PeopleProjection,
  rc: RunContext,
): Promise<PeopleBlock> {
  const classify = (text: string) =>
    classifyBoundary(text, {
      origin: "people",
      llmClassifier: LOCAL_LAYERS_ONLY,
      bypassCache: true,
    });
  let withheld = projection.withheld?.count ?? 0;
  const reasons = new Set(projection.withheld?.reasons ?? []);
  const drop = (count: number): void => {
    withheld += count;
    reasons.add("classified");
  };
  // A heading is text the model reads too: one that classifies as an injection
  // takes every note under it out.
  const headings = new Map<string, boolean>();
  for (const item of projection.items) {
    if (item.group === undefined || headings.has(item.group)) continue;
    headings.set(item.group, (await classify(item.group)).action !== "redact");
  }
  let kept: PeopleItem[] = [];
  for (const item of projection.items) {
    if (item.group !== undefined && headings.get(item.group) !== true) {
      drop(1);
      continue;
    }
    if ((await classify(item.text)).action === "redact") {
      drop(1);
      continue;
    }
    kept.push(item);
  }
  // The split pass reads the block in the order the model would: each heading
  // before its notes. A flagged heading takes its notes out; a flagged note goes alone.
  const sequence: { readonly text: string; readonly heading?: string; readonly item?: number }[] =
    [];
  let current: string | undefined;
  kept.forEach((item, i) => {
    if (item.group !== undefined && item.group !== current) {
      current = item.group;
      sequence.push({ text: item.group, heading: item.group });
    }
    sequence.push({ text: item.text, item: i });
  });
  const split = await redactSplitInjections(
    sequence.map((entry) => entry.text),
    rc,
    { origin: "people", llmClassifier: LOCAL_LAYERS_ONLY, label: "profile notes" },
  );
  if (split.size > 0) {
    const out = new Set<number>();
    const flaggedHeadings = new Set<string>();
    for (const at of split.keys()) {
      const entry = sequence[at];
      if (entry?.heading !== undefined) flaggedHeadings.add(entry.heading);
      if (entry?.item !== undefined) out.add(entry.item);
    }
    kept.forEach((item, i) => {
      if (item.group !== undefined && flaggedHeadings.has(item.group)) out.add(i);
    });
    drop(out.size);
    kept = kept.filter((_, i) => !out.has(i));
  }
  const admitted = kept;
  if (admitted.length === 0) {
    return { text: undefined, admitted: [], withheld, reasons: [...reasons].sort() };
  }
  const lines: string[] = [];
  let group: string | undefined;
  for (const item of admitted) {
    if (item.group !== undefined && item.group !== group) {
      group = item.group;
      lines.push(`## ${escapeClose(item.group)}`);
    }
    lines.push(`- ${escapeClose(item.text)}`);
  }
  const ownWords = admitted.filter((item) => item.fixedGroup !== true);
  tagPeopleContent(rc, [
    ...admitted.map((item) => item.text),
    ...new Set(ownWords.flatMap((item) => (item.group !== undefined ? [item.group] : []))),
  ]);
  const text = `<people_context>\n${lines.join("\n")}\n</people_context>`;
  return {
    text,
    admitted: admitted.map((item) => item.ref),
    withheld,
    reasons: [...reasons].sort(),
  };
}

/** What the loop hands the seam each call. */
export type PeopleCallPorts = {
  readonly rc: RunContext;
  readonly sessionId: string;
  readonly runId?: string;
  /** Where the run ledger's sensitivity mark goes, or why it has no place. */
  readonly markPlace: RunMarkPlace;
  /** Sessions above this one in the same harness (a sub-agent's ancestors). */
  readonly ancestors?: readonly string[];
  readonly logEvent: (
    kind: "people_projected" | "people_withheld",
    payload: unknown,
  ) => Promise<void>;
  readonly publish?: (event: {
    readonly slot: string;
    readonly grant: string;
    readonly rev: number;
    readonly items: number;
    readonly withheld: number;
  }) => void;
};

/** Why a run has no place for its mark, in plain words. */
const NO_PLACE = {
  "ledger-off": "the run ledger is turned off (CREWHAUS_RUN_LEDGER=0)",
  "no-ledger": "this loop keeps no run ledger",
  "not-persisted": "this conversation is not saved",
} as const;

/** Mark `place`'s run as having used `person`'s notes: `undefined` once written, else the cause. */
async function markRun(
  place: Extract<RunMarkPlace, { readonly ok: true }>,
  person: string,
): Promise<string | undefined> {
  try {
    const answer = await recordRunSensitivity(place.harnessDir, place.runId, {
      peopleProjection: [`home/person/${person}`],
    });
    if (answer.ok) return undefined;
    return `the run ledger did not take the mark (${"refused" in answer ? answer.refused : answer.code})`;
  } catch (err) {
    const code = (err as { readonly code?: unknown } | null)?.code;
    return `the run ledger did not take the mark (${typeof code === "string" ? code : "unknown"})`;
  }
}

/**
 * Per-loop state: which projection was last logged, which grant revisions have their
 * touched row, which runs carry their sensitivity mark for which person, and which causes
 * a withheld block was already warned about.
 */
export function createPeopleTurns(seam: PeopleSeam) {
  let lastProjection: string | undefined;
  let lastSlot: string | undefined;
  const recorded = new Set<string>();
  const marked = new Set<string>();
  const warned = new Set<string>();

  /** Withhold the block for this call: its use could not be recorded. */
  const recordFailed = async (ports: PeopleCallPorts, slot: string): Promise<[]> => {
    const payload: PeopleWithheldPayload = { slot, reason: "record-failed" };
    await ports.logEvent("people_withheld", payload).catch(() => undefined);
    return [];
  };
  /** The same, for a run that has no mark, warning once per run, person and cause. */
  const unmarked = (
    ports: PeopleCallPorts,
    projection: PeopleProjection,
    cause: string,
  ): Promise<[]> => {
    const key = `${ports.runId ?? ""}\u0000${projection.person}\u0000${cause}`;
    if (!warned.has(key)) {
      warned.add(key);
      ports.rc.logger.warn(
        "people: profile notes are withheld, since this run can't be marked as using them",
        { cause },
      );
    }
    return recordFailed(ports, projection.slot);
  };

  /** The block for one model call, `[]` for none. */
  return async function peopleBlocks(
    ports: PeopleCallPorts,
  ): Promise<{ readonly type: "text"; readonly text: string }[]> {
    const projection = await seam.project({
      sessionId: ports.sessionId,
      ...(ports.runId !== undefined ? { runId: ports.runId } : {}),
    });
    if (projection === undefined || projection.items.length === 0) {
      // Notes this conversation had are gone (a grant revoked, expired or narrowed): say so once.
      if (lastProjection !== undefined) {
        const payload: PeopleWithheldPayload = { slot: lastSlot ?? "", reason: "no-grant" };
        await ports.logEvent("people_withheld", payload).catch(() => undefined);
        lastProjection = undefined;
      }
      return [];
    }
    // The notes go out only inside a fence at least as narrow as their own grant's.
    if (!fenceCovers(currentLocality(), projection.processing)) {
      const payload: PeopleWithheldPayload = { slot: projection.slot, reason: "fence" };
      await ports.logEvent("people_withheld", payload).catch(() => undefined);
      return [];
    }
    const place = ports.markPlace;
    if (!place.ok) return unmarked(ports, projection, NO_PLACE[place.why]);
    const key = `${projection.grant}\u0000${projection.rev}\u0000${ports.runId ?? ""}`;
    if (!recorded.has(key)) {
      const ok = await seam
        .markTouched({
          sessions: [ports.sessionId, ...(ports.ancestors ?? [])],
          ...(ports.runId !== undefined ? { run: ports.runId } : {}),
          projection,
        })
        .catch(() => false);
      if (!ok) return recordFailed(ports, projection.slot);
      recorded.add(key);
    }
    const block = await buildPeopleBlock(projection, ports.rc);
    const mark = `${place.runId}\u0000${projection.person}`;
    if (block.text !== undefined && !marked.has(mark)) {
      const cause = await markRun(place, projection.person);
      if (cause !== undefined) return unmarked(ports, projection, cause);
      marked.add(mark);
    }
    if (projection.projectionId !== lastProjection) {
      const payload: PeopleProjectedPayload = {
        projectionId: projection.projectionId,
        slot: projection.slot,
        kind: projection.kind,
        grant: projection.grant,
        rev: projection.rev,
        purpose: projection.purpose,
        claimRefs: [...block.admitted],
        withheld: { count: block.withheld, reasons: block.reasons },
        chars: block.text?.length ?? 0,
      };
      // The log line is a record of the conversation's use: until it is written, the
      // block is not sent, and the next call writes it again.
      try {
        await ports.logEvent("people_projected", payload);
      } catch {
        ports.rc.logger.warn("people: the projection could not be logged; the block is withheld");
        return [];
      }
      lastProjection = projection.projectionId;
      lastSlot = projection.slot;
    }
    ports.publish?.({
      slot: projection.slot,
      grant: projection.grant,
      rev: projection.rev,
      items: block.admitted.length,
      withheld: block.withheld,
    });
    return block.text !== undefined ? [{ type: "text", text: block.text }] : [];
  };
}

export { TAG as PEOPLE_CONTEXT_TAG };
