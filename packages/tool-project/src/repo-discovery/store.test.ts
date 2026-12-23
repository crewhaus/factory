/** The project store: one id per source, content-free lines, and a person's exclusion holding. */
import { afterAll, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mintId } from "@crewhaus/control-contract";
import { projectDirOf } from "@crewhaus/control-records";
import type { Collected } from "./collect";
import { REPORT_MODEL_MAX_BYTES, projectStore } from "./store";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function harness(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "tool-project-store-")));
  dirs.push(dir);
  return dir;
}

const ACTOR = { by: mintId("prn") };
const TEXT = "The planted-readme-text-4417 lives here.";

function collected(text = TEXT): Collected {
  return {
    included: [{ kind: "file", binding: "app", ref: "README.md" }],
    omitted: [{ kind: "file", binding: "app", ref: ".env", reason: "secret-shaped", words: "x" }],
    excerpts: [
      {
        kind: "file",
        binding: "app",
        ref: "README.md",
        title: "README.md",
        state: "included",
        chunks: [{ span: [0, text.length], text, verdict: "clean" }],
        suspicious: 0,
        digestText: text,
      },
    ],
  };
}

describe("what a discovery did not read", () => {
  test("is the newest one's parts, by binding, and never a name from the project", async () => {
    const store = projectStore(harness());
    expect(store.unread()).toEqual([]);
    const of = (ref: string, reason: string, count?: number) =>
      ({
        kind: "file",
        binding: "app",
        ref,
        reason,
        ...(count !== undefined ? { count } : {}),
      }) as never;
    await store.record(
      {
        included: [],
        omitted: [
          of("(the rest of the tree)", "cap-reached"),
          of("(the rest of the files)", "timed-out", 3),
          of("(planted name).md", "link"),
          of("(user_id)", "private-field", 2),
          of(".env", "secret-shaped"),
        ],
        excerpts: [],
      },
      ACTOR,
    );
    expect(store.unread()).toEqual([
      { binding: "app", part: "the rest of the tree", reason: "cap-reached" },
      { binding: "app", part: "the rest of the files", reason: "timed-out", count: 3 },
    ]);
    await store.record(collected(), ACTOR);
    expect(store.unread()).toEqual([]);
  });
});

describe("the project store", () => {
  test("a cap leaves out what was left out before anything that was kept", async () => {
    const store = projectStore(harness());
    const one = collected();
    const links = Array.from({ length: 250 }, (_, i) => ({
      kind: "file" as const,
      binding: "app",
      ref: `node_modules/.bin/${i}`,
      reason: "link" as const,
    }));
    await store.record({ ...one, omitted: links }, ACTOR);
    const read = store.sources({ cap: 200 });
    expect(read).toMatchObject({ total: 251, truncated: true });
    expect(read.rows).toHaveLength(200);
    expect(read.rows.map((r) => r.state).indexOf("included")).toBe(0);
    expect(read.rows.filter((r) => r.state === "included")).toHaveLength(1);
    // Each part is newest first.
    const left = read.rows.slice(1).map((r) => r.id);
    expect(left).toEqual([...left].sort().reverse());
  });

  test("a source keeps its id across collections, and its lines hold no text", async () => {
    const dir = harness();
    const store = projectStore(dir);
    expect((await store.record(collected(), ACTOR)).ok).toBe(true);
    const first = store
      .sources()
      .rows.map((r) => r.id)
      .sort();
    expect((await store.record(collected("Changed text."), ACTOR)).ok).toBe(true);
    const second = store
      .sources()
      .rows.map((r) => r.id)
      .sort();
    expect(second).toEqual(first);
    const readme = store.sources({ state: "included" }).rows[0];
    expect(store.history(readme?.id as string)).toHaveLength(2);
    const log = join(dir, projectDirOf(dir), "sources");
    for (const name of readdirSync(log).filter((n) => n.endsWith(".jsonl"))) {
      const text = readFileSync(join(log, name), "utf8");
      expect(text).not.toContain("planted-readme-text-4417");
      expect(text).not.toContain("README");
    }
    const body = join(dir, projectDirOf(dir), "bodies", `${readme?.id}.json`);
    if (process.platform !== "win32") expect(statSync(body).mode & 0o777).toBe(0o600);
  });

  test("an excluded source loses its body and stays excluded when it is collected again; undo restores the state", async () => {
    const dir = harness();
    const store = projectStore(dir);
    await store.record(collected(), ACTOR);
    const readme = store.sources({ state: "included" }).rows[0]?.id as string;
    expect((await store.exclude(readme, true, ACTOR)).ok).toBe(true);
    expect(store.body(readme)).toBeUndefined();
    expect(existsSync(join(dir, projectDirOf(dir), "bodies", `${readme}.json`))).toBe(false);
    expect(await store.isExcluded({ kind: "file", binding: "app", ref: "README.md" })).toBe(true);
    await store.record(collected(), ACTOR);
    expect(store.source(readme)).toMatchObject({
      state: "excluded",
      reason: "excluded",
      chunks: 0,
    });
    expect(store.body(readme)).toBeUndefined();
    expect((await store.exclude(readme, false, ACTOR)).ok).toBe(true);
    expect(store.source(readme)?.state).toBe("included");
    await store.record(collected(), ACTOR);
    expect(store.body(readme)?.chunks[0]?.text).toBe(TEXT);
    expect(await store.exclude(mintId("src"), true, ACTOR)).toMatchObject({
      ok: false,
      code: "not_found",
    });
  });
});

