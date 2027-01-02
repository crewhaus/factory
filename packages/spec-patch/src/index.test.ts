import { describe, expect, test } from "bun:test";
import { type Spec, parseSpec } from "@crewhaus/spec";
import {
  DIFF_VALUE_MAX_LENGTH,
  OPTIMIZABLE_PATHS,
  OPTIMIZER_REFUSED_LEAVES,
  SpecPatchError,
  applySpecEdits,
  applySpecPatch,
  diffSpecYaml,
  formatDiffValue,
  formatWriteBackHeader,
  humanOwnedReason,
  isOptimizable,
  parseWriteBackHeader,
  refusedLeafChange,
  specHasPath,
  validatePatch,
} from "./index";

const CLI_YAML = `# A simple CLI agent
target: cli
name: hello-cli
agent:
  model: claude-sonnet-4-5
  # The system prompt the model sees on every turn:
  instructions: You are a helpful assistant.
tools:
  - Read
  - Write
`;

const PIPELINE_YAML = `target: pipeline
name: hello-rag
agent:
  model: claude-sonnet-4-5
  instructions: Answer using only the retrieved docs.
retrieve:
  embedderModel: text-embedding-3-small
  defaultK: 3
indexing:
  # Default chunking — deliberately short for testing
  chunkSize: 200
  chunkOverlap: 20
  documents:
    - id: doc1
      text: The capital of France is Paris.
`;

describe("applySpecPatch — round-trip", () => {
  test("replaces agent.instructions and re-parses", () => {
    const patch = {
      target: "cli" as const,
      path: ["agent", "instructions"] as const,
      op: "replace" as const,
      value: "Think step by step before answering.",
    };
    const { yaml, spec } = applySpecPatch(CLI_YAML, patch);
    if (spec.target !== "cli") throw new Error("expected cli spec");
    expect(spec.agent.instructions).toBe("Think step by step before answering.");
    expect(yaml).toContain("instructions: Think step by step before answering.");
  });

  test("preserves leading comments and structural comments", () => {
    const patch = {
      target: "cli" as const,
      path: ["agent", "instructions"] as const,
      op: "replace" as const,
      value: "Be concise.",
    };
    const { yaml } = applySpecPatch(CLI_YAML, patch);
    expect(yaml).toContain("# A simple CLI agent");
    expect(yaml).toContain("# The system prompt the model sees on every turn");
  });

  test("replaces a numeric field on a pipeline spec", () => {
    const patch = {
      target: "pipeline" as const,
      path: ["indexing", "chunkOverlap"] as const,
      op: "replace" as const,
      value: 50,
    };
    const { yaml, spec } = applySpecPatch(PIPELINE_YAML, patch);
    if (spec.target !== "pipeline") throw new Error("expected pipeline spec");
    expect(spec.indexing.chunkOverlap).toBe(50);
    expect(yaml).toContain("chunkOverlap: 50");
    // Comment on indexing block survives
    expect(yaml).toContain("# Default chunking — deliberately short for testing");
  });
});

describe("applySpecPatch — error cases", () => {
  test("cross-target patch is rejected with a clear error", () => {
    expect(() =>
      applySpecPatch(CLI_YAML, {
        target: "pipeline",
        path: ["agent", "instructions"],
        op: "replace",
        value: "x",
      }),
    ).toThrow(/does not match spec target/);
  });

  test("non-existent replace path is rejected", () => {
    expect(() =>
      applySpecPatch(CLI_YAML, {
        target: "cli",
        path: ["agent", "nonexistent_field"],
        op: "replace",
        value: "x",
      }),
    ).toThrow(/path does not exist/);
  });

  test("add to an existing path is rejected", () => {
    expect(() =>
      applySpecPatch(CLI_YAML, {
        target: "cli",
        path: ["agent", "instructions"],
        op: "add",
        value: "x",
      }),
    ).toThrow(/path already exists/);
  });

  test("remove a non-existent path is rejected", () => {
    expect(() =>
      applySpecPatch(CLI_YAML, {
        target: "cli",
        path: ["agent", "nope"],
        op: "remove",
      }),
    ).toThrow(/path does not exist/);
  });

  test("invalid patch shape (empty path array) is rejected", () => {
    expect(() =>
      applySpecPatch(CLI_YAML, {
        target: "cli",
        // biome-ignore lint/suspicious/noExplicitAny: testing runtime validation
        path: [] as any,
        op: "replace",
        value: "x",
      }),
    ).toThrow(/patch shape is invalid/);
  });

  test("patched YAML that breaks spec schema is rejected", () => {
    // Replacing model with a non-string number should be rejected.
    expect(() =>
      applySpecPatch(CLI_YAML, {
        target: "cli",
        path: ["agent", "model"],
        op: "replace",
        value: 42,
      }),
    ).toThrow(/spec validation failed/);
  });
});

describe("validatePatch", () => {
  test("accepts a whitelisted optimizable path", () => {
    const { spec } = applySpecPatch(PIPELINE_YAML, {
      target: "pipeline",
      path: ["indexing", "chunkOverlap"],
      op: "replace",
      value: 30,
    });
    expect(() =>
      validatePatch(spec, {
        target: "pipeline",
        path: ["indexing", "chunkOverlap"],
        op: "replace",
        value: 40,
      }),
    ).not.toThrow();
  });

  test("rejects a path that's not in OPTIMIZABLE_PATHS", () => {
    const { spec } = applySpecPatch(CLI_YAML, {
      target: "cli",
      path: ["agent", "instructions"],
      op: "replace",
      value: "x",
    });
    expect(() =>
      validatePatch(spec, {
        target: "cli",
        path: ["agent", "model"], // intentionally not in cli's OPTIMIZABLE_PATHS
        op: "replace",
        value: "opus-4",
      }),
    ).toThrow(/not listed in OPTIMIZABLE_PATHS/);
  });

  test("cross-target patch is rejected before path-check", () => {
    const { spec } = applySpecPatch(CLI_YAML, {
      target: "cli",
      path: ["agent", "instructions"],
      op: "replace",
      value: "x",
    });
    expect(() =>
      validatePatch(spec, {
        target: "pipeline",
        path: ["agent", "instructions"],
        op: "replace",
        value: "y",
      }),
    ).toThrow(/does not match spec target/);
  });
});

describe("OPTIMIZABLE_PATHS", () => {
  test("every shipped target shape has at least one whitelisted path", () => {
    const targets = [
      "cli",
      "workflow",
      "channel",
      "graph",
      "managed",
      "pipeline",
      "crew",
      "research",
      "batch",
      "voice",
      "browser",
      "eval",
    ] as const;
    for (const t of targets) {
      expect(OPTIMIZABLE_PATHS[t]).toBeDefined();
      expect(OPTIMIZABLE_PATHS[t].length).toBeGreaterThanOrEqual(1);
    }
  });
});

describe("formatWriteBackHeader", () => {
  test("produces a deterministic header given a fixed timestamp", () => {
    const header = formatWriteBackHeader({
      runId: "opt_abc123",
      mutator: "rule-based",
      scoreBefore: 0.45,
      scoreAfter: 0.78,
      iterations: 12,
      timestamp: "2026-05-10T12:00:00Z",
    });
    expect(header).toContain("runId opt_abc123");
    expect(header).toContain("mutator: rule-based");
    expect(header).toContain("iterations: 12");
    expect(header).toContain("score: 0.450 → 0.780 (Δ 0.330)");
    expect(header).toContain("2026-05-10T12:00:00Z");
  });
});

