/**
 * Every command that keeps what a harness learned writes a regular file inside the
 * harness. Each row runs a command, or the function that writes for it: with nothing in
 * the way the file is there, in its usual form and with its usual permissions; with a link
 * in its place the command says why it is not written, and what the link names keeps its
 * bytes.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { openWatchmeStore } from "@crewhaus/watchme-store";
import { buildPriorsFile, writePriorsFile } from "./eval-leaderboard";
import { countArmLines, rewriteArmsFile } from "./hoist-models";
import { formatMigrateMemoriesReport, migrateMemories } from "./memory-cli";
import { writeIntakeGate } from "./slo-sink";
import { nodeReportFs } from "./watchme-report";

const CLI_PATH = join(import.meta.dir.replace(/([/\\])dist$/, "$1src"), "index.ts");
const noLinks = process.platform === "win32";

const made: string[] = [];
const newFolder = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "harness-writers-"));
  made.push(dir);
  return dir;
};
let outside = "";
let kept = "";
beforeAll(() => {
  outside = newFolder();
  kept = join(outside, "kept");
  writeFileSync(kept, "kept\n");
});
afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
}, 20_000);

const SESSION = "sess_0123456789abcdef";
const jsonl = (rows: readonly unknown[]): string =>
  `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`;
const put = (root: string, rel: string, text: string): void => {
  const path = join(root, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
};
const said = (text: string) => ({
  kind: "assistant_message",
  payload: { content: [{ type: "text", text }] },
});
const asked = (content: string) => ({ kind: "user_message", payload: { content } });
const up = (turnNumber: number, sessionId = SESSION) => ({
  kind: "user_feedback",
  payload: {
    schemaVersion: 1,
    id: `fb_${sessionId}_${turnNumber}`,
    sessionId,
    turnNumber,
    modality: "binary",
    rating: { thumbs: "up" },
    source: "cli",
    ts: `2026-07-01T00:00:0${turnNumber}.000Z`,
  },
});
const failed = {
  kind: "tool_result",
  payload: { toolUseId: "tu_1", content: "no", isError: true },
};

const SPEC = `name: helper
target: cli
agent:
  model: claude-haiku-4-5
  instructions: You help.
  model_pool:
    candidates:
      - { model: claude-haiku-4-5, tags: [cheap] }
      - { model: claude-opus-5, tags: [strong] }
    policy: heuristic
    learning: { minSamplesPerArm: 10, seed: "s1" }
`;

/** A harness with enough behind it for each command to have something to keep. */
function harness(): string {
  const root = newFolder();
  put(root, "crewhaus.yaml", SPEC);
  put(
    root,
    `.crewhaus/sessions/${SESSION}.jsonl`,
    jsonl([
      asked("how do I deploy?"),
      said("Run crewhaus deploy."),
      up(1),
      asked("deploy the payments service to production"),
      said("trying"),
      failed,
      failed,
      ...Array.from({ length: 10 }, () => ({
        ts: 1,
        version: 1,
        kind: "mcp_stats",
        payload: { server: "notes", toolName: "read", durationMs: 10, isError: true },
      })),
    ]),
  );
  const other = "sess_0123456789abcdee";
  put(
    root,
    `.crewhaus/sessions/${other}.jsonl`,
    jsonl([asked("how do I deploy?"), said("Use crewhaus deploy."), up(1, other)]),
  );
  const arm = (m: string, r: number) => ({ v: 1, k: "hard", m, r, s: 1, l: 100 });
  put(
    root,
    ".crewhaus/routing/arms.jsonl",
    jsonl(
      Array.from({ length: 200 }, (_, i) => [
        arm("claude-opus-5", i % 2 === 0 ? 0.9 : 0.91),
        arm("claude-haiku-4-5", i % 2 === 0 ? 0.3 : 0.31),
      ]).flat(),
    ),
  );
  return root;
}

