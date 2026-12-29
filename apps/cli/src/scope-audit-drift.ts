import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

/**
 * Item 49 — scope-audit drift watch: the persistence + baseline-diff +
 * boundary-drift core behind `crewhaus doctor --philosophy-alignment
 * --json/--baseline/--accept-baseline`, factored out of the entry file
 * `index.ts` (which runs a top-level argv switch and so cannot be imported
 * by a test without executing the CLI). Side-effect-free on import and
 * directly unit-testable, mirroring `scope-audit.ts` / `security-digest.ts`.
 *
 * The problem this closes: `doctor --philosophy-alignment` audited boundary
 * call sites and tool scopes but was run-and-forget print-only — a
 * regression (or a NEW un-classified ingress) looked identical to
 * known-accepted findings, so nobody could gate CI on it. Three pieces:
 *
 *   1. Stable finding identity. Every audit finding now carries a
 *      (class, file, symbol) triple; `findingId` hashes it so a finding
 *      keeps its id across runs even when the human-facing label or reason
 *      wording changes. Labels/reasons are deliberately NOT hashed. Renaming
 *      or moving a file (or renaming a symbol) mints a NEW id by design —
 *      the gate fails closed on the "new" finding and the baseline must be
 *      re-accepted with --accept-baseline.
 *
 *   2. Baselined diffs, following `@crewhaus/regression-runner`'s `gate()`
 *      shape (verdict + reason + report). `diffScopeAuditSnapshots` splits
 *      current findings into new / accepted / resolved against
 *      `.crewhaus/scope-audit/baseline.json`; the verdict fails ONLY on new
 *      findings — legacy accepted findings never block, so the gate can be
 *      adopted on a repo with known warts.
 *
 *   3. Boundary-site drift detection. The audit's canonical boundary list
 *      is hardcoded (six sites in index.ts) and checks only that KNOWN
 *      sites still call `classifyBoundary`; nothing caught a NEW
 *      cross-trust ingress that skipped classification. `detectBoundaryDrift`
 *      extends the same mechanism (read package sources, substring-match)
 *      with a small set of conservative ingress signals derived from the
 *      boundary-classifier TrustOrigin taxonomy, and flags packages that
 *      match a signal but never reference the classification fabric.
 *      Findings are REPORT-ONLY (warn, pass: true) in plain mode; only the
 *      --baseline gate fails on them, and only when they are NEW.
 */

/** Finding classes the philosophy audit emits. `boundary-drift` is the new
 *  detector; the rest map 1:1 onto the pre-existing printed checks. */
export type PhilosophyFindingClass =
  | "pillar-doc"
  | "package-presence"
  | "boundary-site"
  | "tool-scope"
  | "contributor-doc"
  | "boundary-drift"
  /** 0.6.0 §10.1 — the spec-level model-plan checks run over the cwd spec. */
  | "model-plan"
  /** 0.8.0 §10 — a grammar with exactly one definition in the tree (the citation-marker regex). */
  | "single-definition"
  /** 0.8.0 §10 — a package that must not import a class of packages (provability ↛ model adapters). */
  | "import-boundary"
  /** 0.8.0 §10 / §9.2 — a spec path the optimizer must never patch (`provability.level`). */
  | "optimizer-exclusion";

export type PhilosophyFinding = {
  readonly class: PhilosophyFindingClass;
  /** Repo-relative path the finding is about ("" for repo-level checks). */
  readonly file: string;
  /** Stable symbol within (class, file) — a site/tool/signal name. */
  readonly symbol: string;
  readonly label: string;
  readonly pass: boolean;
  /** warn+pass renders as "~" — informational, never fails plain doctor. */
  readonly warn?: boolean;
  readonly reason?: string;
};

