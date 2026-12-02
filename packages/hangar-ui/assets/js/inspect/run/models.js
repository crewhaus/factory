/**
 * What the run inspector shows, as pure functions over the inspection API's answers
 * (`crewhaus.hangar.v1`, the `inspect.*` operations). No DOM, no request and no clock
 * of its own: a test reads every function with plain data.
 *
 * Every field the API sends says how it is known (`recorded`, `reconstructed`,
 * `not-recorded`, `generated`), and every part that cannot be shown names why (a gap).
 * These functions turn both into words, and never print an empty field, a made-up
 * value or `$0` for a cost nobody priced.
 */

/** Why part of a run cannot be shown. The control contract's closed list, in its order. */
export const INSPECT_GAP_REASONS = Object.freeze([
  "before-0.9",
  "records-off",
  "advisor-off",
  "cost-off",
  "not-supervised",
  "pruned",
  "evicted",
  "truncated",
  "torn",
  "unfinished",
  "diverged",
  "no-access",
  "unsupported",
  "not-recorded",
]);

/**
 * Each gap reason in words: one line per gap. The read model's own words, drawn as
 * plain text, so a command in them carries no code marks; what helps is shown apart.
 */
export const GAP_COPY = Object.freeze({
  "before-0.9": "Recorded before CrewHaus 0.9.0: no context or decision records.",
  "records-off": "Detailed records are turned off for this harness.",
  "advisor-off": "Advisor events were turned off for this run.",
  "cost-off": "Cost was not tracked for this run.",
  "not-supervised":
    "Detailed trace not captured: this run wasn't started by Home or crewhaus daemon. The transcript has the essentials.",
  pruned: "Removed by log cleanup.",
  evicted: "This run's transcript was removed. Only a summary is left.",
  truncated: "Only part of this record was read: a size limit was reached.",
  torn: "A line in the log is damaged and was skipped.",
  unfinished: "Missing: the process stopped before this step finished.",
  diverged: "The record changed while it was read.",
  "no-access": "You can see that this happened, but not what it contained.",
  unsupported: "This isn't available here.",
  "not-recorded": "Not recorded.",
});

/** What a section with no record and no reason says. */
export const NOT_RECORDED = "Not recorded.";

/** The fixed note under what a step did: the record, never the model's reasoning. */
export const WHY_NOTE = "This shows the record, not the model's private reasoning.";
/** A recalled item the model never saw. */
export const HIDDEN_FOR_SAFETY = "Hidden for safety";
/** A model call given nothing but its instructions. */
export const ONLY_INSTRUCTIONS = "This model call had only its instructions.";
/** What a caller without the right to read content is told. */
export const NO_CONTENT_ACCESS = GAP_COPY["no-access"];

/** A span id: 16 lowercase hex. */
export const SPAN_RE = /^[0-9a-f]{16}$/;
/** A step to explain, as `inspect.why` names one. */
export const WHY_ACTION_RE = /^(tool|answer|model|turn):([0-9a-f]{16})$/;
/** A model call to show the context of: its number, or `all`. */
export const CONTEXT_CALL_RE = /^(?:all|[1-9][0-9]{0,6})$/;

/** The states after which a run records nothing more: the run machine's terminal states. */
export const FINAL_RUN_STATES = Object.freeze(["interrupted", "succeeded", "failed", "cancelled"]);

/** How a field is known, as a badge's word. */
export function provenanceWord(state) {
  switch (state) {
    case "recorded":
      return "Recorded";
    case "reconstructed":
      return "Pieced together";
    case "not-recorded":
      return "Not recorded";
    case "generated":
      return "Generated";
    default:
      return "Not recorded";
  }
}

const obj = (value) => (value !== null && typeof value === "object" ? value : null);
const str = (value) => (typeof value === "string" && value !== "" ? value : null);
const num = (value) => (typeof value === "number" && Number.isFinite(value) ? value : null);