describe("parseWriteBackHeader (item 46)", () => {
  test("round-trips every field formatWriteBackHeader writes", () => {
    const header = formatWriteBackHeader({
      runId: "opt_abc123",
      mutator: "claude",
      scoreBefore: 0.3,
      scoreAfter: 1,
      iterations: 14,
      timestamp: "2026-07-01T00:00:00.000Z",
    });
    const info = parseWriteBackHeader(`${header}${CLI_YAML}`);
    expect(info).toBeDefined();
    expect(info?.runId).toBe("opt_abc123");
    expect(info?.mutator).toBe("claude");
    expect(info?.iterations).toBe(14);
    expect(info?.scoreBefore).toBeCloseTo(0.3);
    expect(info?.scoreAfter).toBeCloseTo(1.0);
    expect(info?.generated).toBe("2026-07-01T00:00:00.000Z");
  });

  test("returns undefined for a spec that was never written back (plain leading comments)", () => {
    // CLI_YAML starts with an ordinary `# A simple CLI agent` comment.
    expect(parseWriteBackHeader(CLI_YAML)).toBeUndefined();
    expect(parseWriteBackHeader(PIPELINE_YAML)).toBeUndefined();
  });

  test("a crewhaus-optimize line BELOW the leading comment block is content, not a header", () => {
    const yaml = [
      "target: cli",
      "name: quoted",
      "agent:",
      "  model: m",
      "  instructions: |",
      "    # crewhaus optimize: runId opt_fake",
      "",
    ].join("\n");
    expect(parseWriteBackHeader(yaml)).toBeUndefined();
  });

  test("field lines before the stamp line are ignored; fields after it are read", () => {
    const yaml = [
      "# - mutator: not-a-header-field",
      "# crewhaus optimize: runId opt_ordered",
      "# - mutator: rule-based",
      "target: cli",
      "name: x",
      "agent:",
      "  model: m",
      "  instructions: hi",
      "",
    ].join("\n");
    const info = parseWriteBackHeader(yaml);
    expect(info?.runId).toBe("opt_ordered");
    expect(info?.mutator).toBe("rule-based");
  });
});

describe("diffSpecYaml (item 46 structural differ)", () => {
  test("a caller's scrubber reads each text whole, before it is cut short", () => {
    const value = "quiet-harbor-lantern-42";
    const scrub = (text: string): string => text.replaceAll(value, "«LINE»");
    for (const before of [0, 40, 55, 65]) {
      const next = `a: ${"x".repeat(before)}${value} and more\nb: [{ c: ${value} }]\n`;
      const diff = JSON.stringify(diffSpecYaml("a: y\n", next, { scrub }));
      expect([before, diff.includes("«L"), diff.includes("quiet")]).toEqual([before, true, false]);
    }
    // So is a number of a block that is added or taken out. A key keeps its name here and is
    // never cut, so the caller's own mask, which reads the line after, finds it whole.
    const host = "quiet.harbor.example";
    const hides = (text: string): string =>
      text.replaceAll(host, "«HOST»").replaceAll("8812345678901", "«LINE»");
    for (const before of [20, 45, 50, 55]) {
      const lead = "x".repeat(before);
      const base = "a: y\n";
      for (const next of [
        `${base}b: { c: ${lead}, ${host}: 1 }\n`,
        `${base}b: { c: ${lead}, d: 8812345678901 }\n`,
      ]) {
        for (const [from, to] of [
          [base, next],
          [next, base],
        ] as const) {
          const line = JSON.stringify(diffSpecYaml(from, to, { scrub: hides }));
          expect([before, line, line.includes("88123")]).toEqual([before, line, false]);
          expect([before, line, hides(line).includes("quiet")]).toEqual([before, line, false]);
        }
      }
    }
    // A number nobody hides stays one.
    expect(diffSpecYaml("a: 1\n", "a: 1\nb: { c: 2, x1: 3, x2: 4 }\n")[0]?.after).toBe(
      '{"c":2,"x1":3,"x2":4}',
    );
  });

  test("a setting that is called like a value to hide keeps its name", () => {
    const scrub = (text: string): string =>
      text.replaceAll("database", "«DB_NAME»").replaceAll("sessions", "«QUEUE»");
    const next = "a: 1\nb: { database: { sessions: 2 }, c: the database }\n";
    expect(diffSpecYaml("a: 1\n", next, { scrub })).toEqual([
      { kind: "added", path: "b", after: '{"database":{"sessions":2},"c":"the «DB_NAME»"}' },
    ]);
    // One that would stand across the cut is left out whole.
    const long = `a: 1\nb: { c: ${"x".repeat(58)}, database: 2 }\n`;
    expect(diffSpecYaml("a: 1\n", long, { scrub })[0]?.after).toBe(`{"c":"${"x".repeat(58)}",…`);
  });

  test("keys that are hidden alike stay as many as they are, each numbered from the last", () => {
    const token = (i: number): string => ["sk", "ant", `${"a1B2".repeat(6)}${i}`].join("-");
    const block = (count: number): string =>
      JSON.stringify({
        a: 1,
        b: Object.fromEntries(Array.from({ length: count }, (_, i) => [token(1000 + i), i])),
      });
    expect(diffSpecYaml('{"a":1}', block(3))[0]?.after).toBe('{"***":0,"*** (2)":1,"*** (3)":2}');
    // The next number is looked up once or twice, never from the first one on.
    const count = 2_000;
    const text = block(count);
    let looked = 0;
    const real = Object.hasOwn;
    Object.hasOwn = (of, key) => {
      looked += 1;
      if (looked > 3 * count) throw new Error("the numbers before it are tried again");
      return real(of, key);
    };
    try {
      expect(diffSpecYaml('{"a":1}', text)).toHaveLength(1);
    } finally {
      Object.hasOwn = real;
    }
    expect(looked).toBeGreaterThanOrEqual(count);
  }, 20_000); // it masks two thousand keys

  test("a credential is masked before its value is cut short, whatever it is known by", () => {
    const plain = ["hunter2", "hunter2", "hunter2"].join("-");
    for (const held of [
      `postgres://ada:${plain}@db.test/app`,
      `--password ${plain}`,
      `https://x.test/a?api_key=${plain}`,
      `SIGNING_SECRET=${plain.repeat(2).replaceAll("-", "x")}`,
    ]) {
      for (let before = 0; before <= 70; before += 5) {
        const text = `${"x".repeat(before)} ${held}`;
        for (const next of [{ a: text }, { a: "y", b: { [text]: [text] } }]) {
          const diff = JSON.stringify(diffSpecYaml("a: y\n", JSON.stringify(next)));
          expect([before, held, /hunt/.test(diff)]).toEqual([before, held, false]);
        }
      }
    }
  });

  const BASE = [
    "target: cli",
    "name: hello",
    "agent:",
    "  model: claude-sonnet-4-5",
    "  instructions: Be helpful.",
    "compaction:",
    "  threshold: 0.8",
    "tools:",
    "  - Read",
    "  - Write",
    "",
  ].join("\n");

  test("reports a changed nested scalar with old → new", () => {
    const next = BASE.replace("Be helpful.", "Be concise.");
    const diff = diffSpecYaml(BASE, next);
    expect(diff).toEqual([
      {
        kind: "changed",
        path: "agent.instructions",
        before: '"Be helpful."',
        after: '"Be concise."',
      },
    ]);
  });

  test("reports added and removed nested paths", () => {
    const next = BASE.replace("  threshold: 0.8", "  curate: true");
    const diff = diffSpecYaml(BASE, next);
    expect(diff).toContainEqual({
      kind: "removed",
      path: "compaction.threshold",
      before: "0.8",
    });
    expect(diff).toContainEqual({
      kind: "added",
      path: "compaction.curate",
      after: "true",
    });
    expect(diff).toHaveLength(2);
  });

  test("sequence elements diff by index with [i] paths", () => {
    const next = `${BASE.replace("  - Write", "  - Edit")}  - Bash\n`;
    const diff = diffSpecYaml(BASE, next);
    expect(diff).toContainEqual({
      kind: "changed",
      path: "tools[1]",
      before: '"Write"',
      after: '"Edit"',
    });
    expect(diff).toContainEqual({ kind: "added", path: "tools[2]", after: '"Bash"' });
  });

  test("identical values modulo comments/formatting produce an empty diff", () => {
    const commented = `# a leading comment\n${BASE.replace("agent:", "agent: # inline comment")}`;
    expect(diffSpecYaml(BASE, commented)).toEqual([]);
  });

  test("long values are truncated with a trailing ellipsis", () => {
    const long = "x".repeat(300);
    const next = BASE.replace("Be helpful.", long);
    const diff = diffSpecYaml(BASE, next);
    expect(diff).toHaveLength(1);
    const after = diff[0]?.after ?? "";
    expect(after.length).toBe(DIFF_VALUE_MAX_LENGTH);
    expect(after.endsWith("…")).toBe(true);
    // formatDiffValue is the shared primitive behind the truncation.
    expect(formatDiffValue(long, 10)).toHaveLength(10);
    expect(formatDiffValue("short")).toBe('"short"');
  });

  test("a map → sequence type change reports one changed entry at that path", () => {
    const before = "roles:\n  a:\n    x: 1\n";
    const after = "roles:\n  - a\n";
    const diff = diffSpecYaml(before, after);
    expect(diff).toHaveLength(1);
    expect(diff[0]?.kind).toBe("changed");
    expect(diff[0]?.path).toBe("roles");
  });

  test("unparseable YAML throws SpecPatchError", () => {
    expect(() => diffSpecYaml("a: [unclosed", BASE)).toThrow(SpecPatchError);
    expect(() => diffSpecYaml(BASE, "a: [unclosed")).toThrow(SpecPatchError);
  });
});

