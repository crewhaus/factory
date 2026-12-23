/**
 * Item 16 — unit tests for `crewhaus permissions suggest`: ask/deny
 * aggregation from seeded permission + tool_use fixtures, read-only-first
 * ranking, the arg-glob derivation, and the additive settings.json diff/merge.
 */
import { describe, expect, it } from "bun:test";
import { randomBytes } from "node:crypto";
import { parsePermissionsConfig } from "@crewhaus/permission-engine";
import type { RegisteredTool } from "@crewhaus/tool-catalog";
import {
  OPERATIVE_ARG_FIELDS as MATCHER_OPERATIVE_ARG_FIELDS,
  compilePattern,
  matchesPattern,
} from "@crewhaus/tool-permission-matcher";
import { z } from "zod";
import { type SessionEvents, parseJsonlObjects } from "./advise-rules";
import {
  type AskAggregate,
  HOLDS_CONTROL_NOTE,
  MAX_RULE_VALUE_LENGTH,
  OPERATIVE_ARG_FIELDS,
  type SuggestToolLookup,
  aggregateAsks,
  applyToSettingsRoot,
  blanketGrantNote,
  diffForDisplay,
  diffPermissions,
  existingSettingsRules,
  formatSettingsDiff,
  formatSuggestionLines,
  hasUnescapedWildcard,
  patternFor,
  rankSuggestions,
  readOnlyByName,
  skippedSuggestions,
  suggestLookupFromTools,
} from "./permissions-suggest";

function tool(name: string, readOnly: boolean): RegisteredTool {
  return {
    name,
    description: name,
    inputSchema: z.unknown(),
    execute: async () => ({ content: "" }) as never,
    concurrencySafe: false,
    readOnly,
    destructive: false,
    requiresSandbox: false,
    classifyOutput: true,
    scope: "internal",
    requireJustification: false,
  };
}
const TOOL_MAP: Record<string, RegisteredTool> = {
  read: tool("Read", true),
  webFetch: tool("WebFetch", true),
  bash: tool("Bash", false),
  write: tool("Write", false),
};

function jsonl(lines: unknown[]): string {
  return `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`;
}
function line(kind: string, payload: unknown): unknown {
  return { ts: 1, version: 1, kind, payload };
}
function ask(toolName: string, outcome: "approved" | "denied"): unknown {
  return line("permission", { toolName, decision: "ask", askOutcome: outcome });
}
function toolUse(name: string, input: unknown): unknown {
  return line("tool_use", { id: "toolu_1", name, input });
}
function session(sessionId: string, lines: unknown[]): SessionEvents {
  return { sessionId, objects: parseJsonlObjects(jsonl(lines)) };
}

// -------- F3: operative-arg-field single source of truth --------

describe("OPERATIVE_ARG_FIELDS (F3 — no silent desync)", () => {
  it("is the SAME map the matcher exports (single source of truth)", () => {
    // permissions-suggest re-exports the matcher's map, so a future matcher
    // edit can never silently desync the suggested pattern's target field.
    expect(OPERATIVE_ARG_FIELDS).toBe(MATCHER_OPERATIVE_ARG_FIELDS);
    expect(OPERATIVE_ARG_FIELDS).toEqual(MATCHER_OPERATIVE_ARG_FIELDS);
  });
});

// -------- aggregation --------

describe("aggregateAsks", () => {
  it("counts ask outcomes per tool and skips allow/deny decisions", () => {
    const s = session("sess_00000000000000aa", [
      ask("Read", "approved"),
      ask("Read", "approved"),
      ask("Read", "approved"),
      line("permission", { toolName: "Read", decision: "allow", askOutcome: null }),
      ask("Bash", "denied"),
      ask("Bash", "denied"),
    ]);
    const agg = aggregateAsks([s]);
    expect(agg.get("Read")).toMatchObject({ asks: 3, approved: 3, denied: 0 });
    expect(agg.get("Bash")).toMatchObject({ asks: 2, approved: 0, denied: 2 });
  });

  it("derives operative-arg samples from adjacent tool_use inputs", () => {
    const s = session("sess_00000000000000bb", [
      toolUse("Bash", { command: "git status" }),
      toolUse("Bash", { command: "git status" }), // dup — deduped
      ask("Bash", "approved"),
      ask("Bash", "approved"),
      ask("Bash", "approved"),
    ]);
    const agg = aggregateAsks([s]);
    expect(agg.get("Bash")?.argSamples).toEqual(["git status"]);
  });

  it("drops tools that only produced tool_use samples but never prompted", () => {
    const s = session("sess_00000000000000cc", [toolUse("Read", { path: "/a" })]);
    expect(aggregateAsks([s]).has("Read")).toBe(false);
  });

  it("tolerates old-vintage logs with no permission lines", () => {
    const s = session("sess_00000000000000dd", [line("assistant_message", { text: "hi" })]);
    expect(aggregateAsks([s]).size).toBe(0);
  });
});

// -------- 0.7.1: reading a call the way the matcher reads it --------

