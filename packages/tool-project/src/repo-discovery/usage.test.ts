/**
 * The usage feed: four fields are kept and everything else is gone before anything is
 * stored, the file is read only while it is the one a person connected, and every word about
 * it is about events, never about people.
 */
import { afterAll, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TrustOrigin } from "@crewhaus/boundary-classifier";
import { classifyBoundary } from "@crewhaus/boundary-classifier";
import { mintId } from "@crewhaus/control-contract";
import {
  connectProjectUsage,
  disconnectProjectUsage,
  projectUsageFileAt,
  readProjectUsage,
} from "@crewhaus/control-records";
import { discoverProject } from "./discover";
import { projectStore } from "./store";
import { parseUsage, usageNote } from "./usage";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
function tempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  dirs.push(dir);
  return dir;
}

const NOW = Date.parse("2026-11-26T12:00:00.000Z");
const ACTOR = { by: mintId("prn") };
const deps = { env: {}, actor: ACTOR, now: () => NOW };

async function connected(name: string, text: string) {
  const harness = tempDir("tool-project-usage-");
  const outside = tempDir("tool-project-feed-");
  const path = join(outside, name);
  writeFileSync(path, text);
  const at = projectUsageFileAt(harness, path);
  if (!at.ok) throw new Error(at.reason);
  const wrote = await connectProjectUsage(harness, {
    path: at.path,
    format: at.format,
    boundAt: new Date(NOW).toISOString(),
    boundBy: ACTOR.by,
  });
  if (!wrote.ok) throw new Error(wrote.reason);
  return { harness, outside, path };
}

const usageRows = (harness: string) =>
  projectStore(harness)
    .sources({ kind: "usage", cap: 200 })
    .rows.map((r) => ({
      id: r.id,
      at: r.at,
      state: r.state,
      happenedAt: r.happenedAt,
      body: projectStore(harness).body(r.id),
    }))
    .sort((a, b) => ((a.body?.ref ?? "") < (b.body?.ref ?? "") ? -1 : 1));

const lastRead = (harness: string) => {
  const read = readProjectUsage(harness);
  return read.state === "present" ? read.file.read : undefined;
};

/** Every file the harness holds but the usage record's own path, as one text. */
function storedText(harness: string): string {
  const root = join(harness, ".crewhaus");
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => `${e.name}\n${readFileSync(join(e.parentPath, e.name), "utf8")}`)
    .join("\n");
}

const jsonl = (rows: readonly unknown[]): string =>
  `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`;

