/**
 * Settings › Home › Assistant actions: an owner's rules for what the assistant may carry out
 * once a member confirms it (#523). Everyone who may read Home reads them: each with its state
 * as a word and a mark, its end, its uses, and what it covers. Whoever manages Home's settings
 * turns one off, and turns one on: they choose the actions, the harnesses, the length and the
 * daily limit, read the page Home makes of that, and type its name to confirm. A page that
 * changed meanwhile is drawn again, and waits for another click.
 *
 * What could not be read is said to be that, with a way to try again: never that there is
 * nothing, and never that a change was not made.
 *
 * Every call goes through `v1.js` by operation id. The DOM is built with `el` only; the
 * models below are pure, so the tests read them without a DOM.
 */

import { el, statusBadge } from "../dom.js";
import { confirmAction } from "../ui/dialog.js";
import { call, createAction, wasMade, whyNotMade } from "../v1.js";
import { DELEGATIONS_COPY, listModel, pageModel } from "./delegations.js";

/** What a rule can name, in words. The server's list decides; this only says it. */
export const OPERATION_WORDS = Object.freeze({
  "controls.pause": "Pause new work",
  "controls.resume": "Resume new work",
  "controls.drain": "Finish current work, then stop",
  "runs.cancel": "Cancel a run",
  "runs.retry": "Retry a run",
  "runs.resume": "Resume a run",
  "quality.evals.run": "Run the checks",
  "attention.snooze": "Snooze an inbox item",
});

export const ACTIONS_COPY = Object.freeze({
  heading: "Assistant actions",
  open: "Let the assistant carry out actions",
  none: "The assistant only suggests. No rule lets it carry anything out.",
  choose: "Choose at least one action and one harness.",
  choices: "Choose what it may do",
  noHarness: "There is no harness here yet.",
  someHarnesses: "Only some of your harnesses are shown here.",
  hidden: "It also covers harnesses you can't see.",
  noDetail: "What this rule covers can't be shown now.",
  again: "Try again",
  keyMade: "Home's key is set up now. Press Turn on again to confirm.",
});

const SUSPENDED = Object.freeze({
  "ceiling-changed": "it was turned on for another list of actions",
  "owner-authority-changed": "who turned it on no longer manages Home's settings",
});

/** Each rule as the card draws it, the ones that have not ended first. Pure. */
export function rulesModel(list) {
  const items = Array.isArray(list?.items) ? list.items : [];
  const model = listModel({ ...list, items });
  const manage = model.you.manage;
  const cut = model.truncated?.reason ?? "";
  return {
    manage,
    problems: [...model.unreadable, ...(cut === "" || model.unreadable.includes(cut) ? [] : [cut])],
    // Said only where Home knows that there is none, with who can turn one on.
    none:
      items.length === 0 && list?.empty?.reason === "no-data"
        ? [ACTIONS_COPY.none, ...(manage ? [] : [String(list.empty.remedy ?? "")])]
            .filter((part) => part !== "")
            .join(" ")
        : null,
    rules: model.rows
      .map((row, i) => {
        const { state, suspendedReason } = items[i];
        const stands = state === "active" || state === "suspended";
        const why = state === "suspended" ? SUSPENDED[suspendedReason] : undefined;
        return {
          id: row.id,
          revision: items[i].revision,
          stands,
          word: why === undefined ? row.word : `Paused: ${why}`,
          tone: row.tone,
          when: [row.ends, row.uses].filter((part) => typeof part === "string").join(". "),
          ends: row.ends,
          canTurnOff: stands && manage,
        };
      })
      .sort((a, b) => Number(b.stands) - Number(a.stands)),
  };
}

const words = (value, say) =>
  (Array.isArray(value) ? value : []).map((one) => say(String(one))).join(", ");

/** The harnesses a rule covers, by name: those the reader may see. Never an id. Pure. */
function harnessWords(detail, names) {
  const ids = detail?.terms?.scope?.harnesses;
  const all = (Array.isArray(ids) ? ids : []).map((id) => names.get(String(id)));
  const named = all.filter((name) => name !== undefined);
  const rest = all.length - named.length;
  if (rest === 0) return named.join(", ");
  return [...named, named.length > 0 ? `${rest} more` : `${rest} not named here`].join(", ");
}

