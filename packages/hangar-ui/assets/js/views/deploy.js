/**
 * Deployments — the builds this harness has prepared and activated, newest first, then any
 * rows of `.crewhaus/deployments.json`, which crewhaus reads but did not record and marks
 * "Not verified".
 *
 * A compile prepares a build; the newest prepared one carries "Activate this build", with
 * its exact CLI twin beside it, "See what's missing", which lists each check that is not passed
 * with what fixes it, as a refused activation does, and "Rehearse", which runs one job on it.
 * An earlier build whose copy is kept can be run again, once both builds were named and
 * confirmed. Automatic starts run only the active build. `?rehearsal=<rh>` shows one rehearsal.
 */

import { api } from "../api.js";
import { clear, copyBtn, dot, el, emptyState, jsonPre, scrollRegion, skeleton } from "../dom.js";
import { actionBar } from "../inspect/actions.js";
import { deploymentRow } from "../supervision.js";
import { openDialog } from "../ui/dialog.js";
import { announce } from "../ui/live.js";
import { call, createAction } from "../v1.js";
import {
  BUILD_COPY,
  commandAt,
  gateList,
  gateRows,
  rehearsalCard,
  rehearsalEnd,
  rehearsalOf,
  rehearseForm,
} from "./create-build.js";
import { field, radios } from "./create.js";

/** The command that activates `dep` in harness `id`: the button's CLI twin. */
export function activateTwin(dep, id) {
  return `crewhaus deploy activate ${dep} --harness ${id}`;
}

/**
 * What a refused activation says, as rows: one per check that is not passed, each with its
 * problems and the command that fixes each. Pure.
 */
export function refusalModel(body, dep, ctx) {
  const b = body && typeof body === "object" ? body : {};
  const text = (value) => (typeof value === "string" ? value : "");
  const rows = gateRows(b.gates, ctx).filter((row) => !row.passed);
  const accepted = rows.flatMap((row) => row.ack);
  const verb = text(b.verb);
  const alone = { id: "", name: "", tone: "", word: "", passed: false, ack: [] };
  return {
    message: text(b.message) || "The build was not activated",
    rows:
      rows.length > 0
        ? rows
        : verb === ""
          ? []
          : [{ ...alone, problems: [{ say: "", command: commandAt(verb, ctx) }] }],
    accept:
      accepted.length === 0
        ? ""
        : [activateTwin(dep, ctx.id), ...accepted.map((name) => `--ack ${name}`)].join(" "),
  };
}

const commandLine = (command) =>
  el("div", { class: "twin" }, [el("code", { class: "mono", text: command }), copyBtn(command)]);

/** The refusal as it stays under the button. */
function refusalList(model) {
  return [
    el("p", { text: model.message }),
    model.rows.length === 0 ? null : gateList(model.rows),
    model.accept === ""
      ? null
      : el("div", null, [
          el("p", { text: "What needs the owner's word, its owner accepts with:" }),
          commandLine(model.accept),
        ]),
  ];
}

/** A kept record as a table row's cells. */
function keptRow(record) {
  const r = record && typeof record === "object" ? record : {};
  const artifact = r.artifact && typeof r.artifact === "object" ? r.artifact : {};
  const state = typeof r.state === "string" ? r.state : "unknown";
  const tone = state === "active" ? "ok" : state === "prepared" ? "info" : "off";
  return {
    id: typeof r.id === "string" ? r.id : "",
    state,
    tone,
    env: typeof r.environment === "string" ? r.environment : "—",
    when:
      typeof r.activatedAt === "string"
        ? r.activatedAt
        : typeof r.preparedAt === "string"
          ? r.preparedAt
          : "—",
    digest: typeof artifact.digest === "string" ? artifact.digest : "—",
    checks: checksWord(r, state),
    // A build that ran before, and whose files are still kept, can be run again.
    goesBack: state === "superseded" && r.kept === true,
  };
}

/**
 * How a build's checks stood when it was activated: a word, or a dash before it was. A record
 * from before they were one word lists other checks, so these were not run for it. Pure.
 */
function checksWord(record, state) {
  if (state === "prepared" || record.gates === undefined) return "—";
  if (record.gates === "passed") return "Passed";
  return record.gates === "acknowledged" ? "Confirmed by the owner" : "Not run";
}

function stateWord(state) {
  switch (state) {
    case "active":
      return "Active";
    case "prepared":
      return "Prepared";
    case "superseded":
      return "Superseded";
    case "disabled":
      return "Disabled";
    case "retired":
      return "Retired";
    default:
      return "Unknown";
  }
}