describe("what is kept", () => {
  const ROWS = [
    { event: "report exported", count: 3, date: "2026-11-24", version: "1.2.0" },
    { event: "report exported", date: "2026-11-25T23:30:00-02:00", version: "1.3.0" },
    { event: "report exported", count: 2, date: "2026-11-24" },
    { event: "import failed", count: 4, date: "2026-11-20" },
  ];
  const CSV = [
    "\uFEFFEvent,COUNT,date,Version",
    '"report exported",3,2026-11-24,1.2.0',
    "report exported,,2026-11-25T23:30:00-02:00,1.3.0",
    "report exported,2,2026-11-24,",
    "import failed,4,2026-11-20,",
    "",
  ].join("\r\n");

  test("JSONL and CSV of the same events give the same records: one source per event name", async () => {
    const seen: { readonly text: string; readonly origin: TrustOrigin }[] = [];
    const read = async (name: string, text: string) => {
      const { harness } = await connected(name, text);
      const answer = await discoverProject(harness, {
        ...deps,
        classify: async (t, opts) => {
          seen.push({ text: t, origin: opts.origin });
          return classifyBoundary(t, opts);
        },
      });
      expect(answer).toMatchObject({ ok: true, included: 2, bindings: [] });
      return { harness, rows: usageRows(harness) };
    };
    const one = await read("usage.jsonl", jsonl(ROWS));
    const two = await read("usage.csv", CSV);
    const plain = (rows: typeof one.rows) =>
      rows.map(({ body, happenedAt }) => [
        body?.ref,
        body?.title,
        happenedAt,
        body?.chunks.map((c) => c.text).join(""),
      ]);
    expect(plain(one.rows)).toEqual([
      [
        "import failed",
        "import failed: 4 events",
        "2026-11-20T00:00:00.000Z",
        "import failed\n2026-11-20: 4",
      ],
      [
        "report exported",
        "report exported: 6 events",
        "2026-11-26T00:00:00.000Z",
        "report exported\n2026-11-26: 1 (1.3.0: 1)\n2026-11-24: 5 (1.2.0: 3)",
      ],
    ]);
    expect(plain(two.rows)).toEqual(plain(one.rows));
    expect(lastRead(one.harness)).toEqual({
      at: new Date(NOW).toISOString(),
      okAt: new Date(NOW).toISOString(),
      state: "ok",
      events: 10,
      newest: "2026-11-26",
      omitted: [],
    });
    expect(seen.some((c) => c.text.includes("report exported"))).toBe(true);
    for (const call of seen) expect(call.origin).toBe("source");
  });

  test("the file is a full export: reading it again doubles nothing, and a new one takes its place", async () => {
    const { harness, path } = await connected("usage.jsonl", jsonl(ROWS));
    await discoverProject(harness, deps);
    const first = usageRows(harness);
    await discoverProject(harness, deps);
    expect(usageRows(harness).map((r) => r.id)).toEqual(first.map((r) => r.id));
    expect(lastRead(harness)?.events).toBe(10);
    writeFileSync(path, jsonl([{ event: "report exported", count: 7, date: "2026-11-25" }]));
    await discoverProject(harness, deps);
    expect(lastRead(harness)).toMatchObject({ events: 7, newest: "2026-11-25" });
    expect(usageRows(harness).find((r) => r.body?.ref === "report exported")?.body?.title).toBe(
      "report exported: 7 events",
    );
  });

  test("an event name a person excluded is not read into a source, nor counted", async () => {
    const { harness } = await connected("usage.jsonl", jsonl(ROWS));
    await discoverProject(harness, deps);
    const id = usageRows(harness)[0]?.id as string;
    expect((await projectStore(harness).exclude(id, true, ACTOR)).ok).toBe(true);
    await discoverProject(harness, deps);
    expect(projectStore(harness).source(id)).toMatchObject({ state: "excluded" });
    expect(projectStore(harness).body(id)).toBeUndefined();
    expect(lastRead(harness)).toMatchObject({ events: 6 });
  });
});

