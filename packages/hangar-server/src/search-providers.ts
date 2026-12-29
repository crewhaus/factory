/**
 * What Home adds to a search: runs and decisions, and sessions by the rule Home's own
 * sessions list keeps (#520; `crewhaus/docs` `module-briefs/335-knowledge-index.md`).
 *
 * A row says which of its words are a name, for anyone who may read the harness, and which
 * are content. A run is named by the end of its id and its state; the conversation or work it
 * was for is content. A decision is named by its kind and state; the tool or the subject it
 * is about is content, and what a tool was called with is in no row at all.
 *
 * **What is about a person is not indexed**: a run marked `people`, one whose marks Home cannot
 * vouch for, the sessions and decisions that name one, and a decision that is marked itself.
 * So nothing a reader may not see has a part in how their hits are ranked or counted. The name
 * of a conversation that is not indexed titles no run either: its row has the title of its
 * work item, or its id and state alone. A mark newer than the index is kept by the reader's
 * own check (`v1/search.ts`).
 */
import { relative, sep } from "node:path";
import { effectiveDecisionState } from "@crewhaus/control-contract";
import {
  type RecordSource,
  actionDecisionState,
  controlPaths,
  decisionsLedger,
  deployQuorumState,
  readActionDecisions,
  readDeployQuorums,
  runsLedger,
} from "@crewhaus/control-records";
import {
  RUNS_PROJECTION,
  type RunEntry,
  type RunsState,
  directFold,
  readModel,
  runRefOf,
} from "@crewhaus/control-service";
import {
  type HarnessRead,
  type SearchProvider,
  type SearchRow,
  registerSearchProvider,
  searchProviders,
} from "@crewhaus/knowledge-index";
import { foldWork, openWorkStore } from "@crewhaus/tool-work/work-items";
import { PEOPLE_SENSITIVITY } from "./access";
import { APPROVALS_FILENAME, foldApprovals } from "./approvals";
import { type PeopleMarks, peopleMarksOf, sessionsWithheldOf } from "./people-marks";
import { approvalsRootOf } from "./sessions";

/** The newest runs an index holds. */
export const INDEXED_RUNS = 2_000;
/** The newest decisions of each record an index holds. */
export const INDEXED_DECISIONS = 500;

/** A tool approval's kind, as a search row names it. */
const APPROVAL_KIND = "tool-approval";

const text = (value: unknown): string | undefined =>
  typeof value === "string" && value !== "" ? value : undefined;

const shortOf = (id: string): string => id.slice(-6);

const plain = (kind: string): string => kind.replaceAll("-", " ");

/** `size:mtime` of a ledger's directory and of each of its files: a few `stat`s. */
function ledgerMarks(read: HarnessRead, source: RecordSource): Record<string, string> {
  const at = "file" in source.records ? source.records.file : source.records.dir;
  const rel = at.split(sep).join("/");
  const out: Record<string, string> = { [rel]: read.sourceMark(rel) };
  if ("file" in source.records) return out;
  for (const name of read.names(rel, "files", "records")) {
    if (name.endsWith(".jsonl")) out[`${rel}/${name}`] = read.sourceMark(`${rel}/${name}`);
  }
  return out;
}

/** The harness's runs, as Home's saved read model has them, or folded when there is none. */
function runsOf(read: HarnessRead): readonly (readonly [string, RunEntry])[] {
  const now = read.now().getTime();
  const model =
    read.hangarRoot !== undefined
      ? readModel<RunsState>(read.hangarRoot, read.hrn, read.dir, RUNS_PROJECTION, now)
      : directFold<RunsState>(RUNS_PROJECTION, read.dir, now);
  return Object.entries(model.state.runs ?? {});
}

/** What a reader released for no one's records may see: what an index may hold. */
function marksOf(read: HarnessRead): PeopleMarks {
  return peopleMarksOf(depsOf(read), undefined, read.hrn, read.dir, read);
}

/** Without Home's root no read model is found under it, and the records are folded. */
const depsOf = (read: HarnessRead) => ({
  hangarRoot: read.hangarRoot ?? "",
  now: () => read.now().getTime(),
});

/**
 * Which runs an index counts as a use of an item: not one that is about a person. The
 * harness's runs are read once, the first time it is asked.
 */
