/**
 * Runs that stopped short, under one harness's run history: an interrupted or failed run
 * offers [Retry] (`runs.retry`), a run Home retried once on its own says so, that retry
 * offers [Retry] itself when it stopped short too, and a queued run that waited past its
 * queue limit offers [Start again] (`runs create --from`, queued).
 * Every action shows its CLI twin, the command it sends; a refused retry shows Home's words
 * and the command it names. A button is disabled while its request is in flight, and every
 * press of one sends the same idempotency key. What happened is announced in the console's
 * own live region, and focus moves to the list's heading when it is drawn again. Built with
 * `createElement` and `textContent` only.
 */

import { clear, dot, el } from "../dom.js";
import { announce } from "../ui/live.js";
import { call, createAction } from "../v1.js";
import { cliTwin } from "./control.js";

/** The words each recovery row says. */
export const RECOVERY_COPY = Object.freeze({
  interrupted: "Interrupted when the daemon stopped. Nothing ran twice.",
  failed: "Failed before it finished.",
  retried: "Interrupted, and retried once automatically.",
  retryOfOlder: "Started once automatically after an earlier run was interrupted.",
  retryStopped:
    "Started automatically after an earlier run was interrupted, and it stopped short too.",
  expired: "Cancelled: it waited longer than its queue limit.",
  started: "Started again. It is queued to run.",
  nothingLeft: "Nothing else stopped short.",
  working: "Working on it…",
});

/**
 * The rows the recovery list shows, newest first:
 * `{runId, kind, words, action, target, twin}`, where `action` is `retry`, `inspect` or
 * `start-again` and `target` is the run [Inspect] opens. A run another listed run names in
 * `attemptOf` was already started again: it offers nothing more, and when Home retried it
 * on its own its row says so and opens the attempt. When that attempt stopped short too, the
 * run it retried adds no row: the attempt's own row offers [Retry], unless another listed run
 * was started from either, which then speaks for the work. Pure.
 */
export function recoveryItems(runs, harness) {
  const list = (Array.isArray(runs) ? runs : []).filter(
    (run) => run !== null && typeof run === "object" && typeof run.id === "string",
  );
  const listed = new Set(list.map((run) => run.id));
  /** Each run that was started again, and the attempt that started it. */
  const attempts = new Map();
  /** The runs more than one listed run was started from. */
  const startedTwice = new Set();
  for (const run of list) {
    if (typeof run.attemptOf !== "string" || run.attemptOf === "") continue;
    if (attempts.has(run.attemptOf)) startedTwice.add(run.attemptOf);
    else attempts.set(run.attemptOf, run);
  }
  /** Home's own attempt, when it stopped short too. */
  const retryStopped = (run) =>
    run.trigger?.kind === "retry" && (run.state === "interrupted" || run.state === "failed");
  const out = [];
  for (const run of list) {
    const id = run.id;
    const trigger = run.trigger && typeof run.trigger === "object" ? run.trigger : {};
    if (retryStopped(run)) {
      // Started again already, from it or from the run it retried: nothing is left to offer.
      if (attempts.has(id) || startedTwice.has(run.attemptOf)) continue;
      out.push({
        runId: id,
        kind: run.state,
        words: RECOVERY_COPY.retryStopped,
        action: "retry",
        target: id,
        twin: `crewhaus runs retry ${id} --harness ${harness}`,
      });
      continue;
    }
    if (trigger.kind === "retry") {
      // Its own run's row speaks for it when that run is listed too.
      if (typeof run.attemptOf === "string" && listed.has(run.attemptOf)) continue;
      out.push({
        runId: id,
        kind: "retried",
        words: RECOVERY_COPY.retryOfOlder,
        action: "inspect",
        target: id,
        twin: `crewhaus runs inspect ${id} --harness ${harness}`,
      });
      continue;
    }
    const attempt = attempts.get(id);
    if (run.state === "interrupted" || run.state === "failed") {
      if (attempt !== undefined) {
        const auto = attempt.trigger && attempt.trigger.kind === "retry";
        // A stopped attempt's own row says both, or the run started after it does.
        if (!auto || retryStopped(attempt)) continue;
        out.push({
          runId: id,
          kind: "retried",
          words: RECOVERY_COPY.retried,
          action: "inspect",
          target: attempt.id,
          twin: `crewhaus runs inspect ${attempt.id} --harness ${harness}`,
        });
        continue;
      }
      out.push({
        runId: id,
        kind: run.state,
        words: run.state === "interrupted" ? RECOVERY_COPY.interrupted : RECOVERY_COPY.failed,
        action: "retry",
        target: id,
        twin: `crewhaus runs retry ${id} --harness ${harness}`,
      });
      continue;
    }
    if (run.state === "cancelled" && run.reason === "queue_expired" && attempt === undefined) {
      out.push({
        runId: id,
        kind: "expired",
        words: RECOVERY_COPY.expired,
        action: "start-again",
        target: id,
        twin: `crewhaus runs create ${harness} --from ${id} --admission queue`,
      });
    }
  }
  return out;
}