describe("what is dropped", () => {
  const MARKERS = ["u-marker-7781", "ana.marker@example.com", "nested-marker-55", "odd-marker"];

  for (const [name, text] of [
    [
      "usage.jsonl",
      jsonl([
        {
          event: "report exported",
          count: 2,
          date: "2026-11-24",
          user_id: MARKERS[0],
          email: MARKERS[1],
          context: { session: MARKERS[2] },
          "odd-marker field 9": "x",
        },
        { event: "report exported", date: "2026-11-24", user_id: MARKERS[0] },
      ]),
    ],
    [
      "usage.csv",
      `event,count,date,user_id,email,context,odd-marker field 9\nreport exported,2,2026-11-24,${MARKERS[0]},${MARKERS[1]},${MARKERS[2]},x\nreport exported,1,2026-11-24,${MARKERS[0]},,,\n`,
    ],
  ] as const) {
    test(`${name}: every other field, by name and count, with no value stored or answered`, async () => {
      const { harness } = await connected(name, text);
      const answer = await discoverProject(harness, deps);
      expect(answer).toMatchObject({ ok: true, included: 1 });
      const read = lastRead(harness);
      expect(read?.events).toBe(3);
      expect(read?.omitted).toEqual([
        { reason: "private-field", count: 1 },
        { reason: "private-field", name: "context", count: 1 },
        { reason: "private-field", name: "email", count: 1 },
        { reason: "private-field", name: "user_id", count: 2 },
      ]);
      const everything = `${storedText(harness)}\n${JSON.stringify([answer, read, usageRows(harness), projectStore(harness).manifest()])}`;
      for (const marker of MARKERS) expect(everything).not.toContain(marker);
      expect(projectStore(harness).manifest()?.omitted).toContainEqual(
        expect.objectContaining({
          kind: "usage",
          ref: "(a field with an unusual name)",
          reason: "private-field",
        }),
      );
    });
  }

  test("a name or a version that reads like an identifier drops its row", () => {
    const uuid = "0f8fad5b-d9cb-469f-a165-70867728950e";
    const rows = [
      { event: "mail ana@example.com", date: "2026-11-24" },
      { event: `open ${uuid}`, date: "2026-11-24" },
      { event: "account 123456", date: "2026-11-24" },
      { event: "deadbeefdeadbeef", date: "2026-11-24" },
      { event: "kept", date: "2026-11-24", version: "20261124" },
      { event: "kept", date: "2026-11-24", version: "12345" },
    ];
    const got = parseUsage(jsonl(rows), "jsonl", { now: NOW });
    expect([...got.events.keys()]).toEqual(["kept"]);
    expect(got.events.get("kept")?.count).toBe(1);
    expect(got.omitted).toEqual([
      { reason: "private-field", name: "event", count: 4 },
      { reason: "private-field", name: "version", count: 1 },
    ]);
  });

  test("a row that does not parse or misses what it needs is counted, and is no event", () => {
    const text = [
      "not json",
      "[]",
      '{"event":"ok","date":"2026-11-24"}',
      '{"event":"ok"}',
      '{"date":"2026-11-24"}',
      '{"event":"ok","date":"2026-02-30"}',
      '{"event":"ok","date":"2026-12-24"}',
      '{"event":"ok","date":"2026-11-24","count":0}',
      '{"event":"ok","date":"2026-11-24","count":1.5}',
      '{"event":"ok","date":"2026-11-24","count":1000000001}',
      '{"event":{"name":"ok"},"date":"2026-11-24"}',
      '{"event":"ok","Event":"ok","date":"2026-11-24"}',
    ].join("\n");
    const got = parseUsage(text, "jsonl", { now: NOW });
    expect(got.events.get("ok")?.count).toBe(1);
    expect(got.omitted).toEqual([{ reason: "unreadable", count: 11 }]);
  });

  test("a `__proto__` field is a field like any other, and changes no object", () => {
    const got = parseUsage(
      '{"event":"ok","date":"2026-11-24","__proto__":{"event":"polluted"},"constructor":1}\n',
      "jsonl",
      { now: NOW },
    );
    expect([...got.events.keys()]).toEqual(["ok"]);
    expect(got.omitted).toEqual([
      { reason: "private-field", name: "__proto__", count: 1 },
      { reason: "private-field", name: "constructor", count: 1 },
    ]);
    expect(({} as Record<string, unknown>)["event"]).toBeUndefined();
  });

  test("the caps: rows, names, versions and field names each stop, and say so", () => {
    const day = "2026-11-24";
    const capped = (rows: readonly unknown[], caps: Parameters<typeof parseUsage>[2]["caps"]) =>
      parseUsage(jsonl(rows), "jsonl", { now: NOW, caps });
    const many = Array.from({ length: 5 }, (_, i) => ({ event: `e${i}`, date: day }));
    const rows = capped(many, { rows: 3 });
    expect([...rows.events.keys()]).toEqual(["e0", "e1", "e2"]);
    expect(rows.omitted).toEqual([{ reason: "cap-reached", count: 2 }]);
    const names = capped(many, { events: 2 });
    expect([...names.events.keys()]).toEqual(["e0", "e1"]);
    expect(names.omitted).toEqual([{ reason: "cap-reached", count: 3 }]);
    const versions = capped(
      many.map((_, i) => ({ event: "e", date: day, version: `1.${i}` })),
      { versionsPerEvent: 2 },
    );
    expect(versions.events.get("e")?.count).toBe(2);
    expect(versions.omitted).toEqual([{ reason: "cap-reached", count: 3 }]);
    const fields = capped([{ event: "e", date: day, aa: 1, bb: 1, cc: 1, dd: 1 }], {
      fieldNames: 2,
    });
    expect(fields.omitted).toEqual([
      { reason: "private-field", count: 2 },
      { reason: "private-field", name: "aa", count: 1 },
      { reason: "private-field", name: "bb", count: 1 },
    ]);
  });

  test("a text cut at the byte cap is read to its last whole line", () => {
    const got = parseUsage(
      '{"event":"ok","date":"2026-11-24"}\n{"event":"ok","date":"2026-11-24","count":12',
      "jsonl",
      { now: NOW, cut: true },
    );
    expect(got.events.get("ok")?.count).toBe(1);
    expect(got.omitted).toEqual([{ reason: "cap-reached", count: 1 }]);
  });
});

