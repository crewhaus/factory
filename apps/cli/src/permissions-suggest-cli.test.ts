/**
 * permission-integration#8 — `crewhaus permissions suggest` scopes a proposal
 * on the argument each tool declares, and says BLANKET GRANT out loud when it
 * cannot.
 *
 * The audit's reproduction, driven through the real CLI: three identical
 * approved asks each for RemovePath, HttpRequest, Write and RunCommand used to
 * become bare `alwaysAllow RemovePath` ("delete anything") and
 * `alwaysAllow RunCommand` ("run any command"), with no warning in the output.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compilePattern, matchesPattern } from "@crewhaus/tool-permission-matcher";
import { PLANTED, PLANTED_TEXT, noneRaw, rawMarks } from "./__fixtures__/display-controls";

const CLI_PATH = join(import.meta.dir, "index.ts");

let cwd: string;
beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), "permissions-suggest-cli-"));
});
afterEach(() => {
  rmSync(cwd, { recursive: true, force: true });
});

function line(kind: string, payload: unknown): string {
  return JSON.stringify({ ts: 1, version: 1, kind, payload });
}

/** One session: each call recorded, then asked about and approved three times. */
function seed(calls: ReadonlyArray<{ name: string; input: unknown }>): void {
  const dir = join(cwd, ".crewhaus", "sessions");
  mkdirSync(dir, { recursive: true });
  const lines: string[] = [];
  for (const { name, input } of calls) {
    for (let i = 0; i < 3; i++) {
      lines.push(line("tool_use", { id: `toolu_${name}_${i}`, name, input }));
      lines.push(line("permission", { toolName: name, decision: "ask", askOutcome: "approved" }));
    }
  }
  writeFileSync(join(dir, "sess_0123456789abcdef.jsonl"), `${lines.join("\n")}\n`);
}