export async function renderDeploy(root, ctx) {
  clear(root).appendChild(skeleton(4));
  const view = await api.deployments(ctx.id);
  clear(root);
  if (view === null) {
    root.appendChild(emptyState("Nothing here yet — no deployment records"));
    return;
  }
  const nowMs = Date.now();
  const rows = Array.isArray(view.deployments) ? view.deployments : [];
  const path = typeof view.path === "string" ? view.path : "";

  if (view.error !== null && view.error !== undefined) {
    root.appendChild(
      el("div", { class: "card error-card" }, [
        el("h3", { class: "card-title" }, [dot("bad", "Deployments can't be read")]),
        el("p", { class: "muted", text: String(view.error) }),
      ]),
    );
  }

  if (rows.length === 0) {
    root.appendChild(
      el("div", { class: "card" }, [
        el("h3", { class: "card-title" }, [
          el("span", { text: "Deployments" }),
          dot("off", "nothing recorded"),
        ]),
        emptyState(
          typeof view.note === "string" && view.note !== "" ? view.note : "No deployments yet",
          "crewhaus compile crewhaus.yaml -o dist",
        ),
      ]),
    );
    return;
  }

  const kept = rows.filter((row) => row && row.verified === true);
  const legacy = rows.filter((row) => row && row.verified !== true);
  const newestPrepared = kept.find((row) => keptRow(row.record).state === "prepared");
  const active = kept.map((row) => keptRow(row.record)).find((row) => row.state === "active");
  // What a rehearsal shows, and what a build is rehearsed with, stand above the table.
  const above = el("div", { class: "create-page", id: "deploy-rehearsal" });
  root.appendChild(above);
  const asked = ctx.route?.query?.rehearsal;
  if (typeof asked === "string" && asked !== "") {
    void rehearsalOf(ctx.id, asked, "deploy-shown").then((card) => {
      if (above.isConnected) above.replaceChildren(card);
    });
  }

  if (kept.length > 0) {
    const tbody = el("tbody");
    for (const row of kept) {
      const cells = keptRow(row.record);
      const action =
        row === newestPrepared && cells.id !== ""
          ? activateControl(root, ctx, cells.id, above)
          : cells.goesBack && cells.id !== "" && active !== undefined
            ? rollbackControl(root, ctx, cells, active)
            : el("span", { class: "muted", text: "—" });
      tbody.appendChild(
        el("tr", null, [
          el("td", { class: "mono" }, [
            cells.id,
            cells.id === ""
              ? null
              : actionBar({
                  ref: `${ctx.id}/deployment/${cells.id}`,
                  label: `build ${cells.id}`,
                  ...(typeof ctx.dir === "string" && ctx.dir !== "" ? { dir: ctx.dir } : {}),
                  operation: { id: "deployments.get", params: { h: ctx.id, dep: cells.id } },
                }),
          ]),
          el("td", null, [dot(cells.tone, stateWord(cells.state))]),
          el("td", { text: cells.env }),
          el("td", { class: "mono", text: cells.when }),
          el("td", { class: "mono", text: cells.digest }),
          el("td", { text: cells.checks }),
          el("td", null, [action]),
        ]),
      );
    }
    root.appendChild(
      scrollRegion("Deployments", [
        el("table", { class: "fleet" }, [
          el(
            "thead",
            null,
            el(
              "tr",
              null,
              ["Deployment", "State", "Environment", "When", "Build", "Checks", "Action"].map((h) =>
                el("th", { text: h }),
              ),
            ),
          ),
          tbody,
        ]),
      ]),
    );
  }

  if (legacy.length > 0) {
    const tbody = el("tbody");
    for (const row of legacy) {
      const cells = deploymentRow(row.record, nowMs);
      tbody.appendChild(
        el("tr", null, [
          el("td", { text: cells.env }),
          el("td", null, [el("span", { class: "chip", text: cells.klass })]),
          el("td", { class: "mono", text: cells.provider ?? "—" }),
          el("td", { class: "mono", text: cells.version ?? "—" }),
          el("td", { text: cells.when }),
          el("td", null, [
            dot(cells.dot, cells.healthLabel),
            el("span", { text: " Not verified" }),
          ]),
        ]),
      );
    }
    root.appendChild(
      el("div", { class: "card" }, [
        el("p", { class: "muted", text: typeof view.note === "string" ? view.note : "" }),
        scrollRegion("Unverified deployments", [
          el("table", { class: "fleet" }, [
            el(
              "thead",
              null,
              el(
                "tr",
                null,
                ["Env", "Class", "Provider", "Version", "When", "Health"].map((h) =>
                  el("th", { text: h }),
                ),
              ),
            ),
            tbody,
          ]),
        ]),
      ]),
    );
  }

  root.appendChild(
    el("details", { class: "fold" }, [
      el("summary", { class: "fold-summary" }, [
        el("span", { class: "muted", text: `raw records — ${path}` }),
      ]),
      el("div", { class: "fold-body" }, [jsonPre(rows)]),
    ]),
  );
}