/** One gap as `{words, remedy}`: its reason's words, and the verb or setting that helps. */
export function gapLine(gap) {
  const g = obj(gap) ?? {};
  const reason =
    typeof g.reason === "string" && Object.hasOwn(GAP_COPY, g.reason) ? g.reason : null;
  return {
    reason,
    words: reason !== null ? GAP_COPY[reason] : NOT_RECORDED,
    remedy: str(g.remedy),
    ...(num(g.count) !== null && g.count > 1 ? { count: g.count } : {}),
  };
}

/** A run's gaps, one line each, a reason said once. `skip` leaves reasons out. */
export function gapLines(gaps, skip = []) {
  const seen = new Set(skip);
  const out = [];
  for (const gap of Array.isArray(gaps) ? gaps : []) {
    const line = gapLine(gap);
    const key = line.reason ?? "?";
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(line);
  }
  return out;
}

/** A field as `{badge, text, gap}`: its value's words, or why there is none. */
export function provenanceLine(field, show = (value) => String(value)) {
  const f = obj(field) ?? {};
  const badge = provenanceWord(f.state);
  if (f.state === "not-recorded" || f.value === undefined || f.value === null) {
    const gap = f.gap !== undefined ? gapLine(f.gap) : null;
    return { badge: "Not recorded", text: gap?.words ?? NOT_RECORDED, gap, missing: true };
  }
  return { badge, text: show(f.value), gap: null, missing: false };
}

/** A span id when it is one, else null. */
function spanOf(entry) {
  const span = obj(entry)?.span;
  return typeof span === "string" && SPAN_RE.test(span) ? span : null;
}

/** The timeline entry kinds that are steps, and the step each names. */
const WHY_KINDS = Object.freeze({
  tool: "tool",
  answer: "answer",
  "model-call": "model",
  turn: "turn",
});

/** The step a timeline entry names for "Why did this happen?", or null when it names none. */
export function whyActionFor(entry) {
  const kind = obj(entry)?.kind;
  if (typeof kind !== "string" || !Object.hasOwn(WHY_KINDS, kind)) return null;
  const span = spanOf(entry);
  return span === null ? null : `${WHY_KINDS[kind]}:${span}`;
}

/** The model call a timeline entry opens in Context used: its span, or null. */
export function contextTargetFor(entry) {
  return obj(entry)?.kind === "model-call" ? spanOf(entry) : null;
}

/**
 * The cost in words. The server's `words` when it sent them; without them a priced
 * amount in dollars, and "Cost unknown" when no amount is known. Never `$0` for a
 * cost nobody priced.
 */
export function costWords(cost) {
  const value = obj(obj(cost)?.value) ?? obj(cost);
  const micros = value?.usdMicros;
  const words = str(value?.words);
  if (micros === null || micros === undefined) {
    if (words !== null && !/^\$0(?:\.0+)?$/.test(words)) return words;
    return obj(cost)?.state === "not-recorded" ? "Cost not tracked" : "Cost unknown";
  }
  if (words !== null) return words;
  if (typeof micros !== "number" || !Number.isFinite(micros)) return "Cost unknown";
  const dollars = micros / 1_000_000;
  return dollars > 0 && dollars < 0.01 ? "under $0.01" : `$${dollars.toFixed(2)}`;
}

/** "just now", "4 min ago", "3 h ago", "2 days ago"; null when unknown. */
export function agoWords(iso, nowMs) {
  const at = typeof iso === "string" ? Date.parse(iso) : Number.NaN;
  if (Number.isNaN(at) || typeof nowMs !== "number") return null;
  const diff = Math.max(0, nowMs - at);
  if (diff < 45_000) return "just now";
  if (diff < 3_600_000) return `${Math.round(diff / 60_000)} min ago`;
  if (diff < 86_400_000) return `${Math.round(diff / 3_600_000)} h ago`;
  const days = Math.round(diff / 86_400_000);
  return `${days} day${days === 1 ? "" : "s"} ago`;
}

/** "took 38 s", "took 4 min"; null when unknown. */
export function tookWords(ms) {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return null;
  if (ms < 1000) return "took under 1 s";
  if (ms < 60_000) return `took ${Math.round(ms / 1000)} s`;
  if (ms < 3_600_000) return `took ${Math.round(ms / 60_000)} min`;
  return `took ${Math.round(ms / 3_600_000)} h`;
}