/** The request each button sends: the same one its twin runs. */
export function recoveryRequest(item, harness) {
  return item.action === "retry"
    ? { id: "runs.retry", opts: { params: { run: item.runId }, query: { harness } } }
    : {
        id: "runs.create",
        opts: { params: { h: harness }, body: { from: item.runId, admission: "queue" } },
      };
}

/** Where the list says what happened: the console's own live region. A test may listen. */
export const recoverySay = { announce };

/** After a run starts again the list is drawn anew; this says where focus goes then. */
let focusAfterDraw = false;

/** One row: what happened in words (never by colour alone), its button and its twin. */
function itemRow(item, harness, reload) {
  const status = el("p", { class: "muted recovery-status" });
  let control;
  if (item.action === "inspect") {
    control = el("a", {
      class: "btn",
      href: `#/h/${harness}/runs/${item.target}`,
      text: "Inspect",
      "aria-label": `Inspect run ${item.target}`,
    });
  } else {
    const request = recoveryRequest(item, harness);
    // One action per row: every press of it sends the same idempotency key.
    const action = createAction(request.id, request.opts);
    const label = item.action === "retry" ? "Retry" : "Start again";
    control = el("button", {
      class: "btn",
      type: "button",
      text: label,
      "aria-label": `${label}: run ${item.runId}`,
    });
    control.addEventListener("click", async () => {
      if (control.disabled) return;
      control.disabled = true;
      control.setAttribute("aria-busy", "true");
      status.textContent = RECOVERY_COPY.working;
      const answer = await action.run();
      if (answer.ok) {
        // Said where the whole console says things: the list is drawn anew next.
        recoverySay.announce(RECOVERY_COPY.started);
        focusAfterDraw = true;
        reload();
        return;
      }
      control.disabled = false;
      control.removeAttribute("aria-busy");
      status.textContent = answer.error.verb
        ? `${answer.error.message} Try: ${answer.error.verb}`
        : answer.error.message;
      recoverySay.announce(status.textContent);
    });
  }
  return el("li", { class: "recovery-item" }, [
    el("div", { class: "recovery-what" }, [
      dot(
        item.kind === "retried" ? "unknown" : "bad",
        item.kind === "retried" ? "retried" : item.kind,
      ),
      el("span", { class: "mono recovery-run", text: ` ${item.runId} ` }),
      el("span", { text: item.words }),
    ]),
    control,
    cliTwin(item.twin),
    status,
  ]);
}

/**
 * Render the recovery list for one harness, or nothing when no run stopped short. Drawn
 * again after a run starts, it takes focus on its heading, and says when nothing is left.
 */
export async function renderRecovery(root, ctx, reload) {
  const answer = await call("runs.list", { params: { h: ctx.id } });
  const focus = focusAfterDraw;
  focusAfterDraw = false;
  if (!answer.ok) return;
  const runs = Array.isArray(answer.body?.items) ? answer.body.items : [];
  const items = recoveryItems(runs, ctx.id);
  if (items.length === 0 && !focus) return;
  const heading = el("h3", {
    class: "card-title",
    id: "recovery-title",
    tabindex: "-1",
    text: "Stopped short",
  });
  const section = el("section", { class: "card recovery", "aria-labelledby": "recovery-title" }, [
    heading,
  ]);
  if (items.length === 0) {
    section.appendChild(el("p", { class: "muted", text: RECOVERY_COPY.nothingLeft }));
  } else {
    const list = el("ul", { class: "recovery-list" });
    for (const item of items) list.appendChild(itemRow(item, ctx.id, reload));
    section.appendChild(list);
  }
  clear(root).appendChild(section);
  if (focus) heading.focus();
}