/**
 * Stable finding id: sha256 over the (class, file, symbol) identity triple,
 * truncated to 12 hex chars (48 bits — collision-safe at this cardinality
 * and short enough to read in a diff). Labels and reasons are excluded on
 * purpose: rewording a message must not orphan a baselined finding.
 *
 * The NUL separator makes the triple unambiguous (no field can contain it).
 * It MUST stay the `\u0000` ESCAPE SEQUENCE in this source: a literal NUL
 * byte makes git treat the whole module as a binary blob (unreviewable
 * diffs) and invites silent id-invalidation by NUL-stripping tools. The
 * escape and the literal produce identical runtime bytes, so every existing
 * findingId and accepted baseline stays valid — scope-audit-drift.test.ts
 * pins both the source byte-hygiene and a known id value.
 */
export function findingId(f: Pick<PhilosophyFinding, "class" | "file" | "symbol">): string {
  return createHash("sha256")
    .update(`${f.class}\u0000${f.file}\u0000${f.symbol}`)
    .digest("hex")
    .slice(0, 12);
}

/** A finding as persisted in a snapshot/baseline file. */
export type PersistedFinding = PhilosophyFinding & { readonly id: string };

export type ScopeAuditSnapshot = {
  readonly version: 1;
  readonly generatedAt: string;
  /** Actionable findings only — see `isActionableFinding`. */
  readonly findings: ReadonlyArray<PersistedFinding>;
};

export const SCOPE_AUDIT_RELPATH = ".crewhaus/scope-audit";
export const SCOPE_AUDIT_BASELINE_FILENAME = "baseline.json";

export function scopeAuditDir(rootDir: string): string {
  return join(rootDir, SCOPE_AUDIT_RELPATH);
}

export function scopeAuditBaselinePath(rootDir: string): string {
  return join(scopeAuditDir(rootDir), SCOPE_AUDIT_BASELINE_FILENAME);
}

/** Dated snapshot path: `.crewhaus/scope-audit/<YYYY-MM-DD>.json` (UTC).
 *  Re-running on the same day overwrites — the snapshot is a deterministic
 *  function of the tree, so the latest run of the day is the record. */
export function scopeAuditSnapshotPath(rootDir: string, now: () => number): string {
  return join(scopeAuditDir(rootDir), `${new Date(now()).toISOString().slice(0, 10)}.json`);
}

/**
 * What gets persisted (and therefore baselined/gated): hard failures, plus
 * boundary-drift reports (which are warn-tier in plain mode but exactly the
 * findings the drift watch exists to gate). Green checks and benign
 * environment warns (e.g. "sibling ../docs not cloned") are excluded — they
 * are not findings, and baselining them would make an absent docs checkout
 * flip the gate.
 */
export function isActionableFinding(f: PhilosophyFinding): boolean {
  return !f.pass || f.class === "boundary-drift";
}

export function buildScopeAuditSnapshot(
  findings: ReadonlyArray<PhilosophyFinding>,
  now: () => number = () => Date.now(),
): ScopeAuditSnapshot {
  const actionable = findings
    .filter(isActionableFinding)
    .map((f) => ({ ...f, id: findingId(f) }))
    .sort((a, b) => a.id.localeCompare(b.id));
  return { version: 1, generatedAt: new Date(now()).toISOString(), findings: actionable };
}

/** Thrown on a malformed baseline/snapshot file. The CLI routes it through
 *  `die()` — a gate whose accepted-set is unreadable must fail loudly, not
 *  silently treat everything (or nothing) as new. */
export class ScopeAuditBaselineError extends Error {
  override readonly name = "ScopeAuditBaselineError";
}

/** Read + validate a snapshot file; undefined when it does not exist. */
export function loadScopeAuditSnapshot(path: string): ScopeAuditSnapshot | undefined {
  if (!existsSync(path)) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    throw new ScopeAuditBaselineError(
      `${path} is not valid JSON (${(err as Error).message}) — re-accept with --accept-baseline`,
    );
  }
  const snap = parsed as { version?: unknown; findings?: unknown };
  if (snap.version !== 1 || !Array.isArray(snap.findings)) {
    throw new ScopeAuditBaselineError(
      `${path} is not a v1 scope-audit snapshot — re-accept with --accept-baseline`,
    );
  }
  return parsed as ScopeAuditSnapshot;
}