describe("sources that hold the same text", () => {
  const entry = (kind: "file" | "commit", ref: string, text: string | undefined) => ({
    included: text === undefined ? [] : [{ kind, binding: "app", ref }],
    omitted:
      text === undefined
        ? [{ kind, binding: "app", ref, reason: "too-large" as const, words: "x" }]
        : [],
    excerpts:
      text === undefined
        ? []
        : [
            {
              kind,
              binding: "app",
              ref,
              title: ref,
              state: "included" as const,
              chunks: [{ span: [0, text.length] as const, text, verdict: "clean" as const }],
              suspicious: 0,
              digestText: text,
            },
          ],
  });

  test("each names the earliest; a source with no text and a commit's subject name none", async () => {
    const dir = harness();
    const store = projectStore(dir);
    const record = async (given: Collected) => {
      const before = new Set(store.sources({ cap: 200 }).rows.map((r) => r.id));
      expect((await store.record(given, ACTOR)).ok).toBe(true);
      const id = store.sources({ cap: 200 }).rows.find((r) => !before.has(r.id))?.id;
      if (id === undefined) throw new Error("nothing new was recorded");
      return id;
    };
    const first = await record(entry("file", "README.md", TEXT));
    const other = await record(entry("file", "docs/other.md", "Something else."));
    const second = await record(entry("file", "docs/copy.md", TEXT));
    const third = await record(entry("file", "docs/copy-2.md", TEXT));
    await record(entry("file", "big-1.md", undefined));
    await record(entry("file", "big-2.md", undefined));
    await record(entry("commit", "a".repeat(40), "Fix the dates"));
    await record(entry("commit", "b".repeat(40), "Fix the dates"));
    expect([...store.duplicates()].sort()).toEqual(
      [
        [second, first],
        [third, first],
      ].sort(),
    );
    expect(store.duplicates().has(other)).toBe(false);
    // Recorded again, the first one stays the first: what it came before did not change.
    await store.record(entry("file", "README.md", TEXT), ACTOR);
    expect(store.duplicates().get(second)).toBe(first);
    // Once it says something else, the copies are copies of the next one.
    await store.record(entry("file", "README.md", "Rewritten."), ACTOR);
    expect([...store.duplicates()]).toEqual([[third, second]]);
  });
});

describe("a stored report", () => {
  const WEEK = "2026-W48";
  const src = mintId("src");
  const model = {
    v: 1 as const,
    week: WEEK,
    sections: [
      {
        id: "changed" as const,
        heading: "What changed",
        by: "records" as const,
        lines: [
          {
            text: "New file: README.md",
            refs: [
              { scope: "harness" as const, kind: "source" as const, id: src, label: "Source" },
            ],
          },
        ],
      },
    ],
  };
  const fileOf = (dir: string) => join(dir, projectDirOf(dir), "reports", `${WEEK}.json`);

  test("its sections come back as written, and one stored as text only has none", () => {
    const dir = harness();
    const store = projectStore(dir);
    expect(store.reportModel(WEEK)).toBeUndefined();
    expect(store.writeReport(model, "# text\n").ok).toBe(true);
    expect(store.reportModel(WEEK)).toEqual(model);
    expect(store.report(WEEK)).toBe("# text\n");
    rmSync(fileOf(dir));
    expect(store.report(WEEK)).toBe("# text\n");
    expect(store.reportModel(WEEK)).toBeUndefined();
  });

  test("a link Home does not resolve is dropped, and who wrote a section follows from which it is", () => {
    const dir = harness();
    const store = projectStore(dir);
    store.writeReport(model, "# text\n");
    const ref = (over: Record<string, unknown>) => ({
      scope: "harness",
      kind: "source",
      id: src,
      label: "Source",
      ...over,
    });
    const tampered = {
      ...model,
      sections: [
        {
          ...model.sections[0],
          lines: [
            {
              text: "New file: README.md",
              refs: [
                ref({ id: "../../x" }),
                ref({ kind: "javascript" }),
                ref({ kind: "__proto__" }),
                ref({ scope: "home" }),
                ref({ kind: "harness", id: "hrn_0123456789abcdef" }),
                ref({ label: "" }),
                ref({ label: "x".repeat(81) }),
                null,
                ref({ extra: "carried" }),
              ],
            },
          ],
        },
        { id: "unknown", heading: "Made up", by: "records", lines: [] },
        { id: "summary", heading: "Words", by: "records", lines: [{ text: "ours", refs: [] }] },
      ],
    };
    writeFileSync(fileOf(dir), JSON.stringify(tampered));
    expect(store.reportModel(WEEK)).toEqual({
      ...model,
      sections: [
        ...model.sections,
        { id: "summary", heading: "Words", by: "harness", lines: [{ text: "ours", refs: [] }] },
      ],
    });
    for (const bad of [
      "{",
      "[]",
      JSON.stringify({ ...model, v: 2 }),
      JSON.stringify({ ...model, week: "2026-W47" }),
      JSON.stringify({ ...model, sections: [{ id: "changed", heading: "x", lines: [{}] }] }),
      JSON.stringify({ ...model, pad: "x".repeat(REPORT_MODEL_MAX_BYTES) }),
    ]) {
      writeFileSync(fileOf(dir), bad);
      expect(store.reportModel(WEEK)).toBeUndefined();
      expect(store.report(WEEK)).toBe("# text\n");
    }
  });
});