/** A spec revision, shortened as the run view shows one. */
export function shortRevision(rev) {
  return typeof rev === "string" && rev !== "" ? rev.replace(/^sha256:/, "").slice(0, 12) : null;
}

/** A run state's dot: never colour alone, always beside its word. */
export function statusTone(state) {
  switch (state) {
    case "succeeded":
      return "ok";
    case "failed":
      return "bad";
    case "cancelled":
    case "interrupted":
    case "waiting-for-approval":
    case "waiting-for-input":
    case "paused":
      return "warn";
    case "queued":
    case "preparing":
    case "running":
      return "ok";
    default:
      return "unknown";
  }
}

/** Whether a summary's status says the run will record nothing more. */
export function isFinalStatus(summary) {
  const state = obj(obj(obj(summary)?.status)?.value)?.state;
  return typeof state === "string" && FINAL_RUN_STATES.includes(state);
}

/** The ids of runs this summary names: its parent, and the runs it started. */
function relatedRuns(summary) {
  const s = obj(summary) ?? {};
  const children = (Array.isArray(s.children) ? s.children : [])
    .map((child) => obj(child))
    .filter((child) => child !== null && typeof child.run === "string")
    .map((child) => ({ run: child.run, name: str(child.name) }));
  return { parent: str(s.parent), children };
}

/**
 * The summary card's lines from `inspect.summary`'s answer. Content left out for want
 * of the right to read it is said once, in words, and never drawn as empty fields.
 */
export function summaryLines(summary, { now } = {}) {
  const s = obj(summary) ?? {};
  const status = obj(obj(s.status)?.value);
  const state = str(status?.state);
  const hidden = Array.isArray(s.hidden) && s.hidden.includes("content");
  const trigger = obj(obj(s.trigger)?.value);
  const when = [
    agoWords(s.startedAt, now),
    tookWords(obj(s.durationMs)?.value),
    costWords(s.cost),
  ].filter((part) => part !== null);
  const rev = shortRevision(obj(obj(s.revisions)?.value)?.spec);
  const fields = [
    { id: "asked", label: "What was asked", content: true },
    { id: "happened", label: "What happened", content: false },
    { id: "outcome", label: "Outcome", content: true },
  ]
    .filter((field) => !(hidden && field.content))
    .map((field) => ({ id: field.id, label: field.label, ...provenanceLine(s[field.id]) }));
  const title = str(s.title) ?? "Run";
  const triggerWords = str(trigger?.words);
  return {
    title,
    status: {
      word: str(status?.word) ?? "Status unknown",
      tone: statusTone(state),
      badge: provenanceWord(obj(s.status)?.state),
    },
    // The title is the trigger's phrase already: it is said once.
    trigger: triggerWords === title ? null : triggerWords,
    wake: hidden ? null : str(obj(obj(s.wake)?.value)?.words),
    when: when.join(" · "),
    revision: rev !== null ? `Spec revision ${rev}` : null,
    noContent: hidden ? NO_CONTENT_ACCESS : null,
    fields,
    ...relatedRuns(s),
    // The no-access line is said once, above, when content was left out.
    gaps: gapLines(s.gaps, hidden ? ["no-access"] : []),
    final: state !== null && FINAL_RUN_STATES.includes(state),
  };
}

/** The group filters a timeline offers, in order. */
export const TIMELINE_GROUPS = Object.freeze([
  { id: "messages", label: "Messages" },
  { id: "tools", label: "Tools" },
  { id: "checks", label: "Checks" },
  { id: "models", label: "Models and routing" },
  { id: "context", label: "Context" },
  { id: "cost", label: "Cost" },
  { id: "gaps", label: "Gaps" },
]);

/** The entries a set of group filters shows: all of them when none is chosen. */
export function filterEntries(entries, groups) {
  const chosen = groups instanceof Set ? groups : new Set(groups ?? []);
  const list = Array.isArray(entries) ? entries : [];
  return chosen.size === 0 ? list : list.filter((entry) => chosen.has(entry?.group));
}

/**
 * What a timeline with nothing to draw says: `{text, offer, gaps}`, or null when it
 * has entries to show. A key view that hides everything recorded offers the full
 * view; a run with no records names its gaps.
 */
