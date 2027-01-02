/**
 * The states of the Knowledge pages and of the inspector's views of one item, for the sweep:
 * each view, a change whose dialog says what is missing, a list of what a clear would move, a
 * dry run of a deletion, a list its filters empty, a search with results and with none, and the
 * table of what each Thredz key reaches. Nothing here changes what the fleet holds.
 */
import type { Page } from "playwright";
import { type RouteHarness, routeFor } from "../console-routes";
import type { KnowledgeSeed } from "../seed/knowledge";
import { settle } from "../settle";
import { type ScreenState, waitFor } from "./a11y-states";

const MEMORY = "#/h/:id/knowledge/memory";
const SEARCH = "#/h/:id/knowledge/search";
const PANEL = '[role="tabpanel"]';

/** Open a row of the Memory list in the inspector, by words of its line. */
export async function openRow(page: Page, words: string): Promise<void> {
  const row = page.locator(".know-row", { hasText: words }).first();
  await row.locator("a").first().click();
  await waitFor(page, `${PANEL} .kv`, `the inspector for "${words}"`);
  await settle(page, words);
}

/** Press a button of the open dialog, by its words. */
export const inDialog = (page: Page, name: string) =>
  page.locator("dialog.know-dialog[open]").getByRole("button", { name, exact: true });

/** Search for `words` on the Search page, and wait for its answer. */
export async function searchFor(page: Page, words: string): Promise<void> {
  await page.locator("#know-search").fill(words);
  await page.locator("#know-search").press("Enter");
  await waitFor(page, ".know-page > p", `the answer about "${words}"`);
  await settle(page, "the search");
}

export function knowledgeStates(
  harness: RouteHarness & { readonly knowledge?: KnowledgeSeed },
): readonly ScreenState[] {
  const seed = harness.knowledge;
  // A harness with none of it has no row to open. The sweep's own fleet has it, and says so.
  if (seed === undefined) return [];
  const memory = routeFor(MEMORY, harness);
  const inspect = (id: string, tab: string): string =>
    `${memory}?inspect=${encodeURIComponent(`${harness.id}/knowledge/${id}`)}&inspect-tab=${tab}`;
  const view = (state: string, route: string, ready: string): ScreenState => ({
    template: MEMORY,
    state,
    route,
    open: (page) => waitFor(page, `${PANEL} ${ready}`, state),
  });
  const dialog = async (page: Page, words: string, open: string): Promise<void> => {
    await openRow(page, words);
    await page.locator(PANEL).getByRole("button", { name: open }).first().click();
    await waitFor(page, "dialog.know-dialog[open]", open);
  };
  return [
    view("what an item says", inspect(seed.fact, "summary"), ".know-offers"),
    view("why it believes it", inspect(seed.fact, "why"), ".know-says"),
    view("where it was used", inspect(seed.article, "used"), ".project-row"),
    view("an article's history", inspect(seed.article, "history"), ".know-history"),
    view("technical", inspect(seed.fact, "technical"), ".kv"),
    {
      template: MEMORY,
      state: "a correction with its reason missing",
      route: memory,
      open: async (page) => {
        await dialog(page, seed.factText, "Correct…");
        await inDialog(page, "Save the correction").click();
        await waitFor(page, "dialog.know-dialog[open] .know-status", "what is missing");
      },
    },
    {
      template: MEMORY,
      state: "what a clear would move",
      route: memory,
      open: async (page) => {
        await page.getByRole("button", { name: "Clear working memory…" }).click();
        await inDialog(page, "See what would move").click();
        await waitFor(page, "dialog.know-dialog[open] .know-files li", "the files");
      },
    },
    {
      template: MEMORY,
      state: "a dry run of a deletion",
      route: memory,
      open: async (page) => {
        await dialog(page, "Personal data", "Delete personal data…");
        await inDialog(page, "See what it would delete").click();
        await waitFor(page, 'dialog.know-dialog[open] h3:text-is("Will delete")', "the dry run");
      },
    },
    {
      template: MEMORY,
      state: "filtered to nothing",
      route: `${memory}?tag=nothing-has-this-tag`,
      open: (page) => waitFor(page, '[data-cause="filtered"] button', "the way out of a filter"),
    },
    {
      template: SEARCH,
      state: "results",
      route: routeFor(SEARCH, harness),
      open: async (page) => {
        await searchFor(page, "approval");
        await waitFor(page, ".know-row mark", "a result with its words marked");
      },
    },
    {
      template: SEARCH,
      state: "no result",
      route: routeFor(SEARCH, harness),
      open: async (page) => {
        await searchFor(page, "zeppelin");
        await waitFor(page, '.know-page [data-cause="no-data"]', "the empty answer");
      },
    },
    {
      template: "#/h/:id/knowledge/thredz",
      state: "what each key reaches",
      route: routeFor("#/h/:id/knowledge/thredz", harness),
      open: (page) => waitFor(page, ".know-key table tbody tr", "the table of what a key reaches"),
    },
  ];
}
