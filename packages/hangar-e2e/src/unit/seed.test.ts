import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readPage, runsLedger } from "@crewhaus/control-records";
import { foldBudget, readBudgetState } from "@crewhaus/control-records/budget";
import { openHangarRegistry } from "@crewhaus/harness-registry";
import { readHistory, readItem, readItems } from "@crewhaus/knowledge-index";
import { createMemoryStore } from "@crewhaus/memory-store";
import { createSessionStore } from "@crewhaus/session-store";
import { projectStore } from "@crewhaus/tool-project/repo-discovery";
import { createWikiStore } from "@crewhaus/wiki-store";
import { loadConsoleGrammar } from "../console-routes";
import {
  EXHAUSTED_BUDGET_DEF,
  MARKUP_PAYLOAD,
  RICH_APPROVAL_TOOLS,
  RICH_SPEC_VERSION,
  digestFleet,
  digestTree,
  seedFleet,
} from "../seed/fleet";
import { HIDDEN_MEMORY_CANARY } from "../seed/inspect";
import {
  childEnv,
  crewhausArgv,
  parsePrintedUrl,
  runCrewhaus,
  sandboxEnv,
  spawnHangar,
} from "../system";

const NOW = Date.UTC(2026, 10, 7, 12, 0, 0);
const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "hangar-e2e-seed-"));
  dirs.push(dir);
  return dir;
}

