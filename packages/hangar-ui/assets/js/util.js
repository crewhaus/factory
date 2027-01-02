/**
 * Pure helpers shared by every Hangar view. This module is deliberately
 * DOM-free and side-effect-free so the same file runs in the browser (as a
 * plain ES module) and under `bun test` (imported directly by the package's
 * unit tests). Anything time-dependent takes an explicit `nowMs`.
 */

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

/** Window for the "Recently active" smart group. */
export const RECENT_ACTIVITY_MS = 48 * HOUR_MS;

/** Default transcript retention used for the TTL countdown column. */
export const DEFAULT_SESSION_TTL_DAYS = 30;

/** Said where a harness's approvals cannot be read: never a count of 0. */
export const APPROVALS_UNKNOWN = "Approvals unknown";

/** The names of the harnesses whose approvals could not be read. Pure. */
export function unreachableNames(payload) {
  const list =
    payload && Array.isArray(payload.unreachableHarnesses) ? payload.unreachableHarnesses : [];
  return list
    .map((h) =>
      typeof h === "string"
        ? h
        : h && typeof h.specName === "string" && h.specName !== ""
          ? h.specName
          : h && typeof h.id === "string"
            ? h.id
            : null,
    )
    .filter((name) => name !== null);
}

/** One sentence naming them, so the list never reads as complete. Pure. */
export function unreachableNote(names) {
  if (names.length === 0) return "";
  const list =
    names.length === 1
      ? names[0]
      : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
  return names.length === 1
    ? `Couldn't read the approvals of ${list}: its sessions folder is outside its folder.`
    : `Couldn't read the approvals of ${list}: each keeps its sessions folder outside its folder.`;
}

/** Parse an ISO timestamp to epoch ms, or null when absent/invalid. */
export function parseTs(iso) {
  if (typeof iso !== "string" || iso === "") return null;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? null : ms;
}

/** "just now" / "5m ago" / "3h ago" / "6d ago" / "in 2h"; "—" when unknown. */
export function fmtRelativeTime(iso, nowMs) {
  const ts = typeof iso === "number" ? iso : parseTs(iso);
  if (ts === null) return "—";
  const diff = nowMs - ts;
  const abs = Math.abs(diff);
  let label;
  if (abs < 45_000) return "just now";
  if (abs < HOUR_MS) label = `${Math.round(abs / MINUTE_MS)}m`;
  else if (abs < DAY_MS) label = `${Math.round(abs / HOUR_MS)}h`;
  else label = `${Math.round(abs / DAY_MS)}d`;
  return diff >= 0 ? `${label} ago` : `in ${label}`;
}

/**
 * USD micros → dollars. The server's money unit is integer USD micros
 * everywhere (rollups, cost folds, gutter events); this is the ONE place
 * the client converts. Returns null for anything non-numeric so the result
 * feeds `fmtUsd` (which renders null as "—").
 */
export function usdFromMicros(micros) {
  if (typeof micros !== "number" || !Number.isFinite(micros)) return null;
  return micros / 1_000_000;
}

/** Format a dollar figure; "—" for null/undefined/NaN. */
export function fmtUsd(value) {
  if (typeof value !== "number" || Number.isNaN(value)) return "—";
  if (value !== 0 && Math.abs(value) < 0.01) return `$${value.toFixed(4)}`;
  if (Math.abs(value) >= 1000) return `$${Math.round(value).toLocaleString("en-US")}`;
  return `$${value.toFixed(2)}`;
}

/** Format a 0..1 rate as a percentage; "—" when unknown. */
export function fmtPct(rate) {
  if (typeof rate !== "number" || Number.isNaN(rate)) return "—";
  // one decimal max, and 0.55*100's float dust must still read "55%"
  const pct = Math.round(rate * 1000) / 10;
  return `${Number.isInteger(pct) ? pct : pct.toFixed(1)}%`;
}

/** True for a run with no verdict at all: its recorded rate and score are only
 *  the placeholders an empty aggregate defaults to. */
export function measuredNothing(run) {
  return run?.measuredCount === 0 || run?.sampleCount === 0;
}

/**
 * What a run's pass rate may honestly be called. A run stopped at its budget or
 * with no verdict at all has no rate worth printing: its 0% would read as a
 * score.
 */
export function passRateWord(run) {
  if (run?.partial === true) return "partial";
  if (measuredNothing(run)) return "not measured";
  return fmtPct(typeof run?.passRate === "number" ? run.passRate : null);
}