export function timelineEmpty(state, shown) {
  const s = obj(state) ?? {};
  const entries = Array.isArray(s.entries) ? s.entries.length : 0;
  if (entries === 0 && s.empty === "filtered") {
    return { text: "No key events.", offer: "Show everything recorded", gaps: [] };
  }
  if (entries === 0) {
    return {
      text: "Nothing is recorded for this run yet.",
      offer: null,
      gaps: gapLines(s.gaps, s.hidden === true ? ["no-access"] : []),
    };
  }
  if (shown === 0) {
    return {
      text: "No events in these groups among those read. Clear a filter to see more.",
      offer: null,
      gaps: [],
    };
  }
  return null;
}

/** The entry kinds that own their span: a step whose checks and details nest under it. */
const OWNER_KINDS = Object.freeze(["tool", "model-call", "turn"]);

/** An entry's time, for ordering; ties keep the order given. */
function timeOf(entry) {
  const at = Date.parse(String(entry?.at ?? ""));
  return Number.isNaN(at) ? 0 : at;
}

/**
 * The timeline as a tree, oldest first: `[{entry, children}]`. An entry sits under the
 * step that owns its span (a tool holds its checks, a turn its model calls and tools),
 * else under the step that owns its parent span. An entry whose span and parent no
 * entry on the page owns sits at the top level.
 */
export function timelineRows(entries) {
  const list = (Array.isArray(entries) ? entries : [])
    .filter((entry) => obj(entry) !== null && typeof entry.id === "string")
    .map((entry, i) => ({ entry, i }))
    .sort((a, b) => timeOf(a.entry) - timeOf(b.entry) || b.i - a.i)
    .map(({ entry }) => entry);
  const owners = new Map();
  for (const entry of list) {
    if (OWNER_KINDS.includes(entry.kind) && typeof entry.span === "string") {
      if (!owners.has(entry.span)) owners.set(entry.span, entry);
    }
  }
  const nodes = new Map(list.map((entry) => [entry.id, { entry, children: [] }]));
  const hostOf = (entry) => {
    const own = typeof entry.span === "string" ? owners.get(entry.span) : undefined;
    if (own !== undefined && own !== entry) return own;
    const up = typeof entry.parent === "string" ? owners.get(entry.parent) : undefined;
    return up !== undefined && up !== entry ? up : null;
  };
  const top = [];
  for (const entry of list) {
    let host = hostOf(entry);
    // A host whose own chain leads back here would hide both: such an entry sits on top.
    for (let at = host, steps = 0; at !== null && steps < 64; steps += 1) {
      if (at === entry) {
        host = null;
        break;
      }
      at = hostOf(at);
    }
    const node = nodes.get(entry.id);
    if (host === null) top.push(node);
    else nodes.get(host.id).children.push(node);
  }
  return top;
}

/** A child run a helper entry names, when its detail is one. */
const RUN_ID_RE = /^run_[0-9a-hjkmnp-tv-z]{26}$/;
export function helperRunOf(entry) {
  if (obj(entry)?.kind !== "helper") return null;
  const detail = str(entry.detail);
  return detail !== null && RUN_ID_RE.test(detail.trim()) ? detail.trim() : null;
}

/** The checks' names, as the record names each gate. */
const GATE_WORDS = Object.freeze({
  permission: "Permission",
  justification: "Reason check",
  egress: "Outbound check",
  "post-tool": "Result check",
  hook: "Hook",
  approval: "Approval",
  "rate-limit": "Rate limit",
  loop: "Loop check",
  eval: "Answer check",
  provability: "Proof check",
});

/** Each gate's outcomes, in words. */
const OUTCOME_WORDS = Object.freeze({
  allow: "allowed",
  deny: "denied",
  "ask:approved": "asked, then approved",
  "ask:denied": "asked, then denied",
  "ask:parked": "asked, waiting for a decision",
  pass: "passed",
  fail: "failed",
  warn: "warned",
  block: "blocked",
  redacted: "redacted",
  warned: "warned",
  parked: "waiting for a decision",
  consumed: "approved and used",
  refused: "refused",
  expired: "expired",
  superseded: "replaced by a newer request",
  justify: "asked for a reason",
  abort: "stopped",
  granted: "granted",
  denied: "denied",
});

