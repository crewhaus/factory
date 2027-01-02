/**
 * Knowledge › Wiki: the harness's articles, live and archived, and one article with everything
 * a person can change about it.
 *
 * - Where the harness keeps its wiki in Thredz, the page says so first, and the copies in this
 *   folder stand apart as what they are: kept here, and not read by the harness.
 * - An article's text, title and version come from one read. What can be done with it is what
 *   Home offers on it. A reader Home gives no item to still gets the article, without actions.
 */

import { api } from "../api.js";
import { el, mdBlocks, statusBadge } from "../dom.js";
import { hrefHarness } from "../router.js";
import { emptyFor } from "../ui/empty.js";
import { call } from "../v1.js";
import { archivedLine, offersNode, pageHost } from "./knowledge-dialogs.js";
import {
  errorOf,
  knowledgePage,
  moreButton,
  notesList,
  pageHash,
  part,
  readAs,
} from "./knowledge-items.js";
import {
  PAGE_ROWS,
  articleId,
  emptyOf,
  itemHref,
  noTextWords,
  rowModel,
  specNameOf,
} from "./knowledge-models.js";
import { timeNode } from "./project-live.js";

const WRITE_ONE = "crewhaus wiki write <slug> --body-file <file> --expect 0";

/** One article as a line of the list. */
function articleRow(item, at) {
  const row = rowModel(item, at);
  return el("li", { class: "project-row know-row" }, [
    el("a", { href: row.article ?? row.href, text: row.title }),
    " ",
    statusBadge(row.state.tone, row.state.word),
    row.checked ? [" ", el("span", { class: "chip", text: "Checked" })] : null,
    row.personal ? [" ", el("span", { class: "chip", text: "Personal data" })] : null,
    el("div", { class: "muted" }, [
      [row.version, row.author, row.confidence].filter((words) => words !== null).join(" · "),
      row.updated === null ? null : [" · ", timeNode(row.dated, row.updated, "")],
    ]),
  ]);
}

/**
 * A list with no article in it. Of a wiki in Thredz Home holds only names it has seen there, so
 * it never says that there are none.
 */
function noArticles(hosted) {
  if (hosted === true) {
    return {
      cause: "no-data",
      message: "Home has no article names from Thredz.",
      detail:
        "Open its Thredz workspace to see them. Home may not have looked yet, or looking is turned off in Connections, Thredz.",
    };
  }
  if (hosted === null) {
    return { cause: "no-data", message: "Home has no article names of this harness." };
  }
  return {
    cause: "no-data",
    message: "No articles yet.",
    detail: "The harness writes them as it works, or you can add one.",
    verb: WRITE_ONE,
  };
}

export async function renderKnowledgeWiki(root, ctx) {
  const slug = ctx?.route?.wikiSlug;
  if (typeof slug === "string") return renderArticle(root, ctx, slug);
  let shown = PAGE_ROWS;
  const ask = (query) =>
    call("knowledge.items.list", { params: { h: ctx.id }, query: { type: "wiki", ...query } });
  const draw = (host, { list, hosted }, live) => {
    const at = { now: Date.now(), harness: ctx.id, page: pageHash() };
    const items = Array.isArray(list.items) ? list.items : [];
    const isThere = (item) => item?.ref?.backend === "thredz";
    const listOf = (rows) =>
      el(
        "ul",
        { class: "project-rows" },
        rows.map((item) => articleRow(item, at)),
      );
    const lists = {
      there: listOf(items.filter(isThere)),
      here: listOf(items.filter((item) => !isThere(item))),
    };
    const [there, here] = [
      part("In Thredz", [lists.there]),
      part("Kept here, not read by this harness", [lists.here]),
    ];
    if (hosted) {
      host.appendChild(
        el("p", {}, [
          "This harness keeps its wiki in Thredz. ",
          el("a", {
            href: hrefHarness(ctx.id, "knowledge", "thredz"),
            text: "Open its Thredz workspace",
          }),
        ]),
      );
    }
    if (hosted === null) {
      host.appendChild(el("p", { text: "Home could not tell where this harness keeps its wiki." }));
    }
    if (items.length === 0) {
      const isBare =
        list.empty?.reason === undefined || ["filtered", "no-data"].includes(list.empty.reason);
      host.appendChild(emptyFor(isBare ? noArticles(hosted) : emptyOf(list.empty)));
    } else if (hosted === true) {
      const sync = () => {
        there.hidden = lists.there.children.length === 0;
        here.hidden = lists.here.children.length === 0;
      };
      sync();
      host.append(there, here);
    } else {
      host.append(
        el("p", { text: `${list.total} ${list.total === 1 ? "article" : "articles"}.` }),
        lists.there,
        lists.here,
      );
    }
    if (typeof list.next === "string") {
      host.appendChild(
        moreButton({
          next: list.next,
          read: (cursor) => ask({ limit: String(PAGE_ROWS), cursor }),
          live,
          isOther: (more) => more.snapshotAt !== list.snapshotAt,
          add: (more) => {
            const added = more.items.map((item) => {
              const row = articleRow(item, at);
              (isThere(item) ? lists.there : lists.here).appendChild(row);
              return row;
            });
            there.hidden = lists.there.children.length === 0;
            here.hidden = lists.here.children.length === 0;
            shown += added.length;
            return added[0]?.querySelector("a") ?? null;
          },
          said: () =>
            `${lists.there.children.length + lists.here.children.length} of ${list.total} shown.`,
        }),
      );
    }
    for (const node of [
      notesList(list.notes),
      // Offered only where it is known that the harness reads what is written here.
      hosted !== false
        ? null
        : el("p", {}, [
            el("a", {
              href: hrefHarness(ctx.id, "knowledge", "memory", "wiki"),
              text: "Write an article",
            }),
          ]),
      readAs("knowledge.items.list", ctx.id, { query: { type: "wiki" } }),
    ])
      if (node !== null) host.appendChild(node);
  };
  const { page } = knowledgePage(root, ctx, {
    title: "Wiki",
    lead: "The articles this harness keeps, and who wrote each version.",
    read: async () => {
      const [list, summary] = await Promise.all([
        ask({ limit: String(Math.min(shown, 500)) }),
        call("knowledge.summary", { params: { h: ctx.id } }),
      ]);
      if (!list.ok) return errorOf(list);
      // Null when Home could not say: that is neither here nor in Thredz.
      const hosted = summary.ok
        ? (summary.body?.backends ?? []).some((b) => b?.tier === "wiki" && b.backend === "thredz")
        : null;
      return { list: list.body, hosted };
    },
    draw,
  });
  await page.show();
  return undefined;
}