describe("seedFleet", () => {
  test("one harness per shape the console knows, each registered", async () => {
    const grammar = await loadConsoleGrammar();
    const fleet = await seedFleet(tempDir(), { seed: "s", now: NOW });
    expect(fleet.harnesses.map((harness) => harness.target)).toEqual([...grammar.shapeTargets]);
    const rows = openHangarRegistry({ root: fleet.registryRoot, env: fleet.env }).list();
    expect(rows.map((row) => row.id).sort()).toEqual(
      fleet.harnesses.map((harness) => harness.id).sort(),
    );
  }, 20_000); // writes fourteen harnesses through the real stores

  test("the project store reads back each harness's sources, copies and report", async () => {
    const fleet = await seedFleet(tempDir(), {
      seed: "s",
      now: NOW,
      shapes: ["cli"],
      markup: true,
    });
    const harness = fleet.harnesses[0] as (typeof fleet.harnesses)[number];
    const store = projectStore(harness.dir, { now: () => NOW });
    expect(store.sources().total).toBe(5);
    expect([...store.duplicates().values()]).toEqual([harness.source]);
    const report = store.reportModel(harness.week);
    expect(report?.sections.map((section) => section.by)).toEqual(["records", "harness"]);
    expect(report?.sections[0]?.lines[0]?.refs.map((ref) => ref.id)).toEqual([harness.source]);
    expect(store.report(harness.week)).toContain("## Written by the harness");
  });

  test("seeding twice at one path gives the same bytes", async () => {
    const dir = tempDir();
    const first = digestFleet(await seedFleet(dir, { seed: "s", now: NOW, shapes: ["cli"] }));
    rmSync(dir, { recursive: true, force: true });
    const second = digestFleet(await seedFleet(dir, { seed: "s", now: NOW, shapes: ["cli"] }));
    expect(first["cli"]).toMatch(/^[0-9a-f]{64}$/);
    expect(second).toEqual(first);
  });

  test("another seed or another time gives other bytes", async () => {
    const dir = tempDir();
    const base = digestFleet(await seedFleet(dir, { seed: "s", now: NOW, shapes: ["cli"] }));
    rmSync(dir, { recursive: true, force: true });
    const reseeded = digestFleet(await seedFleet(dir, { seed: "t", now: NOW, shapes: ["cli"] }));
    rmSync(dir, { recursive: true, force: true });
    const later = digestFleet(await seedFleet(dir, { seed: "s", now: NOW + 1, shapes: ["cli"] }));
    expect(reseeded["cli"]).not.toBe(base["cli"]);
    expect(later["cli"]).not.toBe(base["cli"]);
  });

  test("the stores read back what was seeded", async () => {
    const fleet = await seedFleet(tempDir(), { seed: "s", now: NOW, shapes: ["cli"] });
    const [harness] = fleet.harnesses;
    if (harness === undefined) throw new Error("no harness");
    const crewhaus = join(harness.dir, ".crewhaus");
    const session = await createSessionStore({ rootDir: join(crewhaus, "sessions") }).get(
      harness.sessionIds[0] ?? "",
    );
    expect(session?.createdAt).toBe(new Date(NOW).toISOString());
    expect(session?.target).toBe("cli");
    const article = await createWikiStore({
      specName: harness.specName,
      rootDir: join(crewhaus, "wiki"),
    }).get(harness.wikiSlug);
    expect(article?.title).toBe("Getting started");
    const memories = await createMemoryStore({
      specName: harness.specName,
      rootDir: join(crewhaus, "memories"),
    }).list();
    expect(memories).toHaveLength(1);
    expect(memories[0]?.status).toBe("live");
  });

  test("a run id and a session id are the shapes the console's routes accept", async () => {
    const fleet = await seedFleet(tempDir(), { seed: "s", now: NOW, shapes: ["cli"] });
    expect(fleet.harnesses[0]?.runId).toMatch(/^run_[0-9a-f]{16}$/);
    expect(fleet.harnesses[0]?.sessionIds[0]).toMatch(/^sess_[0-9a-f]{16}$/);
  });

  test("the server's environment is spelled out, and holds nothing of this process's", async () => {
    const sentinel = "HANGAR_E2E_SEED_SENTINEL";
    process.env[sentinel] = "1";
    try {
      const dir = tempDir();
      const fleet = await seedFleet(dir, { seed: "s", now: NOW, shapes: ["cli"] });
      expect(Object.keys(fleet.env).sort()).toEqual([
        "CREWHAUS_REGISTRY_ROOT",
        "CREWHAUS_WATCHME_ROOT",
        "HOME",
        "PATH",
      ]);
      expect(fleet.env["HOME"]).toBe(dir);
    } finally {
      Reflect.deleteProperty(process.env, sentinel);
    }
  });

  describe("with markup: true", () => {
    test("every outside field holds the payload, and the plain seed holds none", async () => {
      const fleet = await seedFleet(tempDir(), {
        seed: "s",
        now: NOW,
        shapes: ["cli"],
        markup: true,
      });
      const [harness] = fleet.harnesses;
      if (harness === undefined) throw new Error("no harness");
      const crewhaus = join(harness.dir, ".crewhaus");
      const planted: Array<[string, string]> = [
        ["session name", join("sessions", `${harness.sessionIds[0]}.json`)],
        ["session log", join("sessions", `${harness.sessionIds[0]}.jsonl`)],
        ["wiki", join("wiki", harness.specName, "articles", `${harness.wikiSlug}.md`)],
        ["memory", join("memories", `${harness.specName}.jsonl`)],
        ["feedback", join("feedback", "seed.jsonl")],
        ["run log", join("run", "logs", `${harness.runId}.log`)],
        ["focus", join("state", "focus.md")],
        ["goals", join("state", "goals.yaml")],
      ];
      for (const [what, relative] of planted) {
        // JSON-encoded fields escape the quotes, so look for what survives that.
        const text = readFileSync(join(crewhaus, relative), "utf8");
        expect({
          what,
          script: text.includes("__e2eSentinel=2</script>"),
          link: text.includes("](javascript:"),
        }).toEqual({ what, script: true, link: true });
      }
      const articlePath = join("wiki", harness.specName, "articles", `${harness.wikiSlug}.md`);
      expect(readFileSync(join(crewhaus, articlePath), "utf8")).toContain(MARKUP_PAYLOAD);

      const plain = await seedFleet(tempDir(), { seed: "s", now: NOW, shapes: ["cli"] });
      const plainCrewhaus = join(plain.harnesses[0]?.dir ?? "", ".crewhaus");
      expect(readFileSync(join(plainCrewhaus, articlePath), "utf8")).not.toContain("__e2eSentinel");
    });
  });
});

