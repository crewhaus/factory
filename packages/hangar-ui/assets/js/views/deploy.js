/**
 * Deployments — the builds this harness has prepared and activated, newest first, then any
 * rows of `.crewhaus/deployments.json`, which crewhaus reads but did not record and marks
 * "Not verified".
 *
 * A compile prepares a build; the newest prepared one carries "Activate this build", with
 * its exact CLI twin beside it. Automatic starts run only the active build. An activation
 * that is refused lists, under that button, each check that is not passed with what fixes it.
 */

import { api } from "../api.js";
import {
  clear,
  copyBtn,
  dot,
  el,
  emptyState,
  jsonPre,
  scrollRegion,
  skeleton,
  toast,
} from "../dom.js";
import { actionBar } from "../inspect/actions.js";
import { deploymentRow, shellQuote } from "../supervision.js";

/** The command that activates `dep` in harness `id`: the button's CLI twin. */
export function activateTwin(dep, id) {
  return `crewhaus deploy activate ${dep} --harness ${id}`;
}

/** Each check an activation asks for, by the name a person knows it by. */
const CHECKS = Object.freeze({
  "protected-environment": "Approval for this environment",
  rehearsal: "Rehearsal",
  connections: "Keys and connections",
  authority: "What it may do",
  decisions: "Who decides",
  spend: "Spending",
});

/** How a check that is not passed stands: its word, and the mark beside it. */
const STANDS = Object.freeze({
  failed: ["bad", "Failed"],
  "needs-owner": ["warn", "Needs the owner"],
  "not-run": ["warn", "Not done yet"],
});

/** The commands that take `--harness`; any other runs in the harness's own folder. */
const TAKES_HARNESS =
  /^crewhaus (?:rehearse (?:run|list|show)|deploy (?:activate|gates|rollback|list)|repo (?:bind|sync)|github refresh)(?: |$)/;

/** A command the server named, as it runs for this harness from any folder. */
function commandAt(command, ctx) {
  if (TAKES_HARNESS.test(command)) return `${command} --harness ${ctx.id}`;
  const dir = typeof ctx.dir === "string" ? ctx.dir : "";
  return dir === "" ? command : `cd ${shellQuote(dir)} && ${command}`;
}

/**
 * What a refused activation says, as rows: one per check that is not passed, each with its
 * problems and the command that fixes each. Pure.
 */
export function refusalModel(body, dep, ctx) {
  const b = body && typeof body === "object" ? body : {};
  const text = (value) => (typeof value === "string" ? value : "");
  const problem = (p) => ({
    say: text(p?.say),
    command: text(p?.verb) === "" ? "" : commandAt(p.verb, ctx),
  });
  const gates = (Array.isArray(b.gates) ? b.gates : []).filter(
    (g) => g && typeof g === "object" && Object.hasOwn(STANDS, g.result),
  );
  const accepted = gates.flatMap((g) => (Array.isArray(g.ack) ? g.ack.map(String) : []));
  return {
    message: text(b.message) || "The build was not activated",
    rows:
      gates.length > 0
        ? gates.map((g) => ({
            name: Object.hasOwn(CHECKS, g.gate) ? CHECKS[g.gate] : text(g.gate),
            tone: STANDS[g.result][0],
            word: STANDS[g.result][1],
            problems: (Array.isArray(g.findings) && g.findings.length > 0 ? g.findings : [g]).map(
              problem,
            ),
          }))
        : text(b.verb) === ""
          ? []
          : [{ name: "", tone: "", word: "", problems: [problem({ verb: b.verb })] }],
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
    model.rows.length === 0
      ? null
      : el(
          "ul",
          null,
          model.rows.map((row) =>
            el("li", null, [
              row.name === ""
                ? null
                : el("p", null, [
                    el("strong", { text: row.name }),
                    el("span", { text: " " }),
                    dot(row.tone, row.word),
                  ]),
              ...row.problems.flatMap((p) => [
                p.say === "" ? null : el("p", { text: p.say }),
                p.command === "" ? null : commandLine(p.command),
              ]),
            ]),
          ),
        ),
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
  };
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

  if (kept.length > 0) {
    const tbody = el("tbody");
    for (const row of kept) {
      const cells = keptRow(row.record);
      const action =
        row === newestPrepared && cells.id !== ""
          ? activateControl(root, ctx, cells.id)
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
              ["Deployment", "State", "Environment", "When", "Build", "Action"].map((h) =>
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

/** "Activate this build", with its CLI twin. */
function activateControl(root, ctx, dep) {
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
    "aria-label": `Activate build ${dep}`,
    onclick: async () => {
      // Still the focused control while it works: a disabled one would lose focus.
      if (button.getAttribute("aria-disabled") === "true") return;
      button.setAttribute("aria-disabled", "true");
      try {
        const res = await api.deploymentActivate(ctx.id, dep, {});
        if (res && res.ok === true) {
          toast(`Activated ${dep}`, "info");
          await renderDeploy(root, ctx);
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
  return el("div", null, [
    el("div", { class: "twin" }, [
      button,
      el("code", { class: "mono", text: command }),
      copyBtn(command),
    ]),
    said,
  ]);
}