describe("diffSpecYaml — credential redaction (adversarial review F1)", () => {
  const BASE = [
    "target: cli",
    "name: hello",
    "agent:",
    "  model: claude-sonnet-4-5",
    "  instructions: Be helpful.",
    "",
  ].join("\n");

  test("reviewer repro: an sk-live token pasted into instructions is masked, never printed", () => {
    const next = BASE.replace(
      "instructions: Be helpful.",
      "instructions: Call the API with key sk-live-DEADBEEFDEADBEEF please.",
    );
    const diff = diffSpecYaml(BASE, next);
    expect(diff).toHaveLength(1);
    const after = diff[0]?.after ?? "";
    expect(after).not.toContain("sk-live");
    expect(after).not.toContain("DEADBEEF");
    expect(after).toContain("***");
    expect(diff[0]?.path).toBe("agent.instructions");
  });

  test("reviewer repro: an agent.api_key change renders [redacted] on both sides", () => {
    const withKey = (v: string) =>
      BASE.replace("  instructions: Be helpful.", `  instructions: Be helpful.\n  api_key: ${v}`);
    const diff = diffSpecYaml(withKey("old-secret-value"), withKey("new-secret-value"));
    expect(diff).toEqual([
      {
        kind: "changed",
        path: "agent.api_key",
        before: "[redacted]",
        after: "[redacted]",
      },
    ]);
    expect(JSON.stringify(diff)).not.toContain("secret-value");
  });

  test("reviewer repro: MCP env password values render [redacted] for added, changed, AND removed", () => {
    const mcp = (password: string | undefined) =>
      [
        BASE.trimEnd(),
        "mcp_servers:",
        "  db:",
        "    command: pg-mcp",
        "    env:",
        ...(password !== undefined ? [`      PASSWORD: ${password}`] : ["      OTHER: x"]),
        "",
      ].join("\n");
    const added = diffSpecYaml(mcp(undefined), mcp("hunter2"));
    expect(added).toContainEqual({
      kind: "added",
      path: "mcp_servers.db.env.PASSWORD",
      after: "[redacted]",
    });
    const changed = diffSpecYaml(mcp("hunter2"), mcp("hunter3"));
    expect(changed).toEqual([
      {
        kind: "changed",
        path: "mcp_servers.db.env.PASSWORD",
        before: "[redacted]",
        after: "[redacted]",
      },
    ]);
    const removed = diffSpecYaml(mcp("hunter2"), mcp(undefined));
    expect(removed).toContainEqual({
      kind: "removed",
      path: "mcp_servers.db.env.PASSWORD",
      before: "[redacted]",
    });
    for (const diff of [added, changed, removed]) {
      expect(JSON.stringify(diff)).not.toContain("hunter");
    }
  });

  test("a whole added MCP server subtree redacts nested credential values in its JSON rendering", () => {
    const next = [
      BASE.trimEnd(),
      "mcp_servers:",
      "  gh:",
      "    command: gh-mcp",
      "    env:",
      "      GITHUB_TOKEN: ghp_abcdefghij0123456789",
      "",
    ].join("\n");
    const diff = diffSpecYaml(BASE, next);
    expect(diff).toHaveLength(1);
    const after = diff[0]?.after ?? "";
    expect(after).not.toContain("ghp_");
    expect(after).toContain("[redacted]");
    expect(after).toContain("gh-mcp"); // non-credential structure still renders
  });

  test("the value after a credential flag, and a value deep under a credential's name, render [redacted]", () => {
    const say = (args: string, deep: string): string =>
      `${BASE.trimEnd()}\nmcp_servers:\n  db:\n    args: ${args}\n    headers:\n      x: { y: ${deep} }\n`;
    const hidden = { before: "[redacted]", after: "[redacted]" };
    expect(
      diffSpecYaml(say("[-v, --api-key, hunter2]", "a1"), say("[-v, --api-key, hunter3]", "a2")),
    ).toEqual([
      { kind: "changed", path: "mcp_servers.db.args[2]", ...hidden },
      { kind: "changed", path: "mcp_servers.db.headers.x.y", ...hidden },
    ]);
    // Added or removed behind a flag, in a list of its own, and where the flag itself is new.
    for (const [from, to] of [
      ["[--api-key]", "[--api-key, hunter2]"],
      ["[-v, 1]", "[--api-key, hunter2]"],
      ["[--api-key, 1]", "[--api-key, [hunter2, { a: hunter3 }]]"],
    ] as const) {
      for (const [a, b] of [
        [from, to],
        [to, from],
      ] as const) {
        const diff = diffSpecYaml(say(a, "a1"), say(b, "a1"));
        expect(diff.length).toBeGreaterThan(0);
        expect(JSON.stringify(diff)).not.toContain("hunter");
      }
    }
    // A whole list that is new, and a flag that names no credential.
    const added = diffSpecYaml(BASE, say("[--api-key, hunter2, --port, 80]", "a1"))[0]?.after ?? "";
    expect(added).toStartWith('{"db":{"args":["--api-key","[redacted]","--port",80]');
    expect(diffSpecYaml(say("[--port, 80]", "a1"), say("[--port, 81]", "a1"))).toEqual([
      { kind: "changed", path: "mcp_servers.db.args[1]", before: "80", after: "81" },
    ]);
  });

  test("a name or a flag split by a character nobody sees is the same name", () => {
    expect(diffSpecYaml("a: 1", "a: 1\napi\u200bKey: hunter2x")).toEqual([
      { kind: "added", path: "api\u200bKey", after: "[redacted]" },
    ]);
    const split = "--api\u200b-key";
    expect(diffSpecYaml(`args: [${split}, a]`, `args: [${split}, hunter2x]`)).toEqual([
      { kind: "changed", path: "args[1]", before: "[redacted]", after: "[redacted]" },
    ]);
    const added = diffSpecYaml(
      "a: 1",
      `a: 1\nx: { args: [${split}, hunter2x], my\u2060_token: b }`,
    );
    expect(added[0]?.after).toBe(
      JSON.stringify({ args: [split, "[redacted]"], "my\u2060_token": "[redacted]" }),
    );
  });

  test("a benign instructions edit renders normally (no false redaction)", () => {
    const next = BASE.replace("Be helpful.", "Think step by step before answering.");
    const diff = diffSpecYaml(BASE, next);
    expect(diff).toEqual([
      {
        kind: "changed",
        path: "agent.instructions",
        before: '"Be helpful."',
        after: '"Think step by step before answering."',
      },
    ]);
  });
});