describe("aggregateAsks with the tools' own declarations (permission-integration#8)", () => {
  function declared(
    name: string,
    operativeArgs: RegisteredTool["operativeArgs"],
    shape: z.ZodRawShape,
    extra: Partial<RegisteredTool> = {},
  ): RegisteredTool {
    return {
      ...tool(name, false),
      inputSchema: z.object(shape) as never,
      ...(operativeArgs !== undefined ? { operativeArgs } : {}),
      ...extra,
    };
  }
  const TOOLS = {
    removePath: declared("RemovePath", [{ field: "path", kind: "path" }], {
      path: z.string(),
      recursive: z.boolean().optional(),
    }),
    httpRequest: declared("HttpRequest", [{ field: "url", kind: "url" }], {
      url: z.string(),
      method: z.string().optional(),
    }),
    copyPath: declared(
      "CopyPath",
      [
        { field: "source", kind: "path" },
        { field: "destination", kind: "path" },
      ],
      { source: z.string(), destination: z.string() },
    ),
    clipboardWrite: declared("ClipboardWrite", [], { text: z.string() }),
    kvSet: declared(
      "KvSet",
      [
        { field: "stateDir", kind: "path", default: ".crewhaus/state", relocates: true },
        { field: "key", kind: "id", within: "namespace" },
      ],
      { namespace: z.string(), key: z.string(), stateDir: z.string().optional() },
    ),
    emailSend: declared(
      "EmailSend",
      [{ field: "to", kind: "recipient" }],
      { to: z.string(), body: z.string() },
      { requireJustification: true },
    ),
  };
  const lookup = suggestLookupFromTools(TOOLS);
  const asked = (name: string, ...inputs: unknown[]) =>
    session("sess_00000000000000ee", [
      ...inputs.map((i) => toolUse(name, i)),
      ask(name, "approved"),
      ask(name, "approved"),
      ask(name, "approved"),
    ]);
  const aggFor = (name: string, ...inputs: unknown[]) =>
    aggregateAsks([asked(name, ...inputs)], lookup).get(name) as AskAggregate;

  it("scopes on the declared field, in the canonical form the matcher compares", () => {
    const rm = aggFor("RemovePath", { path: "./build/../build/cache", recursive: true });
    expect(patternFor(rm)).toBe("RemovePath(build/cache)");
    expect(blanketGrantNote(rm)).toBeUndefined();
    const http = aggFor("HttpRequest", { url: "HTTPS://API.example.com", method: "DELETE" });
    expect(patternFor(http)).toBe("HttpRequest(https://api.example.com/)");
  });

  it("a store the calls left out does not turn a key-scoped proposal into a blanket one (C004)", () => {
    // The store's default is read by a deny or ask only; an allow — what this
    // proposes — is about the key, which is where these calls all acted.
    const kv = aggFor("KvSet", { namespace: "scratch", key: "a" });
    expect(patternFor(kv)).toBe("KvSet(scratch/a)");
    expect(blanketGrantNote(kv)).toBeUndefined();
    // A call that names the store is two places, as before.
    const moved = aggFor("KvSet", { namespace: "scratch", key: "a", stateDir: "elsewhere" });
    expect(blanketGrantNote(moved)).toContain("more than one place");
  });

  it("strips the justification the runtime strips before parsing", () => {
    const mail = aggFor("EmailSend", {
      to: "ops@example.com",
      body: "hi",
      justification: "the weekly report the operator asked for",
    });
    expect(patternFor(mail)).toBe("EmailSend(ops@example.com)");
  });

  it("gives every reason a proposal cannot be scoped, as a BLANKET GRANT line", () => {
    const cases: Array<[AskAggregate, string]> = [
      [aggFor("RemovePath", { path: "a" }, { path: "b" }), "2 different places"],
      [aggFor("RemovePath", { path: "../outside" }), "cannot name (outside the workspace"],
      [aggFor("RemovePath", { nope: 1 }), "no longer fits the tool's input"],
      [aggFor("CopyPath", { source: "a", destination: "b" }), "more than one place"],
      [aggFor("ClipboardWrite", { text: "x" }), "has no argument that decides where it acts"],
      [aggFor("mcp__srv__delete", { id: "1" }), "does not declare which argument"],
      [aggFor("HttpRequest", { url: "not a url" }), "cannot name"],
    ];
    for (const [agg, reason] of cases) {
      expect({ tool: agg.toolName, pattern: patternFor(agg) }).toEqual({
        tool: agg.toolName,
        pattern: agg.toolName,
      });
      expect(blanketGrantNote(agg)).toContain(
        `BLANKET GRANT: this allows every ${agg.toolName} call`,
      );
      expect(blanketGrantNote(agg)).toContain(reason);
    }
  });

  it("a call that stands for every value is not proposed as a literal rule (final review)", () => {
    // KvList's prefix lists every key that starts with it. Escaped as a
    // literal, `KvList(scratch/a\*)` would never fire for the call it came
    // from, so the proposal is a bare grant that says why.
    const list = declared(
      "KvList",
      [
        { field: "stateDir", kind: "path", default: ".crewhaus/state", relocates: true },
        { field: "prefix", kind: "id", within: "namespace", default: "*", prefix: true },
      ],
      { namespace: z.string(), prefix: z.string().optional(), stateDir: z.string().optional() },
    );
    const logs = declared(
      "EvmGetLogs",
      [{ field: "address", kind: "id", within: "chainId", default: "*" }],
      { chainId: z.string(), address: z.string().optional() },
    );
    const glob = declared("Glob", [{ field: "pattern", kind: "path", glob: true }], {
      pattern: z.string(),
    });
    const withLists = suggestLookupFromTools({
      ...TOOLS,
      kvList: list,
      evmGetLogs: logs,
      glob,
    });
    for (const [name, input] of [
      ["KvList", { namespace: "scratch", prefix: "a" }],
      ["KvList", { namespace: "scratch" }],
      ["EvmGetLogs", { chainId: "1" }],
      ["Glob", { pattern: "src/*.ts" }],
    ] as const) {
      const agg = aggregateAsks([asked(name, input)], withLists).get(name) as AskAggregate;
      expect({ name, input, pattern: patternFor(agg) }).toEqual({ name, input, pattern: name });
      expect(blanketGrantNote(agg)).toContain("every value at once");
    }
    // One named value is still scoped.
    const one = aggregateAsks(
      [asked("EvmGetLogs", { chainId: "1", address: "0xab" })],
      withLists,
    ).get("EvmGetLogs") as AskAggregate;
    expect(patternFor(one)).toBe("EvmGetLogs(1/0xab)");
  });

  it("a proposal for a shell line grants the calls it came from, and no other line", () => {
    // Bash reads its command command by command (0.7.1): an allow must match
    // each, or be the exact line. A proposal is that exact line, escaped.
    const bash = declared("Bash", [{ field: "command", kind: "command", shell: true }], {
      command: z.string(),
    });
    const shellLookup = suggestLookupFromTools({ bash });
    const lines = [
      "git status && git log",
      "git status;",
      "echo `date`",
      "npm test 2>&1 | tail -5",
    ];
    for (const command of lines) {
      const agg = aggregateAsks([asked("Bash", { command })], shellLookup).get(
        "Bash",
      ) as AskAggregate;
      const pattern = patternFor(agg);
      expect({ command, scoped: pattern !== "Bash" }).toEqual({ command, scoped: true });
      const values = [{ kind: "command" as const, canonical: [command], shell: true }];
      expect({
        command,
        grants: matchesPattern(
          compilePattern(pattern),
          "Bash",
          { command },
          { operativeValues: values },
        ),
      }).toEqual({ command, grants: true });
      const longer = [
        { kind: "command" as const, canonical: [`${command}\nrm -rf build`], shell: true },
      ];
      expect(matchesPattern(compilePattern(pattern), "Bash", {}, { operativeValues: longer })).toBe(
        false,
      );
    }
    // A line holding a control character (a here-document's newline) is no rule value.
    const multiLine = aggregateAsks(
      [asked("Bash", { command: "cat <<EOF\nx\nEOF" })],
      shellLookup,
    ).get("Bash") as AskAggregate;
    expect(multiLine.unscoped).toContain("holds-control");
    expect(multiLine.argSamples).toEqual([]);
    // Without a declaration, the tool named Bash reads the same way.
    const legacy = aggregateAsks([asked("Bash", { command: "git status && git log" })]).get(
      "Bash",
    ) as AskAggregate;
    expect(patternFor(legacy)).toBe("Bash(git status && git log)");
  });

  it("a value its own rule would not match is proposed as a bare grant, and says why", () => {
    // A declared url that does not parse keeps no canonical spelling an
    // allow could read, so the rule `HttpRequest(<value>)` never fires.
    const agg = aggFor("HttpRequest", { url: "https://u@example.com/x" });
    expect(patternFor(agg)).toBe("HttpRequest");
    expect(blanketGrantNote(agg)).toContain("its own rule would not match");
  });

  it("rankSuggestions carries the BLANKET GRANT line into a bare allow's evidence", () => {
    const aggs = aggregateAsks([asked("ClipboardWrite", { text: "x" })], lookup);
    const [grant] = rankSuggestions(aggs, new Map());
    expect(grant?.rule.pattern).toBe("ClipboardWrite");
    expect(grant?.evidence.some((l) => l.startsWith("BLANKET GRANT"))).toBe(true);
  });

  it("without a lookup, only the matcher's legacy name table is known", () => {
    const bash = aggregateAsks([asked("Bash", { command: "git status" })]).get("Bash");
    expect(patternFor(bash as AskAggregate)).toBe("Bash(git status)");
    const rm = aggregateAsks([asked("RemovePath", { path: "build" })]).get("RemovePath");
    expect(patternFor(rm as AskAggregate)).toBe("RemovePath");
    expect(blanketGrantNote(rm as AskAggregate)).toContain("does not declare");
  });

  describe("a recorded call whose value holds a control, bidirectional-text or other invisible character", () => {
    const shellBash = declared("Bash", [{ field: "command", kind: "command", shell: true }], {
      command: z.string(),
    });
    const readings: Array<[string, SuggestToolLookup | undefined]> = [
      ["the matcher's name table", undefined],
      ["the tool's own declaration", suggestLookupFromTools({ bash: shellBash })],
    ];
    const values = [
      ["a here-document", "cat <<EOF\nx\nEOF"],
      ["a tab", "printf a\tb"],
      ["an escape sequence", "echo a\u001b[2Jb"],
      ["a bidirectional override", "echo a\u202eb"],
      ["a zero-width space", "echo a\u200bb"],
      ["a line separator", "echo a\u2028b"],
      ["a tag character", "echo a\u{E0041}b"],
      ["a Hangul filler", "echo a\u3164b"],
      ["a combining grapheme joiner", "echo a\u034Fb"],
      ["a Hangul choseong filler", "echo a\u115Fb"],
      ["a variation selector above U+FE0F", "echo a\u{E0100}b"],
      ["an unassigned tag-plane character", "echo a\u{E0080}b"],
    ];
    for (const [label, bashLookup] of readings) {
      for (const [what, command] of values) {
        it(`gets no allow at all, scoped or for the whole tool, and is named (${what}, ${label})`, () => {
          const aggs = aggregateAsks(
            [asked("Bash", { command }, { command }, { command })],
            bashLookup,
          );
          const agg = aggs.get("Bash") as AskAggregate;
          expect(agg.approved).toBe(3);
          expect(agg.unscoped).toContain("holds-control");
          const suggestions = rankSuggestions(aggs, new Map([["Bash", false]]));
          expect(suggestions.filter((g) => g.rule.type === "alwaysAllow")).toEqual([]);
          const skipped = skippedSuggestions(aggs);
          expect(skipped).toEqual([
            { toolName: "Bash", reason: "holds-control", note: HOLDS_CONTROL_NOTE },
          ]);
          expect(JSON.stringify(skipped).includes(command)).toBe(false);
        });
      }
    }

    it("a credential among such calls is named first", () => {
      const token = ["tok", "en", randomBytes(16).toString("hex")].join("");
      const aggs = aggregateAsks([
        asked(
          "Bash",
          { command: `curl -H "Authorization: Bearer ${token}" https://x.test` },
          { command: "cat <<EOF\nx\nEOF" },
          { command: "git status" },
        ),
      ]);
      expect(skippedSuggestions(aggs).map((s) => s.reason)).toEqual(["carries-credential"]);
    });

    it("a tool with no such value keeps its scoped allow", () => {
      const aggs = aggregateAsks([asked("Bash", { command: "git status" })]);
      const [grant] = rankSuggestions(aggs, new Map());
      expect(grant?.rule).toEqual({
        type: "alwaysAllow",
        pattern: "Bash(git status)",
        source: "settings",
      });
      expect(skippedSuggestions(aggs)).toEqual([]);
    });
  });

  describe("a recorded call that carries a credential", () => {
    // Built at runtime from parts, so no credential-shaped literal is committed.
    const token = ["tok", "en", randomBytes(16).toString("hex")].join("");
    const credentialCommand = `curl -H "Authorization: Bearer ${token}" https://x.test`;
    const plainCommand = 'curl -H "Accept: text/plain" https://x.test';
    const shellBash = declared("Bash", [{ field: "command", kind: "command", shell: true }], {
      command: z.string(),
    });
    const readings: Array<[string, SuggestToolLookup | undefined]> = [
      ["the matcher's name table", undefined],
      ["the tool's own declaration", suggestLookupFromTools({ bash: shellBash })],
    ];

    for (const [label, bashLookup] of readings) {
      it(`gets no allow rule, and no report names its value (${label})`, () => {
        const aggs = aggregateAsks(
          [asked("Bash", { command: credentialCommand }, { command: credentialCommand })],
          bashLookup,
        );
        const agg = aggs.get("Bash") as AskAggregate;
        expect(agg.asks).toBe(3);
        expect(agg.unscoped).toContain("carries-credential");
        expect(agg.argSamples.some((v) => v.includes(token))).toBe(false);

        const suggestions = rankSuggestions(aggs, new Map([["Bash", false]]));
        expect(
          suggestions.filter((g) => g.toolName === "Bash" && g.rule.type === "alwaysAllow"),
        ).toEqual([]);
        const skipped = skippedSuggestions(aggs);
        expect(skipped).toHaveLength(1);
        expect(skipped[0]?.toolName).toBe("Bash");
        expect(skipped[0]?.reason).toBe("carries-credential");
        expect(skipped[0]?.note).toContain("carried a credential");

        const diff = diffPermissions([], suggestions);
        const shown = [
          JSON.stringify({ suggestions, skipped, diff }),
          formatSuggestionLines(suggestions).join("\n"),
          formatSettingsDiff(diff).join("\n"),
          JSON.stringify(applyToSettingsRoot({}, diff.merged)),
          blanketGrantNote(agg) ?? "",
        ];
        for (const text of shown) expect(text.includes(token)).toBe(false);
      });
    }

    it("a call that carries none still gets its scoped rule", () => {
      // A control: it passes without the screen too, and fails if the screen
      // reaches a header that names no credential.
      const aggs = aggregateAsks(
        [asked("Bash", { command: plainCommand })],
        suggestLookupFromTools({ bash: shellBash }),
      );
      const [grant] = rankSuggestions(aggs, new Map());
      expect(grant?.rule.type).toBe("alwaysAllow");
      expect(grant?.rule.pattern.startsWith("Bash(curl")).toBe(true);
      expect(skippedSuggestions(aggs)).toEqual([]);
    });

    it("one such call among plain ones leaves the tool with no allow at all", () => {
      const aggs = aggregateAsks(
        [
          asked(
            "Bash",
            { command: credentialCommand },
            { command: plainCommand },
            { command: "git status" },
          ),
        ],
        suggestLookupFromTools({ bash: shellBash }),
      );
      expect(aggs.get("Bash")?.unscoped).toContain("carries-credential");
      const suggestions = rankSuggestions(aggs, new Map());
      expect(suggestions.filter((g) => g.rule.type === "alwaysAllow")).toEqual([]);
      expect(skippedSuggestions(aggs).map((k) => k.toolName)).toEqual(["Bash"]);
      expect(JSON.stringify(suggestions).includes(token)).toBe(false);
    });

    it("recurring denials of such a call are still tightened, for the whole tool", () => {
      const denied = session("sess_00000000000000ed", [
        toolUse("Bash", { command: credentialCommand }),
        ask("Bash", "denied"),
        ask("Bash", "denied"),
        ask("Bash", "denied"),
      ]);
      const aggs = aggregateAsks([denied], suggestLookupFromTools({ bash: shellBash }));
      const suggestions = rankSuggestions(aggs, new Map());
      expect(suggestions).toHaveLength(1);
      expect(suggestions[0]?.rule).toEqual({
        type: "alwaysAsk",
        pattern: "Bash",
        source: "settings",
      });
      expect(skippedSuggestions(aggs)).toEqual([]);
      expect(JSON.stringify(suggestions).includes(token)).toBe(false);
    });

    describe("a call whose value cannot be narrowed", () => {
      const password = randomBytes(12).toString("hex");
      const twoUrls = declared(
        "UrlCopy",
        [
          { field: "source", kind: "url" },
          { field: "target", kind: "url" },
        ],
        { source: z.string(), target: z.string() },
      );
      const httpGet = declared("HttpGet", [{ field: "url", kind: "url" }], { url: z.string() });
      const strictBash: RegisteredTool = {
        ...tool("StrictBash", false),
        inputSchema: z.object({ command: z.string() }).strict() as never,
        operativeArgs: [{ field: "command", kind: "command", shell: true }],
      };
      const apiCall = declared(
        "ApiCall",
        [
          { field: "baseUrl", kind: "url", service: "baseUrl" },
          { field: "next", kind: "url" },
        ],
        { baseUrl: z.string().optional(), next: z.string() },
      );
      const narrowLookup = suggestLookupFromTools({
        bash: shellBash,
        twoUrls,
        httpGet,
        strictBash,
        apiCall,
      });
      const padded = `curl -H "Authorization: Bearer ${token}" https://x.test/${"a".repeat(MAX_RULE_VALUE_LENGTH)}`;
      const shapes: ReadonlyArray<readonly [string, string, unknown, string]> = [
        ["a parenthesis", "Bash", { command: `${credentialCommand}/(a)` }, token],
        [
          "several places",
          "UrlCopy",
          { source: `https://x.test/a?access_token=${token}`, target: "https://x.test/b" },
          token,
        ],
        ["a value over the cap", "Bash", { command: padded }, token],
        ["a userinfo URL", "HttpGet", { url: `https://u:${password}@x.test/a` }, password],
        [
          "an input that does not parse",
          "StrictBash",
          { command: credentialCommand, extra: 1 },
          token,
        ],
        [
          "a call that leaves its API out",
          "ApiCall",
          { next: `https://x.test/a?access_token=${token}` },
          token,
        ],
      ];

      for (const [what, name, input, secret] of shapes) {
        it(`gets no allow at all, and no report holds its credential (${what})`, () => {
          const aggs = aggregateAsks([asked(name, input, input, input)], narrowLookup);
          const agg = aggs.get(name) as AskAggregate;
          expect(agg.approved).toBe(3);
          const suggestions = rankSuggestions(aggs, new Map([[name, false]]));
          expect(
            suggestions.filter((g) => g.toolName === name && g.rule.type === "alwaysAllow"),
          ).toEqual([]);
          const skipped = skippedSuggestions(aggs);
          expect(skipped.map((k) => [k.toolName, k.reason])).toEqual([
            [name, "carries-credential"],
          ]);
          const shown = [
            JSON.stringify([...aggs.values()]),
            JSON.stringify(suggestions),
            JSON.stringify(skipped),
            formatSuggestionLines(suggestions).join("\n"),
            formatSettingsDiff(diffPermissions([], suggestions)).join("\n"),
            blanketGrantNote(agg) ?? "",
          ];
          for (const text of shown) expect(text.includes(secret)).toBe(false);
        });
      }

      it("gets no allow at all through the matcher's name table either", () => {
        const input = { command: `${credentialCommand}/(a)` };
        const aggs = aggregateAsks([asked("Bash", input, input, input)]);
        const suggestions = rankSuggestions(aggs, new Map([["Bash", false]]));
        expect(suggestions.filter((g) => g.rule.type === "alwaysAllow")).toEqual([]);
        expect(skippedSuggestions(aggs).map((k) => [k.toolName, k.reason])).toEqual([
          ["Bash", "carries-credential"],
        ]);
        expect(JSON.stringify([...aggs.values(), ...suggestions]).includes(token)).toBe(false);
      });
    });
  });

  describe("an existing rule that holds a credential", () => {
    const token = ["tok", "en", randomBytes(16).toString("hex")].join("");
    const pattern = `Bash(curl -H "Authorization: Bearer ${token}" https://x.test)`;
    const root = {
      hooks: { kept: true },
      permissions: {
        rules: [
          { type: "alwaysAllow", pattern },
          { type: "alwaysAsk", pattern: "Write(notes/a.md)" },
        ],
      },
    };
    const aggs = aggregateAsks([asked("Bash", { command: "git status" })]);
    const suggestions = rankSuggestions(aggs, new Map([["Bash", false]]));

    it("is shown by its type and tool name only, and --apply keeps it as it is", () => {
      const diff = diffPermissions(existingSettingsRules(root), suggestions);
      expect(diff.additions).toEqual([{ type: "alwaysAllow", pattern: "Bash(git status)" }]);
      const lines = formatSettingsDiff(diff);
      expect(lines).toContain("    alwaysAllow Bash(… holds a credential)");
      expect(lines).toContain('    { type: alwaysAsk, pattern: "Write(notes/a.md)" }');
      expect(lines.join("\n").includes(token)).toBe(false);

      const view = diffForDisplay(diff);
      expect(view.merged).toBeNull();
      expect(view.withheldRules).toBe(1);
      expect(view.additions).toEqual(diff.additions);
      expect(JSON.stringify(view).includes(token)).toBe(false);

      const written = applyToSettingsRoot(root, diff.merged) as {
        permissions: { rules: unknown[] };
      };
      expect(written.permissions.rules).toContainEqual({ type: "alwaysAllow", pattern });
      expect(written.permissions.rules).toHaveLength(3);
    });

    it("a new rule that holds one is shown the same way, marked new", () => {
      const diff = {
        additions: [{ type: "alwaysAllow" as const, pattern }],
        alreadyPresent: [],
        merged: [{ type: "alwaysAllow" as const, pattern }],
      };
      expect(formatSettingsDiff(diff)).toContain("  + alwaysAllow Bash(… holds a credential)");
      const odd = { type: "alwaysDeny" as const, pattern: `not a tool name(Bearer ${token})` };
      const withOdd = { additions: [], alreadyPresent: [], merged: [odd] };
      expect(formatSettingsDiff(withOdd)).toContain("    alwaysDeny (… holds a credential)");
    });

    it("a rule whose tool part holds the credential is shown by its type alone", () => {
      const sk = ["sk", "ant", "api03", randomBytes(16).toString("hex")].join("-");
      const ghp = ["gh", "p_", randomBytes(18).toString("hex")].join("");
      const diff = diffPermissions(
        existingSettingsRules({
          permissions: {
            rules: [
              { type: "alwaysAllow", pattern: sk },
              { type: "alwaysDeny", pattern: `${ghp}(x)` },
            ],
          },
        }),
        [],
      );
      const lines = formatSettingsDiff(diff);
      expect(lines).toContain("    alwaysAllow (… holds a credential)");
      expect(lines).toContain("    alwaysDeny (… holds a credential)");
      const text = lines.join("\n");
      expect(text.includes(sk)).toBe(false);
      expect(text.includes(ghp)).toBe(false);
    });

    it("a diff with no such rule is its own view", () => {
      const plain = {
        permissions: { rules: [{ type: "alwaysAsk", pattern: "Write(notes/a.md)" }] },
      };
      const diff = diffPermissions(existingSettingsRules(plain), suggestions);
      const view = diffForDisplay(diff);
      expect(view).toEqual(diff);
      expect(Object.hasOwn(view, "withheldRules")).toBe(false);
      expect(Object.keys(view)).toEqual(["additions", "alreadyPresent", "merged"]);
    });

    it("a rule that names a flag holding no credential stays in the view", () => {
      const pattern = "Bash(wrangler deploy --env production)";
      const withEnv = { permissions: { rules: [{ type: "alwaysAllow", pattern }] } };
      const diff = diffPermissions(existingSettingsRules(withEnv), suggestions);
      const view = diffForDisplay(diff);
      expect(view.merged).toContainEqual({ type: "alwaysAllow", pattern });
      expect(Object.hasOwn(view, "withheldRules")).toBe(false);
      expect(formatSettingsDiff(diff).join("\n")).toContain(pattern);
    });
  });

  it("a value longer than the rule-value cap is not representable and is never sampled", () => {
    const shellBash = declared("Bash", [{ field: "command", kind: "command", shell: true }], {
      command: z.string(),
    });
    const lookup = suggestLookupFromTools({ bash: shellBash });
    const atCap = `echo ${"a".repeat(MAX_RULE_VALUE_LENGTH - "echo ".length)}`;
    expect(atCap).toHaveLength(MAX_RULE_VALUE_LENGTH);
    const fits = aggregateAsks([asked("Bash", { command: atCap })], lookup).get("Bash");
    expect(fits?.argSamples).toEqual([atCap]);
    expect(fits?.unscoped ?? []).toEqual([]);

    const overCap = `${atCap}a`;
    const over = aggregateAsks([asked("Bash", { command: overCap })], lookup).get("Bash");
    expect(over?.unscoped).toEqual(["not-representable"]);
    expect(over?.argSamples).toEqual([]);
  });
});

