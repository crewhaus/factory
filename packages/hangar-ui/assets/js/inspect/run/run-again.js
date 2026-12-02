/**
 * Run again: a new run with the recorded request, through `runs.create {from}`. It
 * costs again, follows today's rules and asks again for anything that needs approval.
 *
 * - The button shows only where the harness's `runs.create` capability is supported.
 *   Otherwise the server's reason is shown, and its verb when it names one; this view
 *   never writes a reason of its own.
 * - One dialog is one action: one `Idempotency-Key`, the same on a retry, so Home
 *   answers a repeat with the run it already started.
 * - On success the inspector opens the new run.
 *
 * `createRunAgain` is pure over an injected `createAction`; the DOM is built with `el`.
 */

import { el } from "../../dom.js";
import { hrefInspect } from "../../router.js";
import { openDialog } from "../../ui/dialog.js";
import { createAction as v1CreateAction } from "../../v1.js";
import { equivalentNodes, helps, operationRow } from "./common.js";
import { RUN_AGAIN_WORDS, runAgainModel } from "./models.js";

/**
 * The runs this tab started again, by their new id: what each repeats. A new run's row
 * says so only while it waits to start, so the tab that asked keeps it too.
 */
const startedAgain = new Map();

/** The run `run` repeats, as this tab knows it from starting it, or null. */
export function knownAttemptOf(run) {
  return startedAgain.get(run) ?? null;
}

/**
 * One Run again action for `run` of `harness`: `send()` posts `runs.create` with
 * `{from: run}`, and every send (a retry included) carries the same key. Answers
 * `{ok, run?, words?, verb?}`: the new run's id, or the refusal's own words.
 */
export function createRunAgain({ harness, run, createAction = v1CreateAction }) {
  const action = createAction("runs.create", { params: { h: harness }, body: { from: run } });
  return {
    key: action.key,
    async send() {
      const answer = await action.run();
      if (answer.ok) {
        const id = answer.body?.run?.id;
        if (typeof id !== "string")
          return { ok: false, words: "Home started nothing it could name." };
        startedAgain.set(id, run);
        return { ok: true, run: id };
      }
      const error = answer.error ?? {};
      return {
        ok: false,
        words: typeof error.message === "string" ? error.message : "Home could not start it.",
        ...(typeof error.verb === "string" ? { verb: error.verb } : {}),
        ...(typeof error.needs === "string" ? { needs: error.needs } : {}),
      };
    },
  };
}

/** The dialog: the question, Run again and Cancel, and the other ways to do it. */
async function openRunAgain(ctx, opener) {
  const row = await operationRow("runs.create");
  const action = createRunAgain({ harness: ctx.harness, run: ctx.run });
  const status = el("div", { class: "it-status", role: "status" });
  const go = el("button", { type: "button", class: "btn btn-primary", text: "Run again" });
  const cancel = el("button", { type: "button", class: "btn btn-ghost", text: "Cancel" });
  const dialog = openDialog({
    title: "Run again",
    returnFocus: opener,
    body: [
      el("p", { text: RUN_AGAIN_WORDS }),
      status,
      el("details", { class: "it-equivalents" }, [
        el("summary", { text: "Other ways to do this" }),
        ...equivalentNodes(
          row,
          { h: ctx.harness },
          { body: { from: ctx.run }, ...(ctx.homeUrl ? { homeUrl: ctx.homeUrl } : {}) },
        ),
      ]),
    ],
    actions: [go, cancel],
  });
  cancel.addEventListener("click", () => dialog.close());
  go.addEventListener("click", async () => {
    go.disabled = true;
    status.textContent = "Starting…";
    const result = await action.send();
    go.disabled = false;
    if (result.ok) {
      dialog.close();
      ctx.go(hrefInspect(`${ctx.harness}/run/${result.run}`));
      return;
    }
    status.replaceChildren(
      el("p", { text: result.words }),
      ...(result.verb ? [helps(result.verb)] : []),
    );
  });
}

/** Fill `slot` with the Run again button, or the server's reason it is not offered. */
export function offerRunAgain(slot, ctx, descriptor) {
  if (descriptor === undefined || descriptor === null) return;
  const model = runAgainModel(descriptor);
  if (model.offer) {
    const button = el("button", {
      type: "button",
      class: "btn",
      text: "Run again",
      onClick: () => void openRunAgain(ctx, button),
    });
    slot.replaceChildren(button);
    return;
  }
  if (model.reason === null) return;
  slot.replaceChildren(
    el("span", { class: "muted it-not-offered", text: model.reason }),
    model.verb !== null ? [" ", el("code", { text: model.verb })] : null,
  );
}
