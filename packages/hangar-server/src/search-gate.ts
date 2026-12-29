/**
 * What one caller may find beyond reading a harness: a search and every knowledge read ask it
 * of each row before the row is ranked, counted, cut or answered. Home's search index holds
 * nothing that is about a person (`search-providers.ts`), so for a search this covers a mark
 * newer than the index.
 *
 * A conversation, a run and a decision are each kept by the rule of the list that serves them,
 * from one read of the harness's records each, made the first time it is needed. What a
 * conversation keeps of its own, its summary and its working memory, goes with it, and so does
 * what a person asked for in it, wherever that is listed ({@link conversationOf}). A fact, an
 * article or a lesson is the harness's: it goes by its own mark, whatever conversation it was
 * learned in, so a person can find it to correct or mark it.
 *
 * First consumers: `search.query`, Home's earlier search route, and the `knowledge.*` reads.
 */
import { listTrash } from "@crewhaus/continuity-store";
import { SESSION_ID_RE } from "@crewhaus/control-contract";
import { parseKnowledgeId } from "@crewhaus/control-contract/knowledge";
import { readActionDecisions, readDeployQuorums } from "@crewhaus/control-records";
import type { AskedItem, SearchDoc } from "@crewhaus/knowledge-index";
import type { RequestAccess } from "./access";
import { foldApprovals } from "./approvals";
import { type PeopleMarkDeps, type PeopleMarks, peopleMarksOf } from "./people-marks";
import { reachableSessionRoot } from "./sessions";
import { peopleReleased } from "./v1/decisions";

/** What a row is and which: all the rule below reads of it. */
type SearchedRow = Pick<
  SearchDoc,
  "kind" | "ref" | "item" | "session" | "contentTitle" | "ownTitle"
>;

type DecisionAbout = {
  readonly sensitivity?: unknown;
  readonly run?: string;
  readonly session?: string;
};

/**
 * The conversation an item goes by: the one it is the summary or the working memory of, or the
 * one a person asked for it in. `undefined` for what is the harness's own; `"unknown"` for a
 * request that does not say which conversation it came from.
 */
export function conversationOf({ id, session }: AskedItem): string | undefined {
  const parts = parseKnowledgeId(id);
  if (parts?.store === "sessions") return parts.localId;
  if (parts?.partition?.startsWith("s.")) return parts.partition.slice(2);
  return parts?.store === "requirements" ? (session ?? "unknown") : undefined;
}

/** One harness's records, as one caller may see them. */
export class HarnessGate {
  private marks: PeopleMarks | undefined;
  private reachable: boolean | undefined;
  private decisions: Map<string, DecisionAbout> | undefined;

  constructor(
    private readonly deps: PeopleMarkDeps,
    private readonly access: RequestAccess | undefined,
    private readonly harness: { readonly hrn: string; readonly dir: string },
  ) {}

  private get runs(): PeopleMarks {
    const { hrn, dir } = this.harness;
    this.marks ??= peopleMarksOf(this.deps, this.access, hrn, dir, this.access ?? this);
    return this.marks;
  }

  /** Whether a run may be found or counted: by its id and state, not by what it wrote. */
  run(id: string): boolean {
    return this.runs.listed(id);
  }

  /**
   * Whether a run may be named by the conversation it ran in: each conversation the records
   * have for it is one this caller may find. One whose conversation can't be told may not.
   */
  runName(id: string): boolean {
    const ran = this.runs.conversationsOf(id);
    return ran?.every((each) => this.runs.listRow(each, false) === undefined) === true;
  }

  /** `evicted`: what stands for a conversation whose transcript may be gone (its summary). */
  session(id: string, evicted: boolean): boolean {
    // With no sessions folder of its own, whom a conversation is about can't be told.
    this.reachable ??= reachableSessionRoot(this.harness.dir).reachable;
    return this.reachable && this.runs.session(id, evicted) === undefined;
  }

  /** Whether a conversation may be found by its own row, as the sessions list names it. */
  row(id: string): boolean {
    this.reachable ??= reachableSessionRoot(this.harness.dir).reachable;
    return this.reachable && this.runs.listRow(id, false) === undefined;
  }