// -------- pattern derivation --------

describe("patternFor", () => {
  it("emits a tool+arg glob for a single recurring operative value", () => {
    expect(
      patternFor({ toolName: "Bash", asks: 3, approved: 3, denied: 0, argSamples: ["git status"] }),
    ).toBe("Bash(git status)");
  });
  it("emits a bare tool glob when inputs varied", () => {
    expect(
      patternFor({ toolName: "Bash", asks: 3, approved: 3, denied: 0, argSamples: ["a", "b"] }),
    ).toBe("Bash");
  });
  it("emits a bare tool glob for a tool with no operative field", () => {
    expect(patternFor({ toolName: "Todo", asks: 3, approved: 3, denied: 0, argSamples: [] })).toBe(
      "Todo",
    );
  });

  // F2 — the suggested rule must match ONLY the literal approved value; the
  // matcher treats `*`/`?` in an arg-glob as widening wildcards.
  it("a rule from an approved literal does NOT match unapproved siblings", () => {
    const pattern = patternFor({
      toolName: "Bash",
      asks: 3,
      approved: 3,
      denied: 0,
      argSamples: ["npm run test:foo"],
    });
    const compiled = compilePattern(pattern);
    expect(matchesPattern(compiled, "Bash", { command: "npm run test:foo" })).toBe(true);
    expect(matchesPattern(compiled, "Bash", { command: "npm run test:bar" })).toBe(false);
  });

  it("escapes glob metacharacters so a value with `*` matches only itself", () => {
    const pattern = patternFor({
      toolName: "Bash",
      asks: 3,
      approved: 3,
      denied: 0,
      argSamples: ["npm run test:*"],
    });
    // The emitted glob is escaped — no bare wildcard survives.
    expect(hasUnescapedWildcard(pattern)).toBe(false);
    const compiled = compilePattern(pattern);
    // Must NOT widen to an unapproved sibling…
    expect(matchesPattern(compiled, "Bash", { command: "npm run test:PRODUCTION-DELETE" })).toBe(
      false,
    );
    // …but must still match the literal value the human approved.
    expect(matchesPattern(compiled, "Bash", { command: "npm run test:*" })).toBe(true);
  });

  it("escapes a `?` metacharacter too", () => {
    const pattern = patternFor({
      toolName: "Read",
      asks: 3,
      approved: 3,
      denied: 0,
      argSamples: ["/tmp/a?b"],
    });
    const compiled = compilePattern(pattern);
    expect(matchesPattern(compiled, "Read", { file_path: "/tmp/aXb" })).toBe(false);
    expect(matchesPattern(compiled, "Read", { file_path: "/tmp/a?b" })).toBe(true);
  });

  it("falls back to a bare tool glob when the value contains a paren (unrepresentable)", () => {
    // `(`/`)` break the matcher's Tool(arg) split, which is not escape-aware —
    // a bare tool glob is safer than a misparsing rule.
    expect(
      patternFor({ toolName: "Bash", asks: 3, approved: 3, denied: 0, argSamples: ["echo (hi)"] }),
    ).toBe("Bash");
  });
});

