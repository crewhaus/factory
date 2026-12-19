import { parseKnowledgeId } from "@crewhaus/control-contract/knowledge";
/**
 * What one caller may find beyond reading a harness: a search asks it of each row before the
 * row is ranked, counted or cut. Home's search index holds nothing that is about a person
 * (`search-providers.ts`), so this covers a mark newer than the index.
 *
 * A conversation, a run and a decision are each kept by the rule of the list that serves them,
 * from one read of the harness's records each, made the first time it is needed.
 *
 * First consumers: `search.query`, and Home's earlier search route.
 */
import { readActionDecisions, readDeployQuorums } from "@crewhaus/control-records";
import type { SearchDoc } from "@crewhaus/knowledge-index";
import type { RequestAccess } from "./access";
import { foldApprovals } from "./approvals";
import { type PeopleMarkDeps, type PeopleMarks, peopleMarksOf } from "./people-marks";
import {
  type PeopleTouchedRead,
  peopleTouchedIn,
  peopleWithheld,
  reachableSessionRoot,
} from "./sessions";
import { peopleReleased } from "./v1/decisions";

/** What a row is and which: all the rule below reads of it. */
type SearchedRow = Pick<SearchDoc, "kind" | "ref" | "item">;

type DecisionAbout = {
  readonly sensitivity?: unknown;
  readonly run?: string;
  readonly session?: string;
};

/** One harness's records, as one caller may see them. */
class HarnessGate {
  private marks: PeopleMarks | undefined;
  private touched: PeopleTouchedRead | undefined;
  private decisions: Map<string, DecisionAbout> | undefined;

  constructor(
    private readonly deps: PeopleMarkDeps,
    private readonly access: RequestAccess | undefined,
    private readonly harness: { readonly hrn: string; readonly dir: string },
  ) {}

  private get runs(): PeopleMarks {
    const { hrn, dir } = this.harness;
    this.marks ??= peopleMarksOf(this.deps, this.access, hrn, dir);
    return this.marks;
  }

  run(id: string): boolean {
    return this.runs.shown(id);
  }

  /** `evicted`: what stands for a conversation whose transcript may be gone (its summary). */
  session(id: string, evicted: boolean): boolean {
    const { dir } = this.harness;
    if (this.touched === undefined) {
      const at = reachableSessionRoot(dir);
      // With no sessions folder of its own, whom a conversation is about can't be told.
      this.touched = at.reachable
        ? peopleTouchedIn(dir, at.root)
        : { touched: new Set(), undetermined: true };
    }
    if (peopleWithheld(this.touched, id)) return false;
    if (evicted && this.runs.mayMissRuns) return false;
    return this.runs.runsOfSession(id).every((run) => this.runs.shown(run));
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

/** Whether this caller may find a row of a harness they may read. */
export function searchGate(
  deps: PeopleMarkDeps,
  access: RequestAccess | undefined,
): (harness: { readonly hrn: string; readonly dir: string }, doc: SearchedRow) => boolean {
  const gates = new Map<string, HarnessGate>();
  return (harness, doc) => {
    let gate = gates.get(harness.hrn);
    if (gate === undefined) {
      gate = new HarnessGate(deps, access, harness);
      gates.set(harness.hrn, gate);
    }
    switch (doc.kind) {
      case "run":
        return gate.run(idOf(doc));
      case "session":
        return gate.session(idOf(doc), false);
      case "sessions":
        return gate.session(localIdOf(doc), true);
      case "decision":
        return gate.decision(idOf(doc));
      default:
        return true;
    }
  };
}

const idOf = (doc: SearchedRow): string => doc.ref.slice(doc.ref.lastIndexOf("/") + 1);

/** A knowledge item's own id: the end of its item id. */
function localIdOf(doc: SearchedRow): string {
  return parseKnowledgeId(doc.item ?? "")?.localId ?? "";
}
