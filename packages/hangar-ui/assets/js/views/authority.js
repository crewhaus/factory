/**
 * Setup › Authority: what this harness may do on its own, by kind of action (#517). Five
 * rows, each with its policy in words, its limits and what happens otherwise; the preset
 * and what it says; each kind's deadline in words; whether the project's checks may run
 * on this computer; and the settings that decide before the agreement.
 *
 * Everything shown is the ACTIVE agreement (`authority.get`): a change is the owner's spec
 * edit, saved, not active, until a person activates the build. The preset picker computes
 * every permission a preset would create (`authority.preview`) and writes nothing. The
 * "on this computer" line is a checkbox only the owner can change; changing it opens the
 * spec's guarded edit (a redacted diff and the harness's name, typed).
 *
 * Every call goes through `v1.js` by operation id. DOM by `createElement` and
 * `textContent` only. The models below are pure, so the tests read them without a DOM.
 */

import { api } from "../api.js";
import { clear, el } from "../dom.js";
import { hrefGlobal, hrefHarness } from "../router.js";
import { confirmAction } from "../ui/dialog.js";
import { announce } from "../ui/live.js";
import { call } from "../v1.js";
import { writeTwin } from "./control.js";

/** The words the screen says, in one place. */
export const AUTHORITY_COPY = Object.freeze({
  heading: "Authority",
  checksLine: "Runs your project's checks on this computer",
  checksOwnerOnly: "Only the owner can change this.",
  delegations: "Setup › Delegations",
  edit: "Change the agreement in the spec",
  editNote: "A change is saved, not active, until a build with it is activated.",
  previewLegend: "See what a preset would allow",
  previewButton: "See every permission this creates",
  previewNone: "This preset creates no permission for the tools this harness carries.",
  conflicts: "Settings that decide first",
  conflictKeepAgreement:
    "To keep the agreement, remove the setting from this harness's .crewhaus/settings.json.",
  conflictHelp: "To keep the setting instead, choose that in Needs you.",
  decisions: "Decisions",
  savedOn: "Saved to the spec as on. It takes effect when a build with it is activated.",
  savedOff: "Saved to the spec as off. It takes effect when a build with it is activated.",
  unknown: "Whether the checks may run on this computer is unknown: the agreement cannot be read.",
});

/** The three presets, with what each says it does. The same words as the agreement's own. */
export const PRESET_WORDS = Object.freeze([
  Object.freeze({
    id: "observe",
    label: "Observe",
    describe: "Reads and reports; asks before changing anything.",
  }),
  Object.freeze({
    id: "prepare",
    label: "Prepare",
    describe:
      "Also drafts, and runs your project's checks in a sandbox or, if you allow it, on this computer. Publishes on its own only to the places this agreement names.",
  }),
  Object.freeze({
    id: "operate",
    label: "Operate",
    describe: "Also opens pull requests and posts to the places you name.",
  }),
]);

/** A policy in words, with a mark beside it. Never colour alone. */
const POLICY_MARKS = Object.freeze({ auto: "✓", ask: "?", owner: "●" });

/** The edit the "on this computer" checkbox makes: one leaf of the agreement. */
export function checksEdit(checked) {
  return [
    {
      path: ["permissions", "authority", "classes", "draft", "checks_on"],
      value: checked === true ? "this-computer" : "sandbox",
    },
  ];
}

/**
 * What the "on this computer" line says after a save, while the active build still says
 * otherwise: `null` once nothing saved is waiting. Pure.
 */
export function savedChecksLine(pending, activeChecked) {
  if (pending !== true && pending !== false) return null;
  if (pending === activeChecked) return null;
  return pending ? AUTHORITY_COPY.savedOn : AUTHORITY_COPY.savedOff;
}

/**
 * What the preview says, and the rows it shows: the server's own note when it has nothing
 * to preview (the spec cannot be read, does not compile, or creates no permission). Pure.
 */
export function previewSummary(body) {
  const rows = previewRows(body);
  if (body?.present === false || rows.length === 0) {
    const note = typeof body?.note === "string" && body.note !== "" ? body.note : null;
    return { text: note ?? AUTHORITY_COPY.previewNone, rows: [] };
  }
  return { text: `${rows.length} permission${rows.length === 1 ? "" : "s"}.`, rows };
}

/** The settings the preview finds deciding before the agreement, as lines. Pure. */
export function conflictLines(list) {
  return (Array.isArray(list) ? list : []).map((c) => {
    const setting =
      typeof c?.setting === "string"
        ? c.setting
        : `${String(c?.setting?.type ?? "")} ${String(c?.setting?.pattern ?? "")}`;
    const agreement =
      typeof c?.agreement === "string"
        ? c.agreement
        : `${String(c?.agreement?.type ?? "")} ${String(c?.agreement?.pattern ?? "")}`;
    return `The setting ${setting} decides before the agreement's ${agreement}.`;
  });
}

