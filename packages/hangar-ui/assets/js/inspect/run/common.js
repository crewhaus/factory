/**
 * The pieces every run inspection view draws: a provenance badge as a word, gap
 * lines with what helps, a refusal in words, and the other ways to make a call (its
 * HTTP request, `curl`, `crewhaus api`, and the CLI twin when the operation has one).
 *
 * The DOM is built with `el` only; nothing runs at import.
 */

import { copyBtn, el } from "../../dom.js";
import { openDialog } from "../../ui/dialog.js";
import { discover } from "../../v1.js";
import { equivalentsFor } from "../equivalents.js";

/**
 * Replace `node`'s children with `children`, nested arrays flattened and absent ones
 * (`null`, `undefined`, `false`) left out: `replaceChildren` itself would draw them as
 * words.
 */
export function fill(node, ...children) {
  node.replaceChildren(
    ...children
      .flat(Number.POSITIVE_INFINITY)
      .filter((c) => c !== null && c !== undefined && c !== false),
  );
}

/** How a field is known, as a word beside it (never colour alone). */
export function badge(word) {
  return el("span", { class: "chip it-badge", text: String(word) });
}

/** A verb or setting that helps, as code. */
export function helps(verb) {
  return el("p", { class: "muted it-helps" }, ["What helps: ", el("code", { text: String(verb) })]);
}

/** One line per gap, each with what helps when the record names it. */
export function gapList(lines) {
  if (!Array.isArray(lines) || lines.length === 0) return null;
  return el(
    "ul",
    { class: "it-gaps" },
    lines.map((line) =>
      el("li", null, [
        el("span", { text: line.words }),
        line.remedy ? [" What helps: ", el("code", { text: line.remedy })] : null,
      ]),
    ),
  );
}

/** A refusal in words: its title, its detail, and the verb that helps. No retry button. */
export function refusalBlock(words) {
  return el("div", { class: "it-refusal", role: "status" }, [
    el("p", { text: words.title }),
    words.detail ? el("p", { class: "muted", text: words.detail }) : null,
    words.verb ? helps(words.verb) : null,
  ]);
}

/** A labelled command with its copy button. */
export function commandBlock(label, command) {
  return el("div", { class: "twin" }, [
    el("span", { class: "twin-label", text: label }),
    el("code", { class: "twin-cmd", tabindex: "0", text: command }),
    copyBtn(command, "copy"),
  ]);
}

/** An operation's row from the table Home publishes, or null. */
export async function operationRow(id) {
  const table = await discover().catch(() => null);
  return table?.operations?.find((op) => op.id === id) ?? null;
}

/**
 * The other ways to make one call, as nodes: the CLI twin's reason when there is
 * no twin, the request, `curl` and `crewhaus api` from another computer.
 */
export function equivalentNodes(row, params, where) {
  const forms = equivalentsFor(row, params, where);
  if ("none" in forms) return [el("p", { text: forms.none })];
  return [
    forms.cli.direct !== null
      ? commandBlock("In the harness folder", forms.cli.direct)
      : forms.cli.note !== null
        ? el("p", { class: "muted", text: forms.cli.note })
        : null,
    el("p", { class: "muted", text: "Set CREWHAUS_TOKEN to a token from Access first." }),
    el("pre", { class: "mono", tabindex: "0", "aria-label": "HTTP request", text: forms.http }),
    commandBlock("curl", forms.curl),
    commandBlock("Sign in from another computer", forms.cli.login),
    commandBlock("Then call", forms.cli.remote),
  ];
}

/** Copy CLI equivalent: a dialog with every other way to make this read. */
export async function showEquivalents(opener, { op, params, query, homeUrl }) {
  const row = await operationRow(op);
  openDialog({
    title: "Command-line equivalent",
    returnFocus: opener,
    dismissOnBackdrop: true,
    body: equivalentNodes(row, params, {
      ...(homeUrl ? { homeUrl } : {}),
      ...(query !== undefined ? { query } : {}),
    }),
  });
}

/** A "Copy CLI equivalent" button for one read. */
export function equivalentsButton(spec) {
  const button = el("button", {
    type: "button",
    class: "btn btn-ghost",
    text: "Copy CLI equivalent",
    onClick: () => void showEquivalents(button, spec),
  });
  return button;
}

/** A section heading with its provenance badge beside it. */
export function sectionHead(level, label, word) {
  return el(level, { class: "it-section-head" }, [el("span", { text: label }), " ", badge(word)]);
}
