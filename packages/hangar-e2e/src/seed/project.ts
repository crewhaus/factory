/**
 * What a harness read about its project, for the Work pages: a repository last checked three
 * days ago, a folder read in place, sources of each state with their two times, two with the
 * same text, and a weekly report that links them and holds the harness's own words.
 *
 * The project store names a source at random and digests it under the harness's own key, so a
 * seed writes the store's records with its own ids instead, and reads them back through the
 * store. Nothing here is reached over the network: a seeded address is a reserved one.
 */
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type UlidPrefix, mintId } from "@crewhaus/control-contract";
import {
  append,
  projectDirOf,
  projectSourcesLedger,
  writeConnectionBindings,
} from "@crewhaus/control-records";
import {
  type ReportModel,
  isoWeekOf,
  projectStore,
  reportText,
} from "@crewhaus/tool-project/repo-discovery";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

export type SeededProject = {
  /** A source with text, for the source page and the report's claim. */
  readonly source: string;
  /** The week of the stored report. */
  readonly week: string;
};

export type SeedProjectOptions = {
  readonly seed: string;
  readonly target: string;
  readonly now: number;
  /** Words from outside, with the fleet's markup when it has any. */
  readonly untrusted: (plain: string) => string;
};

/** Write one harness's project records, and read them back. */
export async function seedProject(
  harnessDir: string,
  opts: SeedProjectOptions,
): Promise<SeededProject> {
  const iso = (before: number): string => new Date(opts.now - before).toISOString();
  const bytesOf = (label: string) =>
    createHash("sha256").update(`${opts.seed}\0${opts.target}\0${label}`);
  const idOf = (prefix: UlidPrefix, label: string): string =>
    mintId(prefix, {
      now: opts.now,
      random: (bytes) => bytes.set(bytesOf(label).digest().subarray(0, bytes.length)),
    });
  const digest = (label: string): string => `hmac-sha256:${bytesOf(label).digest("hex")}`;

  const bindings = {
    site: {
      provider: "github",
      repo: "example/weekly-partner-import",
      syncedAt: iso(HOUR_MS),
      okAt: iso(3 * DAY_MS + HOUR_MS),
      sync: "failed",
      why: "Checking site: fatal: Could not resolve host: github.com",
    },
    notes: { provider: "local", path: "/nonexistent/seeded/notes" },
  } as const;
  let rev = 0;
  for (const [name, binding] of Object.entries(bindings)) {
    const wrote = await writeConnectionBindings(
      harnessDir,
      {
        set: name,
        binding: {
          connection: idOf("con", `connection-${name}`),
          kind: "repository",
          scope: "read",
          boundAt: iso(30 * DAY_MS),
          boundBy: "sys:home",
          ...binding,
        },
      },
      { expectedRev: rev },
    );
    if (!wrote.ok) throw new Error(`the bindings of ${opts.target}: ${wrote.reason}`);
    rev = wrote.file.rev;
  }

  const long = `docs/${"reports/weekly-partner-import/".repeat(5)}currency.md`;
  const rows = [
    { name: "guide", ref: "docs/rounding.md", title: "How exports round currency" },
    // The same text in another place, under a path with no place to break.
    { name: "copy", ref: long, title: "How exports round currency", same: "guide" },
    { name: "issue", kind: "issue", ref: "#12", title: "Totals differ by a cent", undated: true },
    { name: "notice", ref: "AGENTS.md", title: "Notes for agents", suspicious: true },
    { name: "left", ref: "deploy.env", state: "omitted", reason: "secret-shaped" },
  ] as const;
  const bodies = join(harnessDir, projectDirOf(harnessDir), "bodies");
  mkdirSync(bodies, { recursive: true, mode: 0o700 });
  for (const row of rows) {
    const src = idOf("src", `source-${row.name}`);
    const suspicious = "suspicious" in row;
    const kept = !("state" in row);
    const written = append(projectSourcesLedger(harnessDir), {
      v: 1,
      at: iso(HOUR_MS),
      id: src,
      kind: "kind" in row ? row.kind : "file",
      binding: "site",
      refDigest: digest(`ref-${row.name}`),
      contentDigest: digest(`content-${"same" in row ? row.same : row.name}`),
      ...("undated" in row ? {} : { happenedAt: iso(2 * DAY_MS) }),
      seenAt: iso(HOUR_MS),
      state: kept ? "included" : row.state,
      ...(kept ? {} : { reason: row.reason }),
      chunks: kept ? 1 : 0,
      suspicious: suspicious ? 1 : 0,
      by: "sys:home",
    });
    if (!written.ok) throw new Error(`the sources log of ${opts.target}: ${written.reason}`);
    if (!kept) continue;
    const text = opts.untrusted("Every export rounds currency half to even.");
    const body = {
      src,
      title: opts.untrusted(row.title),
      ref: row.ref,
      chunks: [{ span: [0, text.length], text, verdict: suspicious ? "suspicious" : "clean" }],
    };
    writeFileSync(join(bodies, `${src}.json`), `${JSON.stringify(body)}\n`, { mode: 0o600 });
  }

  const store = projectStore(harnessDir, { now: () => opts.now });
  const source = idOf("src", "source-guide");
  const copies = store.duplicates();
  if (store.sources().total !== rows.length || copies.get(idOf("src", "source-copy")) !== source) {
    throw new Error(`the project store did not read back the seeded sources of ${opts.target}`);
  }
  const week = isoWeekOf(opts.now);
  const report: ReportModel = {
    v: 1,
    week,
    sections: [
      {
        id: "changed",
        heading: "What changed",
        by: "records",
        lines: [
          {
            text: opts.untrusted("The guide to rounding changed."),
            refs: [{ scope: "harness", kind: "source", id: source, label: "Source" }],
          },
        ],
      },
      {
        id: "summary",
        heading: "Written by the harness",
        by: "harness",
        lines: [{ text: opts.untrusted("A calm week. Every export agrees now."), refs: [] }],
      },
    ],
  };
  const wrote = store.writeReport(report, reportText(report));
  if (!wrote.ok) throw new Error(`the report of ${opts.target}: ${wrote.reason}`);
  if (store.reportModel(week)?.sections.length !== report.sections.length) {
    throw new Error(`the project store did not read back the seeded report of ${opts.target}`);
  }
  return { source, week };
}