/** The screen's model of `authority.get`. Pure. */
export function authorityModel(body) {
  const b = body && typeof body === "object" ? body : {};
  const canEdit = b.you?.edit === true;
  const rows = (Array.isArray(b.rows) ? b.rows : []).map((row) => ({
    id: String(row.class),
    label: String(row.label ?? row.class),
    policy: typeof row.policy === "string" ? row.policy : null,
    mark: POLICY_MARKS[row.policy] ?? "–",
    policyText: String(row.policyText ?? ""),
    limits: (Array.isArray(row.limits) ? row.limits : []).map(String),
    otherwise: String(row.otherwise ?? ""),
    // Merging and deploying can be delegated: the ship row links to where.
    delegations: row.class === "ship",
    checks: row.class === "draft",
  }));
  return {
    present: b.present === true,
    note: String(b.note ?? ""),
    verb: typeof b.verb === "string" ? b.verb : null,
    preset:
      b.preset && typeof b.preset === "object"
        ? { label: String(b.preset.label), describe: String(b.preset.describe) }
        : null,
    rows,
    decisions: (Array.isArray(b.decisions) ? b.decisions : []).map((d) => ({
      label: rows.find((r) => r.id === d.class)?.label ?? String(d.class),
      text: String(d.text),
    })),
    checks: {
      checked: b.checksOnThisComputer === true,
      // Unknown when the agreement cannot be read: never shown as "off".
      known: b.checksOnThisComputer === true || b.checksOnThisComputer === false,
      disabled: !canEdit,
    },
    conflicts: conflictLines(b.conflicts),
    fallbackNote: String(b.fallbackNote ?? ""),
    canEdit,
  };
}

/** The preview table's rows from `authority.preview`. Pure. */
export function previewRows(body) {
  const rows = Array.isArray(body?.rows) ? body.rows : [];
  return rows.map((row) => ({
    rule: `${String(row.rule?.type ?? "")} ${String(row.rule?.pattern ?? "")}`,
    kind: String(row.class ?? ""),
    allows: String(row.allows ?? ""),
    outranks: [
      ...(Array.isArray(row.overrides) ? row.overrides.map((o) => `Decides before ${o}`) : []),
      ...(Array.isArray(row.overriddenBy)
        ? row.overriddenBy.map((o) => `Decided first by ${o}`)
        : []),
    ].join("; "),
  }));
}

function twin(command) {
  return el("div", { class: "twin" }, [
    el("span", { class: "twin-label", text: "CLI" }),
    el("code", { class: "twin-cmd", tabindex: "0", text: command }),
  ]);
}

function notDone(message) {
  announce(`Not done: ${message}`);
  return el("p", { class: "muted" }, [
    el("span", { "aria-hidden": "true", text: "✗ " }),
    el("strong", { text: "Not done: " }),
    message,
  ]);
}

/** The "on this computer" checkbox: the owner's, through the spec's guarded edit. */
function checksControl(model, ctx, status, redraw, pending) {
  const id = `authority-checks-${ctx.id}`;
  const box = el("input", {
    type: "checkbox",
    id,
    ...(model.checks.checked ? { checked: true } : {}),
    ...(model.checks.disabled ? { disabled: true, "aria-describedby": `${id}-why` } : {}),
  });
  box.addEventListener("change", async () => {
    const wanted = box.checked;
    const edits = checksEdit(wanted);
    const preview = await api.specDiff({ id: ctx.id }, { edits });
    const answer = preview?.body ?? {};
    const confirmName = String(answer.confirmName ?? "");
    if (!preview?.ok || answer.ok === false || confirmName === "") {
      box.checked = !wanted;
      status.textContent = `Not saved: ${String(answer.reason ?? answer.error ?? "the spec could not take this change")}`;
      return;
    }
    // Set on confirm, which runs right after the dialog's close: a close that is not a
    // confirm puts the box back to what the spec still says.
    let confirming = false;
    confirmAction({
      level: "typed",
      title: wanted ? "Run your project's checks on this computer" : "Run checks only in a sandbox",
      lead: "This changes who may decide what the harness runs. Read the change (values that could be secret are hidden), then type the harness's name.",
      detail: [el("pre", { class: "diff", text: String(answer.diff ?? "") })],
      confirmName,
      action: "Save to the spec",
      // Closed without saving: the box shows what the spec still says.
      onClose: () => {
        queueMicrotask(() => {
          if (!confirming) box.checked = !wanted;
        });
      },
      onConfirm: async () => {
        confirming = true;
        const wrote = await api.specEdit(
          { id: ctx.id },
          { edits, confirmName, expectedRev: String(answer.rev ?? "") },
        );
        if (wrote?.ok) {
          await redraw({ saved: wanted });
        } else {
          box.checked = !wanted;
          status.textContent = `Not saved: ${String(wrote?.body?.error ?? "the spec changed; read it again")}`;
        }
      },
    });
  });
  const waiting = savedChecksLine(pending, model.checks.checked);
  return el("div", { class: "field" }, [
    box,
    el("label", { for: id, text: ` ${AUTHORITY_COPY.checksLine}` }),
    model.checks.disabled
      ? el("p", { class: "muted", id: `${id}-why`, text: AUTHORITY_COPY.checksOwnerOnly })
      : null,
    waiting !== null ? el("p", { class: "muted", text: waiting }) : null,
    writeTwin("specEdit", ctx, "Save to the spec"),
  ]);
}

