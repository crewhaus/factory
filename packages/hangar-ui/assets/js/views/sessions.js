/**
 * Sessions tab — the TTL-safe browser (the server reads via raw dir scans,
 * never an evicting store call) and the transcript view. The server's
 * transcript envelope is `{ turns, tools, gutter, otherKinds, truncated,
 * lineCount, tornCount }` — pre-sorted per kind with per-item `line`
 * anchors — and this view interleaves the three streams by line into chat
 * bubbles, collapsible tool cards (with the joined result + error flag),
 * and a metadata gutter, plus a Raw toggle. Unknown kinds are tallied
 * server-side in `otherKinds`; the count renders so nothing is silently
 * dropped — tolerant-reader contract.
 */

import { api } from "../api.js";
import {
  clear,
  collapsible,
  dot,
  el,
  emptyState,
  jsonPre,
  scrollRegion,
  skeleton,
  toast,
} from "../dom.js";
import { hrefHarness } from "../router.js";
import { NO_TWIN_NOTES } from "../supervision.js";
import { SESSIONS_UNREACHABLE, emptyFor } from "../ui/empty.js";
import {
  clampText,
  fmtRelativeTime,
  hiddenWords,
  interleaveTranscript,
  keptFrom,
  ttlCountdown,
} from "../util.js";
import { cliTwin } from "./control.js";
import { UNPRICED_COST, totalText } from "./costs.js";

export async function renderSessions(root, ctx) {
  if (ctx.route.sessionId !== undefined) {
    await renderTranscript(root, ctx, ctx.route.sessionId);
    return;
  }
  clear(root).appendChild(skeleton(6));
  const data = await api.sessions(ctx.id);
  clear(root);
  const list = Array.isArray(data) ? data : Array.isArray(data?.sessions) ? data.sessions : [];
  if (list.length === 0) {
    // An unreachable sessions folder is not "no sessions yet": it says why and
    // what to move. (The server sets `note` only then.)
    const unreachable = typeof data?.note === "string" && data.note !== "";
    root.appendChild(
      unreachable
        ? emptyFor(SESSIONS_UNREACHABLE)
        : emptyState("No sessions yet", "crewhaus run crewhaus.yaml"),
    );
    return;
  }
  const nowMs = Date.now();
  // Pinned transcripts are the ONE thing that stops both retention enforcers
  // from deleting them, so the pin is a real write with a visible effect.
  const pins = new Set(data && Array.isArray(data.pins) ? data.pins.map(String) : []);
  const reload = () => renderSessions(root, ctx);
  // The server's note on a list that has rows: which conversations used private profile notes
  // could not be checked, so a row can only say that it may have.
  const note = typeof data?.note === "string" ? data.note : "";
  if (note !== "") root.appendChild(el("p", { class: "muted", text: note }));
  const tbody = el("tbody");
  for (const s of list) {
    const id = String(s.id ?? s.sessionId ?? "");
    const evicted = s.evicted === true;
    const kept = keptFrom(s, "people");
    const ttl = evicted
      ? { label: "summary only" }
      : ttlCountdown(s.updatedAt ?? null, nowMs, s.ttlDays ?? undefined);
    tbody.appendChild(
      el("tr", { class: evicted ? "evicted" : null }, [
        el("td", null, [
          pinToggle(ctx.id, id, pins.has(id), reload),
          // Its page would refuse, so there is nothing to link to.
          kept
            ? el("span", { class: "mono", text: id })
            : el("a", {
                class: "mono name-link",
                href: hrefHarness(ctx.id, "sessions", id),
                text: id,
              }),
          evicted ? el("span", { class: "chip chip-warn", text: "summary only" }) : null,
        ]),
        el("td", { text: hiddenWords(s, note !== "") ?? (s.name ? String(s.name) : "—") }),
        el("td", { class: "mono", text: s.model ? String(s.model) : "—" }),
        el("td", { class: "num", text: String(s.turns ?? s.lastTurnIndex ?? "—") }),
        el("td", { text: fmtRelativeTime(s.updatedAt ?? null, nowMs) }),
        el("td", null, [
          evicted ? dot("off", "evicted") : dot(ttl.expired ? "warn" : "ok", ttl.label),
        ]),
      ]),
    );
  }
  root.appendChild(
    scrollRegion("Sessions", [
      el("table", { class: "fleet" }, [
        el(
          "thead",
          null,
          el(
            "tr",
            null,
            ["Session", "Name", "Model", "Turns", "Age", "Retention"].map((h) =>
              el("th", { text: h }),
            ),
          ),
        ),
        tbody,
      ]),
    ]),
  );
  // The pin has no CLI verb yet; say what it writes rather than invent one.
  root.appendChild(cliTwin(null, NO_TWIN_NOTES["pin-session"]));
}

/**
 * The retention pin. A pinned transcript survives both enforcers (the
 * `retention sweep` verb and the daemon shapes' boot janitor), so this is
 * the highest-consequence small write in the console — it is a toggle with
 * an immediate, re-readable effect, never a silent one.
 */