describe("hasUnescapedWildcard (F2 review annotation)", () => {
  it("detects a bare wildcard", () => {
    expect(hasUnescapedWildcard("Bash(git *)")).toBe(true);
    expect(hasUnescapedWildcard("Bash(a?b)")).toBe(true);
  });
  it("ignores an escaped metacharacter and plain literals", () => {
    expect(hasUnescapedWildcard("Bash(npm run test:\\*)")).toBe(false);
    expect(hasUnescapedWildcard("Bash(git status)")).toBe(false);
    expect(hasUnescapedWildcard("Read")).toBe(false);
  });
});

// -------- ranking --------

describe("rankSuggestions", () => {
  const readOnly = readOnlyByName(TOOL_MAP);

  it("proposes alwaysAllow for 100%-approved recurring asks, read-only first", () => {
    const agg = aggregateAsks([
      session("sess_00000000000000aa", [
        ...Array.from({ length: 4 }, () => ask("Bash", "approved")), // not read-only, more asks
        ...Array.from({ length: 3 }, () => ask("Read", "approved")), // read-only
      ]),
    ]);
    const suggestions = rankSuggestions(agg, readOnly);
    expect(suggestions.map((s) => s.toolName)).toEqual(["Read", "Bash"]); // read-only first
    expect(suggestions.every((s) => s.rule.type === "alwaysAllow")).toBe(true);
    expect(suggestions[0]?.rule.source).toBe("settings");
  });

  it("does NOT grant a tool with any denial; proposes alwaysAsk tightening instead", () => {
    const agg = aggregateAsks([
      session("sess_00000000000000bb", [
        ask("Write", "approved"),
        ask("Write", "denied"),
        ask("Write", "denied"),
      ]),
    ]);
    const suggestions = rankSuggestions(agg, readOnly);
    expect(suggestions).toHaveLength(1);
    expect(suggestions[0]).toMatchObject({ reason: "recurring-denied" });
    expect(suggestions[0]?.rule.type).toBe("alwaysAsk");
  });

  it("respects the minAsks threshold", () => {
    const agg = aggregateAsks([
      session("sess_00000000000000cc", [ask("Read", "approved"), ask("Read", "approved")]),
    ]);
    expect(rankSuggestions(agg, readOnly)).toEqual([]);
  });

  it("carries evidence counts on every suggestion", () => {
    const agg = aggregateAsks([
      session(
        "sess_00000000000000dd",
        Array.from({ length: 3 }, () => ask("Read", "approved")),
      ),
    ]);
    const [s] = rankSuggestions(agg, readOnly);
    expect(s?.evidence.some((e) => e.includes("3/3"))).toBe(true);
  });
});