describe('with budget: "exhausted"', () => {
  test("is byte-stable, and its period is used up in its declared zone", async () => {
    const dir = tempDir();
    const opts = { seed: "s", now: NOW, shapes: ["cli"], budget: "exhausted" } as const;
    const first = digestFleet(await seedFleet(dir, opts));
    rmSync(dir, { recursive: true, force: true });
    const fleet = await seedFleet(dir, opts);
    expect(digestFleet(fleet)).toEqual(first);
    const [harness] = fleet.harnesses;
    if (harness === undefined) throw new Error("no harness");
    const fold = foldBudget(harness.dir, EXHAUSTED_BUDGET_DEF, NOW);
    expect(fold.exhausted).toBe(true);
    expect(fold.timezone).toBe("Pacific/Auckland");
    expect(fold.spentUsdMicros).toBeGreaterThan(fold.capUsdMicros);
    const state = readBudgetState(harness.dir);
    expect(state.state).toBe("present");
    if (state.state === "present") {
      expect(state.record.periodId).toBe(fold.periodId);
      expect(state.record.timezone).toBe("Pacific/Auckland");
    }
    const spec = readFileSync(join(harness.dir, "crewhaus.yaml"), "utf8");
    expect(spec.match(/^budget:/gm)).toHaveLength(1);
    expect(spec).toContain("timezone: Pacific/Auckland");
  });

  test("joins the caller's spec lines, and the plain seed writes nothing budget-related", async () => {
    const joined = await seedFleet(tempDir(), {
      seed: "s",
      now: NOW,
      shapes: ["cli"],
      budget: "exhausted",
      specExtra: "thredz:\n  base_url: http://127.0.0.1:1",
    });
    const joinedSpec = readFileSync(join(joined.harnesses[0]?.dir ?? "", "crewhaus.yaml"), "utf8");
    expect(joinedSpec).toContain("thredz:");
    expect(joinedSpec.match(/^budget:/gm)).toHaveLength(1);

    const plain = await seedFleet(tempDir(), { seed: "s", now: NOW, shapes: ["cli"] });
    const dir = plain.harnesses[0]?.dir ?? "";
    expect(readBudgetState(dir).state).toBe("absent");
    expect(existsSync(join(dir, ".crewhaus", "run", "control", "budget"))).toBe(false);
    expect(readFileSync(join(dir, "crewhaus.yaml"), "utf8")).not.toContain("budget:");
  });
});