function pinToggle(harnessId, sessionId, pinned, reload) {
  const btn = el("button", {
    class: `pin${pinned ? " pinned" : ""}`,
    type: "button",
    title: pinned ? "Unpin (retention may delete it again)" : "Pin — retention will not delete it",
    "aria-label": pinned ? `unpin ${sessionId}` : `pin ${sessionId}`,
    text: pinned ? "★" : "☆",
  });
  btn.addEventListener("click", async () => {
    btn.disabled = true;
    try {
      await api.pinSession(harnessId, sessionId, !pinned);
    } catch (err) {
      btn.disabled = false;
      toast(`Pin failed: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    reload();
  });
  return btn;
}

async function renderTranscript(root, ctx, sessionId) {
  clear(root).appendChild(skeleton(8));
  const data = await api.session(ctx.id, sessionId);
  clear(root);
  root.appendChild(
    el("div", { class: "crumb-line" }, [
      el("a", { href: hrefHarness(ctx.id, "sessions"), text: "← sessions" }),
      el("span", { class: "mono muted", text: sessionId }),
    ]),
  );
  if (data === null) {
    root.appendChild(emptyState("Nothing here yet — this session has no readable transcript"));
    return;
  }
  if (data.evicted === true) {
    root.appendChild(
      summaryCard(data.summary && typeof data.summary === "object" ? data.summary : {}),
    );
    return;
  }
  const entries = interleaveTranscript(data);
  if (entries.length === 0) {
    root.appendChild(emptyState("Transcript is empty"));
    return;
  }

  const rawPre = jsonPre(data);
  rawPre.hidden = true;
  const rawBtn = el("button", { class: "btn btn-ghost", type: "button", text: "Raw" });
  rawBtn.addEventListener("click", () => {
    rawPre.hidden = !rawPre.hidden;
    rawBtn.classList.toggle("active", !rawPre.hidden);
  });
  root.appendChild(el("div", { class: "transcript-tools" }, [rawBtn]));
  root.appendChild(rawPre);

  const otherCount = Object.values(
    data.otherKinds && typeof data.otherKinds === "object" ? data.otherKinds : {},
  ).reduce((a, b) => (typeof b === "number" ? a + b : a), 0);
  if (
    data.truncated === true ||
    (typeof data.tornCount === "number" && data.tornCount > 0) ||
    otherCount > 0
  ) {
    root.appendChild(
      el("div", { class: "transcript-meta" }, [
        data.truncated === true
          ? el("span", { class: "chip chip-warn", text: "truncated — long log capped" })
          : null,
        typeof data.tornCount === "number" && data.tornCount > 0
          ? el("span", {
              class: "chip",
              text: `${data.tornCount} torn line${data.tornCount === 1 ? "" : "s"} skipped`,
            })
          : null,
        otherCount > 0
          ? el("span", {
              class: "chip",
              text: `${otherCount} other event${otherCount === 1 ? "" : "s"} (Raw)`,
            })
          : null,
      ]),
    );
  }

  const feed = el("div", { class: "transcript" });
  for (const entry of entries) feed.appendChild(entryNode(entry));
  root.appendChild(feed);
}

function summaryCard(summary) {
  return el("div", { class: "card" }, [
    el("h3", { class: "card-title" }, [
      el("span", { text: "Summarized (transcript expired)" }),
      dot("off", "summary only"),
    ]),
    el("p", { text: summary.outcome ? String(summary.outcome) : "No outcome recorded." }),
    Array.isArray(summary.keyFacts) && summary.keyFacts.length > 0
      ? el(
          "ul",
          null,
          summary.keyFacts.map((f) => el("li", { text: String(f) })),
        )
      : null,
  ]);
}

/** One interleaved entry (see `interleaveTranscript`) → its DOM node. */
function entryNode(entry) {
  if (entry.type === "turn") {
    const role = entry.role === "user" ? "user" : "assistant";
    return el("div", { class: `bubble bubble-${role === "user" ? "user" : "agent"}` }, [
      el("div", { class: "bubble-role", text: role }),
      el("div", { class: "bubble-body", text: String(entry.text ?? "") }),
    ]);
  }
  if (entry.type === "tool") {
    const name = String(entry.name ?? "tool");
    const isError = entry.isError === true;
    return collapsible(
      [
        el("span", { class: "chip chip-tool", text: name }),
        isError ? dot("bad", "error") : dot("ok", "ok"),
        el("span", { class: "muted tool-summary", text: clampText(jsonText(entry.input), 100) }),
      ],
      [jsonPre({ input: entry.input, result: entry.result ?? null })],
    );
  }
  // gutter
  const kind = String(entry.kind ?? "event");
  return el("div", { class: "gutter" }, [
    el("span", { class: "chip", text: kind }),
    gutterDetail(kind, entry.payload),
  ]);
}

function jsonText(value) {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/**
 * One cost line, in words. A call with no price has an unknown cost. A roll-up says
 * "+ unknown" when some of its calls had none, and is wholly unknown when it has
 * such calls and no priced spend.
 */
function accrualText(p) {
  const someUnpriced = typeof p.unpricedCalls === "number" && p.unpricedCalls > 0;
  if (p.unpriced === true || (someUnpriced && !(p.costUsdMicros > 0))) return UNPRICED_COST;
  return totalText(p.costUsdMicros, p.unpricedCalls);
}

function gutterDetail(kind, payload) {
  const p = payload && typeof payload === "object" ? payload : {};
  if (kind === "cost_accrual") {
    return el("span", { class: "muted", text: accrualText(p) });
  }
  if (kind === "model_route") {
    return el("span", {
      class: "mono muted",
      text: String(p.modelId ?? p.model ?? p.route ?? p.band ?? ""),
    });
  }
  if (kind === "permission") {
    const outcome = String(p.outcome ?? p.decision ?? "?");
    return dot(outcome === "deny" ? "bad" : outcome === "ask" ? "warn" : "ok", outcome);
  }
  return el("span", { class: "muted", text: clampText(jsonText(payload) || "", 60) });
}