export function runCounts(
  hangarRoot: string,
  harness: { readonly id: string; readonly dir: string },
  now: number,
): (run: string) => boolean {
  let marks: PeopleMarks | undefined;
  return (run) => {
    marks ??= peopleMarksOf({ hangarRoot, now: () => now }, undefined, harness.id, harness.dir);
    return marks.listed(run);
  };
}

/** A conversation's name, when its record gives it one. */
function sessionNameOf(read: HarnessRead, names: Map<string, string | undefined>, id: string) {
  if (!names.has(id)) {
    const dir = read.sessionsRel();
    const record = dir === undefined ? undefined : read.json(`${dir}/${id}.json`, "sessions");
    names.set(id, text(record?.["name"]));
  }
  return names.get(id);
}

/** A work item's title, read once per item. */
function workTitles(read: HarnessRead): (id: string) => string | undefined {
  let store: ReturnType<typeof openWorkStore> | undefined;
  let fold: ReturnType<typeof foldWork> | undefined;
  return (id) => {
    fold ??= foldWork(read.dir);
    if (!fold.ok) return undefined;
    const item = fold.items.get(id);
    if (item === undefined) return undefined;
    store ??= openWorkStore(read.dir);
    return store.revision(item.id, item.rev)?.title;
  };
}

export const RUN_PROVIDER: SearchProvider = {
  kind: "run",
  // A conversation that used profile notes takes its name off the rows of its runs.
  marks(read) {
    const { peopleTouchedFile } = controlPaths(read.dir);
    return {
      ...ledgerMarks(read, runsLedger(read.dir)),
      [peopleTouchedFile]: read.sourceMark(peopleTouchedFile),
    };
  },
  async list(read, ctx) {
    const marks = marksOf(read);
    const names = new Map<string, string | undefined>();
    const titles = workTitles(read);
    const rows: (SearchRow & { readonly at: string })[] = [];
    for (const [id, entry] of runsOf(read)) {
      if (entry.partial === true || !marks.listed(id)) continue;
      const state = text(entry.row["state"]);
      if (state === undefined) continue;
      const trigger = (entry.row["trigger"] ?? {}) as Readonly<Record<string, unknown>>;
      const at = text(entry.row["endedAt"]) ?? text(entry.row["at"]) ?? "";
      rows.push({
        kind: "run",
        ref: runRefOf(read.hrn, id),
        title: `Run ${shortOf(id)} · ${state}`,
        words: [id, state, text(trigger["kind"]) ?? "", text(trigger["lane"]) ?? ""],
        status: state,
        ...(at !== "" ? { updatedAt: at } : {}),
        owner: { kind: "agent" },
        at,
      });
    }
    rows.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : a.ref < b.ref ? -1 : 1));
    const newest = rows.slice(0, INDEXED_RUNS);
    if (!ctx.canReadContent) return newest.map(({ at: _at, ...row }) => row);
    const entries = new Map(runsOf(read));
    return newest.map(({ at: _at, ...row }) => {
      const start = entries.get(row.ref.slice(row.ref.lastIndexOf("/") + 1))?.start ?? {};
      const work = text(start["workItem"]);
      const session = text(start["session"]);
      const named = session !== undefined && marks.listRow(session, false) === undefined;
      const name = named ? sessionNameOf(read, names, session) : undefined;
      if (name !== undefined) return { ...row, contentTitle: name };
      const title = work !== undefined ? titles(work) : undefined;
      return title === undefined ? row : { ...row, contentTitle: title, ownTitle: true as const };
    });
  },
};

/** The newest of a record's rows, by when each was asked. */
const newestOf = <T extends { readonly createdAt: string }>(rows: readonly T[]): readonly T[] =>
  [...rows].sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1)).slice(0, INDEXED_DECISIONS);

