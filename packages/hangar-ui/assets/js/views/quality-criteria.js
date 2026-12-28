/**
 * Quality › Criteria: every criterion with its words (Protected, Observing, "Checked
 * during every run", "No description yet"), and the criterion editor. Three ways in:
 * prose (what a good answer does), an example (acceptable or not), or the raw edits;
 * only the chosen way's fields show. Each draft can be previewed (deterministic only: which criteria change and whether the
 * owner must make it) and is saved with the revision it was made against.
 *
 * A loosening a caller may not make answers 403: "Only someone with the security edit
 * permission can loosen this.", with the paths it touches. One the caller may make
 * answers 409: the typed confirmation opens, with the harness's name and the warning.
 * After a save, focus moves to the result and the list is drawn again. An address that
 * names a listed criterion (`?criterion=<id>`) opens with it picked and focus on it; with
 * `&view=1`, to read it, focus is on its title in the list instead. DOM by `createElement`
 * and `textContent` only.
 */

import { clear, el, emptyState, scrollRegion, statusBadge } from "../dom.js";
import { confirmAction } from "../ui/dialog.js";
import { announce } from "../ui/live.js";
import { call, createAction } from "../v1.js";
import { QUALITY_COPY, criterionModel, saveRefusalModel } from "./quality-models.js";

/** The edits a draft in one of the three forms makes, or `null` with why. */
export function draftEdits(form) {
  const id = String(form?.criterion ?? "").trim();
  if (form?.mode === "raw") {
    try {
      const parsed = JSON.parse(String(form.raw ?? ""));
      return Array.isArray(parsed) ? { edits: parsed } : { why: "The raw edits are a list." };
    } catch {
      return { why: "The raw edits are not JSON." };
    }
  }
  if (id === "") return { why: "Pick a criterion." };
  if (form?.mode === "example") {
    const text = String(form.example ?? "").trim();
    if (text === "") return { why: "Write the example answer." };
    const kind = form.kind === "unacceptable" ? "unacceptable" : "acceptable";
    return { edits: [{ op: "addExample", id, kind, example: { text } }] };
  }
  const prose = String(form?.prose ?? "").trim();
  if (prose === "") return { why: "Say what a good answer does." };
  return { edits: [{ op: "setText", id, field: "description", value: prose }] };
}

/** The list as a table. `titles` takes the title element of each of its own criteria, by id. */
function criteriaTable(rows, titles) {
  const table = el("table", { class: "table" }, [
    el("caption", { text: "Criteria" }),
    el("thead", null, [
      el("tr", null, [
        el("th", { scope: "col", text: "Criterion" }),
        el("th", { scope: "col", text: "State" }),
        el("th", { scope: "col", text: "Revision" }),
      ]),
    ]),
    el(
      "tbody",
      null,
      rows.map((row) => {
        const m = criterionModel(row);
        const title = el("strong", { class: "criterion-title", text: m.title });
        // A check may carry a criterion's id as its name: only the criterion's own row is it.
        if (row?.source === "criteria") titles.set(m.id, title);
        return el("tr", null, [
          el("td", null, [title, " ", el("code", { text: m.id })]),
          el("td", null, [
            ...(m.chips.length === 0
              ? [statusBadge("ok", "Enforced")]
              : m.chips.map(([tone, word]) => statusBadge(tone, word))),
            m.observed !== null ? el("p", { class: "muted", text: m.observed }) : null,
          ]),
          el("td", { text: m.revision ?? "—" }),
        ]);
      }),
    ),
  ]);
  return scrollRegion("Criteria", table);
}

function field(label, control) {
  return el("label", { class: "field" }, [el("span", { text: label }), control]);
}

/**
 * The editor's fields. The way of changing a criterion is chosen first ("How do you want
 * to change it?"); only that way's fields show, each way in its own fieldset with its
 * legend, and what was typed in the others is kept for when a person comes back to it.
 * The criterion is picked from the loaded list by its title. `current` answers the list.
 */
export function criterionEditor(current) {
  const mode = el("select", { class: "input" }, [
    el("option", { value: "prose", text: "Say what a good answer does" }),
    el("option", { value: "example", text: "Add an example" }),
    el("option", { value: "raw", text: "Edit the raw criteria (experts)" }),
  ]);
  const criterion = el("select", { class: "input" });
  const fillCriteria = () => {
    const kept = criterion.value;
    clear(criterion);
    const list = current();
    for (const row of list) {
      const m = criterionModel(row);
      criterion.appendChild(el("option", { value: m.id, text: m.title }));
    }
    if (list.some((row) => String(row?.id ?? "") === kept)) criterion.value = kept;
  };
  fillCriteria();
  const prose = el("textarea", { class: "input", rows: "3" });
  const example = el("textarea", { class: "input", rows: "3" });
  const kind = el("select", { class: "input" }, [
    el("option", { value: "acceptable", text: "Acceptable" }),
    el("option", { value: "unacceptable", text: "Not acceptable" }),
  ]);
  const raw = el("textarea", { class: "input", rows: "5", spellcheck: "false" });
  const criterionField = field("Criterion", criterion);
  const groups = {
    prose: el("fieldset", null, [
      el("legend", { text: "Say what a good answer does" }),
      field("What should a good answer do?", prose),
    ]),
    example: el("fieldset", null, [
      el("legend", { text: "Add an example" }),
      field("This example is", kind),
      field("Example answer", example),
    ]),
    raw: el("fieldset", null, [
      el("legend", { text: "Edit the raw criteria (experts)" }),
      field("Raw criteria edits (JSON list)", raw),
    ]),
  };
  const showMode = () => {
    criterionField.hidden = mode.value === "raw";
    for (const [name, group] of Object.entries(groups)) group.hidden = name !== mode.value;
  };
  mode.addEventListener("change", showMode);
  showMode();
  return {
    controls: { mode, criterion, prose, example, kind, raw },
    groups,
    criterionField,
    showMode,
    fillCriteria,
    fields: [
      field("How do you want to change it?", mode),
      criterionField,
      ...Object.values(groups),
    ],
    form: () => ({
      mode: mode.value,
      criterion: criterion.value,
      prose: prose.value,
      example: example.value,
      kind: kind.value,
      raw: raw.value,
    }),
  };
}

