/**
 * Overview › Where it runs: what keeps this harness running and what can stop it
 * (`harnesses.availability`), each sentence with its tone as a word beside its colour and
 * the command that changes it, shown and never run; and What you can control
 * (`harnesses.capabilities`), each control a shape cannot use with its reason and the
 * command that fills the gap. Built with `createElement` and `textContent` only.
 */

import { dot, el } from "../dom.js";
import { call } from "../v1.js";
import { cliTwin } from "./control.js";

/** A statement's tone, in words: status is never colour alone. */
export const TONE_WORDS = Object.freeze({
  ok: "OK",
  warn: "Heads up",
  unsupported: "Not supported",
});

/** The recovery controls a person reads about, in the order they read them. */
export const CONTROL_LABELS = Object.freeze({
  "runs.retry": "Retry an interrupted run",
  "schedule.catchUp": "Catch up on missed scheduled work",
  "runs.dedupeAcrossRestart": "Answer a repeated delivery once after a restart",
  "controls.pauseIntake": "Pause new work",
  "controls.drain": "Finish current work, then stop",
});

/** The availability card's rows: `{id, text, tone, word, verb}`. Pure. */
export function availabilityModel(body) {
  const statements = Array.isArray(body?.statements) ? body.statements : [];
  return statements
    .filter((s) => s && typeof s.id === "string" && typeof s.text === "string")
    .map((s) => ({
      id: s.id,
      text: s.text,
      tone: s.tone === "warn" || s.tone === "unsupported" ? s.tone : "ok",
      word: TONE_WORDS[s.tone] ?? TONE_WORDS.ok,
      verb: typeof s.verb === "string" && s.verb !== "" ? s.verb : null,
    }));
}

/** The controls list's rows: `{key, label, supported, reason, verb}`. Pure. */
export function controlsListModel(body) {
  const caps =
    body?.capabilities && typeof body.capabilities === "object" ? body.capabilities : body;
  return Object.entries(CONTROL_LABELS).flatMap(([key, label]) => {
    const cell = caps && typeof caps === "object" ? caps[key] : undefined;
    if (cell === undefined || cell === null || typeof cell !== "object") return [];
    return [
      {
        key,
        label,
        supported: cell.supported === true ? "yes" : cell.supported === false ? "no" : "unknown",
        reason: typeof cell.reason === "string" ? cell.reason : null,
        verb: typeof cell.verb === "string" && cell.verb !== "" ? cell.verb : null,
      },
    ];
  });
}

const DOT = Object.freeze({ ok: "ok", warn: "warn", unsupported: "bad" });
const SUPPORTED_WORDS = Object.freeze({ yes: "Yes", no: "No", unknown: "Not known" });

/** The card, or `null` when Home answered neither read. */
export async function availabilityCard(ctx) {
  const [where, caps] = await Promise.all([
    call("harnesses.availability", { params: { h: ctx.id } }),
    call("harnesses.capabilities", { params: { h: ctx.id } }),
  ]);
  if (!where.ok && !caps.ok) return null;
  const card = el("section", { class: "card", "aria-labelledby": "where-it-runs" }, [
    el("h3", { class: "card-title", id: "where-it-runs", text: "Where it runs" }),
  ]);
  if (where.ok) {
    const list = el("ul", { class: "availability-list" });
    for (const row of availabilityModel(where.body)) {
      list.appendChild(
        el("li", null, [
          dot(DOT[row.tone], row.word),
          el("span", { text: ` ${row.text}` }),
          row.verb !== null ? cliTwin(row.verb) : null,
        ]),
      );
    }
    card.appendChild(list);
  }
  if (caps.ok) {
    const rows = controlsListModel(caps.body);
    if (rows.length > 0) {
      card.appendChild(el("h4", { text: "What you can control" }));
      const list = el("ul", { class: "controls-list" });
      for (const row of rows) {
        list.appendChild(
          el("li", null, [
            el("span", { text: `${row.label}: ${SUPPORTED_WORDS[row.supported]}` }),
            row.supported !== "yes" && row.reason !== null
              ? el("p", { class: "muted", text: row.reason })
              : null,
            row.supported !== "yes" && row.verb !== null ? cliTwin(row.verb) : null,
          ]),
        );
      }
      card.appendChild(list);
    }
  }
  return card;
}