const POLL_MS = 1500;

/**
 * Draw the page again after something on it changed which build is which, with what came of it in
 * words at its top: the control that did it is gone, so focus goes to those words, unless the
 * person went on to something else.
 */
async function drawnAgain(root, ctx, words) {
  await renderDeploy(root, ctx);
  const line = el("p", { tabindex: "-1", id: "deploy-said", text: words });
  root.insertBefore(line, root.firstChild);
  const on = document.activeElement;
  if (on === null || on === document.body || !on.isConnected) line.focus();
  else announce(words);
}

/**
 * Wait for the rehearsal a job runs: the newest one of this build that was not there before, once
 * it ended or its job did, whatever its row says by then, or the job's own words when it left
 * none. `null` once the page is gone.
 */
async function awaitRehearsal(ctx, dep, before, job, page) {
  for (;;) {
    await new Promise((done) => setTimeout(done, POLL_MS));
    if (!page.isConnected) return null;
    const listed = await call("rehearsals.list", { params: { h: ctx.id }, query: { limit: "20" } });
    const row = (listed.ok ? (listed.body?.items ?? []) : []).find(
      (r) => r?.deployment === dep && !before.has(r.id),
    );
    if (row !== undefined && row.state !== "running") {
      return { rh: String(row.id), said: rehearsalEnd(row) };
    }
    const jobs = await api.jobs().catch(() => null);
    const ended = (jobs?.recent ?? []).find((j) => j?.jobId === job);
    if (ended === undefined) continue;
    const why = typeof ended.error === "string" ? ended.error : "";
    return { said: [BUILD_COPY.notRehearsed, why].filter(Boolean).join(" ") };
  }
}

/** "Rehearse": what to run and what it may do, above the table, then what it showed. */
async function rehearseBuild(ctx, dep, above) {
  const heading = el("h3", { class: "card-title", tabindex: "-1", text: `Rehearse ${dep}` });
  const known = await call("rehearsals.list", { params: { h: ctx.id }, query: { limit: "1" } });
  if (!above.isConnected) return;
  const form = rehearseForm({
    example: null,
    // Offered only where Home says there is one.
    sandbox: known.ok && known.body?.sandbox === true,
    idBase: "deploy-rehearse",
    radios,
    field,
  });
  const says = el("p", { role: "status", "aria-live": "polite" });
  const go = el("button", { class: "btn btn-primary", type: "button", text: "Rehearse it" });
  go.addEventListener("click", async () => {
    if (go.getAttribute("aria-disabled") === "true") return;
    const body = form.body();
    if (body === null) return;
    go.setAttribute("aria-disabled", "true");
    says.textContent = BUILD_COPY.rehearsing;
    const listed = await call("rehearsals.list", { params: { h: ctx.id }, query: { limit: "20" } });
    const before = new Set((listed.ok ? (listed.body?.items ?? []) : []).map((r) => r?.id));
    const sent = await createAction("rehearsals.create", {
      params: { h: ctx.id },
      body: { deployment: dep, ...body },
    }).run();
    const ended = sent.ok
      ? await awaitRehearsal(ctx, dep, before, sent.body?.job, says)
      : { said: String(sent.error.message) };
    if (ended === null) return;
    go.setAttribute("aria-disabled", "false");
    says.textContent = ended.said;
    if (ended.rh === undefined) return;
    const answer = await call("rehearsals.get", { params: { h: ctx.id, rh: ended.rh } });
    shown.replaceChildren(
      answer.ok
        ? rehearsalCard(answer.body, "deploy-shown")
        : el("p", { class: "reason", text: String(answer.error.message) }),
    );
  });
  const shown = el("div");
  above.replaceChildren(
    el("section", { class: "card" }, [
      heading,
      el("p", { class: "muted", text: BUILD_COPY.rehearse }),
      ...form.nodes,
      el("div", { class: "twin" }, [
        go,
        el("code", {
          class: "mono",
          text: `crewhaus rehearse run --deployment ${dep} --harness ${ctx.id} --input-file <file>`,
        }),
      ]),
      says,
      shown,
    ]),
  );
  heading.focus();
}

/** The command that goes back to `dep`: the button's CLI twin. */
export const rollbackTwin = (to, from, id) =>
  `crewhaus deploy rollback --to ${to} --from ${from} --harness ${id}`;

/** What is left to do once an earlier build is the active one, by whether the harness is up. */
async function afterRollback(id) {
  const now = await call("harnesses.get", { params: { h: id } });
  const state = now.ok ? now.body?.display?.state : undefined;
  if (["running", "idle", "paused", "draining"].includes(state)) {
    return "Restart the harness to run it.";
  }
  return ["stopped", "crashed", "disabled"].includes(state)
    ? "It is used the next time the harness starts."
    : "A harness that is running keeps its build until it is restarted.";
}