/** Format an integer count; "—" when unknown. */
export function fmtCount(n) {
  return typeof n === "number" && Number.isFinite(n) ? String(n) : "—";
}

/** Last `segments` path components of a directory, for row subtitles. */
export function dirTail(dir, segments = 2) {
  if (typeof dir !== "string" || dir === "") return "";
  const parts = dir.split(/[\\/]+/).filter((p) => p !== "");
  return parts.slice(-segments).join("/");
}

/** Truncate a string to `max` chars with an ellipsis. */
export function clampText(s, max = 80) {
  const str = String(s ?? "");
  return str.length <= max ? str : `${str.slice(0, Math.max(0, max - 1))}…`;
}

/**
 * TTL countdown for a session transcript: `updatedAt` + `ttlDays` versus
 * now. Returns `{ expired, msLeft, label }` — label reads "expires in 12d",
 * "expires in 4h", or "expired".
 */
export function ttlCountdown(updatedAtIso, nowMs, ttlDays = DEFAULT_SESSION_TTL_DAYS) {
  const ts = parseTs(updatedAtIso);
  if (ts === null) return { expired: false, msLeft: null, label: "—" };
  const msLeft = ts + ttlDays * DAY_MS - nowMs;
  if (msLeft <= 0) return { expired: true, msLeft, label: "expired" };
  const label =
    msLeft >= DAY_MS
      ? `expires in ${Math.ceil(msLeft / DAY_MS)}d`
      : msLeft >= HOUR_MS
        ? `expires in ${Math.ceil(msLeft / HOUR_MS)}h`
        : "expires in <1h";
  return { expired: false, msLeft, label };
}

/**
 * Tolerant comparator: null/undefined/"" sort last, numbers numerically,
 * everything else case-insensitively as strings.
 */
export function compareValues(a, b) {
  const aEmpty = a === null || a === undefined || a === "";
  const bEmpty = b === null || b === undefined || b === "";
  if (aEmpty && bEmpty) return 0;
  if (aEmpty) return 1;
  if (bEmpty) return -1;
  if (typeof a === "number" && typeof b === "number") return a - b;
  const as = String(a).toLowerCase();
  const bs = String(b).toLowerCase();
  return as < bs ? -1 : as > bs ? 1 : 0;
}

/**
 * Stable sort of `rows` by `getter(row)` in direction `dir` ("asc"|"desc").
 * Pinned rows always sort first regardless of key (registry pin semantics).
 */
export function sortRows(rows, getter, dir = "asc") {
  const sign = dir === "desc" ? -1 : 1;
  return rows
    .map((row, i) => ({ row, i }))
    .sort((x, y) => {
      const pin = (y.row.pinned === true ? 1 : 0) - (x.row.pinned === true ? 1 : 0);
      if (pin !== 0) return pin;
      const c = compareValues(getter(x.row), getter(y.row));
      return c !== 0 ? sign * c : x.i - y.i;
    })
    .map((x) => x.row);
}

/**
 * The 7-day spend of one feed row, in micros, with its call counts and whether a session
 * log behind it was too long to read whole. Each figure is null when the row does not
 * carry it; a flat dollar figure comes without counts.
 */
function spend7dParts(src, rollup) {
  if (typeof src.spend7dUsd === "number") {
    return {
      spend7dMicros: Math.round(src.spend7dUsd * 1_000_000),
      calls7d: null,
      unpricedCalls7d: null,
      spend7dPartlyRead: false,
    };
  }
  const count = (v) => (typeof v === "number" ? v : null);
  return {
    spend7dMicros: count(rollup?.spend7d),
    calls7d: count(rollup?.calls7d),
    unpricedCalls7d: count(rollup?.unpricedCalls7d),
    spend7dPartlyRead: (count(rollup?.costBreakdown?.truncatedFiles) ?? 0) > 0,
  };
}

/**
 * Normalize one `/api/harnesses` feed into flat row objects the Library can
 * render. The server's row shape is registry fields + flattened
 * `capabilities`/`evalHealthy`/`cachedAt` + a NESTED `rollup`
 * (`sessionCount`, `spend7d` in USD micros, `lastEval`, `cachedAt`) that is
 * null until hydrated. Tolerant by design: the feed may be a bare array or
 * `{ harnesses: [...] }`, and every field falls back rather than throwing.
 */