describe("with inspect: true", () => {
  test("is deterministic, and the plain seed is unchanged by it", async () => {
    const dir = tempDir();
    const seeded = await seedFleet(dir, { seed: "s", now: NOW, shapes: ["cli"], inspect: true });
    const first = digestFleet(seeded);
    const ids = seeded.harnesses[0]?.inspect;
    rmSync(dir, { recursive: true, force: true });
    const again = await seedFleet(dir, { seed: "s", now: NOW, shapes: ["cli"], inspect: true });
    expect(digestFleet(again)).toEqual(first);
    expect(again.harnesses[0]?.inspect).toEqual(ids);
    rmSync(dir, { recursive: true, force: true });
    const plain = await seedFleet(dir, { seed: "s", now: NOW, shapes: ["cli"] });
    expect(digestFleet(plain)["cli"]).not.toBe(first["cli"]);
    expect(plain.harnesses[0]?.inspectRunId).toBeUndefined();
    rmSync(dir, { recursive: true, force: true });
    // The plain seed's bytes are the same with the option off as before it existed.
    const off = await seedFleet(dir, { seed: "s", now: NOW, shapes: ["cli"], inspect: false });
    expect(digestFleet(off)).toEqual(digestFleet(plain));
  });

  test("plants canonical runs with records, rows naming each, and the hidden memory on disk", async () => {
    const fleet = await seedFleet(tempDir(), {
      seed: "s",
      now: NOW,
      shapes: ["cli"],
      inspect: true,
    });
    const [harness] = fleet.harnesses;
    const seeded = harness?.inspect;
    if (harness === undefined || seeded === undefined) throw new Error("no inspect seed");
    expect(harness.inspectRunId).toBe(seeded.main);
    const runs = [
      seeded.main,
      seeded.channel,
      seeded.recordsOff,
      seeded.evicted,
      seeded.killed,
      seeded.pruned,
      seeded.eval,
    ];
    for (const run of runs) expect(run).toMatch(/^run_[0-9a-hjkmnp-tv-z]{26}$/);
    expect(new Set(runs).size).toBe(runs.length);
    const rows = readPage(runsLedger(harness.dir), { limit: 1000 }).items.map(
      (item) => item.record,
    );
    for (const run of runs) expect(rows.some((row) => row["id"] === run)).toBe(true);
    // The main run is the newest written, so Overview lists it first.
    expect(rows[0]?.["id"]).toBe(seeded.main);
    const sessions = join(harness.dir, ".crewhaus", "sessions");
    const mainLog = readFileSync(
      join(
        sessions,
        `${rows.find((r) => r["id"] === seeded.main && typeof r["session"] === "string")?.["session"]}.jsonl`,
      ),
      "utf8",
    );
    expect(mainLog).toContain('"kind":"run_stamp"');
    expect(mainLog).toContain(seeded.hiddenMemoryId);
    expect(mainLog).not.toContain(HIDDEN_MEMORY_CANARY);
    const memories = readFileSync(
      join(harness.dir, ".crewhaus", "memories", `${harness.specName}.jsonl`),
      "utf8",
    );
    expect(memories).toContain(HIDDEN_MEMORY_CANARY);
    expect(readFileSync(join(sessions, `${seeded.legacySession}.json`), "utf8")).toContain(
      seeded.legacySession,
    );
  });
});

describe("with rich: true", () => {
  const jsonl = (path: string): Array<Record<string, unknown>> =>
    readFileSync(path, "utf8")
      .split("\n")
      .filter((line) => line.trim() !== "")
      .map((line) => JSON.parse(line) as Record<string, unknown>);

  test("is deterministic, and the plain seed is unchanged by it", async () => {
    const dir = tempDir();
    const first = digestFleet(
      await seedFleet(dir, { seed: "s", now: NOW, shapes: ["cli"], rich: true }),
    );
    rmSync(dir, { recursive: true, force: true });
    const second = digestFleet(
      await seedFleet(dir, { seed: "s", now: NOW, shapes: ["cli"], rich: true }),
    );
    expect(second).toEqual(first);
    rmSync(dir, { recursive: true, force: true });
    const plain = digestFleet(await seedFleet(dir, { seed: "s", now: NOW, shapes: ["cli"] }));
    expect(plain["cli"]).not.toBe(first["cli"]);
  });

  test("carries three pending approvals, an open review item, an eval history, a failed run and a spec version", async () => {
    const fleet = await seedFleet(tempDir(), { seed: "s", now: NOW, shapes: ["cli"], rich: true });
    const [harness] = fleet.harnesses;
    if (harness === undefined) throw new Error("no harness");
    const crewhaus = join(harness.dir, ".crewhaus");

    const approvals = jsonl(join(crewhaus, "sessions", "approvals.jsonl"));
    expect(approvals.map((a) => a["toolName"])).toEqual([...RICH_APPROVAL_TOOLS]);
    expect(approvals.map((a) => a["id"])).toEqual([...harness.approvalIds]);
    for (const id of harness.approvalIds) expect(id).toMatch(/^appr_[0-9a-f]{16}$/);

    const review = jsonl(join(crewhaus, "review", "queue.jsonl"));
    expect(review).toHaveLength(1);
    expect(review[0]?.["id"]).toBe(harness.reviewId);
    expect(review[0]?.["status"]).toBe("open");

    const runs = jsonl(join(crewhaus, "evals", "index.jsonl"));
    const rates = runs.map((r) => r["passRate"] as number);
    expect(rates).toHaveLength(3);
    // The newest run is below the pinned baseline, which is the oldest.
    const baselines = JSON.parse(
      readFileSync(join(crewhaus, "evals", "baselines.json"), "utf8"),
    ) as Record<string, { runId: string }>;
    const pinned = Object.values(baselines)[0]?.runId;
    expect(pinned).toBe(runs[0]?.["runId"] as string);
    expect(rates[2]).toBeLessThan(rates[0] as number);

    const manifest = JSON.parse(
      readFileSync(join(crewhaus, "specs", harness.specName, "manifest.json"), "utf8"),
    ) as { versions: string[] };
    expect(manifest.versions).toEqual([RICH_SPEC_VERSION]);
    // A run that failed signing in, for the inbox's Fix band.
    const ran = readPage(runsLedger(harness.dir), { limit: 10 }).items.map((i) => i.record);
    expect(ran.map((r) => `${r["state"]}:${r["failureClass"] ?? "-"}`).sort()).toEqual([
      "failed:auth",
      "running:-",
    ]);
    // A start can be planned without a CLI on PATH.
    expect(readFileSync(join(harness.dir, "dist", "agent.ts"), "utf8")).toContain("stand-in");
  });

  test("is off by default", async () => {
    const fleet = await seedFleet(tempDir(), { seed: "s", now: NOW, shapes: ["cli"] });
    expect(fleet.harnesses[0]?.approvalIds).toEqual([]);
    expect(fleet.harnesses[0]?.reviewId).toBeNull();
  });
});