// ---------------------------------------------------------------------------
// One article
// ---------------------------------------------------------------------------

function drawArticle(host, answer, ctx, page) {
  const { item, body, plain } = answer;
  if (plain !== undefined) {
    // Home has no item to give: the article itself, and nothing that changes it.
    host.append(
      ...(plain.truncated === true
        ? [
            el("p", {
              class: "muted",
              text: "This is a long article. Only its first part is here.",
            }),
          ]
        : []),
      el("article", { class: "know-article" }, [mdBlocks(String(plain.body ?? ""))]),
    );
    return;
  }
  const now = Date.now();
  const row = rowModel(item, { now, harness: ctx.id, page: pageHash() });
  const archived = archivedLine(item);
  if (archived !== null) host.appendChild(el("p", {}, [statusBadge("off", archived)]));
  host.append(
    el("p", { class: "muted" }, [
      statusBadge(row.state.tone, row.state.word),
      ` ${[row.version, row.author, row.confidence].filter((w) => w !== null).join(" · ")}`,
      row.checked ? " · Checked" : null,
      row.updated === null ? null : [" · ", timeNode(row.dated, row.updated, "")],
    ]),
    typeof body === "string" && body !== ""
      ? el("article", { class: "know-article" }, [mdBlocks(body)])
      : el("p", { text: noTextWords(item) }),
  );
  const offers = offersNode(item, {
    harness: ctx.id,
    registryName: ctx.detail?.entry?.specName,
    hostOf: (opener, focus) => pageHost(page, opener, focus),
  });
  if (offers !== null) host.appendChild(part("What you can do", [offers]));
  host.append(
    el("ul", { class: "know-links" }, [
      el("li", {}, [
        el("a", {
          href: itemHref(pageHash(), ctx.id, item.id, "used"),
          text: "Where it was used",
        }),
      ]),
      el("li", {}, [
        el("a", { href: itemHref(pageHash(), ctx.id, item.id, "history"), text: "Its history" }),
      ]),
    ]),
    readAs("knowledge.items.get", ctx.id, { params: { item: item.id } }),
  );
}

async function renderArticle(root, ctx, slug) {
  const params = { h: ctx.id, item: articleId(specNameOf(ctx.detail), slug) };
  const { page, heading } = knowledgePage(root, ctx, {
    title: slug,
    label: "This article",
    read: async () => {
      const answer = await call("knowledge.items.get", { params });
      if (answer.ok) return answer.body;
      if (answer.status !== 404) return errorOf(answer);
      let plain = null;
      try {
        plain = await api.wikiArticle(ctx.id, slug);
      } catch (err) {
        // Only "not there" says that there is none.
        if (err?.status !== 404) return { error: { status: err?.status ?? 0 } };
      }
      return plain === null
        ? { error: { status: 404, message: "Nothing here yet: there is no article by that name." } }
        : { plain };
    },
    draw: (host, answer, live) => {
      const title = answer.plain === undefined ? answer.item?.title : answer.plain.title;
      if (typeof title === "string" && title !== "") heading.textContent = title;
      drawArticle(host, answer, ctx, live);
    },
  });
  const crumbs = el("div", { class: "crumb-line" }, [
    el("a", { href: hrefHarness(ctx.id, "knowledge", "wiki"), text: "Back to the wiki" }),
    el("span", { class: "mono muted", text: slug }),
  ]);
  heading.before(crumbs);
  await page.show();
}