export function normalizeRows(feed) {
  const list = Array.isArray(feed)
    ? feed
    : feed && Array.isArray(feed.harnesses)
      ? feed.harnesses
      : [];
  return list.map((r) => {
    const src = r && typeof r === "object" ? r : {};
    const rollup = src.rollup && typeof src.rollup === "object" ? src.rollup : null;
    const caps = Array.isArray(src.capabilities) ? src.capabilities.map(String) : [];
    // Prefer the flat legacy fields when present (tolerance), else the
    // nested rollup; join the row-level evalHealthy flag onto lastEval so
    // `evalHealth` can color the dot.
    const rawEval =
      src.lastEval && typeof src.lastEval === "object"
        ? src.lastEval
        : rollup?.lastEval && typeof rollup.lastEval === "object"
          ? rollup.lastEval
          : null;
    const lastEval =
      rawEval !== null &&
      typeof rawEval.healthy !== "boolean" &&
      typeof src.evalHealthy === "boolean"
        ? { ...rawEval, healthy: src.evalHealthy }
        : rawEval;
    return {
      id: typeof src.id === "string" ? src.id : "",
      dir: typeof src.dir === "string" ? src.dir : "",
      specName:
        typeof src.specName === "string" && src.specName !== ""
          ? src.specName
          : typeof src.name === "string"
            ? src.name
            : "",
      target: typeof src.target === "string" ? src.target : "",
      model: typeof src.model === "string" ? src.model : null,
      groups: Array.isArray(src.groups) ? src.groups.map(String) : [],
      tags: Array.isArray(src.tags) ? src.tags.map(String) : [],
      pinned: src.pinned === true,
      hidden: src.hidden === true,
      notes: typeof src.notes === "string" ? src.notes : "",
      missingSince: typeof src.missingSince === "string" ? src.missingSince : null,
      lastSeen: typeof src.lastSeen === "string" ? src.lastSeen : null,
      lastActivityAt:
        typeof src.lastActivityAt === "string"
          ? src.lastActivityAt
          : typeof src.lastSeen === "string"
            ? src.lastSeen
            : null,
      sessions:
        typeof src.sessions === "number"
          ? src.sessions
          : typeof src.sessionCount === "number"
            ? src.sessionCount
            : rollup && typeof rollup.sessionCount === "number"
              ? rollup.sessionCount
              : null,
      spend7dUsd:
        typeof src.spend7dUsd === "number"
          ? src.spend7dUsd
          : rollup
            ? usdFromMicros(rollup.spend7d)
            : null,
      // The same spend in micros beside the calls it adds up and how many of them
      // had no price, so a view can say "unknown" where it is.
      ...spend7dParts(src, rollup),
      lastEval,
      // M2 fleet-feed additions: the supervision state (a cheap runfile
      // read, null when the dir is missing) and the parked-approval count —
      // neither opens a transcript, so the feed stays a fold.
      supervision: typeof src.supervision === "string" ? src.supervision : null,
      // A harness whose approvals cannot be read has no count: `null`, said as unknown.
      pendingApprovals:
        typeof src.pendingApprovals === "number"
          ? src.pendingApprovals
          : src.approvalsUnreachable === true
            ? null
            : 0,
      approvalsUnreachable: src.approvalsUnreachable === true,
      capabilities: caps,
      // What each declared badge does on the row's shape (an object keyed by
      // badge), so the table can say which ones the shape does not use.
      badgeSupport:
        src.badgeSupport && typeof src.badgeSupport === "object" && !Array.isArray(src.badgeSupport)
          ? src.badgeSupport
          : {},
      budgeted: typeof src.budgeted === "boolean" ? src.budgeted : caps.includes("budget"),
      cachedAt:
        typeof src.cachedAt === "string"
          ? src.cachedAt
          : rollup && typeof rollup.cachedAt === "string"
            ? rollup.cachedAt
            : typeof src.rollupStaleCachedAt === "string"
              ? src.rollupStaleCachedAt
              : null,
    };
  });
}

/**
 * The oldest non-null `cachedAt` across rows — the honest fleet-level as-of
 * time (a rollup line must never claim to be fresher than its stalest row).
 * Null when no row carries one.
 */
export function oldestCachedAt(rows) {
  let oldest = null;
  let oldestMs = Number.POSITIVE_INFINITY;
  for (const row of Array.isArray(rows) ? rows : []) {
    const ms = parseTs(row && typeof row === "object" ? row.cachedAt : null);
    if (ms !== null && ms < oldestMs) {
      oldestMs = ms;
      oldest = row.cachedAt;
    }
  }
  return oldest;
}

/**
 * Eval-health derivation for the red/green dot. The dot is ALWAYS paired
 * with text (color-blind-safe invariant), so this returns both.
 *   state: "pass" | "fail" | "unknown" | "none"
 */