/** Gate verdict, following regression-runner's `gate()` shape
 *  (verdict / reason / report arrays). */
export type ScopeAuditGateVerdict = {
  readonly verdict: "pass" | "fail";
  readonly reason?: string;
  /** In current but not the baseline — the ONLY thing that fails the gate. */
  readonly newFindings: ReadonlyArray<PersistedFinding>;
  /** In both — legacy accepted findings; never block. */
  readonly acceptedFindings: ReadonlyArray<PersistedFinding>;
  /** In the baseline but no longer current — fixed since acceptance. */
  readonly resolvedFindings: ReadonlyArray<PersistedFinding>;
};

/**
 * Diff the current snapshot against the last accepted baseline. Identity is
 * the stable finding id, so wording changes don't churn the diff. A missing
 * baseline (`undefined`) fails IF there is anything to accept — a gate that
 * silently passed forever because nobody ever ran --accept-baseline would
 * fabricate assurance — and passes on a genuinely clean tree.
 */
export function diffScopeAuditSnapshots(
  baseline: ScopeAuditSnapshot | undefined,
  current: ScopeAuditSnapshot,
): ScopeAuditGateVerdict {
  if (baseline === undefined) {
    if (current.findings.length === 0) {
      return { verdict: "pass", newFindings: [], acceptedFindings: [], resolvedFindings: [] };
    }
    return {
      verdict: "fail",
      reason: `no accepted baseline and ${current.findings.length} finding(s) present — review them and run \`crewhaus doctor --philosophy-alignment --accept-baseline\``,
      newFindings: [...current.findings],
      acceptedFindings: [],
      resolvedFindings: [],
    };
  }
  const baselineById = new Map(baseline.findings.map((f) => [f.id, f]));
  const currentIds = new Set(current.findings.map((f) => f.id));
  const newFindings = current.findings.filter((f) => !baselineById.has(f.id));
  const acceptedFindings = current.findings.filter((f) => baselineById.has(f.id));
  const resolvedFindings = baseline.findings.filter((f) => !currentIds.has(f.id));
  if (newFindings.length > 0) {
    return {
      verdict: "fail",
      reason: `${newFindings.length} NEW finding(s) not in the accepted baseline (${newFindings
        .map((f) => f.id)
        .join(", ")})`,
      newFindings,
      acceptedFindings,
      resolvedFindings,
    };
  }
  return { verdict: "pass", newFindings, acceptedFindings, resolvedFindings };
}

// ---------------------------------------------------------------------------
// Boundary-site drift detection
// ---------------------------------------------------------------------------

/**
 * Markers that a package participates in the classification fabric. Any of
 * these appearing in a package's sources exempts it from drift findings:
 *   - classifyBoundary / boundary-classifier — the chokepoint itself;
 *   - classifyInbound — channel-adapter-base's wrapper around it;
 *   - chain-adapter-base — whose shared ingress helper classifies centrally,
 *     so concrete chain adapters routing through it are covered.
 * Same substring mechanism as the existing six-site check in index.ts.
 */
const CLASSIFICATION_MARKERS = [
  "classifyBoundary",
  "boundary-classifier",
  "classifyInbound",
  "chain-adapter-base",
] as const;

/**
 * The template literal that builds the block a person's profile notes are put in front of a
 * model in, as it stands in source (the line break escaped). The boundary site and the drift
 * signal below both look for it; a doc comment that names the tag does not match.
 */
const PEOPLE_BLOCK_TEMPLATE = "`<people_context>\\n";

