/**
 * Item 49 — unit tests for the scope-audit drift watch: stable finding ids,
 * snapshot building (actionable filter), the baseline diff gate, snapshot
 * load/validate, and the boundary-drift detector over fixture trees.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BOUNDARY_SITES,
  type PhilosophyFinding,
  ScopeAuditBaselineError,
  auditBoundarySite,
  buildScopeAuditSnapshot,
  detectBoundaryDrift,
  diffScopeAuditSnapshots,
  findingId,
  isActionableFinding,
  loadScopeAuditSnapshot,
  renderGateReport,
  scopeAuditBaselinePath,
  scopeAuditSnapshotPath,
} from "./scope-audit-drift";

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "crewhaus-scope-audit-drift-test-"));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function finding(overrides: Partial<PhilosophyFinding> = {}): PhilosophyFinding {
  return {
    class: "boundary-site",
    file: "packages/tool-mcp/src/index.ts",
    symbol: "tool-mcp",
    label: "Pillar 3 — tool-mcp calls classifyBoundary",
    pass: false,
    reason: "no reference to classifyBoundary — security regression",
    ...overrides,
  };
}

describe("findingId", () => {
  test("is stable across label/reason rewording", () => {
    const a = findingId(finding());
    const b = findingId(finding({ label: "reworded", reason: "totally different text" }));
    expect(a).toBe(b);
    expect(a).toMatch(/^[0-9a-f]{12}$/);
  });

  test("changes when any identity component changes", () => {
    const base = findingId(finding());
    expect(findingId(finding({ class: "boundary-drift" }))).not.toBe(base);
    expect(findingId(finding({ file: "packages/other/src/index.ts" }))).not.toBe(base);
    expect(findingId(finding({ symbol: "other-site" }))).not.toBe(base);
  });
});

describe("findingId — de-binarized NUL separator (adversarial-review F2)", () => {
  // These values were computed with the ORIGINAL source (literal NUL bytes as
  // the separator) BEFORE the escape-sequence rewrite. Pinning them proves the
  // rewrite is hash-preserving: every previously issued findingId — and every
  // accepted baseline built from them — stays valid.
  test("pins known ids: the escape rewrite preserved every hash", () => {
    expect(
      findingId({ class: "boundary-drift", file: "packages/x/src", symbol: "mcp-sdk-ingress" }),
    ).toBe("6a88ee64ac11");
    expect(findingId({ class: "tool-scope", file: "", symbol: "shell" })).toBe("3ac200095796");
    expect(
      findingId({
        class: "boundary-site",
        file: "packages/runtime-core/src/loop.ts",
        symbol: "tool-result",
      }),
    ).toBe("65f2f98fe755");
  });

  test("the runtime separator is still NUL, keeping field boundaries unambiguous", () => {
    const NUL = String.fromCharCode(0);
    const manual = createHash("sha256")
      .update(["boundary-drift", "packages/x/src", "mcp-sdk-ingress"].join(NUL))
      .digest("hex")
      .slice(0, 12);
    expect(manual).toBe(
      findingId({ class: "boundary-drift", file: "packages/x/src", symbol: "mcp-sdk-ingress" }),
    );
  });

  test("the module source contains no literal control bytes (git must diff it as text)", () => {
    const src = readFileSync(join(import.meta.dir, "scope-audit-drift.ts"), "utf8");
    const controlBytes = [...src].filter((c) => {
      const code = c.charCodeAt(0);
      const allowed = code === 0x0a; // newline is the only control char a text source needs
      return !allowed && (code < 0x20 || code === 0x7f);
    });
    expect(controlBytes).toEqual([]);
  });
});

describe("buildScopeAuditSnapshot", () => {
  test("persists failures and drift reports; drops passes and benign warns", () => {
    const findings: PhilosophyFinding[] = [
      finding({ pass: true, warn: false }), // green — dropped
      finding({
        class: "pillar-doc",
        symbol: "sibling-checkout",
        pass: true,
        warn: true, // benign environment warn — dropped
      }),
      finding({ pass: false }), // hard failure — kept
      finding({
        class: "boundary-drift",
        file: "packages/mcp-host/src",
        symbol: "mcp-sdk-ingress",
        pass: true,
        warn: true, // drift report — kept despite warn+pass
      }),
    ];
    expect(findings.filter(isActionableFinding).length).toBe(2);
    const snap = buildScopeAuditSnapshot(findings, () => Date.parse("2026-07-02T12:00:00Z"));
    expect(snap.version).toBe(1);
    expect(snap.generatedAt).toBe("2026-07-02T12:00:00.000Z");
    expect(snap.findings.length).toBe(2);
    for (const f of snap.findings) expect(f.id).toBe(findingId(f));
    // Deterministic ordering (by id) so snapshots diff cleanly in git.
    const ids = snap.findings.map((f) => f.id);
    expect([...ids].sort()).toEqual(ids);
  });
});

describe("diffScopeAuditSnapshots", () => {
  const now = (): number => Date.parse("2026-07-02T12:00:00Z");

  test("fails ONLY on new findings; accepted legacy findings never block", () => {
    const legacy = finding({ pass: false });
    const baseline = buildScopeAuditSnapshot([legacy], now);
    // Same finding still present, reworded — accepted, gate passes.
    const current = buildScopeAuditSnapshot([{ ...legacy, reason: "reworded" }], now);
    const gate = diffScopeAuditSnapshots(baseline, current);
    expect(gate.verdict).toBe("pass");
    expect(gate.acceptedFindings.length).toBe(1);
    expect(gate.newFindings.length).toBe(0);

    // A NEW finding appears — gate fails and names it.
    const drifted = buildScopeAuditSnapshot(
      [
        legacy,
        finding({
          class: "boundary-drift",
          file: "packages/new-ingress/src",
          symbol: "mcp-sdk-ingress",
          pass: true,
          warn: true,
        }),
      ],
      now,
    );
    const failGate = diffScopeAuditSnapshots(baseline, drifted);
    expect(failGate.verdict).toBe("fail");
    expect(failGate.newFindings.length).toBe(1);
    expect(failGate.newFindings[0]?.file).toBe("packages/new-ingress/src");
    expect(failGate.reason).toContain("1 NEW finding(s)");
  });

  test("reports resolved findings without failing", () => {
    const baseline = buildScopeAuditSnapshot([finding({ pass: false })], now);
    const current = buildScopeAuditSnapshot([], now);
    const gate = diffScopeAuditSnapshots(baseline, current);
    expect(gate.verdict).toBe("pass");
    expect(gate.resolvedFindings.length).toBe(1);
    const report = renderGateReport(gate).join("\n");
    expect(report).toContain("resolved");
    expect(report).toContain("baseline gate: pass");
  });

  test("missing baseline fails when findings exist, passes on a clean tree", () => {
    const dirty = diffScopeAuditSnapshots(undefined, buildScopeAuditSnapshot([finding()], now));
    expect(dirty.verdict).toBe("fail");
    expect(dirty.reason).toContain("--accept-baseline");
    const clean = diffScopeAuditSnapshots(undefined, buildScopeAuditSnapshot([], now));
    expect(clean.verdict).toBe("pass");
  });
});

describe("loadScopeAuditSnapshot", () => {
  test("round-trips a written snapshot and returns undefined when absent", () => {
    const path = scopeAuditBaselinePath(root);
    expect(loadScopeAuditSnapshot(path)).toBeUndefined();
    const snap = buildScopeAuditSnapshot([finding()], () => Date.parse("2026-07-02T12:00:00Z"));
    mkdirSync(join(root, ".crewhaus", "scope-audit"), { recursive: true });
    writeFileSync(path, JSON.stringify(snap));
    expect(loadScopeAuditSnapshot(path)).toEqual(snap);
  });

  test("rejects malformed JSON and non-v1 shapes loudly", () => {
    const path = scopeAuditBaselinePath(root);
    mkdirSync(join(root, ".crewhaus", "scope-audit"), { recursive: true });
    writeFileSync(path, "{not json");
    expect(() => loadScopeAuditSnapshot(path)).toThrow(ScopeAuditBaselineError);
    writeFileSync(path, JSON.stringify({ version: 2, findings: [] }));
    expect(() => loadScopeAuditSnapshot(path)).toThrow(ScopeAuditBaselineError);
    writeFileSync(path, JSON.stringify({ version: 1, findings: "nope" }));
    expect(() => loadScopeAuditSnapshot(path)).toThrow(ScopeAuditBaselineError);
  });

  test("snapshot path is the UTC date file under .crewhaus/scope-audit", () => {
    const path = scopeAuditSnapshotPath(root, () => Date.parse("2026-07-02T23:59:00Z"));
    expect(path).toBe(join(root, ".crewhaus", "scope-audit", "2026-07-02.json"));
  });
});

describe("detectBoundaryDrift", () => {
  function writePackage(name: string, files: Record<string, string>): void {
    const srcDir = join(root, "packages", name, "src");
    mkdirSync(srcDir, { recursive: true });
    for (const [file, content] of Object.entries(files)) {
      writeFileSync(join(srcDir, file), content);
    }
  }

  test("flags an MCP-SDK ingress that never references the fabric", () => {
    writePackage("my-mcp-bridge", {
      "index.ts":
        'import { Client } from "@modelcontextprotocol/sdk/client";\nexport const x = 1;\n',
    });
    const findings = detectBoundaryDrift(root);
    expect(findings.length).toBe(1);
    const f = findings[0] as PhilosophyFinding;
    expect(f.class).toBe("boundary-drift");
    expect(f.file).toBe("packages/my-mcp-bridge/src");
    expect(f.symbol).toBe("mcp-sdk-ingress");
    // Report-only: warn, never a hard failure in plain mode.
    expect(f.pass).toBe(true);
    expect(f.warn).toBe(true);
    expect(f.reason).toContain("classifyBoundary");
  });

  test("a package referencing the classification fabric is exempt", () => {
    writePackage("classified-bridge", {
      "index.ts":
        'import { Client } from "@modelcontextprotocol/sdk/client";\n' +
        'import { classifyBoundary } from "@crewhaus/boundary-classifier";\n',
    });
    expect(detectBoundaryDrift(root)).toEqual([]);
  });

  test("channel/chain adapter name signals fire, base packages are exempt", () => {
    writePackage("channel-adapter-carrierpigeon", {
      "index.ts": "export function parseInboundCoo(body: string): string { return body; }\n",
    });
    // -base packages are the chokepoint, not a drift candidate.
    writePackage("channel-adapter-base", {
      "index.ts": "export const base = true;\n",
    });
    // A chain adapter routing through chain-adapter-base is covered.
    writePackage("chain-adapter-evm", {
      "index.ts": 'import { ingest } from "@crewhaus/chain-adapter-base";\n',
    });
    writePackage("chain-adapter-solana", {
      "index.ts": "export function decodeLogs(raw: string): string { return raw; }\n",
    });
    const findings = detectBoundaryDrift(root);
    expect(findings.map((f) => `${f.file}:${f.symbol}`)).toEqual([
      "packages/chain-adapter-solana/src:chain-content-ingress",
      "packages/channel-adapter-carrierpigeon/src:channel-inbound-ingress",
    ]);
  });

  test("test/declaration files are excluded from signal matching", () => {
    writePackage("innocent-pkg", {
      "index.ts": "export const y = 2;\n",
      "index.test.ts": 'import "@modelcontextprotocol/sdk/client"; // test-only usage\n',
      "types.d.ts": 'declare module "@modelcontextprotocol/sdk";\n',
    });
    expect(detectBoundaryDrift(root)).toEqual([]);
  });

  test("a package that builds the profile-notes block is reported until it classifies", () => {
    const block = '`<people_context>\\n${lines.join("\\n")}\\n</people_context>`';
    writePackage("my-notes", {
      "index.ts": `export const blockOf = (lines: string[]) => ${block};\n`,
    });
    // One that names the tag in a doc comment only.
    writePackage("my-events", {
      "types.ts": "/** Published with a `<people_context>` block. */\nexport type E = object;\n",
    });
    const findings = detectBoundaryDrift(root);
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({
      file: "packages/my-notes/src",
      symbol: "people-context-ingress",
      pass: true,
      warn: true,
    });
    expect(findings[0]?.reason).toContain("(origin: people)");
    writePackage("my-notes", {
      "screen.ts": 'import { classifyBoundary } from "@crewhaus/boundary-classifier";\n',
    });
    expect(detectBoundaryDrift(root)).toEqual([]);
  });

  test("this tree raises no profile-notes signal, and its own site holds the literal both look for", () => {
    const repoRoot = join(import.meta.dir, "..", "..", "..");
    const symbols = detectBoundaryDrift(repoRoot).map((f) => f.symbol);
    expect(symbols).not.toContain("people-context-ingress");
    const site = BOUNDARY_SITES.find((s) => s.name === "runtime-core-people-context");
    if (site?.anchor === undefined) throw new Error("the site has no anchor");
    const source = readFileSync(join(repoRoot, site.path), "utf8");
    expect(source.split(site.anchor)).toHaveLength(2);
    expect(auditBoundarySite(site, source).map((f) => f.pass)).toEqual([true, true]);
  });

  test("returns [] outside a factory-shaped repo (no packages/)", () => {
    expect(detectBoundaryDrift(join(root, "nonexistent"))).toEqual([]);
  });

  test("finds the real drift candidates in THIS repo, all classified sites exempt", () => {
    // Grounding test against the actual factory tree: the known transports
    // (mcp-host, channel adapters, federation-protocol) are report-only
    // candidates, and every canonical classified site stays exempt. Kept
    // loose (subset assertions) so adding a package doesn't break the test.
    const repoRoot = join(import.meta.dir, "..", "..", "..");
    const findings = detectBoundaryDrift(repoRoot);
    const keys = findings.map((f) => `${f.file}:${f.symbol}`);
    expect(keys).toContain("packages/mcp-host/src:mcp-sdk-ingress");
    expect(keys).toContain("packages/channel-adapter-slack/src:channel-inbound-ingress");
    for (const f of findings) {
      expect(f.pass).toBe(true); // every drift finding is report-only
      expect(f.warn).toBe(true);
    }
    // The canonical sites classify and must never be flagged.
    expect(keys.find((k) => k.startsWith("packages/tool-mcp/"))).toBeUndefined();
    expect(keys.find((k) => k.startsWith("packages/federation-router/"))).toBeUndefined();
    expect(keys.find((k) => k.startsWith("packages/channel-adapter-base/"))).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// 0.6.0 §10.1 — the reply-path drift guard (Consult / guide / verifier)
// ---------------------------------------------------------------------------

describe("auditBoundarySite — anchored reply paths", () => {
  const anchored = {
    name: "guide",
    path: "packages/x/src/index.ts",
    requireTag: true as const,
    anchor: "<guide>",
    window: 200,
  };

  test("a whole-file site passes on either fabric reference and fails without one", () => {
    const site = { name: "tool-x", path: "packages/tool-x/src/index.ts" };
    expect(auditBoundarySite(site, "await classifyBoundary(x, { origin: 'mcp' })")[0]?.pass).toBe(
      true,
    );
    expect(auditBoundarySite(site, 'import "@crewhaus/boundary-classifier"')[0]?.pass).toBe(true);
    const bad = auditBoundarySite(site, "return raw;");
    expect(bad[0]?.pass).toBe(false);
    expect(bad[0]?.reason).toContain("security regression");
    expect(auditBoundarySite(site, undefined)[0]?.reason).toContain("not found");
  });

  test("an anchored site reads only the window BEFORE the injection literal", () => {
    // Classification far away in the same file does not count ...
    const far = `classifyBoundary(); tagContent();${"x".repeat(500)}const b = "<guide>";`;
    const findings = auditBoundarySite(anchored, far);
    expect(findings.map((f) => `${f.symbol}:${f.pass}`)).toEqual([
      "guide:false",
      "guide-lineage:false",
    ]);
    expect(findings[0]?.reason).toContain('before "<guide>"');
    // ... classification right before it does, and the tag is checked separately.
    const near = `${"x".repeat(500)}const v = await classifyBoundary(t, { origin: "consult" }); const b = "<guide>";`;
    const nearFindings = auditBoundarySite(anchored, near);
    expect(nearFindings.map((f) => `${f.symbol}:${f.pass}`)).toEqual([
      "guide:true",
      "guide-lineage:false",
    ]);
    expect(nearFindings[1]?.reason).toContain("without lineage");
    const both = `${"x".repeat(500)}classifyBoundary(); tagContent(ctx, t, "consult"); const b = "<guide>";`;
    expect(auditBoundarySite(anchored, both).every((f) => f.pass)).toBe(true);
  });

  test("a missing anchor is a hard finding unless the site is pending, which is warn-tier", () => {
    const hard = auditBoundarySite(anchored, "nothing here");
    expect(hard).toHaveLength(1);
    expect(hard[0]?.pass).toBe(false);
    expect(hard[0]?.reason).toContain("re-anchor");
    const pending = { ...anchored, pending: "owned by PR 9c" };
    const soft = auditBoundarySite(pending, "nothing here");
    expect(soft[0]?.pass).toBe(true);
    expect(soft[0]?.warn).toBe(true);
    expect(soft[0]?.reason).toContain("owned by PR 9c");
    // Pending + anchor present but unclassified: warn-tier on both checks ...
    const unclassified = auditBoundarySite(pending, `${"x".repeat(50)}<guide>`);
    expect(unclassified.map((f) => `${f.pass}:${f.warn}`)).toEqual(["true:true", "true:true"]);
    // ... and a pending site that IS classified passes cleanly (no warn), so the
    // moment the owning PR lands the check is a real guard.
    const classified = auditBoundarySite(pending, "classifyBoundary(); tagContent(); <guide>");
    expect(classified.map((f) => `${f.pass}:${f.warn ?? false}`)).toEqual([
      "true:false",
      "true:false",
    ]);
  });

  test("the work tools' site fails without the classification, and its lineage row without the tag", () => {
    const root = join(import.meta.dir, "..", "..", "..");
    const site = BOUNDARY_SITES.find((s) => s.name === "tool-work");
    if (site === undefined) throw new Error("site tool-work missing");
    const source = readFileSync(join(root, site.path), "utf8");
    const unclassified = source
      .replaceAll("classifyBoundary", "screenNothing")
      .replaceAll("@crewhaus/boundary-classifier", "./nothing");
    expect(auditBoundarySite(site, unclassified).map((f) => f.pass)).toEqual([false, true]);
    const untagged = source.replaceAll("tagContent", "tagNothing");
    expect(auditBoundarySite(site, untagged).map((f) => f.pass)).toEqual([true, false]);
  });

  test("the shipped sites hold against this tree: Consult, the guide reply path, recalled memory and work text are classified and tagged", () => {
    const root = join(import.meta.dir, "..", "..", "..");
    for (const name of [
      "tool-consult",
      "runtime-core-guide-reply",
      "runtime-core-recalled-memory",
      "tool-work",
    ]) {
      const site = BOUNDARY_SITES.find((s) => s.name === name);
      if (site === undefined) throw new Error(`site ${name} missing`);
      // runtime-core's source carries a NUL byte; a JS string is unaffected.
      const findings = auditBoundarySite(site, readFileSync(join(root, site.path), "utf8"));
      expect(findings.map((f) => `${f.symbol}:${f.pass}:${f.warn ?? false}`)).toEqual([
        `${name}:true:false`,
        `${name}-lineage:true:false`,
      ]);
    }
    // The verifier seam is declared pending and present in the tree.
    const verifier = BOUNDARY_SITES.find((s) => s.name === "runtime-core-verifier-reply");
    if (verifier === undefined) throw new Error("verifier site missing");
    expect(verifier.pending).toBeDefined();
    const src = readFileSync(join(root, verifier.path), "utf8");
    expect(src.includes(verifier.anchor ?? "\u0000")).toBe(true);
    for (const f of auditBoundarySite(verifier, src)) {
      expect(f.pass).toBe(true); // never fails plain doctor while pending
    }
  });
});

// ---------------------------------------------------------------------------
// Run input: the api and channel sites, and the ingress signals that find a
// new package taking run input without the classifier.
// ---------------------------------------------------------------------------

describe("run-input boundary sites", () => {
  const repoRoot = join(import.meta.dir, "..", "..", "..");
  const site = (name: string) => {
    const found = BOUNDARY_SITES.find((s) => s.name === name);
    if (found === undefined) throw new Error(`site ${name} missing`);
    return found;
  };

  test("the seven sites hold against this tree", () => {
    const expected: Record<string, string[]> = {
      "gateway-server-managed-runs": [
        "gateway-server-managed-runs:true:false",
        "gateway-server-managed-runs-lineage:true:false",
      ],
      "runtime-core-input-origin": [
        "runtime-core-input-origin:true:false",
        "runtime-core-input-origin-lineage:true:false",
      ],
      "serve-mcp-run-input": [
        "serve-mcp-run-input:true:false",
        "serve-mcp-run-input-lineage:true:false",
      ],
      "gateway-server-run-input": [
        "gateway-server-run-input:true:false",
        "gateway-server-run-input-lineage:true:false",
      ],
      "queue-consumer": ["queue-consumer:true:false", "queue-consumer-lineage:true:false"],
      "worker-runtime-loop": ["worker-runtime-loop:true:false"],
      "voice-runtime": ["voice-runtime:true:false"],
    };
    for (const [name, symbols] of Object.entries(expected)) {
      const s = site(name);
      const findings = auditBoundarySite(s, readFileSync(join(repoRoot, s.path), "utf8"));
      expect(findings.map((f) => `${f.symbol}:${f.pass}:${f.warn ?? false}`)).toEqual(symbols);
    }
  });

  test("the queued-run and seed rows fail without the classification, and their lineage rows without the tag", () => {
    for (const name of ["gateway-server-managed-runs", "runtime-core-input-origin"]) {
      const s = site(name);
      const source = readFileSync(join(repoRoot, s.path), "utf8");
      expect(source).toContain('origin: "api"');
      const unclassified = source
        .replaceAll("classifyBoundary", "screenNothing")
        .replaceAll("@crewhaus/boundary-classifier", "./nothing");
      expect(auditBoundarySite(s, unclassified).map((f) => f.pass)).toEqual([false, true]);
      const untagged = source
        .replaceAll("withInboundContent", "runOutsideAnyScope")
        .replaceAll("tagContent", "tagNothing");
      expect(auditBoundarySite(s, untagged).map((f) => f.pass)).toEqual([true, false]);
    }
  });

  test("the gateway row reads the run-input check, not the federation one", () => {
    const s = site("gateway-server-run-input");
    const source = readFileSync(join(repoRoot, s.path), "utf8");
    const anchor = s.anchor ?? "\u0000";
    const at = source.indexOf(anchor);
    expect(at).toBeGreaterThan(-1);
    expect(source.indexOf(anchor, at + 1)).toBe(-1); // the anchor is unique
    const windowText = source.slice(Math.max(0, at - (s.window ?? 0)), at);
    expect(windowText).toContain('classifyBoundary(input, { origin: "api" })');
    expect(windowText).toContain("withInboundContent(");
    expect(windowText).not.toContain('origin: "federation"');
    // Without the run-input call the row fails, though the file still
    // classifies federation payloads.
    const stripped = source.replace(
      'classifyBoundary(input, { origin: "api" })',
      "Promise.resolve(undefined)",
    );
    expect(stripped).not.toBe(source);
    expect(stripped).toContain('classifyBoundary(envelope.payload, { origin: "federation" })');
    const findings = auditBoundarySite(s, stripped);
    expect(findings[0]?.symbol).toBe("gateway-server-run-input");
    expect(findings[0]?.pass).toBe(false);
    expect(findings[0]?.reason).toContain("security regression");
  });

  test("the serve --mcp row fails without the classification, and its lineage row without the tag", () => {
    const s = site("serve-mcp-run-input");
    const source = readFileSync(join(repoRoot, s.path), "utf8");
    expect(source).toContain('classifyBoundary(message, { origin: "api" })');
    const unclassified = source
      .replaceAll("classifyBoundary", "screenNothing")
      .replaceAll("@crewhaus/boundary-classifier", "./nothing");
    expect(auditBoundarySite(s, unclassified).map((f) => f.pass)).toEqual([false, true]);
    const untagged = source.replaceAll("withInboundContent", "runOutsideAnyScope");
    expect(auditBoundarySite(s, untagged).map((f) => f.pass)).toEqual([true, false]);
  });

  test("the lineage check accepts run-context's inbound scope in place of tagContent", () => {
    const s = { name: "x", path: "packages/x/src/index.ts", requireTag: true as const };
    const scoped = auditBoundarySite(
      s,
      'await classifyBoundary(t, { origin: "api" }); withInboundContent([entry], run);',
    );
    expect(scoped.map((f) => f.pass)).toEqual([true, true]);
    const neither = auditBoundarySite(s, 'await classifyBoundary(t, { origin: "api" });');
    expect(neither.map((f) => f.pass)).toEqual([true, false]);
  });

  test("a package taking run input without the classifier is reported, and exempt once it classifies", () => {
    const planted: Record<string, { file: string; symbol: string; origin: string }> = {
      "my-rpc-gateway": {
        file: "const req = decodeRequest(body);\n",
        symbol: "run-request-ingress",
        origin: "api",
      },
      "my-job-runner": {
        file: "const jobs = await opts.queue.pull({ maxBatch: 1 });\n",
        symbol: "queue-job-ingress",
        origin: "api",
      },
      "my-voice-bridge": {
        file: 'send({ type: "input_audio_buffer.append", audio });\n',
        symbol: "realtime-voice-ingress",
        origin: "channel",
      },
    };
    for (const [name, { file }] of Object.entries(planted)) {
      mkdirSync(join(root, "packages", name, "src"), { recursive: true });
      writeFileSync(join(root, "packages", name, "src", "index.ts"), file);
    }
    const findings = detectBoundaryDrift(root);
    expect(findings).toHaveLength(3);
    for (const [name, { symbol, origin }] of Object.entries(planted)) {
      const f = findings.find((x) => x.file === `packages/${name}/src`);
      expect(f?.symbol).toBe(symbol);
      expect(f?.reason).toContain(`(origin: ${origin})`);
      expect(f?.pass).toBe(true);
      expect(f?.warn).toBe(true);
    }
    for (const name of Object.keys(planted)) {
      writeFileSync(
        join(root, "packages", name, "src", "screen.ts"),
        'import { classifyBoundary } from "@crewhaus/boundary-classifier";\n',
      );
    }
    expect(detectBoundaryDrift(root)).toEqual([]);
  });

  test("this tree's run-input packages classify, so the drift scan does not flag them", () => {
    const keys = detectBoundaryDrift(repoRoot).map((f) => f.file);
    for (const pkg of ["gateway-server", "queue-consumer", "voice-runtime", "worker-runtime"]) {
      expect(keys).not.toContain(`packages/${pkg}/src`);
    }
  });
});

describe("compaction boundary site", () => {
  const repoRoot = join(import.meta.dir, "..", "..", "..");
  const site = BOUNDARY_SITES.find((s) => s.name === "compaction-autocompact");

  test("it requires the lineage tag, and the summary path in this tree classifies and tags", () => {
    if (site === undefined) throw new Error("compaction-autocompact site missing");
    expect(site.requireTag).toBe(true);
    const findings = auditBoundarySite(site, readFileSync(join(repoRoot, site.path), "utf8"));
    expect(findings.map((f) => `${f.symbol}:${f.pass}:${f.warn ?? false}`)).toEqual([
      "compaction-autocompact:true:false",
      "compaction-autocompact-lineage:true:false",
    ]);
  });

  test("a source that classifies the summary but never tags it fails the lineage check", () => {
    if (site === undefined) throw new Error("compaction-autocompact site missing");
    const findings = auditBoundarySite(
      site,
      'const boundary = await classifyBoundary(summary, { origin: "compaction" });',
    );
    const lineage = findings.find((f) => f.symbol === "compaction-autocompact-lineage");
    expect(lineage?.pass).toBe(false);
    expect(lineage?.reason).toContain("no reference to tagContent");
  });
});

describe("the inbound delivery boundary site", () => {
  test("holds against this tree, and fails when a body reaches a receiver unclassified", () => {
    const row = BOUNDARY_SITES.find((s) => s.name === "hangar-ingress");
    if (row === undefined) throw new Error("site hangar-ingress missing");
    const source = readFileSync(join(import.meta.dir, "..", "..", "..", row.path), "utf8");
    expect(auditBoundarySite(row, source).map((f) => f.pass)).toEqual([true]);
    const without = source.replace("await classifyBoundary(", "await passedAlong(");
    expect(without).not.toBe(source);
    expect(auditBoundarySite(row, without).map((f) => f.pass)).toEqual([false]);
  });
});

describe("project source boundary sites", () => {
  const repoRoot = join(import.meta.dir, "..", "..", "..");
  const site = (name: string) => {
    const found = BOUNDARY_SITES.find((s) => s.name === name);
    if (found === undefined) throw new Error(`site ${name} missing`);
    return found;
  };

  test("the read tools' and the collector's rows hold against this tree", () => {
    const tools = site("tool-project");
    expect(tools.requireTag).toBe(true);
    const toolFindings = auditBoundarySite(tools, readFileSync(join(repoRoot, tools.path), "utf8"));
    expect(toolFindings.map((f) => `${f.symbol}:${f.pass}:${f.warn ?? false}`)).toEqual([
      "tool-project:true:false",
      "tool-project-lineage:true:false",
    ]);
    const collector = site("tool-project-collector");
    expect(collector.requireTag).toBeUndefined();
    const collected = auditBoundarySite(
      collector,
      readFileSync(join(repoRoot, collector.path), "utf8"),
    );
    expect(collected.map((f) => `${f.symbol}:${f.pass}:${f.warn ?? false}`)).toEqual([
      "tool-project-collector:true:false",
    ]);
  });

  test("the collector's row fails without the classification", () => {
    const collector = site("tool-project-collector");
    const source = readFileSync(join(repoRoot, collector.path), "utf8")
      .replaceAll("classifyBoundary", "screenNothing")
      .replaceAll("@crewhaus/boundary-classifier", "./nothing");
    expect(auditBoundarySite(collector, source).map((f) => f.pass)).toEqual([false]);
  });

  test("the creation engine's rows hold against this tree, and fail without the classification", () => {
    for (const name of ["creation-engine", "creation-engine-interview"]) {
      const row = site(name);
      const source = readFileSync(join(repoRoot, row.path), "utf8");
      expect(auditBoundarySite(row, source).map((f) => f.pass)).toEqual([true]);
      const unclassified = source
        .replaceAll("classifyBoundary", "screenNothing")
        .replaceAll("@crewhaus/boundary-classifier", "./nothing");
      expect(auditBoundarySite(row, unclassified).map((f) => f.pass)).toEqual([false]);
    }
  });

  test("the read tools' row fails without the classification, and its lineage row without the tag", () => {
    const tools = site("tool-project");
    const source = readFileSync(join(repoRoot, tools.path), "utf8");
    const unclassified = source
      .replaceAll("classifyBoundary", "screenNothing")
      .replaceAll("@crewhaus/boundary-classifier", "./nothing");
    expect(auditBoundarySite(tools, unclassified).map((f) => f.pass)).toEqual([false, true]);
    const untagged = source.replaceAll("tagContent", "tagNothing");
    expect(auditBoundarySite(tools, untagged).map((f) => f.pass)).toEqual([true, false]);
  });

  test("a package running the collector or stamping text at source is reported until it classifies", () => {
    const planted: Record<string, { file: string; symbol: string }> = {
      "my-project-host": {
        file: 'import { collectRepository } from "@crewhaus/tool-project/repo-discovery";\n',
        symbol: "project-collector-ingress",
      },
      "my-issue-reader": {
        file: 'export const read = (t: string) => ({ title: t, origin: "source" });\n',
        symbol: "source-origin-ingress",
      },
    };
    for (const [name, { file }] of Object.entries(planted)) {
      mkdirSync(join(root, "packages", name, "src"), { recursive: true });
      writeFileSync(join(root, "packages", name, "src", "index.ts"), file);
    }
    const findings = detectBoundaryDrift(root);
    expect(findings).toHaveLength(2);
    for (const [name, { symbol }] of Object.entries(planted)) {
      const hits = findings.filter((x) => x.file === `packages/${name}/src`);
      expect(hits).toHaveLength(1);
      expect(hits[0]?.symbol).toBe(symbol);
      expect(hits[0]?.reason).toContain("(origin: source)");
      expect(hits[0]?.pass).toBe(true);
      expect(hits[0]?.warn).toBe(true);
    }
    for (const name of Object.keys(planted)) {
      writeFileSync(
        join(root, "packages", name, "src", "screen.ts"),
        'import { classifyBoundary } from "@crewhaus/boundary-classifier";\n',
      );
    }
    expect(detectBoundaryDrift(root)).toEqual([]);
  });

  test("this tree raises neither project-source signal", () => {
    const symbols = detectBoundaryDrift(repoRoot).map((f) => f.symbol);
    expect(symbols).not.toContain("project-collector-ingress");
    expect(symbols).not.toContain("source-origin-ingress");
  });
});

// A harness's stored records, read back into a model call outside the run that wrote them.
describe("stored records — drift signal", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "drift-records-"));
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  test("a package putting stored records in front of a model is reported until it classifies", () => {
    const src = join(root, "packages", "my-record-reader", "src");
    mkdirSync(src, { recursive: true });
    writeFileSync(
      join(src, "index.ts"),
      "export const block = (r: string) => `<stored_record>${r}</stored_record>`;\n",
    );
    const findings = detectBoundaryDrift(root);
    expect(findings).toHaveLength(1);
    expect(findings[0]?.symbol).toBe("record-origin-ingress");
    expect(findings[0]?.reason).toContain("(origin: record)");
    expect(findings[0]?.pass).toBe(true);
    expect(findings[0]?.warn).toBe(true);
    writeFileSync(
      join(src, "screen.ts"),
      'import { classifyBoundary } from "@crewhaus/boundary-classifier";\n',
    );
    expect(detectBoundaryDrift(root)).toEqual([]);
  });
});