describe("digestTree", () => {
  test("changes with a byte, a new file and a new name", () => {
    const dir = tempDir();
    writeFileSync(join(dir, "a"), "one");
    const base = digestTree(dir);
    expect(digestTree(dir)).toBe(base);
    writeFileSync(join(dir, "a"), "two");
    const changed = digestTree(dir);
    expect(changed).not.toBe(base);
    writeFileSync(join(dir, "b"), "");
    const added = digestTree(dir);
    expect(added).not.toBe(changed);
    rmSync(join(dir, "b"));
    writeFileSync(join(dir, "c"), "");
    expect(digestTree(dir)).not.toBe(added);
  });
});

describe("the system half", () => {
  test("crewhausArgv runs the CLI from source, or the binary CREWHAUS_E2E_BIN names", () => {
    const fromSource = crewhausArgv({});
    expect(fromSource[0]).toBe(process.execPath);
    expect(fromSource[1]).toEndWith(join("apps", "cli", "src", "index.ts"));
    expect(crewhausArgv({ CREWHAUS_E2E_BIN: "/opt/crewhaus" })).toEqual(["/opt/crewhaus"]);
    expect(crewhausArgv({ CREWHAUS_E2E_BIN: "" })).toEqual(fromSource);
  });

  describe("with CREWHAUS_E2E_BIN set in this process, the spawn sites run that binary", () => {
    /** A stand-in CLI that notes its arguments, so what ran cannot be mistaken. */
    const standIn = (body: string): { readonly dir: string; readonly marker: string } => {
      const dir = tempDir();
      const marker = join(dir, "ran");
      const bin = join(dir, "crewhaus-stand-in");
      writeFileSync(bin, `#!/bin/sh\nprintf '%s' "$*" > '${marker}'\n${body}\n`);
      chmodSync(bin, 0o755);
      process.env["CREWHAUS_E2E_BIN"] = bin;
      return { dir, marker };
    };
    afterEach(() => {
      Reflect.deleteProperty(process.env, "CREWHAUS_E2E_BIN");
    });

    test("runCrewhaus", async () => {
      const { dir, marker } = standIn("cat > /dev/null\necho from-the-stand-in");
      const run = await runCrewhaus(dir, childEnv(dir), "hello");
      expect(run.exitCode).toBe(0);
      expect(run.stdout).toContain("from-the-stand-in");
      expect(readFileSync(marker, "utf8")).toBe("run crewhaus.yaml");
    });

    test("spawnHangar", async () => {
      // The trap is set before the URL is printed: stop() may signal the moment it reads it.
      const { dir, marker } = standIn(
        "trap 'exit 0' TERM\necho '│  url       http://127.0.0.1:43210'\nwhile :; do sleep 0.05; done",
      );
      const hangar = await spawnHangar(childEnv(dir), dir);
      try {
        expect(hangar.port).toBe(43210);
        expect(readFileSync(marker, "utf8")).toBe("hangar --no-open --port 0");
      } finally {
        expect(await hangar.stop()).toBe(0);
      }
    });
  });

  test("a child's environment keeps registration on and sessions where the console reads them", () => {
    const env = childEnv("/sandbox", "http://127.0.0.1:1");
    expect(env["HOME"]).toBe("/sandbox");
    expect(env["ANTHROPIC_BASE_URL"]).toBe("http://127.0.0.1:1");
    expect(env["CREWHAUS_NO_REGISTRY"]).toBeUndefined();
    expect(env["CREWHAUS_SESSION_DIR"]).toBeUndefined();
    expect(env["CREWHAUS_REGISTRY_ROOT"]).toBe(sandboxEnv("/sandbox")["CREWHAUS_REGISTRY_ROOT"]);
  });

  test("the printed summary's url row becomes the address a session signs in at", () => {
    const printed =
      "┌─ Hangar — the CrewHaus harness manager\n│  url       http://127.0.0.1:43210\n│  sign in   a browser on this computer: crewhaus hangar open\n└─\n";
    expect(parsePrintedUrl(printed)).toEqual({ url: "http://127.0.0.1:43210", port: 43210 });
    expect(parsePrintedUrl("still starting")).toBeUndefined();
    expect(parsePrintedUrl("│  url       http://0.0.0.0:43210")).toBeUndefined();
    // The old form carried a credential in the address; nothing prints it any more.
    expect(parsePrintedUrl("  http://127.0.0.1:43210/#t=abc123")).toBeUndefined();
  });
});