/**
 * One canonical boundary site the six-site check (Pillar 3) audits: a source
 * file that ingests cross-trust content and must reference `classifyBoundary`
 * (and, for the reply paths, `tagContent`). 0.6.0 §10.1 added the anchored
 * form: `anchor` is the literal marking where a Consult / guide / verifier
 * reply is injected into the parent's context, and BOTH calls must appear
 * within `window` characters BEFORE it — a whole-file substring test on
 * runtime-core would pass trivially (it classifies tool results), so the
 * reply-path drift guard reads only the injection site's neighbourhood.
 * `pending` marks a seam another PR owns: an unclassified reply path is then
 * a warn-tier finding (plain doctor keeps exiting 0), and it flips to a hard
 * finding the moment the classification lands and later regresses.
 */
export type BoundarySite = {
  readonly name: string;
  readonly path: string;
  readonly requireTag?: true;
  readonly anchor?: string;
  readonly window?: number;
  readonly pending?: string;
};

export const BOUNDARY_SITES: ReadonlyArray<BoundarySite> = [
  { name: "tool-mcp", path: "packages/tool-mcp/src/index.ts" },
  { name: "sub-agent-spawner", path: "packages/sub-agent-spawner/src/index.ts" },
  { name: "skills-registry", path: "packages/skills-registry/src/index.ts" },
  // A kept summary is classified and lineage-tagged into the run at "compaction".
  {
    name: "compaction-autocompact",
    path: "packages/compaction-autocompact/src/index.ts",
    requireTag: true,
  },
  { name: "federation-router", path: "packages/federation-router/src/index.ts" },
  { name: "channel-adapter-base", path: "packages/channel-adapter-base/src/index.ts" },
  // 0.3.0 memory release: recalled wiki bodies re-enter the model context
  // across a session boundary — classified at the "memory" origin.
  { name: "tool-wiki", path: "packages/tool-wiki/src/index.ts" },
  // 0.6.0 model-plan release (§7.5, §10.1): a Consult reply — a roster
  // sibling's model output — re-enters the parent's context; classified
  // at the "consult" origin AND lineage-tagged inside the tool (the runtime
  // skips its own pass for this tool, so the tag must live here too).
  { name: "tool-consult", path: "packages/tool-consult/src/index.ts", requireTag: true },
  // 0.6.0 §7.4 / §10.1 — the GUIDE reply path: the guide model's text is
  // appended to the parent's own system region as `<guide>`; it is
  // classified at TrustOrigin "consult" and lineage-tagged right before.
  {
    name: "runtime-core-guide-reply",
    path: "packages/runtime-core/src/index.ts",
    requireTag: true,
    // The template literal that builds the block — the bare `<guide>` token
    // also appears in doc comments elsewhere in the file.
    anchor: "text: `<guide>",
    window: 2500,
  },
  // Auto-recall: fact, wiki, and session-summary lines recalled from earlier
  // sessions are rendered into the system region as `<recalled_memory>`; each
  // line, then the admitted lines joined (an injection split across two of
  // them), is classified at TrustOrigin "memory", and the lines still admitted
  // are lineage-tagged right before.
  {
    name: "runtime-core-recalled-memory",
    path: "packages/runtime-core/src/index.ts",
    requireTag: true,
    // The template literal that builds the block — the bare tag also appears
    // in doc comments elsewhere in the file.
    anchor: "`<recalled_memory>\\nRelevant facts",
    window: 1500,
  },
  // 0.6.0 §7.3 / §10.1 — the VERIFIER reply path: on a failing in-loop grade
  // the judge's rationale (a model output) is interpolated into a synthetic
  // user message ("Grader feedback: …"). The cascade PR (9c) owns this seam.
  {
    name: "runtime-core-verifier-reply",
    path: "packages/runtime-core/src/index.ts",
    requireTag: true,
    anchor: "Grader feedback:",
    window: 2500,
    pending:
      "the verifier (grader rationale) reply path is classified by the 0.6.0 cascade PR (9c); until it lands this is a drift watch, not a failure",
  },
  // Inbound deliveries (chat, GitHub): the one listener classifies each body at its
  // receiver's origin right before handing it to the receiver.
  {
    name: "hangar-ingress",
    path: "packages/hangar-server/src/ingress.ts",
    anchor: "receiver.handle({ ...unclassified, classified }",
    window: 400,
  },
  // Run input at TrustOrigin "api": managed `runs.create` / `runs.continue`
  // input is classified in the envelope path before the run's handler, and
  // kept text tags the run's first context through run-context's inbound
  // scope. A managed run's handler is handed the verdict and records the run
  // before a refused input fails it. The file also classifies federation
  // payloads, so the row reads only the window before the success return,
  // which holds the run-input check and the scope and stops short of the
  // federation call.
  {
    name: "gateway-server-run-input",
    path: "packages/gateway-server/src/index.ts",
    requireTag: true,
    anchor: "return encodeSuccess(id, result);",
    window: 3000,
  },
  // A queued managed run's input, which never passes through a request:
  // classified at "api" where the follower claims it, and tagged into the
  // run's first context the same way.
  {
    name: "gateway-server-managed-runs",
    path: "packages/gateway-server/src/managed-runs.ts",
    requireTag: true,
  },
  // A one-shot job's seed under CREWHAUS_INPUT_ORIGIN=api, classified at "api"
  // before the first top-level loop's first model call and tagged into its
  // context.
  {
    name: "runtime-core-input-origin",
    path: "packages/runtime-core/src/input-origin.ts",
    requireTag: true,
  },
  // A graph pause's decision, classified at "api" before the paused node reads
  // it and tagged into the run; a refused one fails the resume.
  {
    name: "graph-engine-resume-decision",
    path: "packages/graph-engine/src/index.ts",
    requireTag: true,
  },
  // A batch job's payload, classified at "api" before the job's handler and
  // tagged into its run the same way.
  { name: "queue-consumer", path: "packages/queue-consumer/src/index.ts", requireTag: true },
  // What an MCP client sends to `crewhaus serve --mcp` (stdio or `--sse`),
  // classified at "api" before the call's turn and tagged into the turn's
  // first context through the same inbound scope.
  { name: "serve-mcp-run-input", path: "apps/cli/src/serve-mcp.ts", requireTag: true },
  // Every message a Worker build's loop is handed, at "channel", before its
  // first model call. The edge keeps no lineage: refused, not tagged.
  { name: "worker-runtime-loop", path: "packages/worker-runtime/src/loop.ts" },
  // A voice caller's transcribed speech and text sent into a session, at
  // "channel". A voice session has no run context to tag.
  { name: "voice-runtime", path: "packages/voice-runtime/src/index.ts" },
  // Work item text read back by WorkList and WorkGet, field by field at the origin each
  // field was written through ("api", "memory", "mcp", and "source" for an adopted issue's
  // text), and tagged inside the tools (they opt out of the runtime's own pass).
  { name: "tool-work", path: "packages/tool-work/src/index.ts", requireTag: true },
  // Project sources read back by SourceList, SourceGet, ProjectMap and ProjectReport,
  // re-classified at "source" row by row and side by side, and tagged inside the tools
  // (they opt out of the runtime's own pass).
  { name: "tool-project", path: "packages/tool-project/src/index.ts", requireTag: true },
  // The collector: every chunk of a repository file, commit subject, picked issue or
  // document is classified at "source" before it is stored. No run exists at
  // collection, so there is no lineage to tag here; the read tools tag.
  { name: "tool-project-collector", path: "packages/tool-project/src/repo-discovery/collect.ts" },
  // A creation session's model call: what a person wrote (answers, what the harness is for,
  // agreement rows) is classified at "api" before the call, and what was read from their
  // sources was classified at "source" when it was collected. The call has no tools and no
  // run, so there is no lineage to tag.
  { name: "creation-engine", path: "packages/creation-engine/src/reflect.ts" },
  // What watch-me observed, shown to the model that interviews a person for a spec:
  // classified at "source" before the first question.
  { name: "creation-engine-interview", path: "packages/creation-engine/src/interview.ts" },
  // A person's profile notes, projected into a conversation the person let the
  // harness use them in: each note, then the admitted notes joined (an
  // injection split across two of them), is classified at TrustOrigin "people"
  // with the local layers only, and the notes still admitted are tagged into
  // the run's people lineage right before the block is built.
  {
    name: "runtime-core-people-context",
    path: "packages/runtime-core/src/people-seam.ts",
    requireTag: true,
    anchor: PEOPLE_BLOCK_TEMPLATE,
    window: 4000,
  },
  // Home's assistant: every stored record it shows a model, a row at a time and the rows
  // of one answer side by side, is classified at TrustOrigin "record" with the local layers
  // only, and the records kept are tagged into the conversation's lineage.
  {
    name: "hangar-assistant-records",
    path: "packages/hangar-server/src/assistant/pieces.ts",
    requireTag: true,
  },
  // The member's own question to it: classified at "api" before the first model call (a
  // malicious one is refused and never sent), then tagged.
  {
    name: "hangar-assistant-question",
    path: "packages/hangar-server/src/assistant/turn.ts",
    requireTag: true,
  },
];

