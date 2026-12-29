/**
 * The people seam: profile notes, in a conversation the person they are about let this
 * harness use them in, put in front of the model as one `<people_context>` block.
 *
 * runtime-core imports neither people package. The harness hands the loop a
 * {@link PeopleSeam} (the closure precedent of `memory`): `project()` answers, for each
 * slot that is filled, the notes its grant allows for this call, already selected and
 * rendered as lines; this module classifies them, records the conversation as touched, and
 * builds the block. Each model call rebuilds it, after the volatile recalled block and
 * before the continuity tail, with no cache marker, so a revocation or an edited note
 * reaches the very next call.
 *
 * The block is sent only inside a locality fence at least as narrow as every grant in it,
 * and only once its use is recorded, in this order: each projection's `touched.jsonl` row
 * (and one for each sub-agent the conversation started before it), the block laid out, the
 * run ledger's sensitivity mark (once per run and person), a `people_projected` line for a
 * projection whose notes in the block changed, the notes tagged and the block built, and a
 * content-free `people_context` bus event for each projection in it. A projection whose
 * row, mark or line could not be written is left out for that call, as every one is in a
 * loop with no run a mark can go on; the others still go, and the next call tries again. So
 * each note that is sent is named by its projection's newest line, the event counts only
 * notes that are sent, and a run that was sent notes carries its mark.
 *
 * Each note and each heading is one line of the block, whatever line breaks its text holds,
 * so no text in it can open a heading or a note of its own.
 *
 * What a conversation that used notes is held to (its tools, its audit records, its
 * sub-agents, and all of it again when it is resumed) is `./people-guard`.
 */