/** The Criteria view: the list, then the editor. */
export async function renderCriteria(root, ctx) {
  const params = { h: ctx.id };
  const status = el("p", { class: "muted", role: "status", "aria-live": "polite" });
  const result = el("div", { class: "quality-save-result", tabindex: "-1" });
  const listHost = el("div");
  let revision = null;
  let criteria = [];
  const titles = new Map();
  const load = async () => {
    const read = await call("quality.criteria.list", { params });
    clear(listHost);
    if (!read.ok) {
      listHost.appendChild(el("p", { role: "status", text: read.error.message }));
      return;
    }
    revision = read.body?.revision ?? null;
    criteria = Array.isArray(read.body?.criteria) ? read.body.criteria : [];
    listHost.appendChild(
      criteria.length === 0
        ? emptyState(read.body?.note ?? QUALITY_COPY.noCriteria, read.body?.verb ?? null)
        : criteriaTable(criteria, titles),
    );
  };
  await load();

  const editor = criterionEditor(() => criteria);
  const form = editor.form;
  const preview = el("button", { class: "btn", type: "button", text: "Preview impact" });
  const save = el("button", { class: "btn btn-primary", type: "button", text: "Save criteria" });

  const showResult = (words, extra = []) => {
    // `append` would draw a null as the word "null": only the parts this answer has.
    clear(result).append(el("p", { text: words }), ...extra.filter((part) => part !== null));
    result.focus();
  };

  preview.addEventListener("click", async () => {
    const draft = draftEdits(form());
    if (draft.edits === undefined) return showResult(draft.why);
    const read = await call("quality.criteria.preview", { params, body: { edits: draft.edits } });
    if (!read.ok) {
      return showResult(
        read.error.reason === "needs_judge" ? QUALITY_COPY.previewNeedsJudge : read.error.message,
        [read.error.verb ? el("p", null, [el("code", { text: read.error.verb })]) : null],
      );
    }
    const changes = Array.isArray(read.body?.changes) ? read.body.changes : [];
    const owner = Array.isArray(read.body?.needsOwner) ? read.body.needsOwner : [];
    showResult(read.body?.note ?? "", [
      el(
        "ul",
        null,
        changes.map((c) => el("li", { text: `${c.criterion} changes` })),
      ),
      owner.length > 0
        ? el("p", null, [statusBadge("warn", QUALITY_COPY.needsOwner), ` ${owner.join(", ")}`])
        : null,
    ]);
  });

  const submit = async (confirmName) => {
    const draft = draftEdits(form());
    if (draft.edits === undefined) return showResult(draft.why);
    status.textContent = "Saving…";
    const action = createAction("quality.criteria.save", { params });
    const answer = await action.run({
      body: {
        edits: draft.edits,
        expect: revision,
        ...(confirmName !== undefined ? { confirmName } : {}),
      },
    });
    status.textContent = "";
    if (answer.ok) {
      showResult(QUALITY_COPY.saved);
      announce(QUALITY_COPY.saved);
      await load();
      editor.fillCriteria();
      return;
    }
    const refusal = saveRefusalModel(answer);
    if (refusal.kind === "confirm") {
      confirmAction({
        level: "typed",
        title: QUALITY_COPY.confirmTitle,
        lead: refusal.warning,
        confirmName: refusal.confirmName,
        action: "Loosen it",
        onConfirm: () => submit(refusal.confirmName),
      });
      return;
    }
    showResult(refusal.words, [
      refusal.paths !== undefined && refusal.paths.length > 0
        ? el(
            "ul",
            null,
            refusal.paths.map((p) => el("li", null, [el("code", { text: p })])),
          )
        : null,
    ]);
  };
  save.addEventListener("click", () => submit(undefined));

  root.append(
    el("section", { class: "card", "aria-label": "Criteria" }, [
      el("h2", { class: "card-title", text: "Criteria" }),
      listHost,
    ]),
    el("section", { class: "card quality-editor", "aria-label": "Criterion editor" }, [
      el("h3", { class: "card-title", text: "Edit a criterion" }),
      ...editor.fields,
      el("div", { class: "actions" }, [preview, save]),
      status,
      result,
      el("p", { class: "muted cli-twin" }, [
        "CLI: ",
        el("code", { text: "crewhaus criteria apply <edits-file> --expect <revision>" }),
      ]),
    ]),
  );
  openCriterion(editor, criteria, titles, ctx.route?.query);
}

/**
 * Open the criterion an address names: picked in the editor with focus there, to change it,
 * or with focus on its title in the list, to read its state and revision. Only a listed
 * criterion of the checks file is one the editor changes; any other value is ignored.
 */
function openCriterion(editor, criteria, titles, query) {
  const id = query?.criterion;
  if (typeof id !== "string") return;
  if (!criteria.some((row) => row?.source === "criteria" && row.id === id)) return;
  editor.controls.criterion.value = id;
  if (query.view !== "1") return editor.controls.criterion.focus();
  const title = titles.get(id);
  title.setAttribute("tabindex", "-1");
  title.focus();
}