/**
 * Audit one boundary site against its source text (`undefined` when the file
 * is absent). Pure: the caller owns the filesystem.
 */
export function auditBoundarySite(
  site: BoundarySite,
  source: string | undefined,
): PhilosophyFinding[] {
  const findings: PhilosophyFinding[] = [];
  if (source === undefined) {
    findings.push({
      class: "boundary-site",
      file: site.path,
      symbol: site.name,
      label: `Pillar 3 — ${site.name} source present`,
      pass: false,
      reason: `${site.path} not found`,
    });
    return findings;
  }
  const softFail = site.pending !== undefined;
  // Anchored sites read only the window before the injection literal.
  let body = source;
  if (site.anchor !== undefined) {
    const at = source.indexOf(site.anchor);
    if (at < 0) {
      findings.push({
        class: "boundary-site",
        file: site.path,
        symbol: site.name,
        label: `Pillar 3 — ${site.name} reply path present`,
        pass: softFail,
        ...(softFail ? { warn: true } : {}),
        reason: `anchor ${JSON.stringify(site.anchor)} not found in ${site.path}${softFail ? ` — ${site.pending}` : " — the reply path moved; re-anchor the doctor check"}`,
      });
      return findings;
    }
    body = source.slice(Math.max(0, at - (site.window ?? 2000)), at);
  }
  const where = site.anchor !== undefined ? `before ${JSON.stringify(site.anchor)} in` : "in";
  const classifies = body.includes("classifyBoundary") || body.includes("boundary-classifier");
  findings.push({
    class: "boundary-site",
    file: site.path,
    symbol: site.name,
    label: `Pillar 3 — ${site.name} calls classifyBoundary`,
    pass: classifies || softFail,
    ...(classifies ? {} : softFail ? { warn: true } : {}),
    ...(classifies
      ? {}
      : {
          reason: `no reference to classifyBoundary ${where} ${site.path} — ${softFail ? site.pending : "security regression"}`,
        }),
  });
  if (site.requireTag === true) {
    // §10.1 — a reply path that classifies but never tags leaves the egress
    // fabric blind to the content it admitted. Run input is tagged through
    // run-context's inbound scope, which tags the run's first context.
    const tags =
      body.includes("tagContent") ||
      body.includes("withInboundContent") ||
      body.includes("tagPeopleContent");
    findings.push({
      class: "boundary-site",
      file: site.path,
      symbol: `${site.name}-lineage`,
      label: `Pillar 3 — ${site.name} calls tagContent after a non-blocked verdict`,
      pass: tags || softFail,
      ...(tags ? {} : softFail ? { warn: true } : {}),
      ...(tags
        ? {}
        : {
            reason: `no reference to tagContent ${where} ${site.path} — ${softFail ? site.pending : "the reply reaches the model without lineage"}`,
          }),
    });
  }
  return findings;
}