// -------- settings.json diff + merge --------

describe("existingSettingsRules", () => {
  it("reads the buildRuleSet-shaped permissions.rules", () => {
    const root = {
      permissions: { rules: [{ type: "alwaysAllow", pattern: "Read" }] },
      hooks: { foo: 1 },
    };
    expect(existingSettingsRules(root)).toEqual([{ type: "alwaysAllow", pattern: "Read" }]);
  });
  it("returns [] for a missing/foreign settings root", () => {
    expect(existingSettingsRules(undefined)).toEqual([]);
    expect(existingSettingsRules({ hooks: {} })).toEqual([]);
  });
});

describe("diffPermissions", () => {
  const readOnly = readOnlyByName(TOOL_MAP);
  const suggestions = rankSuggestions(
    aggregateAsks([
      session(
        "sess_00000000000000aa",
        Array.from({ length: 3 }, () => ask("Read", "approved")),
      ),
    ]),
    readOnly,
  );

  it("adds new rules and reports already-present ones as no-ops", () => {
    const diff = diffPermissions([{ type: "alwaysAllow", pattern: "Read" }], suggestions);
    expect(diff.additions).toEqual([]);
    expect(diff.alreadyPresent).toEqual([{ type: "alwaysAllow", pattern: "Read" }]);
    expect(diff.merged).toEqual([{ type: "alwaysAllow", pattern: "Read" }]);
  });

  it("appends additions after existing rules", () => {
    const diff = diffPermissions([{ type: "alwaysDeny", pattern: "Bash(rm**)" }], suggestions);
    expect(diff.additions).toEqual([{ type: "alwaysAllow", pattern: "Read" }]);
    expect(diff.merged).toEqual([
      { type: "alwaysDeny", pattern: "Bash(rm**)" },
      { type: "alwaysAllow", pattern: "Read" },
    ]);
  });

  it("formats a +/context settings diff", () => {
    const diff = diffPermissions([{ type: "alwaysDeny", pattern: "Bash(rm**)" }], suggestions);
    const blob = formatSettingsDiff(diff).join("\n");
    expect(blob).toContain('  + { type: alwaysAllow, pattern: "Read" }');
    expect(blob).toContain('    { type: alwaysDeny, pattern: "Bash(rm**)" }');
  });

  it("flags a new bare allow as a blanket grant, and nothing else", () => {
    const diff = diffPermissions(
      [{ type: "alwaysAllow", pattern: "Glob" }],
      [
        ...suggestions,
        {
          rule: { type: "alwaysAllow", pattern: "Write(out/report.md)", source: "settings" },
          reason: "recurring-approved",
          toolName: "Write",
          readOnly: false,
          evidence: [],
          weight: 3,
        },
      ],
    );
    const lines = formatSettingsDiff(diff);
    const flagged = lines.filter((l) => l.includes("BLANKET GRANT"));
    expect(flagged).toEqual([
      '  + { type: alwaysAllow, pattern: "Read" } (⚠ BLANKET GRANT — every call of the tool)',
    ]);
  });

  it("annotates a still-wildcarded pattern (F2)", () => {
    // An existing hand-authored broad rule keeps its wildcard → flagged.
    const diff = diffPermissions([{ type: "alwaysDeny", pattern: "Bash(rm**)" }], suggestions);
    const blob = formatSettingsDiff(diff).join("\n");
    expect(blob).toContain("(⚠ wildcard — matches multiple)");
    // The clean `+` suggestion line (pattern "Read") is NOT annotated.
    const readLine = formatSettingsDiff(diff).find((l) => l.includes('pattern: "Read"'));
    expect(readLine).not.toContain("wildcard");
  });
});