const words = (table, key) =>
  typeof key === "string" && Object.hasOwn(table, key) ? table[key] : String(key ?? "unknown");

/** One check as its lines: the gate, its outcome, why, which rules, the score, and what came later. */
export function checkLines(check) {
  const c = obj(check) ?? {};
  const head = `${words(GATE_WORDS, c.gate)}: ${words(OUTCOME_WORDS, c.outcome)}`;
  const parts = [head];
  if (str(c.reason) !== null) parts.push(`Why: ${c.reason}`);
  const rules = Array.isArray(c.rules) ? c.rules.filter((r) => typeof r === "string") : [];
  if (rules.length > 0) parts.push(`Rules: ${rules.join(", ")}`);
  const score = obj(c.score);
  if (num(score?.value) !== null) {
    parts.push(
      `Scored ${score.value}${num(score.threshold) !== null ? `, bar ${score.threshold}` : ""}`,
    );
  }
  if (str(c.approval) !== null) parts.push(`Approval ${c.approval}`);
  for (const later of Array.isArray(c.later) ? c.later : []) {
    const l = obj(later);
    if (l === null) continue;
    parts.push(
      `Later: ${words(OUTCOME_WORDS, l.outcome)}${str(l.surface) !== null ? ` in ${l.surface}` : ""}${str(l.at) !== null ? ` at ${l.at}` : ""}${str(l.reason) !== null ? ` (${l.reason})` : ""}`,
    );
  }
  return {
    gate: str(c.gate),
    lines: parts,
    ...(c.gate === "provability" && str(c.bundleHash) !== null ? { bundleHash: c.bundleHash } : {}),
  };
}

/** The seven sections of "Why did this happen?", in order. */
export const WHY_SECTIONS = Object.freeze([
  { id: "started", label: "What started it" },
  { id: "used", label: "What it used" },
  { id: "rules", label: "Rules in force" },
  { id: "did", label: "What it did, and the reason it gave" },
  { id: "options", label: "Other options it had" },
  { id: "checks", label: "Checks" },
  { id: "result", label: "Result and later corrections" },
]);

function startedLines(value) {
  const trigger = obj(value.trigger);
  const out = [];
  if (str(trigger?.words) !== null) out.push(trigger.words);
  if (str(obj(value.wake)?.words) !== null) out.push(value.wake.words);
  if (str(value.asked) !== null) out.push(`It was asked: "${value.asked}"`);
  return { lines: out };
}

function usedLines(value) {
  const blocks = Array.isArray(value.blocks)
    ? value.blocks.filter((b) => typeof b === "string")
    : [];
  const parts = [];
  if (blocks.length > 0) parts.push(blocks.join(", "));
  const recalled = num(value.recalled) ?? 0;
  const hidden = num(value.hidden) ?? 0;
  if (recalled > 0) parts.push(`${recalled} recalled item${recalled === 1 ? "" : "s"}`);
  if (hidden > 0) parts.push(`${hidden} ${HIDDEN_FOR_SAFETY.toLowerCase()}`);
  const files = num(value.files) ?? 0;
  if (files > 0) parts.push(`${files} file${files === 1 ? "" : "s"}`);
  return {
    lines: [parts.length > 0 ? `Before this step it had: ${parts.join(", ")}.` : ONLY_INSTRUCTIONS],
    ...(num(value.call) !== null && value.call > 0 ? { call: value.call } : {}),
    ...(str(value.link) !== null ? { cli: value.link } : {}),
  };
}