const actionWords = (detail) =>
  words(detail?.terms?.scope?.operations, (id) => OPERATION_WORDS[id] ?? id);

/** What a rule covers, from its detail: its actions, its harnesses by name, its limit. Pure. */
export function coversWords(detail, names) {
  const harnesses = harnessWords(detail, names);
  const more = detail?.hidesHarnesses === true;
  return [
    `Actions: ${actionWords(detail)}.`,
    harnesses === ""
      ? "Harnesses: none you can see."
      : `Harnesses: ${harnesses}.${more ? ` ${ACTIONS_COPY.hidden}` : ""}`,
    `Daily limit for each member: ${Number(detail?.terms?.scope?.daily)}.`,
  ];
}

/** What turning a rule off asks: where the assistant stops, and what it stops doing. Pure. */
export function offWords(detail, names) {
  const harnesses = harnessWords(detail, names);
  return {
    lead:
      harnesses === ""
        ? "Where this rule holds, the assistant only suggests again."
        : `On ${harnesses}${detail?.hidesHarnesses === true ? " and harnesses you can't see" : ""}, the assistant only suggests again.`,
    detail: detail === undefined ? null : `It no longer carries out: ${actionWords(detail)}.`,
  };
}

/** Each harness by its id, with the name it goes by. Pure. */
export function harnessNames(list) {
  const items = Array.isArray(list?.items) ? list.items : [];
  return new Map(items.map((row) => [String(row.id), String(row.slug ?? row.name ?? row.id)]));
}

/** What there is to choose from: the harnesses, or why there are none and what helps. Pure. */
export function harnessChoices(answer) {
  if (answer?.ok !== true) {
    return {
      names: new Map(),
      problem: `Your harnesses could not be loaded: ${reasonOf(answer)}`,
      again: true,
    };
  }
  const names = harnessNames(answer.body);
  if (names.size === 0) {
    return { names, problem: String(answer.body?.empty?.remedy ?? ACTIONS_COPY.noHarness) };
  }
  const cut = answer.body?.truncated !== undefined && answer.body.truncated !== null;
  return { names, ...(cut ? { note: ACTIONS_COPY.someHarnesses } : {}) };
}

const real = { call, createAction, confirmAction };
const reasonOf = (answer) => whyNotMade(answer) ?? "Something went wrong.";
/** Why a change was not made. A list that could not be read says something else. */
const problemOf = (answer) => `Not done: ${reasonOf(answer)}`;