/** "Roll back to this build": both builds are named and confirmed first. */
function rollbackControl(root, ctx, to, from) {
  const said = el("div", { role: "status", "aria-live": "polite" });
  const open = el("button", {
    class: "btn",
    type: "button",
    text: "Roll back to this build",
    "aria-label": `Roll back to this build, ${to.id}`,
  });
  open.addEventListener("click", () => {
    const yes = el("button", { class: "btn btn-danger", type: "button", text: "Roll back" });
    const no = el("button", { class: "btn", type: "button", text: "Keep the active build" });
    const dialog = openDialog({
      title: "Roll back to an earlier build?",
      initialFocus: no,
      body: [
        el("p", null, [
          "This one becomes active: ",
          el("code", { text: to.id }),
          `, from ${to.when}.`,
        ]),
        el("p", null, ["Instead of: ", el("code", { text: from.id }), `, from ${from.when}.`]),
        el("p", {
          text: "Your saved settings stay as they are. A running harness keeps its build until it is restarted.",
        }),
        commandLine(rollbackTwin(to.id, from.id, ctx.id)),
      ],
      actions: [no, yes],
    });
    no.addEventListener("click", () => dialog.close());
    yes.addEventListener("click", async () => {
      if (yes.getAttribute("aria-disabled") === "true") return;
      yes.setAttribute("aria-disabled", "true");
      const answer = await createAction("deployments.rollback", {
        params: { h: ctx.id },
        body: { from: from.id, to: to.id },
      }).run();
      dialog.close();
      if (!answer.ok && answer.error.reason === "build_changed") {
        // Another build is active than the one that was named: the page shows it, and nothing was done.
        await drawnAgain(root, ctx, String(answer.error.message));
        return;
      }
      if (!answer.ok) {
        said.replaceChildren(
          el("p", { text: String(answer.error.message) }),
          ...(typeof answer.error.verb === "string"
            ? [commandLine(commandAt(answer.error.verb, ctx))]
            : []),
        );
        return;
      }
      const words = [
        "The earlier build is the active one now.",
        await afterRollback(ctx.id),
        ...(answer.body?.savedSpecDiffers === true
          ? ["Your saved settings are other ones: the next build uses them."]
          : []),
      ];
      await drawnAgain(root, ctx, words.join(" "));
    });
  });
  return el("div", null, [open, said]);
}

/** "Activate this build", with its CLI twin, what it still needs, and a rehearsal of it. */
function activateControl(root, ctx, dep, above) {
  const command = activateTwin(dep, ctx.id);
  // Said once when it changes, without moving focus.
  const said = el("div", { class: "activate-refusal", role: "status", "aria-live": "polite" });
  const refuse = (body) => {
    clear(said);
    for (const node of refusalList(refusalModel(body, dep, ctx))) if (node) said.appendChild(node);
  };
  const button = el("button", {
    class: "btn btn-primary",
    type: "button",
    text: "Activate this build",
    "aria-label": `Activate this build, ${dep}`,
    onclick: async () => {
      // Still the focused control while it works: a disabled one would lose focus.
      if (button.getAttribute("aria-disabled") === "true") return;
      button.setAttribute("aria-disabled", "true");
      try {
        const res = await api.deploymentActivate(ctx.id, dep, {});
        if (res && res.ok === true) {
          await drawnAgain(root, ctx, `Activated ${dep}.`);
          return;
        }
        refuse(res?.body);
      } catch (err) {
        refuse({ message: err instanceof Error ? err.message : String(err) });
      } finally {
        button.setAttribute("aria-disabled", "false");
      }
    },
  });
  const look = el("button", {
    class: "btn",
    type: "button",
    text: "See what's missing",
    "aria-label": `See what's missing for build ${dep}`,
    onclick: async () => {
      const answer = await call("deployments.gates", { params: { h: ctx.id, dep } });
      if (!answer.ok) return refuse({ message: answer.error.message });
      const missing = refusalModel({ gates: answer.body.gates }, dep, ctx);
      if (missing.rows.length > 0)
        return refuse({ message: "Still missing:", gates: answer.body.gates });
      said.replaceChildren(el("p", { text: "Nothing is missing. It can be activated." }));
    },
  });
  const rehearse = el("button", {
    class: "btn",
    type: "button",
    text: "Rehearse",
    "aria-label": `Rehearse build ${dep}`,
    onclick: () => rehearseBuild(ctx, dep, above),
  });
  return el("div", null, [
    el("div", { class: "twin" }, [
      button,
      el("code", { class: "mono", text: command }),
      copyBtn(command),
    ]),
    el("div", { class: "modal-actions" }, [look, rehearse]),
    said,
  ]);
}
