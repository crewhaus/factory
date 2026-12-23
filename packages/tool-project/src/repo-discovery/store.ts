/**
 * The project record, under `.crewhaus/run/project/` (inside `.crewhaus/run`, which the
 * runtime-state floor keeps from a run's own writes). Only this library writes it, at fixed
 * names; tools take ids and numbers, never paths.
 *
 * - `sources/NNNNNN.jsonl`: one content-free line each time a source is seen or changes
 *   (ids, keyed digests, states, codes, counts and times). One `src_…` per source, minted the
 *   first time its reference is seen; a content digest two references share is the same text.
 * - `bodies/<src>.json` (`0600`, rewritten, erased when a person excludes the source): its
 *   title, its reference and its stored chunks, each with the check's verdict.
 * - `manifest.json`: what the newest collection read and left out, with the reasons.
 * - `map.json`, `picks.json` (the issues a person picked), and for each week a report was
 *   written `reports/<week>.json` (its sections, each claim with what it links to),
 *   `reports/<week>.md` (the same as text) and, when the harness wrote one,
 *   `reports/<week>.summary.json`.
 *
 * Both digests of a source's line are keyed with the harness's dedupe key, which stays the
 * same for the harness's life. The reference digest says which source an entry is: a source
 * keeps its id, and a person's exclusion holds, for as long as the record does. The content
 * digest says whether its text changed, and which sources hold the same text: compared
 * across the record's whole life, it must mean the same text at every point in it.
 */
import { rmSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import {
  ISO_WEEK_RE,
  PROJECT_OMISSION_REASONS,
  PROJECT_REPORT_SECTIONS,
  PROJECT_UNREAD_PARTS,
  type ProjectOmissionReason,
  type ProjectReportRef,
  type ProjectReportSection,
  type ProjectReportSectionId,
  type ProjectSourceKind,
  type ProjectSourceState,
  type ProjectUnreadView,
  isId,
  isProjectReportTarget,
  mintId,
} from "@crewhaus/control-contract";
import {
  controlPaths,
  ensureDigestKey,
  foldStates,
  keyedDigest,
  projectDirOf,
  projectSourcesLedger,
  readPage,
  withLedgerLock,
} from "@crewhaus/control-records";
import {
  ensureDirContained,
  openForReadSync,
  resolveContained,
  writeFileSafe,
} from "@crewhaus/tool-safety/fs";
import type { Collected, Excerpt, ManifestEntry, ProjectMapData, StoredChunk } from "./collect";

const BODY_MAX_BYTES = 2 * 1024 * 1024;
const FILE_MAX_BYTES = 4 * 1024 * 1024;
/** The most of a stored report's sections a reader takes. */
export const REPORT_MODEL_MAX_BYTES = 512 * 1024;
const SUMMARY_MAX_BYTES = 64 * 1024;
const REF_LABEL = "project-source";
const CONTENT_LABEL = "project-content";

/** One sources log line. Every value is an id, a digest, a code, a count or a time. */
export type SourceLine = {
  readonly v: 1;
  readonly at: string;
  /** The source, `src_…`. */
  readonly id: string;
  readonly kind: ProjectSourceKind;
  readonly binding?: string;
  readonly refDigest: string;
  readonly contentDigest: string;
  readonly happenedAt?: string;
  readonly seenAt: string;
  readonly state: ProjectSourceState;
  readonly reason?: ProjectOmissionReason;
  /** The state before a person excluded it, on an exclusion's line. */
  readonly was?: ProjectSourceState;
  readonly chunks: number;
  readonly suspicious: number;
  readonly by: string;
  readonly cmd?: string;
};

/** A source's stored text: its title, its reference and its chunks. */
export type SourceBody = {
  readonly src: string;
  readonly title: string;
  readonly ref: string;
  readonly chunks: readonly StoredChunk[];
};

/** Who writes, and under which receipt. */
export type ProjectActor = { readonly by: string; readonly cmd?: string };

/** One source to record: a collected excerpt or manifest line, or a delivered issue event. */
export type SourceEntry = {
  readonly kind: ProjectSourceKind;
  readonly binding?: string;
  readonly ref: string;
  readonly title?: string;
  readonly happenedAt?: string;
  readonly state: "included" | "omitted";
  readonly reason?: ProjectOmissionReason;
  readonly chunks?: readonly StoredChunk[];
  readonly suspicious?: number;
  /** What the content digest is taken over; never stored. */
  readonly digestText?: string;
};

export type ManifestFile = {
  readonly v: 1;
  readonly at: string;
  readonly included: readonly (ManifestEntry & { readonly src?: string })[];
  readonly omitted: readonly (ManifestEntry & { readonly src?: string })[];
};

export type Picks = { readonly v: 1; readonly issues: Readonly<Record<string, readonly number[]>> };

/** A week's report: its sections, and each claim's links. What Home draws. */
export type ReportModel = {
  readonly v: 1;
  readonly week: string;
  readonly sections: readonly ProjectReportSection[];
};

/** What a harness wrote about its own week, kept as its words. */
export type ReportSummary = {
  readonly v: 1;
  readonly at: string;
  /** The run that wrote it. */
  readonly run?: string;
  readonly text: string;
};

export type SourcesRead = {
  /** Newest first, at most `cap`. */
  readonly rows: readonly SourceLine[];
  readonly total: number;
  readonly truncated: boolean;
  readonly gaps: number;
  readonly problem?: string;
};

export type StoreWrite =
  | { readonly ok: true }
  | { readonly ok: false; readonly code: "not_found" | "unavailable"; readonly reason: string };

function rel(harnessDir: string, first: string, second?: string): string {
  return second === undefined
    ? join(projectDirOf(harnessDir), first)
    : join(projectDirOf(harnessDir), first, second);
}

/** Remove one file inside the harness, never through a link, never outside it. */
function removeContained(harnessDir: string, path: string): void {
  const at = resolveContained(harnessDir, path, { followLeaf: false });
  const root = resolveContained(harnessDir, ".");
  if (!at.ok || !root.ok) return;
  const inside = relative(root.real, at.real);
  if (inside === "" || inside.startsWith("..") || isAbsolute(inside)) return;
  rmSync(at.real, { force: true });
}

function isLine(raw: Readonly<Record<string, unknown>>): raw is SourceLine {
  return (
    raw["v"] === 1 &&
    typeof raw["id"] === "string" &&
    isId("src", raw["id"]) &&
    typeof raw["refDigest"] === "string" &&
    typeof raw["state"] === "string" &&
    typeof raw["seenAt"] === "string"
  );
}

/** The project store of the harness at `harnessDir`. Opening it reads and writes nothing. */
export function projectStore(harnessDir: string, options: { readonly now?: () => number } = {}) {
  const now = options.now ?? Date.now;
  const stamp = (): string => new Date(now()).toISOString();
  const ledger = projectSourcesLedger(harnessDir);

  function readJson(path: string, max = FILE_MAX_BYTES): unknown {
    const read = openForReadSync(harnessDir, path, { maxBytes: max, followLeafSymlink: false });
    if (!read.ok || read.truncated) return undefined;
    try {
      return JSON.parse(read.text);
    } catch {
      return undefined;
    }
  }

  function writeJson(path: string, value: unknown): StoreWrite {
    const dir = ensureDirContained(harnessDir, join(path, ".."), { mode: 0o700 });
    if (!dir.ok) return { ok: false, code: "unavailable", reason: dir.reason };
    const written = writeFileSafe(harnessDir, path, `${JSON.stringify(value)}\n`, {
      overwrite: true,
      mode: 0o600,
    });
    return written.ok ? { ok: true } : { ok: false, code: "unavailable", reason: written.reason };
  }

  /** Every source's newest line, by id. Uncapped: it decides writes. */
  function fold(): {
    readonly byId: Map<string, SourceLine>;
    readonly gaps: number;
    readonly problem?: string;
  } {
    const answer = foldStates(ledger);
    if (!answer.ok) return { byId: new Map(), gaps: 0, problem: answer.reason };
    const byId = new Map<string, SourceLine>();
    for (const object of answer.objects.values()) {
      if (isLine(object.record)) byId.set(object.id, object.record);
    }
    return { byId, gaps: answer.gaps.length };
  }

  async function digests(entry: Pick<SourceEntry, "kind" | "binding" | "ref" | "digestText">) {
    const key = await ensureDigestKey(harnessDir, {
      file: controlPaths(harnessDir).dedupeKeyFile,
    });
    if (key.state !== "present") throw new Error(key.reason);
    return {
      refDigest: await keyedDigest(key.hmac, REF_LABEL, [
        entry.kind,
        entry.binding ?? "",
        entry.ref,
      ]),
      contentDigest: await keyedDigest(key.hmac, CONTENT_LABEL, [entry.digestText ?? ""]),
    };
  }

  /** Append each entry's line under the log's lock, and write its body when it has one. */
  async function recordAll(
    entries: readonly SourceEntry[],
    actor: ProjectActor,
  ): Promise<
    | { readonly ok: true; readonly srcs: readonly string[] }
    | { readonly ok: false; readonly reason: string }
  > {
    const prepared: { entry: SourceEntry; refDigest: string; contentDigest: string }[] = [];
    for (const entry of entries) prepared.push({ entry, ...(await digests(entry)) });
    const at = stamp();
    type Done =
      | { readonly ok: true; readonly srcs: readonly string[] }
      | { readonly ok: false; readonly reason: string };
    const answer = await withLedgerLock(ledger, (lockedAppend): { readonly done: Done } => {
      const known = new Map<string, SourceLine>();
      for (const line of fold().byId.values()) known.set(line.refDigest, line);
      const srcs: string[] = [];
      for (const { entry, refDigest, contentDigest } of prepared) {
        const before = known.get(refDigest);
        const src = before?.id ?? mintId("src");
        // A person's exclusion holds until a person lifts it.
        const excluded = before?.state === "excluded";
        const line: SourceLine = {
          v: 1,
          at,
          id: src,
          kind: entry.kind,
          ...(entry.binding !== undefined ? { binding: entry.binding } : {}),
          refDigest,
          contentDigest,
          ...(entry.happenedAt !== undefined ? { happenedAt: entry.happenedAt } : {}),
          seenAt: at,
          state: excluded ? "excluded" : entry.state,
          ...(excluded
            ? { reason: "excluded" as const, was: entry.state }
            : entry.reason !== undefined
              ? { reason: entry.reason }
              : {}),
          chunks: excluded ? 0 : (entry.chunks?.length ?? 0),
          suspicious: excluded ? 0 : (entry.suspicious ?? 0),
          by: actor.by,
          ...(actor.cmd !== undefined ? { cmd: actor.cmd } : {}),
        };
        const written = lockedAppend(line);
        if (!written.ok) return { done: { ok: false, reason: written.reason } };
        known.set(refDigest, line);
        srcs.push(src);
        if (!excluded && entry.chunks !== undefined && entry.chunks.length > 0) {
          const body: SourceBody = {
            src,
            title: entry.title ?? entry.ref,
            ref: entry.ref,
            chunks: entry.chunks,
          };
          const wrote = writeJson(rel(harnessDir, "bodies", `${src}.json`), body);
          if (!wrote.ok) return { done: { ok: false, reason: wrote.reason } };
        } else {
          removeContained(harnessDir, rel(harnessDir, "bodies", `${src}.json`));
        }
      }
      return { done: { ok: true, srcs } };
    });
    return "done" in answer ? answer.done : { ok: false, reason: answer.reason };
  }

  function entriesOf(collected: Collected): SourceEntry[] {
    const out: SourceEntry[] = [];
    const withBody = new Map<string, Excerpt>();
    for (const e of collected.excerpts) withBody.set(`${e.kind}\0${e.binding ?? ""}\0${e.ref}`, e);
    const of = (m: ManifestEntry, state: "included" | "omitted"): SourceEntry => {
      const e = withBody.get(`${m.kind}\0${m.binding ?? ""}\0${m.ref}`);
      return {
        kind: m.kind,
        ...(m.binding !== undefined ? { binding: m.binding } : {}),
        ref: m.ref,
        state,
        ...(m.reason !== undefined ? { reason: m.reason } : {}),
        ...(e !== undefined
          ? {
              title: e.title,
              ...(e.happenedAt !== undefined ? { happenedAt: e.happenedAt } : {}),
              chunks: e.chunks,
              suspicious: e.suspicious,
              digestText: e.digestText,
            }
          : {}),
      };
    };
    // A cap's own line stands for the rest of the tree: it is in the manifest, not a source.
    for (const m of collected.included) out.push(of(m, "included"));
    for (const m of collected.omitted)
      if (m.count === undefined && !m.ref.startsWith("(")) out.push(of(m, "omitted"));
    return out;
  }

  return {
    /** Record one collection: a line per source, its body, and the manifest. */
    async record(
      collected: Collected,
      actor: ProjectActor,
    ): Promise<
      | { readonly ok: true; readonly sources: number }
      | { readonly ok: false; readonly reason: string }
    > {
      const entries = entriesOf(collected);
      const done = await recordAll(entries, actor);
      if (!done.ok) return done;
      const srcOf = new Map<string, string>();
      entries.forEach((e, i) =>
        srcOf.set(`${e.kind}\0${e.binding ?? ""}\0${e.ref}`, done.srcs[i] as string),
      );
      const withSrc = (m: ManifestEntry) => {
        const src = srcOf.get(`${m.kind}\0${m.binding ?? ""}\0${m.ref}`);
        return src !== undefined ? { ...m, src } : m;
      };
      const manifest: ManifestFile = {
        v: 1,
        at: stamp(),
        included: collected.included.map(withSrc),
        omitted: collected.omitted.map(withSrc),
      };
      const wrote = writeJson(rel(harnessDir, "manifest.json"), manifest);
      return wrote.ok ? { ok: true, sources: entries.length } : { ok: false, reason: wrote.reason };
    },

    /** Append one source: what a delivered issue event records. */
    async recordSource(entry: SourceEntry, actor: ProjectActor) {
      return recordAll([entry], actor);
    },

    /**
     * The sources, at most `cap`, filtered by kind and state: those kept first, then those
     * left out, each newest first. So a cap leaves out what was left out before it hides
     * anything that was kept. Reads only.
     */
    sources(
      opts: {
        readonly cap?: number;
        readonly kind?: ProjectSourceKind;
        readonly state?: ProjectSourceState;
      } = {},
    ): SourcesRead {
      const { byId, gaps, problem } = fold();
      const all = [...byId.values()]
        .filter(
          (l) =>
            (opts.kind === undefined || l.kind === opts.kind) &&
            (opts.state === undefined || l.state === opts.state),
        )
        .sort(
          (a, b) =>
            Number(b.state === "included") - Number(a.state === "included") ||
            (a.id < b.id ? 1 : a.id > b.id ? -1 : 0),
        );
      const cap = opts.cap ?? 50;
      return {
        rows: all.slice(0, cap),
        total: all.length,
        truncated: all.length > cap,
        gaps,
        ...(problem !== undefined ? { problem } : {}),
      };
    },

    /**
     * Each source whose stored text is the same as an earlier one's, with the earliest
     * source that holds it. Over every source, so a page of a list never hides one. Only a
     * source that was read and has text counts, and never a commit: a subject two commits
     * share is no copy.
     */
    duplicates(): ReadonlyMap<string, string> {
      const first = new Map<string, string>();
      const out = new Map<string, string>();
      for (const line of fold().byId.values()) {
        if (line.state !== "included" || line.chunks < 1 || line.kind === "commit") continue;
        const earliest = first.get(line.contentDigest);
        if (earliest === undefined) first.set(line.contentDigest, line.id);
        else out.set(line.id, earliest);
      }
      return out;
    },

    /** One source's newest line. */
    source(src: string): SourceLine | undefined {
      return isId("src", src) ? fold().byId.get(src) : undefined;
    },

    /** Every line the log holds for `src`, oldest first: when it was first seen, and changed. */
    history(src: string): readonly SourceLine[] {
      return isId("src", src) ? [...linesOf()].filter((l) => l.id === src) : [];
    },

    /** Every line the log holds, oldest first. */
    lines(): readonly SourceLine[] {
      return [...linesOf()];
    },

    /** One source's stored text; `undefined` when it has none (left out, excluded, erased). */
    body(src: string): SourceBody | undefined {
      if (!isId("src", src)) return undefined;
      const raw = readJson(rel(harnessDir, "bodies", `${src}.json`), BODY_MAX_BYTES) as
        | SourceBody
        | undefined;
      if (
        raw === undefined ||
        raw.src !== src ||
        typeof raw.title !== "string" ||
        !Array.isArray(raw.chunks)
      ) {
        return undefined;
      }
      return raw;
    },

    /**
     * A person leaves a source out of what any model sees (its body is erased), or takes the
     * exclusion back (its body comes back with the next discovery).
     */
    async exclude(src: string, excluded: boolean, actor: ProjectActor): Promise<StoreWrite> {
      if (!isId("src", src))
        return { ok: false, code: "not_found", reason: "a source is named src_…" };
      const answer = await withLedgerLock(ledger, (lockedAppend): { readonly done: StoreWrite } => {
        const before = fold().byId.get(src);
        if (before === undefined) {
          return { done: { ok: false, code: "not_found", reason: "No source has that id." } };
        }
        if ((before.state === "excluded") === excluded) return { done: { ok: true } };
        const at = stamp();
        const { reason: _reason, was: _was, cmd: _cmd, ...rest } = before;
        const line: SourceLine = excluded
          ? {
              ...rest,
              at,
              state: "excluded",
              reason: "excluded",
              was: before.state,
              chunks: 0,
              suspicious: 0,
              by: actor.by,
              ...(actor.cmd !== undefined ? { cmd: actor.cmd } : {}),
            }
          : {
              ...rest,
              at,
              state: before.was ?? "included",
              chunks: 0,
              suspicious: 0,
              by: actor.by,
              ...(actor.cmd !== undefined ? { cmd: actor.cmd } : {}),
            };
        const written = lockedAppend(line);
        if (!written.ok)
          return { done: { ok: false, code: "unavailable", reason: written.reason } };
        if (excluded) removeContained(harnessDir, rel(harnessDir, "bodies", `${src}.json`));
        return { done: { ok: true } };
      });
      return "done" in answer
        ? answer.done
        : { ok: false, code: "unavailable", reason: answer.reason };
    },

    /** Whether a person excluded the source of this kind and reference. */
    async isExcluded(entry: Pick<SourceEntry, "kind" | "binding" | "ref">): Promise<boolean> {
      return (await this.exclusions())(entry);
    },

    /**
     * A check of whether a person excluded a source, over the log as it is now, read once:
     * a collection asks it for every file it would read.
     */
    async exclusions(): Promise<
      (entry: Pick<SourceEntry, "kind" | "binding" | "ref">) => Promise<boolean>
    > {
      const excluded = new Set<string>();
      for (const line of fold().byId.values()) {
        if (line.state === "excluded") excluded.add(line.refDigest);
      }
      return async (entry) => excluded.size > 0 && excluded.has((await digests(entry)).refDigest);
    },

    manifest(): ManifestFile | undefined {
      const raw = readJson(rel(harnessDir, "manifest.json")) as ManifestFile | undefined;
      return raw?.v === 1 && Array.isArray(raw.included) && Array.isArray(raw.omitted)
        ? raw
        : undefined;
    },

    /**
     * What the last discovery did not read of each binding as a whole: the rest of a tree past
     * a cap, a folder that was not there or did not open. These are lines of the manifest and no source, so
     * the list of sources does not hold them. The usage file's are on its own read.
     */
    unread(): readonly ProjectUnreadView[] {
      const out: ProjectUnreadView[] = [];
      for (const line of this.manifest()?.omitted ?? []) {
        const part = PROJECT_UNREAD_PARTS.find((p) => line.ref === `(${p})`);
        const reason = PROJECT_OMISSION_REASONS.find((r) => line.reason === r);
        if (part === undefined || reason === undefined) continue;
        out.push({
          ...(typeof line.binding === "string" ? { binding: line.binding } : {}),
          part,
          reason,
          ...(Number.isSafeInteger(line.count) ? { count: line.count as number } : {}),
        });
      }
      return out;
    },

    /** The map of each bound repository, by binding name. */
    writeMap(maps: Readonly<Record<string, ProjectMapData>>): StoreWrite {
      return writeJson(rel(harnessDir, "map.json"), { v: 1, at: stamp(), maps });
    },

    map():
      | { readonly at: string; readonly maps: Readonly<Record<string, ProjectMapData>> }
      | undefined {
      const raw = readJson(rel(harnessDir, "map.json")) as
        | { v?: number; at?: string; maps?: Record<string, ProjectMapData> }
        | undefined;
      return raw?.v === 1 &&
        typeof raw.at === "string" &&
        typeof raw.maps === "object" &&
        raw.maps !== null
        ? { at: raw.at, maps: raw.maps }
        : undefined;
    },

    picks(): Picks {
      const raw = readJson(rel(harnessDir, "picks.json")) as Picks | undefined;
      return raw?.v === 1 && typeof raw.issues === "object" && raw.issues !== null
        ? raw
        : { v: 1, issues: {} };
    },

    /** Add the issues a person picked, per binding. */
    addPicks(binding: string, numbers: readonly number[]): StoreWrite {
      const current = this.picks();
      const merged = [...new Set([...(current.issues[binding] ?? []), ...numbers])]
        .filter((n) => Number.isSafeInteger(n) && n > 0)
        .sort((a, b) => a - b);
      return writeJson(rel(harnessDir, "picks.json"), {
        v: 1,
        issues: { ...current.issues, [binding]: merged },
      });
    },

    /** Store a week's report: its sections first, then the same report as text. */
    writeReport(model: ReportModel, text: string): StoreWrite {
      const { week } = model;
      if (!ISO_WEEK_RE.test(week))
        return { ok: false, code: "not_found", reason: "a week is 2026-W48" };
      const modelled = writeJson(rel(harnessDir, "reports", `${week}.json`), model);
      if (!modelled.ok) return modelled;
      const written = writeFileSafe(harnessDir, rel(harnessDir, "reports", `${week}.md`), text, {
        overwrite: true,
        mode: 0o600,
      });
      return written.ok ? { ok: true } : { ok: false, code: "unavailable", reason: written.reason };
    },

    report(week: string): string | undefined {
      if (!ISO_WEEK_RE.test(week)) return undefined;
      const read = openForReadSync(harnessDir, rel(harnessDir, "reports", `${week}.md`), {
        maxBytes: FILE_MAX_BYTES,
        followLeafSymlink: false,
      });
      return read.ok && !read.truncated ? read.text : undefined;
    },

    /**
     * A week's stored sections, or `undefined` when the report holds none a reader can use:
     * it was stored as text only, or its file is too large or not a report's. A link that is
     * not one Home resolves is left out, and its claim stays.
     */
    reportModel(week: string): ReportModel | undefined {
      if (!ISO_WEEK_RE.test(week)) return undefined;
      const raw = readJson(rel(harnessDir, "reports", `${week}.json`), REPORT_MODEL_MAX_BYTES);
      return reportModelOf(raw, week);
    },

    /** Keep what the harness wrote about a week, in place of any before it. */
    writeSummary(week: string, summary: Omit<ReportSummary, "v">): StoreWrite {
      if (!ISO_WEEK_RE.test(week))
        return { ok: false, code: "not_found", reason: "a week is 2026-W48" };
      return writeJson(rel(harnessDir, "reports", `${week}.summary.json`), { v: 1, ...summary });
    },

    /** What the harness wrote about a week, if it wrote anything. */
    summary(week: string): ReportSummary | undefined {
      if (!ISO_WEEK_RE.test(week)) return undefined;
      const raw = readJson(rel(harnessDir, "reports", `${week}.summary.json`), SUMMARY_MAX_BYTES) as
        | ReportSummary
        | undefined;
      return raw?.v === 1 && typeof raw.at === "string" && typeof raw.text === "string"
        ? raw
        : undefined;
    },
  };

  function linesOf(): SourceLine[] {
    return readAllLines(ledger).filter(isLine);
  }
}

export type ProjectStore = ReturnType<typeof projectStore>;

function refsOf(raw: unknown): ProjectReportRef[] {
  if (!Array.isArray(raw)) return [];
  const out: ProjectReportRef[] = [];
  for (const given of raw) {
    const ref = given as ProjectReportRef | null;
    if (typeof ref !== "object" || ref === null || !isProjectReportTarget(ref)) continue;
    const { scope, kind, id, label } = ref;
    if (typeof label !== "string" || label === "" || label.length > 80) continue;
    out.push({ scope, kind, id, label });
  }
  return out;
}

/** A stored report's sections, checked field by field, or `undefined` when it is not one. */
function reportModelOf(raw: unknown, week: string): ReportModel | undefined {
  const file = raw as { v?: unknown; week?: unknown; sections?: unknown } | undefined;
  if (file?.v !== 1 || file.week !== week || !Array.isArray(file.sections)) return undefined;
  const sections: ProjectReportSection[] = [];
  for (const given of file.sections as unknown[]) {
    const s = given as Record<string, unknown> | null;
    if (typeof s !== "object" || s === null || !Array.isArray(s["lines"])) return undefined;
    const { id, heading } = s;
    if (!(PROJECT_REPORT_SECTIONS as readonly unknown[]).includes(id)) continue;
    if (typeof heading !== "string") return undefined;
    // Who wrote a section follows from which one it is, never from what the file says.
    const by = id === "summary" ? ("harness" as const) : ("records" as const);
    const lines: ProjectReportSection["lines"][number][] = [];
    for (const line of s["lines"] as unknown[]) {
      const l = line as Record<string, unknown> | null;
      if (typeof l !== "object" || l === null || typeof l["text"] !== "string") return undefined;
      const attempt = l["attempt"];
      lines.push({
        text: l["text"],
        refs: refsOf(l["refs"]),
        ...(typeof attempt === "string" ? { attempt } : {}),
      });
    }
    sections.push({ id: id as ProjectReportSectionId, heading, by, lines });
  }
  return { v: 1, week, sections };
}

/** Every line of a ledger, oldest first. Reads only. */
function readAllLines(
  ledger: ReturnType<typeof projectSourcesLedger>,
): Readonly<Record<string, unknown>>[] {
  const out: Readonly<Record<string, unknown>>[] = [];
  let before: Parameters<typeof readPage>[1]["before"];
  for (;;) {
    const page = readPage(ledger, { limit: 1000, ...(before !== undefined ? { before } : {}) });
    for (const item of page.items) out.push(item.record);
    if (page.next === undefined) break;
    before = page.next;
  }
  return out.reverse();
}