describe("applyToSettingsRoot", () => {
  it("merges permissions.rules while preserving unrelated top-level keys", () => {
    const root = applyToSettingsRoot({ hooks: { onStop: "x" }, permissions: { mode: "default" } }, [
      { type: "alwaysAllow", pattern: "Read" },
    ]);
    expect(root).toEqual({
      hooks: { onStop: "x" },
      permissions: { mode: "default", rules: [{ type: "alwaysAllow", pattern: "Read" }] },
    });
  });

  it("creates the permissions block from an empty root", () => {
    const root = applyToSettingsRoot(undefined, [{ type: "alwaysAsk", pattern: "Bash" }]);
    expect(root).toEqual({ permissions: { rules: [{ type: "alwaysAsk", pattern: "Bash" }] } });
  });

  it("the applied settings root round-trips through the real settings validator", () => {
    // The whole point: what --apply writes must be readable by buildRuleSet's
    // parsePermissionsConfig (the exact validator the runtime loads with).
    const suggestions = rankSuggestions(
      aggregateAsks([
        session("sess_00000000000000aa", [
          ...Array.from({ length: 3 }, () => ask("Read", "approved")),
          ...Array.from({ length: 3 }, () => ask("WebFetch", "approved")),
        ]),
      ]),
      readOnlyByName(TOOL_MAP),
    );
    const diff = diffPermissions([], suggestions);
    const root = applyToSettingsRoot(undefined, diff.merged);
    // Round-trip: JSON.stringify (what the CLI writes) → parse → validate.
    const reparsed = JSON.parse(JSON.stringify(root)) as { permissions: unknown };
    const parsed = parsePermissionsConfig(reparsed.permissions, "settings");
    expect(parsed.rules.map((r) => r.pattern).sort()).toEqual(["Read", "WebFetch"]);
    expect(parsed.rules.every((r) => r.type === "alwaysAllow")).toBe(true);
  });
});