  /** A thing the harness knows. */
  item(asked: AskedItem): boolean {
    const conversation = conversationOf(asked);
    if (conversation === undefined) return true;
    return conversation !== "unknown" && this.session(conversation, true);
  }

  decision(id: string): boolean {
    const about = this.decisionsHere().get(id);
    // One that is not in its record any more is nothing to find.
    if (about === undefined || this.access === undefined) return false;
    if (!peopleReleased({ access: this.access }, this.harness.hrn, id, about.sensitivity)) {
      return false;
    }
    if (about.run !== undefined && !this.run(about.run)) return false;
    return about.session === undefined || this.session(about.session, false);
  }

  private decisionsHere(): ReadonlyMap<string, DecisionAbout> {
    if (this.decisions !== undefined) return this.decisions;
    const { dir } = this.harness;
    const out = new Map<string, DecisionAbout>();
    for (const record of foldApprovals(dir).approvals) {
      out.set(record.id, {
        sensitivity: (record as { readonly sensitivity?: unknown }).sensitivity,
        ...(record.runId ? { run: record.runId } : {}),
        ...(record.sessionId ? { session: record.sessionId } : {}),
      });
    }
    for (const read of [readActionDecisions(dir), readDeployQuorums(dir)]) {
      if (read.state === "present") for (const row of read.rows) out.set(row.id, {});
    }
    this.decisions = out;
    return out;
  }
}

/**
 * Whether this caller may find a row of a harness they may read. `"names"`: a run, which is
 * found by its id and state only, because the name it has in the index may be that of a
 * conversation kept from them.
 */
export function searchGate(
  deps: PeopleMarkDeps,
  access: RequestAccess | undefined,
): (
  harness: { readonly hrn: string; readonly dir: string },
  doc: SearchedRow,
) => boolean | "names" {
  const gates = new Map<string, HarnessGate>();
  return (harness, doc) => {
    let gate = gates.get(harness.hrn);
    if (gate === undefined) {
      gate = new HarnessGate(deps, access, harness);
      gates.set(harness.hrn, gate);
    }
    switch (doc.kind) {
      case "run":
        if (!gate.run(idOf(doc))) return false;
        if (doc.contentTitle === undefined || doc.ownTitle === true) return true;
        return gate.runName(idOf(doc)) || "names";
      case "session":
        return gate.row(idOf(doc));
      case "decision":
        return gate.decision(idOf(doc));
      default:
        return (
          doc.item === undefined ||
          gate.item({
            id: doc.item,
            ...(doc.session !== undefined ? { session: doc.session } : {}),
          })
        );
    }
  };
}

const idOf = (doc: SearchedRow): string => doc.ref.slice(doc.ref.lastIndexOf("/") + 1);

/**
 * Whether a trash snapshot of working memory may be put back by this caller: it holds nothing
 * of a conversation they may not read. A snapshot that is not there holds nothing.
 *
 * First consumers: `knowledge.working.restore` and Home's earlier restore route, which answer
 * a snapshot this refuses as one that is not there.
 */
export async function mayPutBack(
  gate: HarnessGate,
  crewhausDir: string,
  stamp: string,
): Promise<boolean> {
  const snapshot = (await listTrash(crewhausDir)).find(({ ts }) => ts === stamp);
  return (snapshot?.files ?? []).every((rel) =>
    conversationsAt(rel).every((session) => gate.session(session, true)),
  );
}

/**
 * The conversation a working-memory file is of: `state/<spec>/sessions/<id>/…`, or
 * `state/sessions/<id>/…` as an older harness keeps it.
 */
function conversationsAt(rel: string): string[] {
  const parts = rel.split("/");
  const [, spec, folder] = parts;
  const out: string[] = [];
  if (folder === "sessions" && parts.length > 4) out.push(parts[3] as string);
  if (spec === "sessions" && parts.length > 3 && SESSION_ID_RE.test(folder ?? "")) {
    out.push(folder as string);
  }
  return out;
}