type DriftSignal = {
  /** Stable symbol for the finding id. */
  readonly symbol: string;
  /** TrustOrigin the ingress maps to (documentation only). */
  readonly origin: string;
  readonly description: string;
  /** Substring the package's concatenated sources must contain… */
  readonly contentNeedle?: string;
  /** …or a package-directory-name pattern. Exactly one of the two is set. */
  readonly packagePattern?: RegExp;
};

/**
 * Conservative cross-trust ingress signals, derived from the
 * boundary-classifier TrustOrigin taxonomy. Deliberately small: each signal
 * is a strong indicator that server/peer/user-controlled content enters the
 * process. (Weak signals — e.g. the literal "SKILL.md", which appears in
 * emitters and doc comments across the tree — are excluded; the baseline
 * mechanism handles honest false positives, but the detector should not
 * manufacture them.)
 */
const DRIFT_SIGNALS: ReadonlyArray<DriftSignal> = [
  {
    symbol: "mcp-sdk-ingress",
    origin: "mcp",
    description: "imports the raw MCP SDK (server-controlled payloads enter here)",
    contentNeedle: "@modelcontextprotocol/",
  },
  {
    symbol: "federation-peer-ingress",
    origin: "federation",
    description: "consumes federation peer payloads (mTLS authenticates WHO, not WHAT)",
    contentNeedle: "@crewhaus/federation-protocol",
  },
  {
    symbol: "channel-inbound-ingress",
    origin: "channel",
    description: "normalizes inbound channel webhooks/messages",
    packagePattern: /^channel-adapter-(?!base$).+/,
  },
  {
    symbol: "chain-content-ingress",
    origin: "chain",
    description: "decodes chain RPC/event content",
    packagePattern: /^chain-adapter-(?!base$).+/,
  },
  // 0.6.0 §10.1 — a nested model side call in the "consult" role (Consult,
  // guide, verifier): its reply is a roster sibling's output shaped by
  // whatever the question carried, and re-enters the parent's context. The
  // needle is the option literal the nested `runChatLoop` is given.
  {
    symbol: "consult-reply-ingress",
    origin: "consult",
    description:
      'runs a nested model side call in the "consult" role whose reply re-enters the parent context',
    contentNeedle: 'modelRole: "consult"',
  },
  // Run input taken in by a library: crewhaus.v1 requests, queue jobs and a
  // realtime voice session. (Worker chat has no needle of its own: the
  // provider adapters share its message types; its BOUNDARY_SITES row guards
  // it.)
  {
    symbol: "run-request-ingress",
    origin: "api",
    description: "decodes crewhaus.v1 requests, whose run input enters here",
    contentNeedle: "= decodeRequest(",
  },
  {
    symbol: "queue-job-ingress",
    origin: "api",
    description: "pulls queue jobs whose payloads become run input",
    contentNeedle: "queue.pull(",
  },
  {
    symbol: "realtime-voice-ingress",
    origin: "channel",
    description: "streams a caller's audio to a realtime model",
    contentNeedle: "input_audio_buffer.append",
  },
  // Project sources: a package that runs the collector takes in repository
  // files, commit subjects, issue and document text, and a package that
  // stamps text at "source" hands it on as project text.
  {
    symbol: "project-collector-ingress",
    origin: "source",
    description: "imports the project collector (repository, issue and document text enter here)",
    contentNeedle: "@crewhaus/tool-project/repo-discovery",
  },
  {
    symbol: "source-origin-ingress",
    origin: "source",
    description: "stamps text it took in at the source origin",
    contentNeedle: 'origin: "source"',
  },
  // A person's profile notes: a package that builds the people block puts
  // notes in front of a model, so it classifies them.
  {
    symbol: "people-context-ingress",
    origin: "people",
    description: "builds the block that puts a person's profile notes in front of a model",
    contentNeedle: PEOPLE_BLOCK_TEMPLATE,
  },
  // A harness's stored records read back into a model call: a package that wraps
  // them for a model classifies them again, at "record".
  {
    symbol: "record-origin-ingress",
    origin: "record",
    description: "puts a harness's stored records in front of a model",
    contentNeedle: "<stored_record",
  },
];