function rulesLines(value) {
  const parts = [];
  const spec = shortRevision(value.spec);
  if (spec !== null && value.spec !== "not recorded") parts.push(`Spec revision ${spec}`);
  else parts.push("Spec revision not recorded");
  if (str(value.deployment) !== null) parts.push(`build ${value.deployment}`);
  if (str(value.runtime) !== null) parts.push(`CrewHaus ${value.runtime}`);
  const settings = obj(value.settings);
  if (str(settings?.fingerprint) !== null) {
    parts.push(
      `settings revision ${settings.fingerprint.slice(0, 8)}${num(settings.rules) !== null ? ` (${settings.rules} rule${settings.rules === 1 ? "" : "s"})` : ""}`,
    );
  }
  if (str(value.poolPolicy) !== null) parts.push(`model rule ${value.poolPolicy}`);
  if (str(value.mode) !== null) parts.push(`permission mode ${value.mode}`);
  return { lines: [parts.join(" · ")] };
}

function didLines(value) {
  return {
    lines: [str(value.what) ?? "What it did is not recorded."],
    ...(value.input !== undefined ? { input: JSON.stringify(value.input, null, 2) } : {}),
    ...(str(value.reasonGiven) !== null ? { reasonGiven: value.reasonGiven } : {}),
    note: WHY_NOTE,
  };
}

function optionsLines(value) {
  const models = Array.isArray(value.models) ? value.models.map(obj).filter(Boolean) : [];
  const lines = models.map((route) => {
    const parts = [`Model chosen: ${str(route.model) ?? "not recorded"}`];
    if (str(route.policy) !== null) parts.push(`by the rule ${route.policy}`);
    if (str(route.reason) !== null) parts.push(route.reason);
    if (str(route.tier) !== null) parts.push(`tier ${route.tier}`);
    return parts.join(" · ");
  });
  if (lines.length === 0) lines.push("Model choice: not recorded.");
  const tool = provenanceLine(value.toolChoice);
  lines.push(
    `Tool choice: ${tool.missing ? tool.text.replace(/\.$/, "").toLowerCase() : tool.text}.`,
  );
  return { lines };
}

function resultLines(value) {
  const out = [];
  if (value.isError === true) out.push("It failed.");
  const corrections = Array.isArray(value.corrections)
    ? value.corrections.map(obj).filter(Boolean)
    : [];
  for (const c of corrections) {
    const said = [
      str(c.rating) !== null ? `rated ${c.rating}` : null,
      str(c.comment),
      str(c.correction) !== null ? `a better answer: "${c.correction}"` : null,
    ].filter((part) => part !== null);
    out.push(
      `Corrected later${str(c.at) !== null ? ` (${c.at})` : ""}: ${said.join(" · ") || "marked"}.`,
    );
  }
  if (out.length === 0 && str(value.text) === null) out.push("No result was recorded.");
  return { lines: out, ...(str(value.text) !== null ? { text: value.text } : {}) };
}

/**
 * `inspect.why`'s record as its seven sections: `{id, label, badge, lines, …}`. A
 * section with no record says its gap's words and what helps, or "Not recorded.".
 */
export function whySections(record) {
  const r = obj(record) ?? {};
  return WHY_SECTIONS.map(({ id, label }) => {
    const field = obj(r[id]) ?? {};
    const badge = provenanceWord(field.state);
    const value = field.value;
    if (field.state === "not-recorded" || value === undefined || value === null) {
      const gap = field.gap !== undefined ? gapLine(field.gap) : null;
      return {
        id,
        label,
        badge: "Not recorded",
        lines: [gap?.words ?? NOT_RECORDED],
        ...(gap?.remedy ? { remedy: gap.remedy } : {}),
        ...(id === "did" ? { note: WHY_NOTE } : {}),
      };
    }
    const v = obj(value) ?? {};
    const body =
      id === "started"
        ? startedLines(v)
        : id === "used"
          ? usedLines(v)
          : id === "rules"
            ? rulesLines(v)
            : id === "did"
              ? didLines(v)
              : id === "options"
                ? optionsLines(v)
                : id === "checks"
                  ? {
                      lines: [],
                      checks: (Array.isArray(value) ? value : []).map(checkLines),
                    }
                  : resultLines(v);
    if (id === "checks" && body.checks.length === 0) body.lines.push("No check was recorded.");
    return { id, label, badge, ...body };
  });
}

