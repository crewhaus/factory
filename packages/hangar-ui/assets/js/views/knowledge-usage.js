/**
 * Knowledge › Usage: what this harness's runs used most, what none used lately, and what one
 * used at an earlier version than today's.
 *
 * It says what it covers above every list. A harness that records no use says "Not recorded"
 * and draws no list at all: an empty one would read as a use of nothing.
 */

import { el, scrollRegion } from "../dom.js";
import { emptyFor } from "../ui/empty.js";
import { announce } from "../ui/live.js";
import { call } from "../v1.js";
import { cliTwin } from "./control.js";
import { errorOf, knowledgePage, moreButton, pageHash, part, readAs } from "./knowledge-items.js";
import {
  NOT_RECORDED_YET,
  USAGE_COVERS,
  USED_LISTS,
  USED_ROWS,
  usedRow,
} from "./knowledge-models.js";
import { timeNode } from "./project-live.js";

function usedLine(item, at) {
  const row = usedRow(item, at);
  return el("tr", { dataset: { item: row.id } }, [
    el("td", {}, [el("a", { href: row.href, text: row.title })]),
    el("td", { text: row.kind }),
    el("td", {}, [
      row.use,
      row.older === null ? null : el("div", { class: "muted", text: row.older }),
    ]),
    el("td", {}, [row.last === null ? "—" : timeNode("", row.last, "")]),
  ]);
}

/** One of the three questions, as a table with its own Show more. */
function usedPart({ used, title, empty }, list, { ask, shown, live }) {
  const at = { now: Date.now(), harness: live.harness, page: pageHash() };
  const items = Array.isArray(list.items) ? list.items : [];
  if (items.length === 0) return part(title, [emptyFor({ cause: "no-data", message: empty })]);
  const body = el(
    "tbody",
    {},
    items.map((item) => usedLine(item, at)),
  );
  return part(title, [
    scrollRegion(
      title,
      el("table", { class: "table know-used" }, [
        el("thead", {}, [
          el(
            "tr",
            {},
            ["Name", "Kind", "Use", "Last used"].map((text) => el("th", { scope: "col", text })),
          ),
        ]),
        body,
      ]),
    ),
    typeof list.next !== "string"
      ? null
      : moreButton({
          next: list.next,
          label: `Show more: ${title.toLowerCase()}`,
          read: (cursor) => ask(used, { cursor, limit: String(USED_ROWS) }),
          again: (more) => {
            if (more.snapshotAt === list.snapshotAt) return false;
            void live.page.refresh().then(() => announce("The list changed, so it starts again."));
            return true;
          },
          add: (more) => {
            const added = more.items.map((item) => usedLine(item, at));
            body.append(...added);
            shown.set(used, shown.get(used) + added.length);
            return added[0]?.querySelector("a") ?? null;
          },
          said: () => `${body.children.length} of ${list.total} shown.`,
        }),
  ]);
}

export async function renderKnowledgeUsage(root, ctx) {
  const shown = new Map(USED_LISTS.map(({ used }) => [used, USED_ROWS]));
  const ask = (used, more) =>
    call("knowledge.items.list", { params: { h: ctx.id }, query: { used, ...more } });
  const { page } = knowledgePage(root, ctx, {
    title: "Usage",
    lead: USAGE_COVERS,
    read: async () => {
      const summary = await call("knowledge.summary", { params: { h: ctx.id } });
      if (!summary.ok) return errorOf(summary);
      if (summary.body?.usageRecorded !== true) return { lists: null };
      const lists = await Promise.all(
        USED_LISTS.map(({ used }) => ask(used, { limit: String(Math.min(shown.get(used), 500)) })),
      );
      const failed = lists.find((answer) => !answer.ok);
      return failed === undefined ? { lists: lists.map((answer) => answer.body) } : errorOf(failed);
    },
    draw: (host, { lists }, live) => {
      if (lists === null) {
        host.append(
          emptyFor({ cause: "unsupported", message: "Not recorded.", detail: NOT_RECORDED_YET }),
          cliTwin("crewhaus compile"),
        );
        return;
      }
      for (const [i, row] of USED_LISTS.entries()) {
        host.appendChild(
          usedPart(row, lists[i], { ask, shown, live: { page: live, harness: ctx.id } }),
        );
      }
      host.appendChild(readAs("knowledge.items.list", ctx.id, { query: { used: "most" } }));
    },
  });
  await page.show();
}