/** Concatenate a package's non-test .ts sources (recursively under src/). */
function readPackageSources(srcDir: string): string {
  const chunks: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir).sort()) {
      const full = join(dir, entry);
      let isDir = false;
      try {
        isDir = statSync(full).isDirectory();
      } catch {
        continue; // raced away / unreadable — skip, never crash the audit
      }
      if (isDir) {
        walk(full);
      } else if (entry.endsWith(".ts") && !entry.endsWith(".test.ts") && !entry.endsWith(".d.ts")) {
        try {
          chunks.push(readFileSync(full, "utf8"));
        } catch {
          // Unreadable source — skip; the audit reports on what it can see.
        }
      }
    }
  };
  walk(srcDir);
  return chunks.join("\n");
}

/**
 * Scan `<repoRoot>/packages/<name>/src` for cross-trust ingress signals and
 * flag packages that match one but never reference the classification
 * fabric ({@link CLASSIFICATION_MARKERS}). Report-only by design: findings
 * come back `pass: true, warn: true` so plain `doctor --philosophy-alignment`
 * keeps exiting 0 on them; the --baseline gate is what fails, and only on
 * findings that are NEW relative to the accepted baseline.
 *
 * Returns [] when `<repoRoot>/packages` does not exist (the audit is
 * factory-repo-shaped, like the six-site check it extends).
 */