export function evalHealth(lastEval) {
  if (!lastEval || typeof lastEval !== "object") return { state: "none", label: "no evals" };
  const label = passRateWord(lastEval);
  if (measuredNothing(lastEval)) return { state: "unknown", label };
  if (lastEval.healthy === true) return { state: "pass", label };
  if (lastEval.healthy === false) return { state: "fail", label };
  return { state: "unknown", label };
}

/** True when a Library row warrants a "needs attention" flag in M1 terms. */
export function needsAttention(row) {
  if (row.missingSince !== null && row.missingSince !== undefined) return true;
  return evalHealth(row.lastEval).state === "fail";
}

/** The one-sentence fleet rollup, e.g. "12 harnesses · 2 need attention". */
export function rollupLine(rows) {
  const n = rows.length;
  const parts = [`${n} ${n === 1 ? "harness" : "harnesses"}`];
  const attention = rows.filter((r) => needsAttention(r)).length;
  if (attention > 0) parts.push(`${attention} need${attention === 1 ? "s" : ""} attention`);
  return parts.join(" · ");
}

/** The computed (never stored) smart groups, in display order. */
export const SMART_GROUPS = [
  { id: "failing-evals", label: "Failing evals" },
  { id: "unbudgeted", label: "Unbudgeted" },
  { id: "has-thredz", label: "Has Thredz" },
  { id: "recently-active", label: "Recently active" },
  { id: "ungrouped", label: "Ungrouped" },
  { id: "missing", label: "Missing" },
];

/** Membership test for one smart group against one normalized row. */
export function smartGroupMatch(id, row, nowMs) {
  switch (id) {
    case "failing-evals":
      return evalHealth(row.lastEval).state === "fail";
    case "unbudgeted":
      return row.budgeted !== true;
    case "has-thredz":
      return row.capabilities.includes("thredz");
    case "recently-active": {
      const ts = parseTs(row.lastActivityAt);
      return ts !== null && nowMs - ts <= RECENT_ACTIVITY_MS && nowMs - ts >= 0;
    }
    case "ungrouped":
      return row.groups.length === 0;
    case "missing":
      return row.missingSince !== null && row.missingSince !== undefined;
    default:
      return false;
  }
}

/** All smart groups with their member rows (client-side, from row data). */
export function deriveSmartGroups(rows, nowMs) {
  return SMART_GROUPS.map((g) => ({
    id: g.id,
    label: g.label,
    rows: rows.filter((r) => smartGroupMatch(g.id, r, nowMs)),
  }));
}

/**
 * What an empty eval history says, from the `evals` payload. A history nobody
 * could read is not an empty one. An offered launch names its exact command; on
 * a harness that cannot run one, the note says why, with the command that does
 * apply if there is one.
 */
export function notMeasuredCopy(evals) {
  if (typeof evals?.unreadable === "string") return { message: evals.unreadable, verb: null };
  const launch = evals?.launch && typeof evals.launch === "object" ? evals.launch : {};
  const note = launch.offered !== true && typeof launch.note === "string" ? launch.note : "";
  return {
    message: note === "" ? "Not measured yet." : `Not measured yet. ${note}`,
    verb: typeof launch.verb === "string" ? launch.verb : null,
  };
}

/**
 * Map the server's `HarnessHealth` detail field (registered / pinnedEnvs /
 * evalHealthy / evalNote / openIncidents / hasAudit) into the Overview
 * health checklist: `[{ state, label, reason }]` with dot states matching
 * `dot()` ("ok" | "warn" | "bad" | "off"). Tolerant — absent fields are
 * skipped, junk input yields [] (the card renders its empty state).
 */