async function run(root: string, args: readonly string[]) {
  const proc = Bun.spawn([process.execPath, CLI_PATH, ...args], {
    cwd: root,
    env: { PATH: process.env["PATH"] ?? "" },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { exitCode, stdout, stderr };
}

const SHARED = 0o666;
type Row = {
  readonly args: readonly string[];
  /** What it writes, below the harness, and the mode a new one has before the umask. */
  readonly files: readonly string[];
  readonly mode: number;
  readonly json?: true;
  /** A doctor goes on without the file: it ends as it does for the server that fails. */
  readonly goesOn?: true;
};
const COMMANDS: Readonly<Record<string, Row>> = {
  "faq distill": {
    args: ["faq", "distill", "--min-occurrences", "2"],
    files: [".crewhaus/skills/faq/SKILL.md"],
    mode: 0o600,
  },
  "fewshot harvest": {
    args: ["fewshot", "harvest", "--all-sessions"],
    files: [".crewhaus/fewshot/helper.jsonl"],
    mode: 0o600,
  },
  "dataset mine": {
    args: ["dataset", "mine"],
    files: [".crewhaus/datasets/_quarantine/helper-hardcases.jsonl"],
    mode: SHARED,
  },
  advise: {
    args: ["advise", "--all"],
    files: [".crewhaus/advice/suggestions.json", ".crewhaus/advice/report.html"],
    mode: SHARED,
  },
  "route propose": {
    args: ["route", "propose"],
    files: [".crewhaus/route-propose/suggestions.json"],
    mode: 0o600,
    json: true,
  },
  "egress review": {
    args: ["egress", "review", "--propose"],
    files: [".crewhaus/egress-review/suggestions.json"],
    mode: SHARED,
    json: true,
  },
  "pii tune": {
    args: ["pii", "tune", "--sessions", "all", "--secret", "for a test", "--write"],
    files: [".crewhaus/pii-policy.json"],
    mode: SHARED,
    json: true,
  },
  "security corpus": {
    args: ["security", "corpus"],
    files: [
      ".crewhaus/security-corpus/corpus.json",
      ".crewhaus/security-corpus/candidate-rules.json",
    ],
    mode: SHARED,
    json: true,
  },
  "doctor --accept-baseline": {
    args: ["doctor", "--philosophy-alignment", "--accept-baseline"],
    files: [".crewhaus/scope-audit/baseline.json"],
    mode: SHARED,
    json: true,
  },
  "mcp doctor": {
    args: ["mcp", "doctor"],
    files: [".crewhaus/mcp/quarantine.json"],
    mode: SHARED,
    json: true,
    goesOn: true,
  },
};

describe("a command that keeps what a harness learned", () => {
  for (const [name, { args, files, mode, json, goesOn }] of Object.entries(COMMANDS)) {
    test(`${name} writes its files inside the harness`, async () => {
      const root = harness();
      const answer = await run(root, args);
      expect([name, answer.exitCode, answer.stderr]).toEqual([
        name,
        goesOn === true ? 1 : 0,
        goesOn === true ? "" : answer.stderr,
      ]);
      for (const rel of files) {
        const text = readFileSync(join(root, rel), "utf8");
        expect(text.length).toBeGreaterThan(2);
        if (json) expect(text).toBe(`${JSON.stringify(JSON.parse(text), null, 2)}\n`);
        if (!noLinks) {
          expect([rel, statSync(join(root, rel)).mode & 0o777]).toEqual([
            rel,
            mode & ~process.umask(),
          ]);
        }
      }
    }, 90_000); // starts the command line

    test.skipIf(noLinks)(
      `${name} leaves a link in the place of its file as it is`,
      async () => {
        for (const rel of files) {
          const root = harness();
          mkdirSync(dirname(join(root, rel)), { recursive: true });
          symlinkSync(kept, join(root, rel));
          const answer = await run(root, args);
          expect([rel, answer.exitCode]).toEqual([rel, 1]);
          if (goesOn === true) expect(answer.stdout).toContain("notes");
          expect(answer.stderr).toContain(rel.split("/").at(-1) as string);
          expect(answer.stderr).toContain("link");
          expect(lstatSync(join(root, rel)).isSymbolicLink()).toBe(true);
          expect(readFileSync(kept, "utf8")).toBe("kept\n");
        }
      },
      90_000, // starts the command line once for each of its files
    );
  }

  test("mcp doctor says what was recorded: a server it could not set aside is not reported as one", async () => {
    const list = ".crewhaus/mcp/quarantine.json";
    const doctor = async (root: string) => {
      const [table, json] = [
        await run(root, ["mcp", "doctor"]),
        await run(root, ["mcp", "doctor", "--format", "json"]),
      ];
      return { said: table.stdout, answer: JSON.parse(json.stdout) as Record<string, unknown> };
    };
    const kept = await doctor(harness());
    expect(kept.said).toContain("temporarily unavailable");
    expect([kept.answer["quarantined"], "quarantineNotKept" in kept.answer]).toEqual([
      ["notes"],
      false,
    ]);
    if (noLinks) return;
    const linked = harness();
    mkdirSync(dirname(join(linked, list)), { recursive: true });
    symlinkSync(join(outside, "kept"), join(linked, list));
    // One that is read and can't be written: what stands there is what is on record.
    const closed = harness();
    put(closed, list, `${JSON.stringify({ version: 1, servers: ["other"], ts: 1 })}\n`);
    chmodSync(dirname(join(closed, list)), 0o500);
    try {
      for (const [root, onRecord] of [
        [linked, null],
        ...(process.getuid?.() === 0 ? [] : [[closed, ["other"]] as const]),
      ] as const) {
        const { said, answer } = await doctor(root);
        expect(said).toContain('server "notes" should be set aside');
        expect(said).toContain("could not be recorded");
        expect(said).not.toContain("temporarily unavailable");
        expect(answer["quarantined"]).toEqual(onRecord);
        expect(String(answer["quarantineNotKept"])).toMatch(/quarantine\.json|mcp/);
      }
    } finally {
      chmodSync(dirname(join(closed, list)), 0o700);
    }
  }, 120_000); // starts the command line six times

  test("watchme synthesize keeps its draft and its proposal as regular files of the harness", async () => {
    const draft = ".crewhaus/watchme/synthesized/helper-mimic.yaml";
    const watched = (): string => {
      const root = harness();
      openWatchmeStore(join(root, ".crewhaus"), { specName: "helper" }).appendObservation({
        v: 1,
        sessionId: SESSION,
        specName: "helper",
        target: "cli",
        ts: 1,
        turnCount: 2,
        joinConfidence: "ordered",
        models: [],
        toolStats: [],
      });
      return root;
    };
    const synthesize = (root: string, ...more: string[]) =>
      run(root, ["watchme", "synthesize", "--propose", ...more]);
    const root = watched();
    const done = await synthesize(root);
    expect([done.exitCode, done.stderr]).toEqual([0, done.stderr]);
    for (const rel of [draft, `${draft}.patch.json`]) {
      expect(readFileSync(join(root, rel), "utf8").length).toBeGreaterThan(2);
      if (!noLinks) expect([rel, statSync(join(root, rel)).mode & 0o777]).toEqual([rel, 0o600]);
    }
    if (noLinks) return;
    for (const rel of [draft, `${draft}.patch.json`]) {
      const shut = watched();
      mkdirSync(dirname(join(shut, rel)), { recursive: true });
      symlinkSync(kept, join(shut, rel));
      const refused = await synthesize(shut, "--force");
      expect([rel, refused.exitCode, refused.stderr]).toEqual([
        rel,
        1,
        expect.stringContaining("link"),
      ]);
      expect(lstatSync(join(shut, rel)).isSymbolicLink()).toBe(true);
      expect(readFileSync(kept, "utf8")).toBe("kept\n");
    }
  }, 90_000); // starts the command line three times

  test("mcp doctor --probe keeps a server's tools inside the harness, and goes on past a link", async () => {
    const server = [
      'const answer = { initialize: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "notes", version: "1" } }, "tools/list": { tools: [{ name: "read", inputSchema: { type: "object" } }] } };',
      "for await (const line of console) {",
      "  const { id, method } = JSON.parse(line);",
      '  if (id !== undefined) console.log(JSON.stringify({ jsonrpc: "2.0", id, result: answer[method] ?? {} }));',
      "}",
    ].join("\n");
    const probed = async (planted: boolean) => {
      const root = harness();
      put(root, "server.mjs", server);
      const mcp = `mcp_servers:\n  notes:\n    transport: stdio\n    command: ${JSON.stringify(process.execPath)}\n    args: [server.mjs]\n`;
      writeFileSync(join(root, "crewhaus.yaml"), `${SPEC}${mcp}`);
      const at = join(root, ".crewhaus", "mcp", "notes.json");
      mkdirSync(dirname(at), { recursive: true });
      if (planted) symlinkSync(kept, at);
      return { at, answer: await run(root, ["mcp", "doctor", "--probe"]) };
    };
    const { at, answer } = await probed(false);
    expect([answer.stderr, existsSync(at)]).toEqual([answer.stderr, true]);
    expect(JSON.parse(readFileSync(at, "utf8"))).toMatchObject({ server: "notes" });
    if (noLinks) return;
    expect(statSync(at).mode & 0o777).toBe(SHARED & ~process.umask());
    const left = await probed(true);
    expect(left.answer.stderr).toMatch(/\[mcp doctor\] .*notes\.json.*link/);
    expect(left.answer.stdout).toContain("notes");
    expect(readFileSync(kept, "utf8")).toBe("kept\n");
  }, 90_000); // starts the command line twice, and a server for each

  test.skipIf(noLinks)(
    "a folder named with -o takes the file under its own name, unless a link stands there",
    async () => {
      for (const [args, name] of [
        [["advise", "--all"], "suggestions.json"],
        [["faq", "distill"], "SKILL.md"],
        [["route", "propose"], "suggestions.json"],
      ] as const) {
        const root = harness();
        const folder = join(newFolder(), "new");
        expect([name, (await run(root, [...args, "-o", folder])).exitCode]).toEqual([name, 0]);
        expect(existsSync(join(folder, name))).toBe(true);
        rmSync(join(folder, name));
        symlinkSync(kept, join(folder, name));
        expect([name, (await run(root, [...args, "-o", folder])).exitCode]).toEqual([name, 1]);
        expect(readFileSync(kept, "utf8")).toBe("kept\n");
      }
    },
    120_000, // starts the command line six times
  );

  test.skipIf(noLinks)(
    "a few-shot pool is read from a regular file inside the harness",
    async () => {
      const root = harness();
      const pool = join(root, ".crewhaus", "fewshot", "helper.jsonl");
      mkdirSync(dirname(pool), { recursive: true });
      symlinkSync(kept, pool);
      const shown = await run(root, ["fewshot", "show"]);
      expect([shown.exitCode, shown.stderr]).toEqual([1, expect.stringContaining("link")]);
    },
    30_000,
  );
});

describe("the writers behind a run and a migration", () => {
  const shut = (root: string, rel: string): string => {
    const path = join(root, rel);
    mkdirSync(dirname(path), { recursive: true });
    symlinkSync(kept, path);
    return path;
  };
  const isKept = (): void => expect(readFileSync(kept, "utf8")).toBe("kept\n");

  test("the intake pause", () => {
    const root = newFolder();
    const path = join(root, ".crewhaus", "slo", "intake.json");
    expect(writeIntakeGate(root, true, "slow")).toBe(`intake PAUSED → ${path} (slow)`);
    expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({ paused: true, reason: "slow" });
    if (noLinks) return;
    expect(statSync(path).mode & 0o777).toBe(SHARED & ~process.umask());
    const other = newFolder();
    shut(other, ".crewhaus/slo/intake.json");
    expect(writeIntakeGate(other, true, "slow")).toMatch(/^intake is not paused: .*link/);
    isKept();
  });

  test("the learned history of a pool, when its arms are re-keyed", () => {
    const root = harness();
    const path = join(root, ".crewhaus", "routing", "arms.jsonl");
    const rewrites = [{ model: "claude-opus-5", profile: "strong" }];
    expect(rewriteArmsFile(path, rewrites)).toEqual({ total: 400, rewritten: 200 });
    expect(countArmLines(path, ["strong"]).get("strong")).toBe(200);
    if (noLinks) return;
    chmodSync(path, 0o644);
    rewriteArmsFile(path, [{ model: "claude-haiku-4-5", profile: "cheap" }]);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    const other = newFolder();
    const linked = shut(other, ".crewhaus/routing/arms.jsonl");
    expect(() => rewriteArmsFile(linked, rewrites)).toThrow(/link/);
    expect(() => countArmLines(linked, ["strong"])).toThrow(/link/);
    isKept();
  });

  test("the priors a later run starts from", () => {
    const priors = buildPriorsFile(
      { matrix: { rows: [] } } as unknown as Parameters<typeof buildPriorsFile>[0],
      { candidates: [] },
    );
    const root = newFolder();
    const path = join(root, "routing", "priors.json");
    writePriorsFile(path, priors);
    expect(readFileSync(path, "utf8")).toBe(`${JSON.stringify(priors, null, 2)}\n`);
    if (noLinks) return;
    expect([dirname(path), path].map((at) => statSync(at).mode & 0o777)).toEqual([0o700, 0o600]);
    const linked = shut(newFolder(), "priors.json");
    expect(() => writePriorsFile(linked, priors)).toThrow(/link/);
    isKept();
  });

  test("what watch-me keeps", () => {
    const root = newFolder();
    const fs = nodeReportFs(root);
    const folder = join(root, ".crewhaus", "watchme", "reports", "r1");
    fs.mkdirp(folder);
    fs.writeFile(join(folder, "report.md"), "# report\n");
    expect(readFileSync(join(folder, "report.md"), "utf8")).toBe("# report\n");
    const elsewhere = join(newFolder(), "named");
    fs.mkdirp(elsewhere);
    fs.writeFile(join(elsewhere, "report.md"), "# report\n");
    expect(existsSync(join(elsewhere, "report.md"))).toBe(true);
    if (noLinks) return;
    for (const dir of [folder, elsewhere]) {
      expect(statSync(dir).mode & 0o777).toBe(0o700);
      expect(statSync(join(dir, "report.md")).mode & 0o777).toBe(0o600);
    }
    const linked = shut(root, ".crewhaus/feedback/watchme.jsonl");
    expect(() => fs.writeFile(linked, "new")).toThrow(/link/);
    symlinkSync(outside, join(root, ".crewhaus", "out"));
    expect(() => fs.mkdirp(join(root, ".crewhaus", "out", "deep"))).toThrow(/outside/);
    expect(existsSync(join(outside, "deep"))).toBe(false);
    isKept();
  });

  const fact = (text: string) =>
    jsonl([{ id: `mem_${"a".repeat(16)}`, text, tags: [], createdAt: "2026-01-01T00:00:00.000Z" }]);

  test.skipIf(noLinks)("a store that migrate memories writes ends private", () => {
    const root = newFolder();
    for (const [name, mode] of [
      ["open", 0o644],
      ["shut", 0o600],
    ] as const) {
      put(root, `.crewhaus/memories/${name}.jsonl`, fact(name));
      chmodSync(join(root, ".crewhaus", "memories", `${name}.jsonl`), mode);
    }
    expect(migrateMemories(root, {}).left).toEqual([]);
    for (const name of ["open", "shut"]) {
      const { mode } = statSync(join(root, ".crewhaus", "memories", `${name}.jsonl`));
      expect([name, mode & 0o777]).toEqual([name, 0o600]);
    }
  });

  test.skipIf(noLinks)("migrate memories names a store it leaves, and does the others", () => {
    const root = newFolder();
    put(root, ".crewhaus/memories/one.jsonl", fact("one"));
    shut(root, ".crewhaus/memories/two.jsonl");
    for (const dryRun of [true, false]) {
      const report = migrateMemories(root, { dryRun });
      expect(report.files.map((f) => f.specName)).toEqual(["one"]);
      expect(report.left).toEqual([
        { name: "two.jsonl", reason: expect.stringContaining("link") as unknown as string },
      ]);
      expect(report.metaPath).toBeUndefined();
      expect(formatMigrateMemoriesReport(report).join("\n")).not.toContain("stamped");
    }
    expect(readFileSync(join(root, ".crewhaus", "memories", "one.jsonl"), "utf8")).toContain(
      '"schemaVersion":2',
    );
    expect(existsSync(join(root, ".crewhaus", "meta.json"))).toBe(false);
    isKept();
  });

  test.skipIf(noLinks)(
    "migrate memories stamps a regular file only, and exits 1 otherwise",
    async () => {
      const root = newFolder();
      put(root, ".crewhaus/memories/one.jsonl", fact("one"));
      shut(root, ".crewhaus/meta.json");
      const answer = await run(root, ["migrate", "memories"]);
      expect([answer.exitCode, answer.stderr]).toEqual([1, expect.stringContaining("meta.json")]);
      expect(answer.stderr).toContain("1 file left as it is:");
      expect(answer.stdout).toContain("one: 1 migrated");
      isKept();
    },
    30_000,
  ); // starts the command line
});
