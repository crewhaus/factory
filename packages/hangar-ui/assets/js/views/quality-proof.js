/**
 * Quality › Proof evidence for one run: per claim, the claim, its rung word ("Cited",
 * "Grounded", "Checked", "Proven"), the evidence, the assumptions and the fixed line
 * that says what that rung does not show. A harness whose proof checks are off, not
 * wired for its type, not available for it, or kept outside its folder says so. DOM by
 * `createElement` and `textContent` only.
 */

import { el, emptyState, statusBadge } from "../dom.js";
import { hrefHarness } from "../router.js";
import { call } from "../v1.js";
import { claimModel } from "./quality-models.js";

/** A run Home records (`run_` and 26 characters): the only kind that carries proof evidence. */
const RECORDED_RUN = /^run_[0-9a-hjkmnp-tv-z]{26}$/;

/** With no run chosen: this harness's recent runs, each linking to its proof evidence. */
async function runPicker(section, ctx) {
  const read = await call("runs.list", { params: { h: ctx.id }, query: { limit: "20" } });
  if (!read.ok) {
    section.appendChild(el("p", { role: "status", text: read.error.message }));
    return;
  }
  const items = Array.isArray(read.body?.items) ? read.body.items : [];
  const runs = items.filter((r) => typeof r?.id === "string" && RECORDED_RUN.test(r.id));
  if (runs.length === 0) {
    section.appendChild(
      emptyState("No runs yet. Each run's evidence shows here once it has run.", null),
    );
    return;
  }
  section.append(
    el("p", { class: "muted", text: "Choose a run to see the evidence behind its answers." }),
    el(
      "ul",
      { class: "proof-runs", "aria-label": "Recent runs" },
      runs.map((r) =>
        el("li", null, [
          el("a", { href: hrefHarness(ctx.id, "quality", "proof", r.id), text: r.id }),
          typeof r.state === "string" ? el("span", { class: "muted", text: ` ${r.state}` }) : null,
        ]),
      ),
    ),
  );
}

/** The run a proof view shows: the captured id, or the one the route carries. */
function runIdOf(ctx) {
  const id = ctx.route?.runId;
  return typeof id === "string" ? id : null;
}

export async function renderProof(root, ctx) {
  const section = el("section", { class: "card", "aria-label": "Proof evidence" }, [
    el("h2", { class: "card-title", text: "Proof evidence" }),
  ]);
  root.appendChild(section);
  const run = runIdOf(ctx);
  if (run === null) {
    await runPicker(section, ctx);
    return;
  }
  const read = await call("quality.proof.get", { params: { run }, query: { harness: ctx.id } });
  if (!read.ok) {
    section.appendChild(el("p", { role: "status", text: read.error.message }));
    return;
  }
  const claims = Array.isArray(read.body?.claims) ? read.body.claims : [];
  if (claims.length === 0) {
    section.appendChild(emptyState(String(read.body?.note ?? ""), read.body?.verb ?? null));
    return;
  }
  section.appendChild(
    el(
      "ol",
      { class: "proof-claims" },
      claims.map((claim) => {
        const m = claimModel(claim);
        return el("li", null, [
          el("p", null, [
            statusBadge(m.rung === "Not grounded" ? "warn" : "ok", m.rung),
            " ",
            m.text,
          ]),
          m.evidence.length > 0
            ? el(
                "ul",
                { class: "muted" },
                m.evidence.map((e) => el("li", { text: e })),
              )
            : null,
          m.assumptions.length > 0
            ? el("p", { class: "muted", text: `Assumes: ${m.assumptions.join("; ")}` })
            : null,
          el("p", { class: "muted", text: m.limitation }),
        ]);
      }),
    ),
  );
}