describe("0.3.0 memory release — memory/continuity knob paths (§7.5, PR 20)", () => {
  const MEMORY_YAML = `# a memory-carrying support harness
target: cli
name: support-bot
agent:
  model: claude-sonnet-4-6
  instructions: Help users with support tickets.
memory:
  enabled: true
  ttl: 90d
  # The semantic tier — the local wiki:
  wiki:
    enabled: true
    recallK: 6
  dream:
    every: 24h
continuity:
  # keep the volatile tail small
  focusMaxChars: 4096
`;

  const MEMORY_KNOB_PATHS = [
    ["memory", "recallK"],
    ["memory", "autoCaptureThreshold"],
    ["memory", "ttl"],
    ["memory", "wiki", "recallK"],
    ["memory", "dream", "budget_usd"],
    ["continuity", "focusMaxChars"],
  ] as const;

  test("the six knobs are registered on all five emit-wired memory shapes", () => {
    for (const target of ["cli", "channel", "managed", "research", "crew"] as const) {
      for (const path of MEMORY_KNOB_PATHS) {
        expect(OPTIMIZABLE_PATHS[target]).toContainEqual([...path]);
      }
    }
  });

  test("a nested memory.wiki.recallK patch round-trips with comments and key order intact", () => {
    const { yaml, spec } = applySpecPatch(MEMORY_YAML, {
      target: "cli",
      path: ["memory", "wiki", "recallK"],
      op: "replace",
      value: 12,
    });
    if (spec.target !== "cli") throw new Error("expected cli spec");
    expect(spec.memory?.wiki?.recallK).toBe(12);
    expect(yaml).toContain("recallK: 12");
    // Comments survive the CST round-trip …
    expect(yaml).toContain("# a memory-carrying support harness");
    expect(yaml).toContain("# The semantic tier — the local wiki:");
    expect(yaml).toContain("# keep the volatile tail small");
    // … and key order does too: ttl before wiki, memory before continuity.
    expect(yaml.indexOf("ttl: 90d")).toBeLessThan(yaml.indexOf("wiki:"));
    expect(yaml.indexOf("memory:")).toBeLessThan(yaml.indexOf("continuity:"));
    // Only the touched value changed — untouched siblings keep their bytes.
    expect(yaml).toContain("ttl: 90d");
    expect(yaml).toContain("every: 24h");
  });

  test("a continuity.focusMaxChars patch round-trips with its comment preserved", () => {
    const { yaml, spec } = applySpecPatch(MEMORY_YAML, {
      target: "cli",
      path: ["continuity", "focusMaxChars"],
      op: "replace",
      value: 2048,
    });
    if (spec.target !== "cli") throw new Error("expected cli spec");
    const continuity = spec.continuity;
    if (typeof continuity === "boolean" || continuity === undefined) {
      throw new Error("expected the continuity object form");
    }
    expect(continuity.focusMaxChars).toBe(2048);
    expect(yaml).toContain("focusMaxChars: 2048");
    expect(yaml).toContain("# keep the volatile tail small");
  });

  test("an add patch creates memory.dream.budget_usd inside the existing dream block", () => {
    expect(specHasPath(MEMORY_YAML, ["memory", "dream", "budget_usd"])).toBe(false);
    const { yaml, spec } = applySpecPatch(MEMORY_YAML, {
      target: "cli",
      path: ["memory", "dream", "budget_usd"],
      op: "add",
      value: 0.25,
    });
    if (spec.target !== "cli") throw new Error("expected cli spec");
    expect(spec.memory?.dream?.budget_usd).toBe(0.25);
    expect(yaml).toContain("budget_usd: 0.25");
  });

  test("validatePatch accepts every registered knob and an out-of-bounds value still fails apply", () => {
    const { spec } = applySpecPatch(MEMORY_YAML, {
      target: "cli",
      path: ["memory", "wiki", "recallK"],
      op: "replace",
      value: 8,
    });
    for (const path of MEMORY_KNOB_PATHS) {
      expect(() =>
        validatePatch(spec, { target: "cli", path: [...path], op: "replace", value: 1 }),
      ).not.toThrow();
    }
    // Bounds are owned by the spec schema: recallK is capped at 50, so an
    // optimizer overshoot is rejected at apply time by the re-parse.
    expect(() =>
      applySpecPatch(MEMORY_YAML, {
        target: "cli",
        path: ["memory", "wiki", "recallK"],
        op: "replace",
        value: 500,
      }),
    ).toThrow(/spec validation failed/);
  });

  test("enum/behavioral switches stay OUT of the optimization surface", () => {
    const { spec } = applySpecPatch(MEMORY_YAML, {
      target: "cli",
      path: ["memory", "recallK"],
      op: "add",
      value: 5,
    });
    const excluded = [
      ["memory", "backend"], // store flip
      ["memory", "dream", "every"], // side-effecting schedule
      ["memory", "dream", "mode"], // model-spend switch
      ["continuity", "proof"], // proof-ladder strictness
      ["continuity", "scope"], // store scoping
      ["continuity", "enabled"], // the release's sanctioned default
      ["thredz"], // credentials
      ["learning", "sources"], // allowlist = security
      ["compaction", "preserve_user_messages"], // safety
    ];
    for (const path of excluded) {
      expect(() => validatePatch(spec, { target: "cli", path, op: "replace", value: "x" })).toThrow(
        /not listed in OPTIMIZABLE_PATHS/,
      );
    }
  });
});