function rowNode(row, model, ctx, status, redraw, pending) {
  const item = el("li", { class: "authority-row" }, [
    el("h3", { text: row.label }),
    el("p", {}, [el("span", { "aria-hidden": "true", text: `${row.mark} ` }), row.policyText]),
  ]);
  const limits = el("ul");
  for (const limit of row.limits) limits.appendChild(el("li", { text: limit }));
  item.appendChild(limits);
  if (row.delegations) {
    item.appendChild(
      el("p", {}, [
        el("a", {
          href: hrefHarness(ctx.id, "setup", "delegations"),
          text: AUTHORITY_COPY.delegations,
        }),
      ]),
    );
  }
  if (row.checks) item.appendChild(checksControl(model, ctx, status, redraw, pending));
  if (row.otherwise !== "")
    item.appendChild(el("p", { class: "muted", text: `Otherwise: ${row.otherwise}` }));
  return item;
}

/** The preset picker and the preview table, which computes and writes nothing. */
function previewSection(ctx) {
  const section = el("section", { "aria-labelledby": `authority-preview-${ctx.id}` });
  section.appendChild(
    el("h3", { id: `authority-preview-${ctx.id}`, text: AUTHORITY_COPY.previewLegend }),
  );
  const picker = el("fieldset", {}, [el("legend", { text: "Preset" })]);
  for (const [i, preset] of PRESET_WORDS.entries()) {
    const id = `authority-preset-${ctx.id}-${preset.id}`;
    picker.appendChild(
      el("div", { class: "field" }, [
        el("input", {
          type: "radio",
          name: `authority-preset-${ctx.id}`,
          id,
          value: preset.id,
          "aria-describedby": `${id}-says`,
          ...(i === 1 ? { checked: true } : {}),
        }),
        el("label", { for: id, text: ` ${preset.label}` }),
        el("p", { class: "muted", id: `${id}-says`, text: preset.describe }),
      ]),
    );
  }
  section.appendChild(picker);
  const result = el("div");
  const live = el("p", { class: "muted", role: "status", "aria-live": "polite" });
  const show = el("button", { class: "btn", type: "button", text: AUTHORITY_COPY.previewButton });
  show.addEventListener("click", async () => {
    const chosen = picker.querySelector("input:checked")?.value ?? "prepare";
    const answer = await call("authority.preview", {
      params: { h: ctx.id },
      body: { preset: chosen },
    });
    clear(result);
    if (!answer.ok) {
      result.appendChild(notDone(String(answer.error?.message ?? "Something went wrong.")));
      return;
    }
    const { text, rows } = previewSummary(answer.body);
    live.textContent = text;
    if (rows.length === 0) result.appendChild(el("p", { text }));
    if (rows.length > 0) {
      const body = el("tbody");
      for (const row of rows) {
        body.appendChild(
          el("tr", {}, [
            el("td", {}, [el("code", { text: row.rule })]),
            el("td", { text: row.kind }),
            el("td", { text: row.allows }),
            el("td", { text: row.outranks }),
          ]),
        );
      }
      result.appendChild(
        el(
          "div",
          {
            class: "table-scroll",
            role: "region",
            "aria-label": "Permissions this creates",
            tabindex: "0",
          },
          [
            el("table", { class: "fleet" }, [
              el("thead", {}, [
                el("tr", {}, [
                  el("th", { scope: "col", text: "Rule" }),
                  el("th", { scope: "col", text: "Kind of action" }),
                  el("th", { scope: "col", text: "What it does" }),
                  el("th", { scope: "col", text: "What decides first" }),
                ]),
              ]),
              body,
            ]),
          ],
        ),
      );
    }
    for (const note of Array.isArray(answer.body?.notes) ? answer.body.notes : []) {
      result.appendChild(el("p", { class: "muted", text: String(note) }));
    }
    const conflicts = conflictLines(answer.body?.conflicts);
    if (conflicts.length > 0) {
      result.appendChild(el("h4", { text: AUTHORITY_COPY.conflicts }));
      const list = el("ul");
      for (const line of conflicts) list.appendChild(el("li", { text: line }));
      result.appendChild(list);
    }
    if (typeof answer.body?.verb === "string") result.appendChild(twin(answer.body.verb));
  });
  section.appendChild(show);
  section.appendChild(live);
  section.appendChild(result);
  return section;
}