/** A size in words: "12 B", "2.3 KB", "1.1 MB". */
export function sizeWords(bytes) {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes < 0) return "size unknown";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function recalledItemLine(item) {
  const i = obj(item) ?? {};
  const ref = obj(i.ref);
  const name =
    ref !== null
      ? `${str(ref.store) ?? "memory"} ${str(ref.localId) ?? ""}${num(ref.version) !== null ? ` v${ref.version}` : ""}`.trim()
      : "An item";
  const rules = Array.isArray(i.rules) ? i.rules.filter((r) => typeof r === "string") : [];
  if (i.label === HIDDEN_FOR_SAFETY || i.status === "redacted" || i.status === "split-redacted") {
    return {
      hidden: true,
      label: HIDDEN_FOR_SAFETY,
      text: `${name}: ${HIDDEN_FOR_SAFETY}${rules.length > 0 ? ` — matched the rules ${rules.join(", ")}` : ""}. Its text was never shown to the model.`,
      rules,
    };
  }
  return {
    hidden: false,
    text: `${name}: ${str(i.status) ?? "included"}${num(i.score) !== null ? ` · score ${i.score}` : ""}`,
    rules,
  };
}

/**
 * `inspect.context`'s calls as rows: one per model call, its title, then what was
 * Included and what was Available at the time. A hidden item shows its rules, never
 * text. `read` is the `call` the read asked for: `"all"`, or one call's number.
 */
export function contextRows(answer, { read = "all" } = {}) {
  const calls = Array.isArray(obj(answer)?.calls) ? answer.calls.map(obj).filter(Boolean) : [];
  // "of <total>" only when every call was read: one call read alone says only its number,
  // and a call numbered past the count means the answer is not the whole set.
  const total =
    read === "all" && calls.every((c) => (num(c.call) ?? 0) <= calls.length) ? calls.length : null;
  return calls.map((c) => {
    const turn = obj(c.turn);
    const attempt = obj(c.attempt);
    const title = `Context for model call ${num(c.call) ?? "?"}${total !== null ? ` of ${total}` : ""}${num(turn?.session) !== null ? `, turn ${turn.session}` : ""}`;
    const included = [];
    const model = obj(c.model);
    if (model !== null) {
      const params = Object.entries(obj(model.params) ?? {}).map(([k, v]) => `${k} ${v}`);
      included.push({
        kind: "model",
        text: `Model ${str(model.wire) ?? "not recorded"}${str(model.provider) !== null ? ` (${model.provider})` : ""}${params.length > 0 ? ` · ${params.join(", ")}` : ""}`,
      });
    }
    for (const block of Array.isArray(c.blocks) ? c.blocks.map(obj).filter(Boolean) : []) {
      included.push({
        kind: "block",
        text: `${str(block.kind) ?? "block"} · ${sizeWords(block.bytes)}${block.cached === true ? " · cached" : ""}`,
      });
    }
    for (const file of Array.isArray(c.files) ? c.files.map(obj).filter(Boolean) : []) {
      included.push({
        kind: "file",
        text: `${str(file.path) ?? "a file"} · ${sizeWords(file.bytes)}`,
      });
    }
    const recalled = obj(c.recalled);
    const recalledValue = obj(recalled?.value);
    for (const item of Array.isArray(recalledValue?.items) ? recalledValue.items : []) {
      included.push({ kind: "recalled", ...recalledItemLine(item) });
    }
    const tools = obj(c.tools);
    const toolsValue = obj(tools?.value);
    if (toolsValue !== null) {
      const names = Array.isArray(toolsValue.names)
        ? toolsValue.names.filter((n) => typeof n === "string")
        : [];
      included.push({
        kind: "tools",
        text: `Tools: ${num(toolsValue.advertised) ?? "?"} of ${num(toolsValue.inSpec) ?? "?"} in the spec${names.length > 0 ? ` (${names.join(", ")})` : ""}`,
      });
    } else if (tools !== null) {
      included.push({ kind: "tools", text: `Tools: ${provenanceLine(tools).text}` });
    }
    const available = [];
    if (recalledValue !== null) {
      available.push(
        `Recalled: ${num(recalledValue.requested) ?? "?"} requested, ${num(recalledValue.returned) ?? "?"} returned`,
      );
    } else if (recalled !== null && recalled.state === "not-recorded") {
      available.push(`Recalled: ${provenanceLine(recalled).text}`);
    }
    const messages = obj(c.messages);
    if (num(messages?.count) !== null) {
      available.push(
        `${messages.count} message${messages.count === 1 ? "" : "s"} in the conversation${messages.afterCompaction === true ? ", after compaction" : ""}`,
      );
    }
    return {
      call: num(c.call),
      span: str(c.span),
      title,
      attempt:
        attempt !== null && num(attempt.index) !== null && attempt.index > 1
          ? `Attempt ${attempt.index}${str(attempt.cause) !== null ? ` — retried after: ${attempt.cause}` : ""}`
          : null,
      included,
      available,
      onlyInstructions: c.onlyInstructions === true ? ONLY_INSTRUCTIONS : null,
      now: "Now: not recorded",
    };
  });
}