import { classifyBoundary } from "@crewhaus/boundary-classifier";
import { type PeopleUse, recordRunSensitivity } from "@crewhaus/control-records";
import type { PeopleProjectedPayload, PeopleWithheldPayload } from "@crewhaus/event-log";
import {
  type LocalityFence,
  PEOPLE_LINEAGE_CAP,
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

/** Text sealed under a key an erasure destroys: only who holds the key can open it. */
export type SealedAuditText = {
  readonly sealed: {
    readonly alg: "A256GCM";
    readonly kid: string;
    readonly iv: string;
    readonly ct: string;
  };
};

/** The option a harness passes the loop as `people`. */
export type PeopleSeam = {
  /**
   * The notes for this call: one projection for each slot that is filled, in the order the
   * block shows them, `[]` for none. Called once per model call; when nothing changed it
   * costs one `stat` and decrypts nothing.
   */
  readonly project: (input: {
    readonly sessionId: string;
    readonly runId?: string;
  }) => Promise<readonly PeopleProjection[]>;
  /** The run row's pseudonym for the person, keyed under their `subject:<hrn>` key. */
  readonly subjectRef?: string;
  /**
   * Where the grants in force let the notes go, armed for the whole loop (inside any fence
   * already around it, never wider). A projection whose own `processing` is narrower than
   * the armed fence is withheld. Absent, nothing is armed for this seam.
   */
  readonly fence?: LocalityFence;
  /** What one block holds at most, over all its projections. */
  readonly limits?: PeopleLimits;
  /**
   * Write the `touched.jsonl` row for this conversation, in the harness directory the
   * loop's control records live in (`ledgerRoot` in `./run-ledger`: `runLedgerDir` when it
   * is given, else the directory its settings file is read from): a resumed conversation is
   * looked up there. control-records' `appendTouchedRow` writes it, given the session root
   * this conversation's log is in, which it marks first. Answers whether it was written: a
   * projection whose row could not be written sends no notes.
   */
  readonly markTouched: (input: {
    readonly session: string;
    readonly run?: string;
    readonly projection: PeopleProjection;
  }) => Promise<boolean>;
  /**
   * Whether `grant` names `tool` as one its notes may leave through. Answers only for a
   * grant in force: a revoked or expired one names no tool. Asked at each call to an
   * external tool, once per grant the conversation used; the tool is named only when every
   * one of them names it.
   */
  readonly sinkOverride?: (input: {
    readonly tool: string;
    readonly grant: string;
  }) => { readonly people: "warn" } | undefined;
  /**
   * Seal the text of a justification for the audit log, for a conversation that used
   * `grants`. What it answers must stop opening once any person whose grant is in `grants`
   * is erased. A throw leaves the text out of the record.
   */
  readonly sealAuditText?: (input: {
    readonly text: string;
    readonly grants: readonly string[];
  }) => Promise<SealedAuditText>;
  /**
   * Where `grant` lets its notes go, from the grant's own record (`grants/<pgr>.json`, ids
   * and closed values), whether or not the grant is still in force: a conversation that
   * used it keeps to it after a revocation or an expiry. `undefined` when the record cannot
   * be read; the conversation is then kept to this computer.
   */
  readonly grantProcessing?: (
    grant: string,
  ) => LocalityFence | undefined | Promise<LocalityFence | undefined>;
};

/** How much one people block holds: notes, and characters with its tags and headings. */
export type PeopleLimits = { readonly maxItems: number; readonly maxChars: number };

const DEFAULT_LIMITS: PeopleLimits = { maxItems: 12, maxChars: 2_000 };

/**
 * A seam that projects no notes, for a harness with no grant in force: a conversation that
 * used notes keeps to its grants' rules when it is resumed, and any other runs as with no
 * seam at all. With `grantProcessing` such a conversation keeps where each of its grants
 * let its notes go; without it, it is kept to this computer. With `sealAuditText` its
 * justifications are sealed; without it, their text is left out of the audit log.
 */
export function fenceOnlyPeopleSeam(
  ports: Pick<PeopleSeam, "grantProcessing" | "sealAuditText"> = {},
): PeopleSeam {
  return {
    project: async () => [],
    markTouched: async () => false,
    ...(ports.grantProcessing !== undefined ? { grantProcessing: ports.grantProcessing } : {}),
    ...(ports.sealAuditText !== undefined ? { sealAuditText: ports.sealAuditText } : {}),
  };
}

/** A local-layers-only classifier: a person's notes are never sent to a model to be judged. */
const LOCAL_LAYERS_ONLY = async (): Promise<undefined> => undefined;

const TAG = "people_context";

function escapeClose(text: string): string {
  return text.replace(/<\/\s*people_context\s*>/gi, "<\\/people_context>");
}

const LINE_BREAKS = /[\r\n\v\f\u0085\u2028\u2029]+/g;

/**
 * `text` on one line, as the block holds it: a line of the block that opens a heading or a
 * note is always one this module wrote.
 */
function oneLine(text: string): string {
  return text.replace(LINE_BREAKS, " ");
}

/** A note as the block holds it, each part on one line, and which projection it came with. */
type Entry = {
  readonly from: number;
  readonly item: PeopleItem;
  readonly text: string;
  readonly group?: string;
};

/** Where the next note goes: after a note of `from`, under `group` when a heading is open. */
type Cursor = { readonly from?: number; readonly group?: string };

/**
 * What the block writes before `entry`: its heading, when it is not the one open; a rule,
 * when the heading that is open belongs to another projection and `entry` has none. So no
 * note stands under another projection's heading, not even one of the same name.
 */
function openingOf(
  at: Cursor,
  entry: Entry,
): { readonly heading?: string; readonly rule?: true; readonly next: Cursor } {
  const moved = at.from !== undefined && at.from !== entry.from;
  const open = moved ? undefined : at.group;
  const group = entry.group ?? open;
  return {
    ...(group !== undefined && group !== open ? { heading: group } : {}),
    ...(moved && at.group !== undefined && group === undefined ? { rule: true as const } : {}),
    next: { from: entry.from, ...(group !== undefined ? { group } : {}) },
  };
}

/** The tags and the two line breaks the block's lines stand between, in characters. */
const FRAME_CHARS = 2 * TAG.length + "<></>".length + 2;

/** The block's lines for `entries`, in order, leaving out each note past `limits`. */
function linesWithin(entries: readonly Entry[], limits: PeopleLimits) {
  const lines: string[] = [];
  const kept: Entry[] = [];
  const cut: Entry[] = [];
  let length = FRAME_CHARS;
  let at: Cursor = {};
  // Whether a note that was cut stood before one that is kept: then two notes stand side by
  // side that did not before.
  let closedUp = false;
  for (const entry of entries) {
    const { heading, rule, next } = openingOf(at, entry);
    const added = [
      ...(rule === true ? ["---"] : []),
      ...(heading !== undefined ? [`## ${escapeClose(heading)}`] : []),
      `- ${escapeClose(entry.text)}`,
    ];
    // Each line, and the line break before every line but the block's first.
    const longer =
      added.reduce((sum, line) => sum + line.length + 1, 0) - (lines.length === 0 ? 1 : 0);
    if (!(kept.length < limits.maxItems && length + longer <= limits.maxChars)) {
      cut.push(entry);
      continue;
    }
    closedUp ||= cut.length > 0;
    lines.push(...added);
    kept.push(entry);
    length += longer;
    at = next;
  }
  return { lines, kept, cut, closedUp, length: kept.length > 0 ? length : 0 };
}

/**
 * The notes of `entries` an injection split across two of them runs through. The pass reads
 * the block in the order the model would, each heading before its notes: a flagged heading
 * takes its notes out, a flagged note goes alone.
 */
async function splitAcross(entries: readonly Entry[], rc: RunContext): Promise<ReadonlySet<Entry>> {
  const sequence: { readonly text: string; readonly of: Entry; readonly heading?: true }[] = [];
  let at: Cursor = {};
  for (const entry of entries) {
    const { heading, next } = openingOf(at, entry);
    if (heading !== undefined) sequence.push({ text: heading, of: entry, heading: true });
    sequence.push({ text: entry.text, of: entry });
    at = next;
  }
  const split = await redactSplitInjections(
    sequence.map((line) => line.text),
    rc,
    { origin: "people", llmClassifier: LOCAL_LAYERS_ONLY, label: "profile notes" },
  );
  const out = new Set<Entry>();
  for (const line of split.keys()) {
    const flagged = sequence[line];
    if (flagged === undefined) continue;
    out.add(flagged.of);
    if (flagged.heading !== true) continue;
    for (const entry of entries) {
      if (entry.group === flagged.of.group) out.add(entry);
    }
  }
  return out;
}

/** What the block holds of one projection, and what it left out. */
export type PeopleBlockPart = {
  readonly projection: PeopleProjection;
  readonly admitted: readonly string[];
  readonly withheld: number;
  readonly reasons: readonly string[];
};

/** The block laid out for one call: nothing is tagged, and no text built, before `finish`. */
export type PeopleBlock = {
  /** One part for each projection, in order. */
  readonly parts: readonly PeopleBlockPart[];
  /** The block's length in characters, 0 with no note in it. */
  readonly chars: number;
  /** Tag what the block holds into the run's people lineage, and build it. */
  readonly finish: () => string | undefined;
};

/**
 * Lay out one block from `projections`: each heading and note put on one line and
 * classified at TrustOrigin `people` with the local layers only, then the admitted ones
 * joined (an injection split across two of them), then the notes past `limits` left out.
 * `finish` tags the notes the block holds, then the headings they stand under, into the
 * run's people lineage, as written and on one line, and builds the text with the closing
 * tag escaped. A heading every note under it marks as the product's own
 * ({@link PeopleItem.fixedGroup}) is not tagged. `clean` holds the answers of the classifier
 * by text, for a block that is laid out again within one call.
 */
export async function buildPeopleBlock(
  projections: readonly PeopleProjection[],
  rc: RunContext,
  limits: PeopleLimits = DEFAULT_LIMITS,
  clean: Map<string, boolean> = new Map(),
): Promise<PeopleBlock> {
  const isClean = async (text: string): Promise<boolean> => {
    const known = clean.get(text);
    if (known !== undefined) return known;
    const { action } = await classifyBoundary(text, {
      origin: "people",
      llmClassifier: LOCAL_LAYERS_ONLY,
      bypassCache: true,
    });
    clean.set(text, action !== "redact");
    return action !== "redact";
  };
  const left = projections.map(({ withheld }) => ({
    count: withheld?.count ?? 0,
    reasons: new Set(withheld?.reasons ?? []),
  }));
  const drop = (entry: Entry, reason: "classified" | "cap"): void => {
    const of = left[entry.from];
    if (of === undefined) return;
    of.count += 1;
    of.reasons.add(reason);
  };
  let entries: Entry[] = [];
  for (const [from, { items }] of projections.entries()) {
    for (const item of items) {
      const entry: Entry = {
        from,
        item,
        text: oneLine(item.text),
        ...(item.group !== undefined ? { group: oneLine(item.group) } : {}),
      };
      // A heading is text the model reads too: one that classifies as an injection takes
      // every note under it out.
      const heading = entry.group === undefined || (await isClean(entry.group));
      if (heading && (await isClean(entry.text))) entries.push(entry);
      else drop(entry, "classified");
    }
  }
  let laid: ReturnType<typeof linesWithin>;
  do {
    const split = await splitAcross(entries, rc);
    for (const entry of split) drop(entry, "classified");
    laid = linesWithin(
      entries.filter((entry) => !split.has(entry)),
      limits,
    );
    for (const entry of laid.cut) drop(entry, "cap");
    entries = laid.kept;
    // Two notes stand together once one between them is cut: the pass reads them again.
  } while (laid.closedUp);
  const { lines, kept, length } = laid;
  return {
    parts: projections.map((projection, from) => ({
      projection,
      admitted: kept.filter((entry) => entry.from === from).map(({ item }) => item.ref),
      withheld: left[from]?.count ?? 0,
      reasons: [...(left[from]?.reasons ?? [])].sort(),
    })),
    chars: length,
    finish: () => {
      if (kept.length === 0) return undefined;
      const headings = kept.flatMap(({ item }) =>
        item.group !== undefined && item.fixedGroup !== true ? [item.group] : [],
      );
      const held = [...kept.map(({ item }) => item.text), ...new Set(headings)];
      // On one line, as the model reads it, and by its own lines, however they were broken.
      tagPeopleContent(
        rc,
        held.flatMap((text) => [text, oneLine(text), text.replace(LINE_BREAKS, "\n")]),
      );
      return `<people_context>\n${lines.join("\n")}\n</people_context>`;
    },
  };
}

/** What the loop hands the seam each call. */
export type PeopleCallPorts = {
  readonly rc: RunContext;
  readonly sessionId: string;
  readonly runId?: string;
  /** Where the run ledger's sensitivity mark goes, or why it has no place. */
  readonly markPlace: RunMarkPlace;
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

/** What the loop's guard (`./people-guard`) keeps of the uses this module records. */
export type PeopleUseRecords = {
  /** The conversation's row for `use` is written: it is touched from here on. */
  readonly used: (use: PeopleUse) => void;
  /**
   * Record the sub-agents `session` has started as part of the conversation's `use`.
   * Answers whether every one is recorded.
   */
  readonly subAgentsBefore: (use: PeopleUse, session: string) => Promise<boolean>;
  /** The notes `refs` of `grant` are in a block, and tagged into the run's people lineage. */
  readonly sent: (grant: string, refs: readonly string[]) => void;
};

const NO_RECORDS: PeopleUseRecords = {
  used: () => {},
  subAgentsBefore: async () => true,
  sent: () => {},
};

/** `ask`'s answer when it is a plain `true`; a throw is a no. */
async function answersTrue(ask: () => Promise<boolean>): Promise<boolean> {
  try {
    return (await ask()) === true;
  } catch {
    return false;
  }
}

/**
 * Per-loop state: what each slot's last line named, which grant revisions have their touched
 * row, under which grants the earlier sub-agents have theirs, which runs carry their
 * sensitivity mark for which person, and which causes a withheld projection was already
 * warned about.
 */
export function createPeopleTurns(seam: PeopleSeam, records: PeopleUseRecords = NO_RECORDS) {
  const logged = new Map<string, string>();
  const recorded = new Set<string>();
  const subAgentsRecorded = new Set<string>();
  const marked = new Set<string>();
  const warned = new Set<string>();

  /** Say, by code, that `slot`'s notes are not in this call's block. */
  const withheld = async (ports: PeopleCallPorts, slot: string, reason: string): Promise<void> => {
    const payload: PeopleWithheldPayload = { slot, reason };
    await ports.logEvent("people_withheld", payload).catch(() => undefined);
  };
  /** The same, for a run that has no mark, warning once per run, person and cause. */
  const unmarked = async (
    ports: PeopleCallPorts,
    projection: PeopleProjection,
    cause: string,
  ): Promise<void> => {
    const key = `${ports.runId ?? ""}\u0000${projection.person}\u0000${cause}`;
    if (!warned.has(key)) {
      warned.add(key);
      ports.rc.logger.warn(
        "people: profile notes are withheld, since this run can't be marked as using them",
        { cause },
      );
    }
    await withheld(ports, projection.slot, "record-failed");
  };

  /** Whether `projection` may go out in this call: its fence, a place for its mark, its rows. */
  const mayGo = async (ports: PeopleCallPorts, projection: PeopleProjection): Promise<boolean> => {
    // The notes go out only inside a fence at least as narrow as their own grant's.
    if (!fenceCovers(currentLocality(), projection.processing)) {
      await withheld(ports, projection.slot, "fence");
      return false;
    }
    if (!ports.markPlace.ok) {
      await unmarked(ports, projection, NO_PLACE[ports.markPlace.why]);
      return false;
    }
    const { grant, rev, slot, purpose, domains } = projection;
    const use: PeopleUse = { grant, rev, slot, purpose, domains };
    const key = `${grant}\u0000${rev}\u0000${ports.runId ?? ""}`;
    if (!recorded.has(key)) {
      const row = await answersTrue(() =>
        seam.markTouched({
          session: ports.sessionId,
          ...(ports.runId !== undefined ? { run: ports.runId } : {}),
          projection,
        }),
      );
      if (!row) {
        await withheld(ports, slot, "record-failed");
        return false;
      }
      recorded.add(key);
      records.used(use);
    }
    if (!subAgentsRecorded.has(grant)) {
      if (!(await answersTrue(() => records.subAgentsBefore(use, ports.sessionId)))) {
        await withheld(ports, slot, "record-failed");
        return false;
      }
      subAgentsRecorded.add(grant);
    }
    return true;
  };

  /** Mark the run and write the lines `block` needs: the projection that failed, if one did. */
  const recordBlock = async (
    ports: PeopleCallPorts,
    place: Extract<RunMarkPlace, { readonly ok: true }>,
    block: PeopleBlock,
  ): Promise<PeopleProjection | undefined> => {
    for (const { projection, admitted } of block.parts) {
      const mark = `${place.runId}\u0000${projection.person}`;
      if (admitted.length === 0 || marked.has(mark)) continue;
      const cause = await markRun(place, projection.person);
      if (cause !== undefined) {
        await unmarked(ports, projection, cause);
        return projection;
      }
      marked.add(mark);
    }
    for (const { projection, admitted, withheld: count, reasons } of block.parts) {
      const names = JSON.stringify([projection.projectionId, admitted]);
      if (logged.get(projection.slot) === names) continue;
      const payload: PeopleProjectedPayload = {
        projectionId: projection.projectionId,
        slot: projection.slot,
        kind: projection.kind,
        grant: projection.grant,
        rev: projection.rev,
        purpose: projection.purpose,
        claimRefs: [...admitted],
        withheld: { count, reasons },
        // The size of the block the notes went out in, whoever else's are in it.
        chars: block.chars,
      };
      // The line is a record of the conversation's use: until it is written, the notes are
      // not sent, and the next call writes it again.
      try {
        await ports.logEvent("people_projected", payload);
      } catch {
        ports.rc.logger.warn("people: a projection could not be logged; its notes are withheld");
        return projection;
      }
      logged.set(projection.slot, names);
    }
    return undefined;
  };

  /** The block for one model call, `[]` for none. */
  return async function peopleBlocks(
    ports: PeopleCallPorts,
  ): Promise<{ readonly type: "text"; readonly text: string }[]> {
    const projections = (
      await seam.project({
        sessionId: ports.sessionId,
        ...(ports.runId !== undefined ? { runId: ports.runId } : {}),
      })
    ).filter((projection) => projection.items.length > 0);
    // Notes a slot had are gone (a grant revoked, expired or narrowed): say so once.
    for (const slot of [...logged.keys()]) {
      if (projections.some((projection) => projection.slot === slot)) continue;
      await withheld(ports, slot, "no-grant");
      logged.delete(slot);
    }
    let going: PeopleProjection[] = [];
    for (const projection of projections) {
      if (await mayGo(ports, projection)) going.push(projection);
    }
    const place = ports.markPlace;
    const clean = new Map<string, boolean>();
    // Each round leaves one projection out, so there is at most one round for each.
    while (place.ok && going.length > 0) {
      const block = await buildPeopleBlock(going, ports.rc, seam.limits, clean);
      const failed = await recordBlock(ports, place, block);
      if (failed !== undefined) {
        going = going.filter((projection) => projection !== failed);
        continue;
      }
      const text = block.finish();
      if (text === undefined) return [];
      // A full lineage may have left some of a note's words out.
      const tagged = (ports.rc.peopleLineage?.size ?? 0) < PEOPLE_LINEAGE_CAP;
      for (const { projection, admitted, withheld: count } of block.parts) {
        if (admitted.length === 0) continue;
        if (tagged) records.sent(projection.grant, admitted);
        ports.publish?.({
          slot: projection.slot,
          grant: projection.grant,
          rev: projection.rev,
          items: admitted.length,
          withheld: count,
        });
      }
      return [{ type: "text", text }];
    }
    return [];
  };
}

export { TAG as PEOPLE_CONTEXT_TAG };