export async function renderAuthority(root, ctx) {
  // A saved "on this computer" value the active build does not hold yet, for this visit.
  let pending = null;
  const draw = async (after = {}) => {
    if (after.saved === true || after.saved === false) pending = after.saved;
    const answer = await call("authority.get", { params: { h: ctx.id } });
    clear(root);
    const heading = el("h2", { tabindex: "-1", text: AUTHORITY_COPY.heading });
    root.appendChild(heading);
    if (!answer.ok) {
      root.appendChild(notDone(String(answer.error?.message ?? "Something went wrong.")));
      root.appendChild(twin(`crewhaus permissions classes --harness ${ctx.id}`));
      return;
    }
    const model = authorityModel(answer.body);
    root.appendChild(el("p", { text: model.note }));
    if (!model.present) {
      // No active agreement, or one that cannot be read: nothing below would be in force.
      if (!model.checks.known)
        root.appendChild(el("p", { class: "muted", text: AUTHORITY_COPY.unknown }));
      if (model.canEdit) {
        root.appendChild(
          el("p", {}, [
            el("a", {
              class: "btn",
              href: hrefHarness(ctx.id, "setup", "spec"),
              text: AUTHORITY_COPY.edit,
            }),
          ]),
        );
        root.appendChild(el("p", { class: "muted", text: AUTHORITY_COPY.editNote }));
      }
      root.appendChild(previewSection(ctx));
      if (model.verb !== null) root.appendChild(twin(model.verb));
      return;
    }
    if (model.preset !== null) {
      root.appendChild(
        el("p", {}, [
          el("strong", { text: `Preset: ${model.preset.label}. ` }),
          model.preset.describe,
        ]),
      );
    }
    const status = el("p", { class: "muted", role: "status", "aria-live": "polite" });
    const list = el("ul", { class: "authority-rows" });
    for (const row of model.rows) {
      list.appendChild(rowNode(row, model, ctx, status, draw, pending));
    }
    if (pending === model.checks.checked) pending = null;
    root.appendChild(list);
    root.appendChild(status);
    if (model.decisions.length > 0) {
      root.appendChild(el("h3", { text: AUTHORITY_COPY.decisions }));
      const decisions = el("ul");
      for (const d of model.decisions) {
        decisions.appendChild(el("li", {}, [el("strong", { text: `${d.label}: ` }), d.text]));
      }
      root.appendChild(decisions);
    }
    if (model.fallbackNote !== "")
      root.appendChild(el("p", { class: "muted", text: model.fallbackNote }));
    if (model.conflicts.length > 0) {
      root.appendChild(el("h3", { text: AUTHORITY_COPY.conflicts }));
      const conflicts = el("ul");
      for (const line of model.conflicts) conflicts.appendChild(el("li", { text: line }));
      root.appendChild(conflicts);
      root.appendChild(el("p", { text: AUTHORITY_COPY.conflictKeepAgreement }));
      root.appendChild(
        el("p", {}, [
          el("a", {
            href: hrefGlobal("home/needs-you?kind=policy-conflict"),
            text: AUTHORITY_COPY.conflictHelp,
          }),
        ]),
      );
    }
    if (model.canEdit) {
      root.appendChild(
        el("p", {}, [
          el("a", {
            class: "btn",
            href: hrefHarness(ctx.id, "setup", "spec"),
            text: AUTHORITY_COPY.edit,
          }),
        ]),
      );
      root.appendChild(el("p", { class: "muted", text: AUTHORITY_COPY.editNote }));
    }
    root.appendChild(previewSection(ctx));
    if (model.verb !== null) root.appendChild(twin(model.verb));
    if (after.saved === true || after.saved === false) {
      // The status region is new after the redraw: the message goes in once it is on the
      // page, the console's own live region says it too, and focus returns to the box.
      const message = `Saved. ${AUTHORITY_COPY.editNote}`;
      status.textContent = message;
      announce(message);
      const box = document.getElementById(`authority-checks-${ctx.id}`);
      if (box instanceof HTMLElement) box.focus({ preventScroll: true });
      else {
        status.setAttribute("tabindex", "-1");
        status.focus({ preventScroll: true });
      }
    }
  };
  return draw();
}