export const DECISION_PROVIDER: SearchProvider = {
  kind: "decision",
  marks(read) {
    const root = approvalsRootOf(read.dir);
    const at = root === undefined ? undefined : relative(read.dir, root).split(sep).join("/");
    // A run's mark takes its decisions out with it.
    return {
      ...ledgerMarks(read, runsLedger(read.dir)),
      ...ledgerMarks(read, decisionsLedger(read.dir)),
      ...(at !== undefined
        ? { [`${at}/${APPROVALS_FILENAME}`]: read.sourceMark(`${at}/${APPROVALS_FILENAME}`) }
        : {}),
    };
  },
  async list(read, ctx) {
    const now = read.now().getTime();
    const marks = marksOf(read);
    const withheld = sessionsWithheldOf(depsOf(read), undefined, read.hrn, read.dir);
    const rowOf = (at: {
      readonly id: string;
      readonly kind: string;
      readonly state: string;
      readonly requiredClass?: string;
      readonly updatedAt: string;
      readonly about?: string;
    }): SearchRow => ({
      kind: "decision",
      ref: `${read.hrn}/decision/${at.id}`,
      title: `Decision ${shortOf(at.id)} · ${plain(at.kind)} · ${at.state}`,
      words: [at.id, at.kind, at.state, at.requiredClass ?? ""],
      status: at.state,
      updatedAt: at.updatedAt,
      ...(ctx.canReadContent && at.about !== undefined ? { contentTitle: at.about } : {}),
      owner: { kind: "harness-owner" },
    });
    const out: SearchRow[] = [];
    for (const record of newestOf(foldApprovals(read.dir).approvals)) {
      const { runId, sessionId, toolName, requiredClass, decidedAt } = record;
      if ((record as { readonly sensitivity?: unknown }).sensitivity === PEOPLE_SENSITIVITY) {
        continue;
      }
      if (text(runId) !== undefined && !marks.listed(runId)) continue;
      if (text(sessionId) !== undefined && withheld(sessionId, false)) continue;
      out.push(
        rowOf({
          id: record.id,
          kind: APPROVAL_KIND,
          state: effectiveDecisionState(record as never, null, now).state,
          ...(requiredClass !== undefined ? { requiredClass } : {}),
          updatedAt: decidedAt ?? record.createdAt,
          ...(text(toolName) !== undefined ? { about: toolName } : {}),
        }),
      );
    }
    const actions = readActionDecisions(read.dir);
    const quorums = readDeployQuorums(read.dir);
    if (actions.state === "unreadable" || quorums.state === "unreadable") {
      read.note("unreadable", "decisions", "The decisions record could not be read.");
    }
    for (const row of actions.state === "present" ? newestOf(actions.rows) : []) {
      out.push(
        rowOf({
          id: row.id,
          kind: row.kind,
          state: actionDecisionState(row, now),
          requiredClass: row.requiredClass,
          updatedAt: row.decidedAt ?? row.createdAt,
          about: row.subject.ref,
        }),
      );
    }
    for (const row of quorums.state === "present" ? newestOf(quorums.rows) : []) {
      const { spec, environment, version } = row.subject;
      out.push(
        rowOf({
          id: row.id,
          kind: row.kind,
          state: deployQuorumState(row, now),
          requiredClass: row.requiredClass,
          updatedAt: row.decidedAt ?? row.createdAt,
          about: `${spec} ${version} to ${environment}`,
        }),
      );
    }
    return out;
  },
};

/**
 * The shipped session rows, without the conversations that are about a person: each decided as
 * its row in the sessions list is.
 */
function sessionsByHome(shipped: SearchProvider): SearchProvider {
  return {
    kind: "session",
    marks: (read) => ({
      ...shipped.marks?.(read),
      ...ledgerMarks(read, runsLedger(read.dir)),
    }),
    async list(read, ctx) {
      const marks = marksOf(read);
      return (await shipped.list(read, ctx)).filter(
        (row) => marks.listRow(row.ref.slice(row.ref.lastIndexOf("/") + 1), false) === undefined,
      );
    },
  };
}

/**
 * Register Home's providers, once per process. Called where an index is built and where one is
 * searched, so `coverage.kinds` names them from the first answer.
 */
export function registerHomeSearchProviders(): void {
  if (searchProviders().includes(RUN_PROVIDER)) return;
  const shipped = searchProviders().find((provider) => provider.kind === "session");
  if (shipped !== undefined) registerSearchProvider(sessionsByHome(shipped));
  registerSearchProvider(RUN_PROVIDER);
  registerSearchProvider(DECISION_PROVIDER);
}