/** Raw lines as `{id, text, labels}`: each line's JSON, and a "Model thinking" label at each annotated path. */
export function rawRows(answer) {
  const a = obj(answer) ?? {};
  const notes = Array.isArray(a.annotations) ? a.annotations.map(obj).filter(Boolean) : [];
  return (Array.isArray(a.entries) ? a.entries.map(obj).filter(Boolean) : []).map((entry) => ({
    id: String(entry.id ?? ""),
    text: JSON.stringify(entry.line ?? null, null, 2),
    labels: notes
      .filter((note) => note.id === entry.id && Array.isArray(note.path))
      .map((note) => ({
        path: note.path
          .map((part, i) => (typeof part === "number" ? `[${part}]` : i === 0 ? part : `.${part}`))
          .join(""),
        words: note.label === "redacted-thinking" ? "Model thinking (redacted)" : "Model thinking",
      })),
  }));
}

/** What the raw view says above the lines. */
export const RAW_BANNER =
  "Raw records, masked. Model thinking is shown as the provider recorded it; it isn't an explanation.";
/** What a caller without the owner's right to raw records is told. */
export const RAW_OWNERS_ONLY = "Raw records are for this harness's owners.";

/** What a refused read says, in words: `{title, detail?, verb?, retry}`. */
export function refusalWords(answer, { what = "this" } = {}) {
  const status = typeof answer?.status === "number" ? answer.status : 0;
  const error = obj(answer?.error) ?? {};
  if (status === 403 && error.needs === "h.files.raw") {
    return { title: RAW_OWNERS_ONLY, retry: false };
  }
  if (status === 403 && error.needs === "h.read.content") {
    return {
      title: `You can see that ${what} happened, but not its record.`,
      detail: "Reading it needs access to this harness's content. Ask an owner for it.",
      retry: false,
    };
  }
  if (status === 403) {
    return {
      title: "Your access does not include this.",
      detail: str(error.message) ?? undefined,
      retry: false,
    };
  }
  if (status === 404) {
    return {
      title: "Nothing here, or you cannot see it.",
      ...(str(error.verb) !== null ? { verb: error.verb } : {}),
      retry: false,
    };
  }
  if (status === 400 || status === 422 || status === 501) {
    return {
      title: str(error.message) ?? "Home cannot answer this here.",
      ...(str(error.verb) !== null ? { verb: error.verb } : {}),
      retry: false,
    };
  }
  return {
    title: str(error.message) ?? "Home could not answer.",
    ...(str(error.verb) !== null ? { verb: error.verb } : {}),
    retry: true,
  };
}

/**
 * Whether Run again is offered, from `harnesses.capabilities`' `runs.create`
 * descriptor: a button only when it is supported; otherwise the server's own reason,
 * and its verb when it names one. The view never writes a reason of its own.
 */
export function runAgainModel(descriptor) {
  const d = obj(descriptor);
  if (d?.supported === true) return { offer: true, reason: null, verb: null };
  return {
    offer: false,
    reason: str(d?.reason),
    verb: str(d?.verb),
  };
}

/** The Run again dialog's words. */
export const RUN_AGAIN_WORDS =
  "Run again as a new run? It starts fresh with the same request. It costs again, follows today's rules, and asks again for anything that needs approval.";