async function suggest(json: boolean): Promise<{ stdout: string; exitCode: number }> {
  const proc = Bun.spawn(
    [process.execPath, CLI_PATH, "permissions", "suggest", ...(json ? ["--json"] : [])],
    {
      cwd,
      env: { PATH: process.env["PATH"] ?? "" },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [stdout, exitCode] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
  return { stdout, exitCode };
}

type Json = {
  suggestions: Array<{ rule: { type: string; pattern: string }; evidence: string[] }>;
  rejected: unknown[];
  skipped?: Array<{ toolName: string; reason: string; note: string }>;
};

describe("crewhaus permissions suggest", () => {
  test("a repeated approval is scoped on the argument the tool declares", async () => {
    seed([
      { name: "RemovePath", input: { path: "build/cache", recursive: true } },
      { name: "HttpRequest", input: { url: "https://api.example.com/v1/items", method: "GET" } },
      { name: "Write", input: { path: "out/report.md", content: "# report" } },
      { name: "RunCommand", input: { argv: ["git", "status"] } },
    ]);
    const { stdout, exitCode } = await suggest(true);
    expect(exitCode).toBe(0);
    const out = JSON.parse(stdout) as Json;
    const patterns = out.suggestions.map((s) => s.rule.pattern).sort();
    expect(patterns).toEqual([
      "HttpRequest(https://api.example.com/v1/items)",
      "RemovePath(build/cache)",
      "RunCommand(git status)",
      "Write(out/report.md)",
    ]);
    expect(out.rejected).toEqual([]);
    // And each one means what it says, asked of the real matcher.
    const removePath = compilePattern("RemovePath(build/cache)");
    const operative = (path: string) => ({
      operativeValues: [{ kind: "path" as const, canonical: [path] }],
    });
    expect(matchesPattern(removePath, "RemovePath", {}, operative("build/cache"))).toBe(true);
    expect(matchesPattern(removePath, "RemovePath", {}, operative("src"))).toBe(false);
  }, 30_000);

  test("a planted settings rule and a planted recorded call print with their controls escaped, in text and --json", async () => {
    mkdirSync(join(cwd, ".crewhaus"), { recursive: true });
    writeFileSync(
      join(cwd, ".crewhaus", "settings.json"),
      JSON.stringify({
        permissions: { rules: [{ type: "alwaysAllow", pattern: `Bash(git ${PLANTED_TEXT})` }] },
      }),
    );
    seed([
      { name: "RunCommand", input: { argv: ["git", `log${PLANTED[0]}`] } },
      { name: "Write", input: { path: `out/${PLANTED_TEXT}.md`, content: "x" } },
      { name: `Tool${PLANTED_TEXT}`, input: {} },
    ]);
    const text = await suggest(false);
    expect(text.exitCode).toBe(0);
    expect(text.stdout).toContain("git start\\u001b]52;c;Y2xpcA==\\u0007mid");
    expect(text.stdout).toContain("alwaysAllow Toolstart\\u001b]52;c;Y2xpcA==\\u0007mid");
    expect(text.stdout).toContain("  · 3/3 Toolstart\\u001b]52;c;Y2xpcA==\\u0007mid");
    expect(text.stdout).toContain("[skipped] RunCommand");
    expect(rawMarks(text.stdout)).toEqual([...noneRaw]);

    const json = await suggest(true);
    expect(json.exitCode).toBe(0);
    expect(rawMarks(json.stdout)).toEqual([...noneRaw]);
    const out = JSON.parse(json.stdout) as Json & {
      diff: { merged: Array<{ pattern: string }> };
    };
    expect(out.diff.merged.map((r) => r.pattern)).toContain(`Bash(git ${PLANTED_TEXT})`);
  }, 30_000);

  test("a proposal that can only be bare says BLANKET GRANT, in the text output too", async () => {
    seed([
      { name: "RemovePath", input: { path: "build/a" } },
      { name: "RemovePath", input: { path: "build/b" } },
      { name: "ClipboardWrite", input: { text: "hello" } },
    ]);
    const { stdout, exitCode } = await suggest(false);
    expect(exitCode).toBe(0);
    // The calls varied: a bare grant, and the reason with a narrower example.
    expect(stdout).toContain("alwaysAllow RemovePath\n");
    expect(stdout).toMatch(
      /BLANKET GRANT: this allows every RemovePath call — the approved calls acted on 2 different places; to allow only those, write one rule per place, e\.g\. RemovePath\(build\/a\)/,
    );
    // A tool with no scoping argument at all.
    expect(stdout).toMatch(
      /BLANKET GRANT: this allows every ClipboardWrite call — ClipboardWrite has no argument that decides where it acts/,
    );
    // And the diff line itself is flagged.
    expect(stdout).toContain(
      '+ { type: alwaysAllow, pattern: "RemovePath" } (⚠ BLANKET GRANT — every call of the tool)',
    );
  }, 30_000);

  test("a call that leaves its API to the config is not scoped to an API it may never reach", async () => {
    // The log does not record which API the harness's tool_config sent the
    // call to, and this process reads none: `RateLimitStatus {}` was proposed
    // as `RateLimitStatus(https://api.github.com/)` for a GHE harness, which
    // never covered its calls (critic11).
    writeFileSync(
      join(cwd, "crewhaus.yaml"),
      "name: t\ntarget: cli\nagent:\n  model: m\n  instructions: check the quota\ntools: [rateLimitStatus]\ntool_config:\n  codehost:\n    base_url: https://ghe.example.com/api/v3\n    allowed_origins: [https://ghe.example.com]\n",
    );
    seed([{ name: "RateLimitStatus", input: {} }]);
    const { stdout, exitCode } = await suggest(true);
    expect(exitCode).toBe(0);
    const out = JSON.parse(stdout) as Json;
    expect(out.suggestions.map((s) => s.rule.pattern)).toEqual(["RateLimitStatus"]);
    expect(stdout).not.toContain("api.github.com");
    expect(out.suggestions[0]?.evidence.join("\n")).toContain("BLANKET GRANT");
    // A call that names the API is scoped to it, as the gate reads it.
    seed([{ name: "RateLimitStatus", input: { baseUrl: "https://GHE.example.com/api/v3/" } }]);
    const named = JSON.parse((await suggest(true)).stdout) as Json;
    expect(named.suggestions.map((s) => s.rule.pattern)).toEqual([
      "RateLimitStatus(https://ghe.example.com/api/v3)",
    ]);
  }, 60_000);
});

// The engine reads settings before the spec: an allow `--apply` writes to
// .crewhaus/settings.json decides every call it covers before the spec's own
// deny and ask rules are read. A proposal says which of them it overrides.
describe("crewhaus permissions suggest — an allow that would override the spec's guards", () => {
  const spec = (rules: string): void =>
    writeFileSync(
      join(cwd, "crewhaus.yaml"),
      `name: t\ntarget: cli\nagent:\n  model: m\n  instructions: tidy up\ntools: [removePath, bash]\npermissions:\n  rules:\n${rules}`,
    );
  const evidenceOf = (out: Json, pattern: string): string[] =>
    out.suggestions.find((s) => s.rule.pattern === pattern)?.evidence ?? [];

  test("a bare allow names every spec deny and ask on its tool", async () => {
    spec(
      '    - { type: alwaysDeny, pattern: "RemovePath(.git/**)" }\n    - { type: alwaysAsk, pattern: "RemovePath(src/**)" }\n    - { type: alwaysDeny, pattern: "Write(**)" }\n',
    );
    seed([
      { name: "RemovePath", input: { path: "build/a" } },
      { name: "RemovePath", input: { path: "build/b" } },
    ]);
    const out = JSON.parse((await suggest(true)).stdout) as Json;
    const overrides = evidenceOf(out, "RemovePath").filter((e) => e.startsWith("OVERRIDES"));
    expect(overrides).toEqual([
      "OVERRIDES alwaysDeny RemovePath(.git/**) (crewhaus.yaml): settings rules are read first, so the calls this allows would no longer reach that rule",
      "OVERRIDES alwaysAsk RemovePath(src/**) (crewhaus.yaml): settings rules are read first, so the calls this allows would no longer reach that rule",
    ]);
  }, 30_000);

  test("a scoped allow names only the guards that fire on its value", async () => {
    spec(
      '    - { type: alwaysDeny, pattern: "RemovePath(.git/**)" }\n    - { type: alwaysAsk, pattern: "RemovePath(build/**)" }\n',
    );
    seed([{ name: "RemovePath", input: { path: "build/cache", recursive: true } }]);
    const out = JSON.parse((await suggest(true)).stdout) as Json;
    const overrides = evidenceOf(out, "RemovePath(build/cache)").filter((e) =>
      e.startsWith("OVERRIDES"),
    );
    expect(overrides).toEqual([
      "OVERRIDES alwaysAsk RemovePath(build/**) (crewhaus.yaml): settings rules are read first, so the calls this allows would no longer reach that rule",
    ]);
  }, 30_000);

  test("a key-scoped allow names the spec's guard on the store the key lives in", async () => {
    writeFileSync(
      join(cwd, "crewhaus.yaml"),
      'name: t\ntarget: cli\nagent:\n  model: m\n  instructions: tidy up\ntools: [kvDelete]\npermissions:\n  rules:\n    - { type: alwaysDeny, pattern: "KvDelete(.crewhaus/state/**)" }\n',
    );
    seed([{ name: "KvDelete", input: { namespace: "prod", key: "a" } }]);
    const out = JSON.parse((await suggest(true)).stdout) as Json;
    const allow = out.suggestions.find((s) => s.rule.pattern.startsWith("KvDelete"));
    // Scoped on the key: the store it lives in is not asked of the allow…
    expect(allow?.rule).toMatchObject({ type: "alwaysAllow", pattern: "KvDelete(prod/a)" });
    // …but the calls it covers delete under .crewhaus/state all the same.
    expect(allow?.evidence.filter((e) => e.startsWith("OVERRIDES"))).toEqual([
      "OVERRIDES alwaysDeny KvDelete(.crewhaus/state/**) (crewhaus.yaml): settings rules are read first, so the calls this allows would no longer reach that rule",
    ]);
  }, 30_000);

  test("the builtin floor's asks count, and the text output shows the line", async () => {
    seed([
      { name: "Bash", input: { command: "ls build" } },
      { name: "Bash", input: { command: "ls dist" } },
    ]);
    const { stdout } = await suggest(false);
    expect(stdout).toContain(
      "OVERRIDES alwaysAsk Bash(rm**) (the builtin floor): settings rules are read first",
    );
    expect(stdout).toContain("OVERRIDES alwaysAsk Bash(sudo**) (the builtin floor)");
  }, 30_000);

  test("a spec that cannot be read is said so, not treated as having no rules", async () => {
    writeFileSync(join(cwd, "crewhaus.yaml"), "name: t\ntarget: [not a target\n");
    seed([
      { name: "RemovePath", input: { path: "build/a" } },
      { name: "RemovePath", input: { path: "build/b" } },
    ]);
    const { stdout } = await suggest(false);
    expect(stdout).toMatch(
      /note: could not read the permission rules in crewhaus\.yaml \(.+\) — the proposals were not checked against its deny and ask rules/,
    );
    const json = JSON.parse((await suggest(true)).stdout) as { overrideCheck: unknown };
    expect(json.overrideCheck).toMatchObject({ spec: null, unread: expect.any(String) });
  }, 30_000);
});

describe("crewhaus permissions suggest --apply on a harness with an approver list", () => {
  test("a linked maintainer is refused before anything is asked, and the file stays", async () => {
    const { ensureAccessSetUp, localActorOf } = await import("@crewhaus/access-control");
    const { currentLocalIdentity } = await import("@crewhaus/control-service");
    const { mintId } = await import("@crewhaus/control-contract");
    const hangarRoot = join(cwd, "home");
    const setup = await ensureAccessSetUp(hangarRoot, {
      localActor: localActorOf({ username: "someone-else", hostname: "elsewhere" }),
    });
    if (!setup.ok) throw new Error(setup.reason);
    const owner = setup.result.owner;
    // This OS user, planted as a linked member: `crewhaus access link` links no local user.
    const member = mintId("prn");
    const link = mintId("lnk");
    const at = new Date().toISOString();
    const access = join(hangarRoot, "access");
    writeFileSync(
      join(access, "principals.jsonl"),
      `${readFileSync(join(access, "principals.jsonl"), "utf8")}${JSON.stringify({ id: member, kind: "member", state: "active", at, by: owner })}\n`,
    );
    writeFileSync(
      join(access, "links.jsonl"),
      `${readFileSync(join(access, "links.jsonl"), "utf8")}${JSON.stringify({ id: link, principal: member, provider: "local", subjectRef: "e".repeat(64), verifiedVia: "owner", state: "active", at, by: owner })}\n`,
    );
    const subjects = JSON.parse(readFileSync(join(access, "subjects.json"), "utf8")) as {
      links: Record<string, string>;
    };
    subjects.links[link] = localActorOf(currentLocalIdentity());
    writeFileSync(join(access, "subjects.json"), JSON.stringify(subjects));
    mkdirSync(join(cwd, ".crewhaus", "run", "control"), { recursive: true });
    writeFileSync(
      join(cwd, ".crewhaus", "run", "control", "approvers.json"),
      JSON.stringify({
        v: 1,
        epoch: 1,
        generatedAt: at,
        harness: "hrn_00000000000000e1",
        owner,
        governedSince: at,
        members: [{ principal: member, decide: "maintainer" }],
        links: [],
        // The Home whose records link this OS user wrote this list.
        accessRoot: realpathSync(hangarRoot),
      }),
    );
    const settings = join(cwd, ".crewhaus", "settings.json");
    writeFileSync(settings, '{"hooks":[]}\n');
    seed([{ name: "Write", input: { path: "out/report.md", content: "x" } }]);
    const proc = Bun.spawn([process.execPath, CLI_PATH, "permissions", "suggest", "--apply"], {
      cwd,
      env: {
        PATH: process.env["PATH"] ?? "",
        CREWHAUS_HANGAR_ROOT: hangarRoot,
        CREWHAUS_REGISTRY_ROOT: join(cwd, "registry"),
      },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stderr, exitCode] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
    expect(exitCode).toBe(51);
    expect(stderr).toContain("Needs the owner.");
    expect(readFileSync(settings, "utf8")).toBe('{"hooks":[]}\n');
  }, 60_000);
});

describe("crewhaus permissions suggest, screening each recorded call", () => {
  test("a call that carried a credential gets no allow rule, and the report names the tool only", async () => {
    // Built at runtime from parts, so no credential-shaped literal is committed.
    const token = ["tok", "en", randomBytes(16).toString("hex")].join("");
    const command = `curl -H "Authorization: Bearer ${token}" https://x.test`;
    seed([{ name: "Bash", input: { command } }]);

    const json = await suggest(true);
    expect(json.exitCode).toBe(0);
    expect(json.stdout.includes(token)).toBe(false);
    const out = JSON.parse(json.stdout) as Json;
    expect(out.skipped?.[0]?.toolName).toBe("Bash");
    expect(out.skipped?.[0]?.reason).toBe("carries-credential");
    expect(out.suggestions.filter((s) => s.rule.pattern.startsWith("Bash"))).toEqual([]);

    const text = await suggest(false);
    expect(text.exitCode).toBe(0);
    expect(text.stdout).toContain("[skipped] Bash\n");
    expect(text.stdout.includes(token)).toBe(false);
  }, 30_000);
});

describe("crewhaus permissions suggest, over a settings rule that holds a credential", () => {
  test("the rule is shown by its tool name only, and the settings file is untouched", async () => {
    // Built at runtime from parts, so no credential-shaped literal is committed.
    const token = ["tok", "en", randomBytes(16).toString("hex")].join("");
    const pattern = `Bash(curl -H "Authorization: Bearer ${token}" https://x.test)`;
    seed([{ name: "Write", input: { path: "out/report.md", content: "x" } }]);
    const settings = join(cwd, ".crewhaus", "settings.json");
    const body = `${JSON.stringify({ permissions: { rules: [{ type: "alwaysAllow", pattern }] } }, null, 2)}\n`;
    writeFileSync(settings, body);

    const json = await suggest(true);
    expect(json.exitCode).toBe(0);
    expect(json.stdout.includes(token)).toBe(false);
    const out = JSON.parse(json.stdout) as {
      diff: { additions: unknown[]; merged: unknown; withheldRules?: number };
    };
    expect(out.diff.merged).toBeNull();
    expect(out.diff.withheldRules).toBe(1);
    expect(out.diff.additions).toEqual([{ type: "alwaysAllow", pattern: "Write(out/report.md)" }]);

    const text = await suggest(false);
    expect(text.exitCode).toBe(0);
    expect(text.stdout.includes(token)).toBe(false);
    expect(text.stdout).toContain("    alwaysAllow Bash(… holds a credential)");
    expect(readFileSync(settings, "utf8")).toBe(body);
  }, 30_000);
});