export function healthChecks(health) {
  if (!health || typeof health !== "object") return [];
  const checks = [];
  if (typeof health.registered === "boolean") {
    const pins = Array.isArray(health.pinnedEnvs) ? health.pinnedEnvs.map(String) : [];
    checks.push({
      // Unregistered WITH env pins = a pin pointing at nothing — bad.
      state: health.registered ? "ok" : pins.length > 0 ? "bad" : "warn",
      label: health.registered ? "spec registered" : "spec not registered",
      reason: pins.length > 0 ? `pinned envs: ${pins.join(", ")}` : "",
    });
  }
  if (health.evalState === "not_measured") {
    // Nobody has measured this: not a pass, and not a fault.
    checks.push({
      state: "off",
      label: "evals not measured",
      reason: typeof health.evalNote === "string" ? health.evalNote : "",
    });
  } else if (typeof health.evalHealthy === "boolean") {
    checks.push({
      state: health.evalHealthy ? "ok" : "bad",
      label: health.evalHealthy ? "evals healthy" : "eval regression",
      reason: typeof health.evalNote === "string" ? health.evalNote : "",
    });
  }
  if (typeof health.openIncidents === "number") {
    const n = health.openIncidents;
    checks.push({
      state: n === 0 ? "ok" : "bad",
      label: n === 0 ? "no open incidents" : `${n} open incident${n === 1 ? "" : "s"}`,
      reason: "",
    });
  }
  if (typeof health.hasAudit === "boolean") {
    checks.push({
      state: health.hasAudit ? "ok" : "off",
      label: health.hasAudit ? "audit trail present" : "no audit trail",
      reason: "",
    });
  }
  return checks;
}

/**
 * Interleave a server transcript view (`{ turns, tools, gutter }`, each item
 * carrying a 0-based `line` anchor) into one render-ordered list of
 * `{ type: "turn"|"tool"|"gutter", ...item }`. Ordering: by line, then
 * turn < tool < gutter at the same line (a tool_use is emitted at its
 * assistant turn's line), then source order. Pure + tolerant: junk input
 * yields [].
 */
export function interleaveTranscript(view) {
  const src = view && typeof view === "object" ? view : {};
  const staged = [];
  const stage = (type, items, rank) => {
    if (!Array.isArray(items)) return;
    for (const item of items) {
      if (!item || typeof item !== "object") continue;
      const line = typeof item.line === "number" ? item.line : 0;
      staged.push({ type, line, rank, seq: staged.length, item });
    }
  };
  stage("turn", src.turns, 0);
  stage("tool", src.tools, 1);
  stage("gutter", src.gutter, 2);
  staged.sort((a, b) => a.line - b.line || a.rank - b.rank || a.seq - b.seq);
  return staged.map((s) => ({ type: s.type, ...s.item }));
}

/**
 * SVG path string for a mini trend line ("M x y L x y …"). Returns "" for
 * fewer than two finite points. Pure string math — the caller puts it in a
 * `<path d>` attribute, so nothing here can inject markup.
 */
export function sparklinePath(values, width = 120, height = 28, pad = 2) {
  const pts = (Array.isArray(values) ? values : []).filter(
    (v) => typeof v === "number" && Number.isFinite(v),
  );
  if (pts.length < 2) return "";
  const min = Math.min(...pts);
  const max = Math.max(...pts);
  const range = max - min;
  const innerW = width - 2 * pad;
  const innerH = height - 2 * pad;
  const step = innerW / (pts.length - 1);
  const coords = pts.map((v, i) => {
    const x = pad + i * step;
    const y = range === 0 ? height / 2 : pad + (1 - (v - min) / range) * innerH;
    return `${Math.round(x * 100) / 100} ${Math.round(y * 100) / 100}`;
  });
  return `M${coords[0]} L${coords.slice(1).join(" L")}`;
}

/**
 * Rectangles for a mini bar chart (7-day spend). Returns
 * `[{ x, y, w, h }]` in SVG user units; zero values keep a 0.5px baseline
 * sliver so "no spend" days are visibly present, not missing data.
 */
export function barRects(values, width = 140, height = 36, gap = 3) {
  const vals = (Array.isArray(values) ? values : []).map((v) =>
    typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0,
  );
  const n = vals.length;
  if (n === 0) return [];
  const barW = (width - gap * (n - 1)) / n;
  const max = Math.max(...vals);
  return vals.map((v, i) => {
    const h = max > 0 && v > 0 ? Math.max(1, (v / max) * (height - 1)) : 0.5;
    const round = (x) => Math.round(x * 100) / 100;
    return { x: round(i * (barW + gap)), y: round(height - h), w: round(barW), h: round(h) };
  });
}

/** Whether a row says that something in it is left out for `why` (`people` or `content`). */
export function keptFrom(row, why) {
  return Array.isArray(row?.hidden) && row.hidden.includes(why);
}

/**
 * What a row says in place of the words the server left out of it, or null when none are.
 * `unsure`: which conversations used private profile notes couldn't be checked.
 */
export function hiddenWords(row, unsure = false) {
  if (keptFrom(row, "people")) {
    return unsure ? "May have used private profile notes" : "Used private profile notes";
  }
  return keptFrom(row, "content") ? "Hidden: you can't read this harness's content." : null;
}