// -------- the credential screen's forms, as a suggestion reads them --------

describe("a recorded call is screened for every form of credential", () => {
  // Built at run time from random parts: no credential-shaped literal sits in the source.
  const short = (): string => randomBytes(6).toString("hex");
  const long = (): string => randomBytes(20).toString("hex");
  const whsec = (bytes = 32): string =>
    ["wh", "sec_"].join("") + Buffer.alloc(bytes, 0xfb).toString("base64");
  const botToken = (): string =>
    ["123456789", randomBytes(30).toString("base64url").slice(0, 35)].join(":");
  const positives: ReadonlyArray<readonly [string, Record<string, string>]> = [
    ["Bash", { command: `deploy --token ${short()}` }],
    ["Bash", { command: `psql --password=${short()}` }],
    ["Bash", { command: `cli --api-key ${short()}` }],
    ["Bash", { command: `cli --secret ${short()}` }],
    ["Bash", { command: `curl --cookie "sid=${short()}" https://x.test` }],
    ["Bash", { command: `curl -u admin:${short()} https://x.test` }],
    ["Bash", { command: `mysql -uroot -p${short()} app` }],
    ["Bash", { command: `curl -H "Cookie: sid=${short()}" https://x.test` }],
    ["Bash", { command: `curl -H "X-Auth-User: admin" https://x.test` }],
    ["WebFetch", { url: `https://x.test/cb#access_token=${short()}` }],
    ["WebFetch", { url: `https://${long()}@x.test/o/r` }],
    ["WebFetch", { url: `https://bucket.x.test/o?X-Amz-Signature=${short()}` }],
    ["WebFetch", { url: `https://store.x.test/c?sv=1&sig=${short()}` }],
    ["WebFetch", { url: `https://hooks.slack.com/services/T0/B0/${short()}` }],
    ["WebFetch", { url: `https://discord.com/api/webhooks/1/${short()}` }],
    ["WebFetch", { url: `https://api.telegram.org/bot1:${short()}/sendMessage` }],
    ["WebFetch", { url: `https://discord.com/api/v10/webhooks/1/${short()}` }],
    ["WebFetch", { url: `https://hooks.slack.com./services/T0/B0/${short()}` }],
    ["Bash", { command: `curl "https://api.x.test/v1?a=1&b=2" -u admin:${short()}` }],
    ["Bash", { command: `curl 'https://x.test/(a)' -u admin:${short()}` }],
    ["Bash", { command: `mysql -e "select 1; select 2" -p${short()} app` }],
    ["Bash", { command: `curl -sSu admin:${short()} https://x.test` }],
    ["Bash", { command: `curl -su admin:${short()} https://x.test/a` }],
    ["Bash", { command: `sudo -E curl -u admin:${short()} https://x.test` }],
    ["Bash", { command: `sudo -u ops curl -u admin:${short()} https://x.test` }],
    ["Bash", { command: `sudo -E mysql -p${short()} app` }],
    ["Bash", { command: `FOO="a b" curl -u admin:${short()} https://x.test` }],
    ["Bash", { command: `env -i curl -u admin:${short()} https://x.test` }],
    ["Bash", { command: `time curl -u admin:${short()} https://x.test` }],
    ["Bash", { command: `timeout 30 curl -u admin:${short()} https://x.test` }],
    ["Bash", { command: `xargs curl -u admin:${short()}` }],
    ["Bash", { command: `bash -c "curl -u admin:${short()} https://x.test"` }],
    ["Bash", { command: `CURL -u admin:${short()} https://x.test` }],
    ["Bash", { command: `curl.exe -u admin:${short()} https://x.test` }],
    ["Bash", { command: `docker exec -i db mysql -uroot -p${short()} -e "select 1"` }],
    ["Bash", { command: `kubectl exec db -- mysql -p${short()}` }],
    ["Bash", { command: `wget --header=X-Auth-Token:${short()} https://x.test` }],
    ["Bash", { command: `wget --header=Cookie:sid=${short()} https://x.test` }],
    ["Bash", { command: `hooks verify ${whsec()}` }],
    ["Bash", { command: `cli '--password' '${short()}'` }],
    ["Bash", { command: `cli --password '$${short()}'` }],
    ["Bash", { command: `curl -HCookie:sid=${short()} https://x.test` }],
    ["Bash", { command: `curl -HX-Api-Key:"${short()}" https://x.test` }],
    ["Bash", { command: `cli --auth-type bearer --api-key -${short()}` }],
    ["WebFetch", { url: `https://api.telegram.org/file/bot1:${short()}/a.jpg` }],
    ["WebFetch", { url: `https://api.telegram.org/file/bot${botToken()}/a.jpg` }],
  ];
  const negatives: ReadonlyArray<readonly [string, Record<string, string>]> = [
    ["Bash", { command: "cli --verbose" }],
    ["Bash", { command: "cli --token-file ./t" }],
    ["Bash", { command: "llm --max-tokens 5" }],
    ["Bash", { command: "docker login --password-stdin" }],
    ["Bash", { command: "pg --no-password db" }],
    ["Bash", { command: "gh --token $GH_TOKEN" }],
    ["Bash", { command: "curl -u admin https://x.test" }],
    ["Bash", { command: "docker run -u 1000:1000 img" }],
    ["Bash", { command: "mysql -p db" }],
    ["Bash", { command: "ssh -p2222 h" }],
    ["Bash", { command: "ssh -p 22 h" }],
    ["Bash", { command: "docker run -p 8080:80 img" }],
    ["Bash", { command: "nc -p 8080" }],
    ["Bash", { command: "curl -H 'X-Request-Id: 1' https://x.test" }],
    ["WebFetch", { url: "https://x.test/#section-2" }],
    ["WebFetch", { url: "https://user@host.test/" }],
    ["WebFetch", { url: "https://x.test/?signed=1" }],
    ["WebFetch", { url: "https://hooks.slack.com/" }],
    ["WebFetch", { url: "https://discord.com/channels/1" }],
    ["Bash", { command: "wrangler deploy --env production" }],
    ["Bash", { command: "docker run --env NODE_ENV=production img" }],
    ["Bash", { command: "curl --key client.pem https://x.test" }],
    ["Bash", { command: "docker run -p 8080:80 mysql" }],
    ["Bash", { command: 'gh "--token" "$GH_TOKEN"' }],
    ["Bash", { command: 'curl -HX-Api-Key:"$KEY" https://x.test' }],
    ["Bash", { command: "cli --auth-type bearer --api-key $KEY" }],
    ["Bash", { command: "curl -HAccept:text/plain https://x.test" }],
  ];
  const approvedThrice = (name: string, input: unknown) =>
    session("sess_00000000000000ef", [
      toolUse(name, input),
      ask(name, "approved"),
      ask(name, "approved"),
      ask(name, "approved"),
    ]);

  it("a call that carries one gets no allow, and is named", () => {
    for (const [name, input] of positives) {
      const aggs = aggregateAsks([approvedThrice(name, input)]);
      expect({
        input,
        skipped: skippedSuggestions(aggs).map((k) => [k.toolName, k.reason]),
      }).toEqual({ input, skipped: [[name, "carries-credential"]] });
      const allows = rankSuggestions(aggs, new Map()).filter((g) => g.rule.type === "alwaysAllow");
      expect({ input, allows }).toEqual({ input, allows: [] });
    }
  });

  it("an ordinary flag, header or URL is not skipped", () => {
    for (const [name, input] of negatives) {
      const aggs = aggregateAsks([approvedThrice(name, input)]);
      expect({ input, skipped: skippedSuggestions(aggs) }).toEqual({ input, skipped: [] });
    }
  });

  it("a quoted parenthesis before a curl password gives the tool no allow", () => {
    const password = short();
    const input = { command: `curl 'https://x.test/(a)' -u admin:${password}` };
    const aggs = aggregateAsks([approvedThrice("Bash", input)]);
    const suggestions = rankSuggestions(aggs, new Map([["Bash", false]]));
    expect(suggestions.filter((g) => g.rule.type === "alwaysAllow")).toEqual([]);
    expect(skippedSuggestions(aggs).map((k) => [k.toolName, k.reason])).toEqual([
      ["Bash", "carries-credential"],
    ]);
    expect(JSON.stringify([...aggs.values(), ...suggestions]).includes(password)).toBe(false);
  });

  it("a tool neither declared nor in the name table is read by every string it is given", () => {
    const gh = ["gh", "p_", randomBytes(18).toString("hex")].join("");
    for (const [name, input] of [
      ["mcp__srv__fetch", { url: `https://x.test/a?access_token=${short()}` }],
      ["mcp__gh__create_issue", { title: "t", body: `use ${gh}` }],
      ["mcp__srv__run", { args: ["--verbose", `--token=${short()}`] }],
    ] as const) {
      const aggs = aggregateAsks([approvedThrice(name, input)]);
      const allows = rankSuggestions(aggs, new Map()).filter((g) => g.rule.type === "alwaysAllow");
      expect({ name, allows }).toEqual({ name, allows: [] });
      expect(skippedSuggestions(aggs).map((k) => [k.toolName, k.reason])).toEqual([
        [name, "carries-credential"],
      ]);
    }
    const plain = aggregateAsks([approvedThrice("mcp__srv__fetch", { url: "https://x.test/a" })]);
    expect(skippedSuggestions(plain)).toEqual([]);
    expect(
      rankSuggestions(plain, new Map()).filter((g) => g.rule.type === "alwaysAllow"),
    ).toHaveLength(1);
  });
});