describe("the knowledge seed", () => {
  test("reads back through the index as the pages list it, and is off by default", async () => {
    const dir = tempDir();
    const fleet = await seedFleet(dir, { seed: "k", now: NOW, shapes: ["cli"], knowledge: true });
    const harness = fleet.harnesses[0];
    const seed = harness?.knowledge;
    if (harness === undefined || seed === undefined) throw new Error("nothing was seeded");
    const at = {
      harnessDir: harness.dir,
      hrn: harness.id,
      harnessName: harness.specName,
      now: () => new Date(NOW),
      canReadContent: true,
    };
    const item = async (id: string) => (await readItem(at, id))?.item;
    expect(await item(seed.corrected)).toMatchObject({
      lifecycle: "superseded",
      supersededBy: seed.successor,
    });
    expect(await item(seed.fact)).toMatchObject({
      origin: { kind: "tool-result", session: harness.sessionIds[0] },
    });
    expect((await readHistory(at, seed.article)).map((row) => row.version)).toEqual([1, 2, 3]);
    expect(await item(seed.plan)).toMatchObject({ lifecycle: "live" });
    // Which runs used what is on record, so the Usage page has something in each of its lists.
    for (const [used, first] of [
      ["most", seed.fact],
      ["older", seed.article],
    ] as const) {
      const { items } = await readItems({ ...at, filter: { used } });
      expect([used, items[0]?.id]).toEqual([used, first]);
    }
    expect((await readItems({ ...at, filter: { used: "idle" } })).total).toBe(0);
    // The personal one is listed by another id, and nothing of what it says is.
    const all = await readItems(at);
    const personal = all.items.filter((row) => row.category === "person");
    expect(personal).toHaveLength(1);
    expect(JSON.stringify(all.items)).not.toContain(seed.personalMarker);
    expect(personal[0]?.id).not.toContain(seed.personalEntry);

    const plain = await seedFleet(tempDir(), { seed: "k", now: NOW, shapes: ["cli"] });
    expect(plain.harnesses[0]?.knowledge).toBeUndefined();
  }, 20_000); // it writes through six stores, each of which locks and syncs
});