describe("the file is the one a person connected", () => {
  test("a link, a pipe or nothing in its place is not read, and what was known stays", async () => {
    const row = jsonl([{ event: "ok", count: 2, date: "2026-11-24" }]);
    const { harness, outside, path } = await connected("usage.jsonl", row);
    await discoverProject(harness, deps);
    const okAt = lastRead(harness)?.okAt;
    const before = usageRows(harness);
    expect(before).toHaveLength(1);
    const elsewhere = join(outside, "elsewhere.jsonl");
    writeFileSync(elsewhere, jsonl([{ event: "planted elsewhere", date: "2026-11-25" }]));
    const refused = async (why: string, reason: string) => {
      expect(await discoverProject(harness, deps)).toMatchObject({ ok: true, included: 0 });
      expect(lastRead(harness)).toMatchObject({ state: "failed", why, events: 0, okAt });
      expect(projectStore(harness).manifest()?.omitted).toEqual([
        expect.objectContaining({ kind: "usage", ref: "(the usage file)", reason }),
      ]);
      expect(usageRows(harness)).toEqual(before);
      expect(storedText(harness)).not.toContain("planted elsewhere");
      expect(usageNote(harness)).toEqual({
        present: false,
        note: `Usage unknown: the usage file has not been read. ${why}`,
      });
    };
    renameSync(path, `${path}.kept`);
    await refused("The file is not the one that was connected", "outside-root");
    symlinkSync(elsewhere, path);
    await refused("The file is not the one that was connected", "outside-root");
    rmSync(path);
    if (process.platform !== "win32") {
      // Read as a file, a pipe nobody writes to would never answer.
      expect(Bun.spawnSync(["mkfifo", path]).exitCode).toBe(0);
      await refused("The file is not the one that was connected", "outside-root");
      rmSync(path);
    }
    renameSync(`${path}.kept`, path);
    await discoverProject(harness, deps);
    expect(lastRead(harness)).toMatchObject({ state: "ok", events: 2 });
    expect(lastRead(harness)?.why).toBeUndefined();
  });

  test("a CSV with no event or date column is said to be one, and nothing of it is kept", async () => {
    const { harness } = await connected("usage.csv", "name,when\nplanted-name-31,2026-11-24\n");
    await discoverProject(harness, deps);
    expect(lastRead(harness)).toMatchObject({
      state: "failed",
      why: "The file has no event and date columns",
    });
    expect(storedText(harness)).not.toContain("planted-name-31");
  });

  test("a discovery past its deadline does not read it", async () => {
    const { harness } = await connected(
      "usage.jsonl",
      jsonl([{ event: "ok", date: "2026-11-24" }]),
    );
    await discoverProject(harness, { ...deps, deadlineSignal: AbortSignal.abort() });
    expect(lastRead(harness)).toMatchObject({ state: "failed", why: "The check took too long" });
    expect(usageRows(harness)).toEqual([]);
  });
});

describe("what is said about usage", () => {
  test("each state in its own words, and never as people or demand", async () => {
    const harness = tempDir("tool-project-usage-");
    const notes = [usageNote(harness)];
    expect(notes[0]).toEqual({
      present: false,
      note: "Usage unknown: no usage data is connected",
    });
    const at = await connected(
      "usage.jsonl",
      jsonl([{ event: "ok", count: 12, date: "2026-11-24" }]),
    );
    notes.push(usageNote(at.harness));
    expect(notes[1]).toEqual({
      present: false,
      note: "Usage unknown: the usage file has not been read",
    });
    await discoverProject(at.harness, deps);
    notes.push(usageNote(at.harness));
    expect(notes[2]).toEqual({ present: true, note: "Observed: 12 events, newest 2026-11-24" });
    writeFileSync(at.path, "");
    await discoverProject(at.harness, deps);
    notes.push(usageNote(at.harness));
    expect(notes[3]).toEqual({ present: true, note: "Observed: no events in the file" });
    await disconnectProjectUsage(at.harness);
    expect(usageNote(at.harness)).toEqual(notes[0] as (typeof notes)[number]);
    expect(existsSync(at.path)).toBe(true);
    for (const { note } of notes) expect(note).not.toMatch(/user|customer|people|person|demand/i);
  });
});
