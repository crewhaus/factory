/**
 * Quality › Proof evidence for one run: per claim, the claim, its rung word ("Cited",
 * "Grounded", "Checked", "Proven"), the evidence, the assumptions and the fixed line
 * that says what that rung does not show. A harness whose proof checks are off, not
 * wired for its type, not available for it, or kept outside its folder says so. DOM by
 * `createElement` and `textContent` only.
 */

import { el, emptyState, statusBadge } from "../dom.js";
import { call } from "../v1.js";
import { claimModel } from "./quality-models.js";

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
    section.appendChild(emptyState("Open a run's proof evidence from its row in Runs.", null));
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