export function detectBoundaryDrift(repoRoot: string): PhilosophyFinding[] {
  const packagesDir = join(repoRoot, "packages");
  if (!existsSync(packagesDir)) return [];
  const findings: PhilosophyFinding[] = [];
  for (const pkgName of readdirSync(packagesDir).sort()) {
    const srcDir = join(packagesDir, pkgName, "src");
    if (!existsSync(srcDir)) continue;
    const source = readPackageSources(srcDir);
    if (source === "") continue;
    const classified = CLASSIFICATION_MARKERS.some((m) => source.includes(m));
    if (classified) continue;
    for (const signal of DRIFT_SIGNALS) {
      const matches =
        signal.contentNeedle !== undefined
          ? source.includes(signal.contentNeedle)
          : (signal.packagePattern as RegExp).test(pkgName);
      if (!matches) continue;
      const file = `packages/${pkgName}/src`;
      findings.push({
        class: "boundary-drift",
        file,
        symbol: signal.symbol,
        label: `Pillar 3 drift — ${pkgName} ${signal.description} without classifyBoundary`,
        pass: true,
        warn: true,
        reason: `${file} matches the "${signal.symbol}" cross-trust ingress signal (origin: ${signal.origin}) but never references the boundary-classification fabric — a new ingress that skips classifyBoundary is a security regression (AGENTS.md Pillar 3). If this ingress is classified downstream by design, accept it into the baseline with --accept-baseline.`,
      });
    }
  }
  return findings;
}

/** Render the gate verdict as the CLI's summary lines (baseline mode). */
export function renderGateReport(diff: ScopeAuditGateVerdict): ReadonlyArray<string> {
  const lines: string[] = [];
  for (const f of diff.newFindings) {
    lines.push(`✗ NEW [${f.id}] ${f.label}${f.reason !== undefined ? ` — ${f.reason}` : ""}`);
  }
  for (const f of diff.acceptedFindings) {
    lines.push(`• accepted [${f.id}] ${f.label}`);
  }
  for (const f of diff.resolvedFindings) {
    lines.push(
      `✓ resolved [${f.id}] ${f.label} — no longer present; re-accept to shrink the baseline`,
    );
  }
  lines.push(
    `baseline gate: ${diff.verdict}${diff.reason !== undefined ? ` — ${diff.reason}` : ""} ` +
      `(${diff.newFindings.length} new, ${diff.acceptedFindings.length} accepted, ${diff.resolvedFindings.length} resolved)`,
  );
  return lines;
}