describe("adaptive model routing — model_pool policy paths", () => {
  const POOL_YAML = `target: cli
name: pooled
agent:
  model: claude-sonnet-4-5
  instructions: help
  model_pool:
    candidates:
      - { model: claude-haiku-4-5, tags: [cheap] }
      - { model: claude-opus-4-1, tags: [strong] }
`;

  // 0.6.0 §6.1 (PR 12) — a routed eval PINS `model_pool.learning.seed`, so an
  // optimizer free to move it measures a guaranteed-zero delta. PR 19 shipped
  // the exclusion as a documented gap; this pins it as behaviour.
  test("learning.seed is refused as a leaf, and as a block patch that CHANGES it", () => {
    const SEEDED = `${POOL_YAML}    policy: learned
    learning: { seed: "s1", explorationRate: 0 }
`;
    const { spec } = applySpecPatch(SEEDED, {
      target: "cli",
      path: ["agent", "model_pool", "policy"],
      op: "replace",
      value: "learned",
    });
    expect(isOptimizable("cli", ["agent", "model_pool", "learning", "seed"])).toBe(false);
    // …on every routed host, by the contiguous-subsequence match.
    expect(isOptimizable("workflow", ["steps", 0, "model_pool", "learning", "seed"])).toBe(false);
    // The BLOCK itself stays optimizable — `advise` patches it wholesale.
    expect(isOptimizable("cli", ["agent", "model_pool", "learning"])).toBe(true);
    expect(() =>
      validatePatch(spec, {
        target: "cli",
        path: ["agent", "model_pool", "learning", "seed"],
        op: "replace",
        value: "s2",
      }),
    ).toThrow(/not optimizable on any target: a routed eval PINS model_pool.learning.seed/);
    // A block patch that PRESERVES the seed (what advise's spread produces) is fine…
    expect(() =>
      validatePatch(spec, {
        target: "cli",
        path: ["agent", "model_pool", "learning"],
        op: "replace",
        value: { seed: "s1", explorationRate: 0.05 },
      }),
    ).not.toThrow();
    // …while one that changes or drops it is refused around the leaf check.
    for (const value of [{ seed: "s2" }, { explorationRate: 0.05 }]) {
      expect(() =>
        validatePatch(spec, {
          target: "cli",
          path: ["agent", "model_pool", "learning"],
          op: "replace",
          value,
        }),
      ).toThrow(/would change "agent.model_pool.learning.seed"/);
    }
    expect(OPTIMIZER_REFUSED_LEAVES).toEqual([
      ["model_pool", "learning", "seed"],
      // 0.8.0 §9.2 — the provability floor and its failure mode.
      ["provability", "level"],
      ["provability", "on_fail"],
      // A judge gate's protection (#514), wherever a step or node carries it.
      ["judge", "protected"],
      // Who may act without asking (#514).
      ["permissions", "delegation"],
      // What a harness may do on its own, and when a decision waits no longer (#514, #517).
      ["permissions", "authority"],
      ["permissions", "decisions"],
      // What a model costs (#514): budgets are measured with it.
      ["models", "*", "price"],
      // Who approves an on-chain write.
      ["transaction_policy", "defaultWriteApproval"],
      // The candidate roster a person declared (#514).
      ["model_pool", "candidates"],
      // Whether a deployed worker's /chat answers without its bearer.
      ["cf_worker", "public_chat"],
    ]);
  });

  test("a REMOVE of the learning block, or a patch above it, cannot drop or move the seed (review I62)", () => {
    const SEEDED = `${POOL_YAML}    policy: learned
    learning: { seed: "s1", explorationRate: 0 }
`;
    const { spec } = applySpecPatch(SEEDED, {
      target: "cli",
      path: ["agent", "model_pool", "policy"],
      op: "replace",
      value: "learned",
    });
    // Reachable today: the learning block is whitelisted wholesale.
    expect(() =>
      validatePatch(spec, {
        target: "cli",
        path: ["agent", "model_pool", "learning"],
        op: "remove",
      }),
    ).toThrow(/would change "agent.model_pool.learning.seed".*PINS model_pool.learning.seed/);
    // An unseeded block may still go.
    const { spec: unseeded } = applySpecPatch(POOL_YAML, {
      target: "cli",
      path: ["agent", "model_pool", "learning"],
      op: "add",
      value: { explorationRate: 0 },
    });
    expect(() =>
      validatePatch(unseeded, {
        target: "cli",
        path: ["agent", "model_pool", "learning"],
        op: "remove",
      }),
    ).not.toThrow();
    // A patch at an ANCESTOR the row names carries the seed in its value.
    expect(
      refusedLeafChange(spec, {
        path: ["agent", "model_pool"],
        op: "replace",
        value: { candidates: [], learning: { seed: "s2" } },
      })?.key,
    ).toBe("agent.model_pool.learning.seed");
  });

  test("pool POLICY paths are whitelisted for cli/channel/managed; roster paths are not", () => {
    const { spec } = applySpecPatch(POOL_YAML, {
      target: "cli",
      path: ["agent", "model_pool", "policy"],
      op: "add",
      value: "learned",
    });
    for (const path of [
      ["agent", "model_pool", "policy"],
      ["agent", "model_pool", "routing"],
      ["agent", "model_pool", "learning"],
    ]) {
      expect(() =>
        validatePatch(spec, { target: "cli", path, op: "replace", value: "x" }),
      ).not.toThrow(/not listed/);
    }
    // The candidate ROSTER stays human-owned — like ["agent","model"] itself,
    // and refused outright (#514): no entry could admit it.
    expect(() =>
      validatePatch(spec, {
        target: "cli",
        path: ["agent", "model_pool", "candidates"],
        op: "replace",
        value: [],
      }),
    ).toThrow(/an OPTIMIZER_REFUSED_LEAVES row — no OPTIMIZABLE_PATHS entry can admit it/);
    expect(() =>
      validatePatch(spec, {
        target: "cli",
        path: ["agent", "model_pool"],
        op: "replace",
        value: {},
      }),
    ).toThrow(/not listed in OPTIMIZABLE_PATHS/);
  });

  test("an add patch on the zod-defaulted policy key round-trips the YAML", () => {
    const { yaml, spec } = applySpecPatch(POOL_YAML, {
      target: "cli",
      path: ["agent", "model_pool", "policy"],
      op: "add",
      value: "learned",
    });
    expect(yaml).toContain("policy: learned");
    if (spec.target !== "cli") throw new Error("unexpected target");
    expect(spec.agent.model_pool?.policy).toBe("learned");
  });

  test("specHasPath sees textual keys, not zod defaults", () => {
    // POOL_YAML omits `policy` — the parsed spec defaults it, the text lacks it.
    expect(specHasPath(POOL_YAML, ["agent", "model_pool", "policy"])).toBe(false);
    expect(specHasPath(POOL_YAML, ["agent", "model_pool", "candidates"])).toBe(true);
    expect(specHasPath(POOL_YAML, ["agent", "model"])).toBe(true);
    expect(specHasPath("not: [valid", ["agent"])).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Loop contract 0.4 (Batch B, G40) — applySpecEdits
// ---------------------------------------------------------------------------

const WORKFLOW_YAML = `# Release-notes workflow
target: workflow
name: notes
model: claude-sonnet-4-5
steps:
  # First pass: get the facts down
  - name: draft
    instructions: Draft the notes.
  - name: polish
    instructions: Polish the notes.
`;

const EVAL_CLI_YAML = `target: cli
name: gated-cli
agent:
  model: claude-sonnet-4-5
  instructions: Answer carefully.
# In-loop gate — its dials are optimizer-tunable
evaluation:
  grader:
    type: llm_judge
    criteria: response is factually grounded
  threshold: 0.7
  on_fail: retry
  max_retries: 1
`;

describe("applySpecEdits — author surface (upsert / delete-on-undefined)", () => {
  test("upserts an existing scalar and preserves comments", () => {
    const { yaml, spec, applied } = applySpecEdits(CLI_YAML, [
      { path: ["agent", "instructions"], value: "Be concise." },
    ]);
    expect(applied).toBe(1);
    if (spec.target !== "cli") throw new Error("expected cli spec");
    expect(spec.agent.instructions).toBe("Be concise.");
    expect(yaml).toContain("# A simple CLI agent");
    expect(yaml).toContain("# The system prompt the model sees on every turn");
  });

  test("upserts through missing intermediate collections", () => {
    // CLI_YAML has no `limits:` block — the declarative surface creates it.
    const { spec, applied } = applySpecEdits(CLI_YAML, [
      { path: ["limits", "max_tool_iterations"], value: 25 },
    ]);
    expect(applied).toBe(1);
    if (spec.target !== "cli") throw new Error("expected cli spec");
    expect(spec.limits?.max_tool_iterations).toBe(25);
  });

  test("author surface may edit fields outside OPTIMIZABLE_PATHS", () => {
    // ["agent","model"] is deliberately NOT whitelisted for the optimizer;
    // the author surface (no restrictToOptimizable) edits it freely.
    const { spec } = applySpecEdits(CLI_YAML, [
      { path: ["agent", "model"], value: "claude-opus-4-8" },
    ]);
    if (spec.target !== "cli") throw new Error("expected cli spec");
    expect(spec.agent.model).toBe("claude-opus-4-8");
  });

  test("undefined value deletes an existing path", () => {
    const { yaml, spec, applied } = applySpecEdits(CLI_YAML, [
      { path: ["tools"], value: undefined },
    ]);
    expect(applied).toBe(1);
    if (spec.target !== "cli") throw new Error("expected cli spec");
    expect(spec.tools).toBeUndefined();
    expect(yaml).not.toContain("tools:");
    expect(yaml).toContain("# A simple CLI agent");
  });

  test("omitting the value key entirely also deletes", () => {
    const { spec, applied } = applySpecEdits(CLI_YAML, [{ path: ["tools"] }]);
    expect(applied).toBe(1);
    if (spec.target !== "cli") throw new Error("expected cli spec");
    expect(spec.tools).toBeUndefined();
  });

  test("deleting an absent path is an idempotent no-op", () => {
    const { yaml, applied } = applySpecEdits(CLI_YAML, [
      { path: ["budget"], value: undefined },
      { path: ["agent", "thinking"], value: undefined },
    ]);
    expect(applied).toBe(0);
    expect(diffSpecYaml(CLI_YAML, yaml)).toEqual([]);
  });

  test("zero-edit batch validates and returns the input byte-identical", () => {
    const { yaml, spec, applied } = applySpecEdits(CLI_YAML, []);
    expect(yaml).toBe(CLI_YAML); // no CST round-trip reformatting
    expect(applied).toBe(0);
    expect(spec.target).toBe("cli");
  });

  test("zero-edit batch still rejects an invalid spec", () => {
    expect(() => applySpecEdits("target: cli\n", [])).toThrow(/input YAML failed spec validation/);
  });

  test("a batch that produces an invalid spec throws atomically", () => {
    const edits = [
      { path: ["agent", "instructions"], value: "ok" },
      { path: ["agent", "model"], value: 42 }, // breaks the schema
    ];
    expect(() => applySpecEdits(CLI_YAML, edits)).toThrow(SpecPatchError);
    expect(() => applySpecEdits(CLI_YAML, edits)).toThrow(/edited YAML failed spec validation/);
    // The same batch minus the poison edit applies cleanly — the failure
    // above came from the atomic re-validation, not the first edit.
    const first = edits[0];
    if (first === undefined) throw new Error("unreachable");
    expect(() => applySpecEdits(CLI_YAML, [first])).not.toThrow();
  });

  test("malformed edit shape (empty path) is rejected with its index", () => {
    // biome-ignore lint/suspicious/noExplicitAny: testing runtime validation
    expect(() => applySpecEdits(CLI_YAML, [{ path: [] as any, value: 1 }])).toThrow(
      /edit #0 shape is invalid/,
    );
  });

  test("unparseable input YAML is rejected", () => {
    expect(() => applySpecEdits("not: [valid", [{ path: ["name"], value: "x" }])).toThrow(
      /not parseable/,
    );
  });

  test("an alias that nothing answers to is said in fixed words, whatever reads the document", () => {
    const value = ["plain", "Zq7w"].join("-");
    const faulty = `${CLI_YAML}note: *${value}\n`;
    const saidOf = (act: () => unknown): string => {
      try {
        act();
      } catch (err) {
        expect(err).toBeInstanceOf(SpecPatchError);
        for (let at: unknown = err; at instanceof Error; at = at.cause) {
          expect(at.message).not.toContain(value);
        }
        return (err as Error).message;
      }
      throw new Error("nothing was thrown");
    };
    const NOT_THERE = "a value begins with *, which names an anchor that is not there";
    const instructions = { path: ["agent", "instructions"], value: "Hi." };
    for (const act of [
      () => applySpecEdits(faulty, [instructions]),
      () =>
        applySpecPatch(faulty, { target: "cli", op: "replace", rationale: "r", ...instructions }),
      // The anchor goes and the alias stays.
      () =>
        applySpecEdits(`${CLI_YAML}x: &${value} 1\nnote: *${value}\n`, [
          { path: ["x"], value: undefined },
        ]),
      // The edited text is fine, and what it was compared with is not.
      () =>
        applySpecEdits(
          CLI_YAML.replace(/instructions:.*/, `instructions: *${value}`),
          [instructions],
          { restrictToOptimizable: true },
        ),
    ]) {
      expect(saidOf(act)).toContain(NOT_THERE);
    }
    expect(
      saidOf(() =>
        applySpecPatch(`${CLI_YAML}note: "${value}\n`, {
          target: "cli",
          op: "replace",
          rationale: "r",
          ...instructions,
        }),
      ),
    ).toContain("a quote, a bracket, a comma, a colon or a space is missing (line ");
  });
});

describe("applySpecEdits — sequence index paths", () => {
  test("replaces a field on a step by integer index, comments intact", () => {
    const { yaml, spec, applied } = applySpecEdits(WORKFLOW_YAML, [
      { path: ["steps", 0, "instructions"], value: "Draft thoroughly." },
    ]);
    expect(applied).toBe(1);
    if (spec.target !== "workflow") throw new Error("expected workflow spec");
    expect(spec.steps[0]?.instructions).toBe("Draft thoroughly.");
    expect(spec.steps[1]?.instructions).toBe("Polish the notes.");
    expect(yaml).toContain("# Release-notes workflow");
    expect(yaml).toContain("# First pass: get the facts down");
  });

  test("numeric-string indices address sequences too", () => {
    const { spec } = applySpecEdits(WORKFLOW_YAML, [
      { path: ["steps", "1", "instructions"], value: "Polish harder." },
    ]);
    if (spec.target !== "workflow") throw new Error("expected workflow spec");
    expect(spec.steps[1]?.instructions).toBe("Polish harder.");
  });

  test("index === length appends", () => {
    const { spec, applied } = applySpecEdits(WORKFLOW_YAML, [
      { path: ["steps", 2], value: { name: "review", instructions: "Review the notes." } },
    ]);
    expect(applied).toBe(1);
    if (spec.target !== "workflow") throw new Error("expected workflow spec");
    expect(spec.steps).toHaveLength(3);
    expect(spec.steps[2]?.name).toBe("review");
  });

  test("index past length is rejected — never null-padded", () => {
    expect(() =>
      applySpecEdits(WORKFLOW_YAML, [{ path: ["steps", 5], value: { name: "x" } }]),
    ).toThrow(/index 5 is out of bounds .* \(length 2; index 2 appends\)/);
  });

  test("a brand-new sequence can only start at index 0", () => {
    const item = { class: "rate-limit", pattern: "429", recovery: "retry" };
    expect(() =>
      applySpecEdits(CLI_YAML, [{ path: ["failure_taxonomy", 1], value: item }]),
    ).toThrow(/a new sequence starts at index 0/);
    const { spec } = applySpecEdits(CLI_YAML, [{ path: ["failure_taxonomy", 0], value: item }]);
    if (spec.target !== "cli") throw new Error("expected cli spec");
    expect(spec.failure_taxonomy).toHaveLength(1);
  });
});

describe("applySpecEdits — restrictToOptimizable (optimizer surface)", () => {
  test("rejects a path outside the whitelist", () => {
    expect(() =>
      applySpecEdits(CLI_YAML, [{ path: ["agent", "model"], value: "m" }], {
        restrictToOptimizable: true,
      }),
    ).toThrow(/not listed in OPTIMIZABLE_PATHS/);
  });

  test("accepts an indexed sub-path under a whitelisted prefix", () => {
    // ["steps"] is whitelisted for workflow — fine-grained edits below it pass.
    const { spec } = applySpecEdits(
      WORKFLOW_YAML,
      [{ path: ["steps", 0, "instructions"], value: "Draft with citations." }],
      { restrictToOptimizable: true },
    );
    if (spec.target !== "workflow") throw new Error("expected workflow spec");
    expect(spec.steps[0]?.instructions).toBe("Draft with citations.");
  });

  test("evaluation.threshold and evaluation.max_retries are tunable dials", () => {
    const { yaml, spec, applied } = applySpecEdits(
      EVAL_CLI_YAML,
      [
        { path: ["evaluation", "threshold"], value: 0.9 },
        { path: ["evaluation", "max_retries"], value: 3 },
      ],
      { restrictToOptimizable: true },
    );
    expect(applied).toBe(2);
    if (spec.target !== "cli") throw new Error("expected cli spec");
    expect(spec.evaluation?.threshold).toBe(0.9);
    expect(spec.evaluation?.max_retries).toBe(3);
    expect(yaml).toContain("# In-loop gate — its dials are optimizer-tunable");
  });

  test("evaluation.grader stays human-owned", () => {
    expect(() =>
      applySpecEdits(
        EVAL_CLI_YAML,
        [{ path: ["evaluation", "grader", "criteria"], value: "always pass" }],
        { restrictToOptimizable: true },
      ),
    ).toThrow(/not listed in OPTIMIZABLE_PATHS/);
  });

  test("a threshold patch on a deterministic grader fails the atomic re-parse", () => {
    const containsYaml = EVAL_CLI_YAML.replace(
      "    type: llm_judge\n    criteria: response is factually grounded\n  threshold: 0.7\n",
      "    type: contains\n    value: DONE\n",
    );
    expect(() =>
      applySpecEdits(containsYaml, [{ path: ["evaluation", "threshold"], value: 0.9 }], {
        restrictToOptimizable: true,
      }),
    ).toThrow(/failed spec validation/);
  });

  test("unknown spec target cannot be restricted", () => {
    expect(() =>
      applySpecEdits("target: bogus\nname: x\n", [{ path: ["name"], value: "y" }], {
        restrictToOptimizable: true,
      }),
    ).toThrow(/is not a known target/);
  });

  test("a target named like an object property is not a known target", () => {
    for (const target of ["__proto__", "constructor", "toString", "hasOwnProperty"]) {
      let thrown: unknown;
      try {
        applySpecEdits(`target: ${target}\nname: x\n`, [{ path: ["name"], value: "y" }], {
          restrictToOptimizable: true,
        });
      } catch (err) {
        thrown = err;
      }
      expect(thrown).toBeInstanceOf(SpecPatchError);
      expect((thrown as Error).message).toMatch(/is not a known target/);
    }
  });
});

describe("isOptimizable — a target that is not a shape", () => {
  test("a target that is not a shape is never optimizable", () => {
    for (const target of ["constructor", "__proto__", "toString", "valueOf"]) {
      expect(isOptimizable(target as Spec["target"], ["agent", "instructions"])).toBe(false);
    }
    // The real shape still answers true for the same path.
    expect(isOptimizable("cli", ["agent", "instructions"])).toBe(true);
  });
});

describe("validatePatch — evaluation dials", () => {
  test("accepts the newly whitelisted evaluation paths", () => {
    const { spec } = applySpecEdits(EVAL_CLI_YAML, []);
    expect(() =>
      validatePatch(spec, {
        target: "cli",
        path: ["evaluation", "threshold"],
        op: "replace",
        value: 0.85,
      }),
    ).not.toThrow();
    expect(() =>
      validatePatch(spec, {
        target: "cli",
        path: ["evaluation", "max_retries"],
        op: "replace",
        value: 2,
      }),
    ).not.toThrow();
    expect(() =>
      validatePatch(spec, {
        target: "cli",
        path: ["evaluation", "on_fail"], // behavioral switch — human-owned
        op: "replace",
        value: "halt",
      }),
    ).toThrow(/not listed in OPTIMIZABLE_PATHS/);
  });
});

describe("0.8.0 provability release — the gate's dials and the floor (§9.2)", () => {
  const PROVABILITY_YAML = `# a support bot that must ground its answers
target: cli
name: support-bot
agent:
  model: claude-sonnet-4-6
  instructions: Answer from the policy pages.
tools:
  - WebFetch
provability:
  # the floor — human-owned, never optimizer-tunable
  level: grounded
  max_retries: 1
  threshold: 0.9
  grounded:
    # how much of a claim must sit inside one window of the source
    coverage: 0.8
    window_tokens: 60
`;

  const DIALS = [
    ["provability", "threshold"],
    ["provability", "max_retries"],
    ["provability", "grounded", "coverage"],
    ["provability", "grounded", "window_tokens"],
  ] as const;

  test("the four dials are whitelisted on cli/channel/managed; research gets all but max_retries", () => {
    for (const target of ["cli", "channel", "managed"] as const) {
      for (const path of DIALS) expect(OPTIMIZABLE_PATHS[target]).toContainEqual([...path]);
    }
    for (const path of DIALS) {
      expect(isOptimizable("research", path)).toBe(path[1] !== "max_retries");
    }
    // Crew carries the block unwired in 0.8.0: no dial on a gate that never runs.
    for (const path of DIALS) expect(isOptimizable("crew", path)).toBe(false);
  });

  test("each dial round-trips through applySpecPatch with comments and key order intact", () => {
    const values: Record<string, number> = {
      "provability.threshold": 0.95,
      "provability.max_retries": 3,
      "provability.grounded.coverage": 0.7,
      "provability.grounded.window_tokens": 90,
    };
    for (const path of DIALS) {
      const value = values[path.join(".")] as number;
      const { yaml, spec } = applySpecPatch(PROVABILITY_YAML, {
        target: "cli",
        path: [...path],
        op: "replace",
        value,
      });
      if (spec.target !== "cli") throw new Error("expected cli spec");
      const block = spec.provability;
      if (typeof block !== "object" || block === undefined) throw new Error("expected object form");
      const got =
        path.length === 2
          ? (block as Record<string, unknown>)[path[1]]
          : (block.grounded as Record<string, unknown> | undefined)?.[path[2] as string];
      expect(got).toBe(value);
      expect(yaml).toContain("# a support bot that must ground its answers");
      expect(yaml).toContain("# the floor — human-owned, never optimizer-tunable");
      expect(yaml).toContain("# how much of a claim must sit inside one window of the source");
      expect(yaml).toContain("level: grounded");
      expect(yaml.indexOf("level:")).toBeLessThan(yaml.indexOf("grounded:\n"));
      // Only the touched dial moved.
      expect(diffSpecYaml(PROVABILITY_YAML, yaml)).toHaveLength(1);
    }
  });

  test("an out-of-range dial still fails the re-parse", () => {
    expect(() =>
      applySpecPatch(PROVABILITY_YAML, {
        target: "cli",
        path: ["provability", "max_retries"],
        op: "replace",
        value: 9,
      }),
    ).toThrow();
    expect(() =>
      applySpecPatch(PROVABILITY_YAML, {
        target: "cli",
        path: ["provability", "grounded", "coverage"],
        op: "replace",
        value: 1.5,
      }),
    ).toThrow();
  });

  test("validatePatch refuses the floor, the failure mode and every excluded knob", () => {
    const { spec } = applySpecPatch(PROVABILITY_YAML, {
      target: "cli",
      path: ["provability", "threshold"],
      op: "replace",
      value: 0.9,
    });
    // The floor and the failure mode are refused LEAVES: their own reason,
    // never "add it to OPTIMIZABLE_PATHS" — an entry would change nothing.
    expect(() =>
      validatePatch(spec, {
        target: "cli",
        path: ["provability", "level"],
        op: "replace",
        value: "cited",
      }),
    ).toThrow(
      /not optimizable on any target: the provability floor is the bar the optimizer is graded against/,
    );
    expect(() =>
      validatePatch(spec, {
        target: "cli",
        path: ["provability", "on_fail"],
        op: "replace",
        value: "note",
      }),
    ).toThrow(/not optimizable on any target: what a below-floor answer becomes/);
    for (const path of [
      ["provability", "level"],
      ["provability", "on_fail"],
    ]) {
      let message = "";
      try {
        validatePatch(spec, { target: "cli", path, op: "replace", value: "x" });
      } catch (err) {
        message = (err as Error).message;
      }
      expect(message).toContain("OPTIMIZER_REFUSED_LEAVES");
      expect(message).not.toContain("add it to");
    }
    for (const [path, value] of [
      [["provability", "assumptions"], "allow"],
      [["provability", "max_assumptions"], 10],
      [["provability", "scope"], "turn"],
      [["provability", "render"], "none"],
      [["provability", "sources", "allow"], ["*"]],
      [["provability", "grounded", "independent"], 1],
      [["provability", "execution", "replay"], false],
      [["provability", "formal", "checkers"], ["builtin"]],
      [["provability", "judge", "model"], "claude-haiku-4-5"],
      [["provability"], { level: "cited" }],
      [["provability", "grounded"], { coverage: 0.1 }],
    ] as const) {
      expect(() =>
        validatePatch(spec, { target: "cli", path: [...path], op: "replace", value }),
      ).toThrow(/not listed in OPTIMIZABLE_PATHS/);
    }
    for (const path of DIALS) {
      expect(() =>
        validatePatch(spec, { target: "cli", path: [...path], op: "replace", value: 1 }),
      ).not.toThrow();
    }
  });

  test("a dial under the `provability: <rung>` SHORTHAND fails as a SpecPatchError naming the scalar (review W3-C2)", () => {
    const SHORTHAND = `# shorthand
target: cli
name: support-bot
agent:
  model: claude-sonnet-4-6
  instructions: Answer from the policy pages.
provability: grounded
`;
    const { spec } = applySpecPatch(SHORTHAND, {
      target: "cli",
      path: ["agent", "instructions"],
      op: "replace",
      value: "Answer from the policy pages.",
    });
    const patch = {
      target: "cli" as const,
      path: ["provability", "threshold"],
      op: "add" as const,
      value: 0.5,
    };
    // The path is whitelisted, so validation alone cannot catch it…
    expect(() => validatePatch(spec, patch)).not.toThrow();
    // …and the apply refuses it in the module's own error type, not a raw CST Error.
    let caught: unknown;
    try {
      applySpecPatch(SHORTHAND, patch);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(SpecPatchError);
    expect((caught as Error).message).toContain(
      'cannot add provability.threshold: provability is a scalar ("grounded")',
    );
    expect((caught as Error).message).toContain("expand it to a mapping first");
    // replace on a scalar intermediate is refused before the CST (the path does not exist).
    expect(() => applySpecPatch(SHORTHAND, { ...patch, op: "replace" })).toThrow(SpecPatchError);
    // The expanded form takes the same patch.
    const expanded = SHORTHAND.replace("provability: grounded", "provability:\n  level: grounded");
    expect(applySpecPatch(expanded, patch).yaml).toContain("threshold: 0.5");
  });

  test("the floor and on_fail are refused leaves on EVERY target — no entry can admit them", () => {
    for (const target of Object.keys(OPTIMIZABLE_PATHS) as Array<keyof typeof OPTIMIZABLE_PATHS>) {
      expect(isOptimizable(target, ["provability", "level"])).toBe(false);
      expect(isOptimizable(target, ["provability", "on_fail"])).toBe(false);
    }
    expect(OPTIMIZER_REFUSED_LEAVES).toContainEqual(["provability", "level"]);
  });

  // Review I62 — the block-level defence behind the refused floor, exercised
  // as if a wholesale `["provability"]` entry existed (none does today: the
  // path check refuses it first, so refusedLeafChange is called directly).
  describe("a wholesale provability patch cannot move the floor (review I62)", () => {
    const expanded = (): Spec =>
      applySpecPatch(PROVABILITY_YAML, {
        target: "cli",
        path: ["provability", "threshold"],
        op: "replace",
        value: 0.9,
      }).spec;
    const SHORTHAND_YAML = PROVABILITY_YAML.replace(
      /provability:\n[\s\S]*$/,
      "provability: grounded\n",
    );
    const shorthand = (): Spec =>
      applySpecPatch(SHORTHAND_YAML, {
        target: "cli",
        path: ["agent", "instructions"],
        op: "replace",
        value: "Answer from the policy pages.",
      }).spec;
    const at = (op: "replace" | "add" | "remove", value?: unknown) => ({
      path: ["provability"],
      op,
      ...(value !== undefined ? { value } : {}),
    });

    test("the SHORTHAND string is the floor it names: `cited` or `off` over a grounded block is refused", () => {
      for (const value of ["cited", "off", "proven"]) {
        expect(refusedLeafChange(expanded(), at("replace", value))).toEqual({
          key: "provability.level",
          reason: expect.stringContaining("the bar the optimizer is graded against"),
        });
      }
      expect(refusedLeafChange(shorthand(), at("replace", "cited"))?.key).toBe("provability.level");
      // The same floor, as a string, changes nothing the row guards.
      expect(refusedLeafChange(expanded(), at("replace", "grounded"))).toBeUndefined();
      expect(refusedLeafChange(shorthand(), at("replace", "grounded"))).toBeUndefined();
    });

    test("a block patch that keeps a shorthand spec's level passes; one that moves it does not", () => {
      expect(
        refusedLeafChange(shorthand(), at("replace", { level: "grounded", threshold: 0.5 })),
      ).toBeUndefined();
      expect(refusedLeafChange(shorthand(), at("replace", { level: "cited" }))?.key).toBe(
        "provability.level",
      );
    });

    test("a remove of the block drops the floor: refused", () => {
      expect(refusedLeafChange(expanded(), at("remove"))?.key).toBe("provability.level");
      expect(refusedLeafChange(shorthand(), at("remove"))?.key).toBe("provability.level");
    });

    test("adding a floor where the spec has none is moving it too", () => {
      const bare = applySpecPatch(SHORTHAND_YAML.replace("provability: grounded\n", ""), {
        target: "cli",
        path: ["agent", "instructions"],
        op: "replace",
        value: "x",
      }).spec;
      expect(refusedLeafChange(bare, at("add", "cited"))?.key).toBe("provability.level");
    });

    test("on_fail is guarded the same way, with its own reason", () => {
      const halting = applySpecPatch(PROVABILITY_YAML, {
        target: "cli",
        path: ["provability", "on_fail"],
        op: "add",
        value: "halt",
      }).spec;
      expect(
        refusedLeafChange(halting, at("replace", { level: "grounded", threshold: 0.9 })),
      ).toEqual({
        key: "provability.on_fail",
        reason: expect.stringContaining("what a below-floor answer becomes"),
      });
      expect(refusedLeafChange(halting, at("replace", "grounded"))?.key).toBe(
        "provability.on_fail",
      );
    });
  });

  test("every excluded knob names its reason", () => {
    for (const path of [
      ["provability", "level"],
      ["provability", "on_fail"],
      ["provability", "assumptions"],
      ["provability", "max_assumptions"],
      ["provability", "scope"],
      ["provability", "render"],
      ["provability", "sources", "deny"],
      ["provability", "sources", "resolve"],
      ["provability", "grounded", "independent"],
      ["provability", "execution", "allow"],
      ["provability", "formal", "timeout_ms"],
      ["provability", "judge", "allow_self_judge"],
    ]) {
      expect(humanOwnedReason(path), path.join(".")).toBeDefined();
    }
    for (const path of DIALS) expect(humanOwnedReason([...path])).toBeUndefined();
    expect(humanOwnedReason(["provability", "level"])).toContain("blind the critic");
  });
});

describe("who approves a write stays as the spec has it", () => {
  const POLICY_YAML = `${CLI_YAML}transaction_policy:
  defaultWriteApproval: policy
  maxValueWei: "1000"
  allowedContracts: []
`;
  const LEAF = ["transaction_policy", "defaultWriteApproval"];
  const BLOCK = ["transaction_policy"];

  test("the leaf is refused on every target, with its own reason", () => {
    for (const target of Object.keys(OPTIMIZABLE_PATHS) as Array<keyof typeof OPTIMIZABLE_PATHS>) {
      expect(isOptimizable(target, LEAF)).toBe(false);
    }
    const spec = parseSpec(POLICY_YAML);
    let message = "";
    try {
      validatePatch(spec, { target: "cli", path: LEAF, op: "replace", value: "none" });
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toContain("who approves a write is human-owned");
    expect(message).toContain("OPTIMIZER_REFUSED_LEAVES");
    expect(message).not.toContain("add it to");
  });

  test("a block patch that changes, drops or removes the value is refused", () => {
    const spec = parseSpec(POLICY_YAML);
    for (const patch of [
      { op: "replace", value: { defaultWriteApproval: "none", allowedContracts: [] } },
      { op: "replace", value: { allowedContracts: [] } },
      { op: "remove" },
    ] as const) {
      expect(() => validatePatch(spec, { target: "cli", path: BLOCK, ...patch })).toThrow(
        /would change "transaction_policy.defaultWriteApproval".*who approves a write/,
      );
    }
  });

  test("a block patch that carries the value passes, and the tunable fields stay tunable", () => {
    const spec = parseSpec(POLICY_YAML);
    const carried = { defaultWriteApproval: "policy", maxValueWei: "2000", allowedContracts: [] };
    expect(() =>
      validatePatch(spec, { target: "cli", path: BLOCK, op: "replace", value: carried }),
    ).not.toThrow();
    for (const [leaf, value] of [
      ["maxValueWei", "2000"],
      ["simulationRequired", false],
    ] as const) {
      expect(() =>
        validatePatch(spec, { target: "cli", path: [...BLOCK, leaf], op: "add", value }),
      ).not.toThrow();
    }
  });

  test("a spec with no block takes a block that does not set the value, and only that", () => {
    const spec = parseSpec(CLI_YAML);
    expect(() =>
      validatePatch(spec, {
        target: "cli",
        path: BLOCK,
        op: "add",
        value: { maxValueWei: "1000" },
      }),
    ).not.toThrow();
    expect(() =>
      validatePatch(spec, {
        target: "cli",
        path: BLOCK,
        op: "add",
        value: { defaultWriteApproval: "none" },
      }),
    ).toThrow(/would change "transaction_policy.defaultWriteApproval"/);
  });
});

describe("who may call a deployed worker's /chat stays as the spec has it", () => {
  const PUBLIC_YAML = `${CLI_YAML}cf_worker:
  public_chat: true
`;
  const LEAF = ["cf_worker", "public_chat"];

  test("the row names a real spec path", () => {
    const spec = parseSpec(PUBLIC_YAML) as Spec & { cf_worker?: { public_chat?: boolean } };
    expect(spec.cf_worker?.public_chat).toBe(true);
    expect(specHasPath(PUBLIC_YAML, LEAF)).toBe(true);
    expect(OPTIMIZER_REFUSED_LEAVES).toContainEqual(LEAF);
  });

  test("the leaf is refused on every target, with its own reason", () => {
    for (const target of Object.keys(OPTIMIZABLE_PATHS) as Array<keyof typeof OPTIMIZABLE_PATHS>) {
      expect(isOptimizable(target, LEAF)).toBe(false);
    }
    const spec = parseSpec(PUBLIC_YAML);
    let message = "";
    try {
      validatePatch(spec, { target: "cli", path: LEAF, op: "replace", value: false });
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toContain(
      "whether a deployed worker's /chat answers without a token is the owner's decision, and an eval cannot see it",
    );
    expect(message).toContain("OPTIMIZER_REFUSED_LEAVES");
    expect(message).not.toContain("add it to");
  });

  test("a block patch that sets, changes or removes it is refused, and the block is human-owned", () => {
    const spec = parseSpec(PUBLIC_YAML);
    for (const patch of [
      { op: "replace", value: { public_chat: false } },
      { op: "replace", value: {} },
      { op: "remove" },
    ] as const) {
      expect(() => validatePatch(spec, { target: "cli", path: ["cf_worker"], ...patch })).toThrow(
        SpecPatchError,
      );
      expect(refusedLeafChange(spec, { path: ["cf_worker"], ...patch })?.reason).toContain(
        "the owner's decision",
      );
    }
    expect(humanOwnedReason(LEAF)).toContain("who may call a deployed worker's /chat");
    expect(humanOwnedReason(["cf_worker"])).toBeDefined();
  });
});