/** The card, drawn once its rules are read. `deps` stands in for the API in a test. */
export async function assistantActionsCard(deps = real) {
  const heading = el("h2", { class: "card-title", tabindex: "-1", text: ACTIONS_COPY.heading });
  const said = el("p", { class: "muted", role: "status", "aria-live": "polite" });
  const content = el("div", { class: "assistant-rules" });
  const card = el("section", { class: "card assistant-card" }, [heading, content, said]);
  let fleet = harnessChoices(undefined);
  /** The Turn off button of each rule that is drawn, by the rule's id. */
  let offs = new Map();

  const button = (text, onClick, primary = false) =>
    el("button", { class: primary ? "btn btn-primary" : "btn", type: "button", text, onClick });
  const readHarnesses = async () => {
    fleet = harnessChoices(await deps.call("harnesses.list", { query: { limit: "500" } }));
  };

  /** Read the rules and draw them. Whether they could be read. */
  const drawRules = async () => {
    const [list] = await Promise.all([deps.call("home.delegations.list"), readHarnesses()]);
    offs = new Map();
    if (!list.ok) {
      const again = async () => {
        said.textContent = "";
        await drawRules();
        heading.focus();
      };
      content.replaceChildren(
        el("p", { text: `The rules can't be shown now: ${reasonOf(list)}` }),
        el("div", { class: "editor-actions" }, [button(ACTIONS_COPY.again, () => void again())]),
      );
      return false;
    }
    const { manage, problems, none, rules } = rulesModel(list.body);
    const covers = await Promise.all(
      rules.map((rule) =>
        rule.stands ? deps.call("home.delegations.get", { params: { rule: rule.id } }) : null,
      ),
    );
    content.replaceChildren(
      ...problems.map((text) => el("p", { text })),
      ...(none === null ? [] : [el("p", { class: "muted", text: none })]),
      ...(rules.length === 0
        ? []
        : [
            el(
              "ul",
              { class: "delegation-rules" },
              rules.map((rule, i) => ruleItem(rule, covers[i])),
            ),
          ]),
      ...(manage
        ? [
            el("div", { class: "editor-actions" }, [
              button(ACTIONS_COPY.open, () => {
                said.textContent = "";
                drawForm();
              }),
            ]),
          ]
        : []),
    );
    return true;
  };

  /** Draw the rules again after a change, and say what came of it. */
  const drawAfter = async (words) => {
    const shown = await drawRules();
    said.textContent = shown ? words : `${words} The list could not be read again.`;
  };

  const ruleItem = (rule, answer) => {
    const detail = answer?.ok === true ? answer.body : undefined;
    const lines = detail !== undefined ? coversWords(detail, fleet.names) : [ACTIONS_COPY.noDetail];
    const off = el("button", { class: "btn", type: "button", text: "Turn off" });
    // Two rules have the same button: each is named with what it covers, or when it ends.
    const covered = harnessWords(detail, fleet.names);
    const ends = typeof rule.ends === "string" ? ` that ${rule.ends.replace("Ends", "ends")}` : "";
    off.setAttribute(
      "aria-label",
      covered === "" ? `Turn off the rule${ends}` : `Turn off: ${covered}`,
    );
    const words = offWords(detail, fleet.names);
    off.addEventListener("click", () =>
      deps.confirmAction({
        level: "confirm",
        title: "Turn this rule off?",
        lead: words.lead,
        ...(words.detail === null ? {} : { detail: words.detail }),
        action: "Turn off",
        onConfirm: async () => {
          const action = deps.createAction("home.delegations.revoke", {
            params: { rule: rule.id },
            body: { expect: rule.revision },
          });
          const answer = await action.run();
          if (wasMade(answer)) {
            await drawAfter("Turned off.");
            heading.focus();
            return;
          }
          // Refused: the rule is not as it is drawn here, so it is read again.
          if (answer.status >= 400 && answer.status < 500) await drawRules();
          said.textContent = problemOf(answer);
          (offs.get(rule.id) ?? heading).focus();
        },
      }),
    );
    if (rule.canTurnOff) offs.set(rule.id, off);
    return el("li", { class: "delegation-rule" }, [
      el("p", null, [statusBadge(rule.tone, rule.word)]),
      ...(rule.stands ? lines : []).map((text) => el("p", { text })),
      el("p", { class: "muted", text: `${rule.when}.` }),
      rule.canTurnOff ? el("div", { class: "row-actions" }, [off]) : null,
    ]);
  };

  /** The choices, as they were left when the page they made is gone back from. */
  const chosen = { operations: new Set(), harnesses: new Set(), days: "14", daily: "20" };

  const choices = (legend, options, picked) =>
    el("fieldset", { class: "assistant-choices" }, [
      el("legend", { text: legend }),
      ...options.map(([value, words]) => {
        const box = el("input", { type: "checkbox", value });
        box.checked = picked.has(value);
        box.addEventListener("change", () => {
          if (box.checked) picked.add(value);
          else picked.delete(value);
        });
        return el("label", { class: "assistant-choice" }, [box, el("span", { text: words })]);
      }),
    ]);

  const number = (id, label, name, max) => {
    const input = el("input", {
      class: "input",
      id,
      type: "number",
      min: "1",
      max: String(max),
      step: "1",
      required: true,
      value: chosen[name],
    });
    input.addEventListener("input", () => {
      chosen[name] = input.value;
    });
    return el("div", { class: "field" }, [el("label", { for: id, text: label }), input]);
  };

  const drawForm = () => {
    const title = el("h3", { tabindex: "-1", text: ACTIONS_COPY.choices });
    const reload = async () => {
      await readHarnesses();
      drawForm();
    };
    const form = el("form", { class: "assistant-limits" }, [
      title,
      choices("Actions", Object.entries(OPERATION_WORDS), chosen.operations),
      ...(fleet.problem === undefined
        ? [
            choices("Harnesses", [...fleet.names], chosen.harnesses),
            fleet.note === undefined ? null : el("p", { class: "muted", text: fleet.note }),
          ]
        : [
            el("p", { text: fleet.problem }),
            fleet.again === true ? button(ACTIONS_COPY.again, () => void reload()) : null,
          ]),
      number("assistant-rule-days", "Length in days", "days", 90),
      number("assistant-rule-daily", "Actions a day for each member", "daily", 100),
      el("div", { class: "editor-actions" }, [
        // With no harness to name there is nothing to review.
        fleet.problem === undefined
          ? el("button", { class: "btn btn-primary", type: "submit", text: "Review" })
          : null,
        button("Cancel", () => void back()),
      ]),
    ]);
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      if (fleet.problem === undefined) void review();
    });
    content.replaceChildren(form);
    title.focus();
  };

  const back = async () => {
    said.textContent = "";
    await drawRules();
    heading.focus();
  };

  const review = async () => {
    if (chosen.operations.size === 0 || chosen.harnesses.size === 0) {
      said.textContent = ACTIONS_COPY.choose;
      return;
    }
    const terms = {
      days: Number(chosen.days),
      scope: {
        operations: Object.keys(OPERATION_WORDS).filter((id) => chosen.operations.has(id)),
        harnesses: [...chosen.harnesses],
        daily: Number(chosen.daily),
      },
    };
    const page = await deps.call("home.delegations.preview", { body: { terms } });
    if (!page.ok) {
      said.textContent = problemOf(page);
      return;
    }
    said.textContent = "";
    drawPage(page.body, terms, "");
  };

  /** Home's page of what turning it on means, and the name to type. Focus goes to its title. */
  const drawPage = (page, terms, typed) => {
    const you = { manage: true };
    const toForm = () => {
      said.textContent = "";
      drawForm();
    };
    const model = pageModel(page, you, typed);
    const field = el("input", {
      id: "assistant-rule-confirm",
      class: "input",
      type: "text",
      autocomplete: "off",
      spellcheck: "false",
    });
    field.value = typed;
    const go = el("button", { class: "btn btn-primary", type: "submit", text: "Turn on" });
    go.disabled = !model.canTurnOn;
    field.addEventListener("input", () => {
      go.disabled = !pageModel(page, you, field.value).canTurnOn;
    });
    const form = el("form", { class: "assistant-limits" }, [
      el("div", { class: "field" }, [
        el("label", { for: "assistant-rule-confirm", text: model.confirmLabel }),
        field,
      ]),
      el("div", { class: "editor-actions" }, [
        go,
        el("button", { class: "btn", type: "button", text: "Back", onClick: () => toForm() }),
      ]),
    ]);
    const request = () =>
      deps.createAction("home.delegations.enable", {
        body: {
          terms,
          consequencesDigest: page.consequencesDigest ?? "0".repeat(64),
          confirm: model.confirmName,
        },
      });
    // One whose end was not heard is sent as the same request; one that was refused, as new.
    let action = request();
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      if (go.disabled) return;
      go.disabled = true;
      const answer = await action.run();
      if (wasMade(answer)) {
        await drawAfter("Turned on.");
        heading.focus();
        return;
      }
      const fresh = answer.error?.details?.page;
      if (answer.status === 412 && fresh !== null && typeof fresh === "object") {
        drawPage(fresh, terms, field.value);
        // The first page of a Home without a key has no digest: its words are the same ones.
        const same = page.consequencesDigest === undefined && fresh.text === page.text;
        said.textContent = same ? ACTIONS_COPY.keyMade : DELEGATIONS_COPY.changed;
        return;
      }
      if (answer.ok || answer.status >= 400) action = request();
      go.disabled = false;
      said.textContent = problemOf(answer);
      go.focus();
    });
    const title = el("h3", { tabindex: "-1", text: model.title });
    content.replaceChildren(
      title,
      ...model.sections.map((section) =>
        el("section", { class: "consequence", "aria-label": section.heading }, [
          el("h4", { text: section.heading }),
          el(
            "ul",
            null,
            section.lines.map((text) => el("li", { text })),
          ),
        ]),
      ),
      ...(model.note === null ? [] : [el("p", { class: "muted", text: model.note })]),
      form,
      el("div", { class: "twin" }, [
        el("span", { class: "twin-label", text: "CLI" }),
        el("code", { class: "twin-cmd", tabindex: "0", text: model.cli }),
      ]),
    );
    title.focus();
  };

  await drawRules();
  return card;
}
