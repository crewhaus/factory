/**
 * An article's whole life on a harness that keeps its own wiki: an edit against a version that
 * moved writes nothing and loses nothing, saving it in front of the newer text makes the next
 * version, and rolling back and archiving keep every version there was.
 */
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { createWikiStore } from "@crewhaus/wiki-store";
import { routeFor } from "../console-routes";
import { ARTICLE_TEXTS } from "../seed/knowledge";
import { settle } from "../settle";
import { accessible, waitFor } from "./a11y-states";
import type { Journey } from "./journey";
import { inDialog } from "./knowledge-states";

const MINE = "Refunds are answered the same day.";
const THEIRS = "Refunds are answered within two days.\n";

export const knowledgeWiki: Journey = {
  id: "knowledge-wiki",
  shard: "smoke",
  proves:
    "An edit of an article that moved meanwhile writes nothing, keeps what was typed and shows both texts; saving it from there makes the next version; rolling back makes another with the earlier text, and archiving and restoring change no version; every version that ever was is still in the store; no page has an axe violation or scrolls sideways at 320 px.",
  run: async (scope) => {
    const fleet = await scope.fleet({ seed: "knowledge-wiki", shapes: ["cli"], knowledge: true });
    const [harness] = fleet.harnesses;
    const seed = harness?.knowledge;
    if (harness === undefined || seed === undefined) throw new Error("the fleet has no knowledge");
    const root = join(harness.dir, ".crewhaus", "wiki");
    const wiki = createWikiStore({ specName: harness.specName, rootDir: root });
    const now = async () => {
      const article = await wiki.get(seed.articleSlug);
      if (article === null) throw new Error("the article is gone");
      return article;
    };
    const path = `/api/v1/harnesses/${harness.id}/knowledge/items/${seed.article}/revise`;
    const session = await scope.session(scope.home(fleet), {
      expectedStatuses: [{ pathname: path, status: 412 }],
    });
    const { page } = session;
    const out: string[] = [];
    await session.visit(routeFor("#/h/:id/knowledge/wiki", harness));
    await accessible(page, "the wiki's list", out);
    await page.getByRole("link", { name: "Billing questions" }).click();
    await waitFor(page, ".know-article", "the article");
    await settle(page, "the article");
    await accessible(page, "the article", out);

    // Somebody else saves while this is typed.
    const offer = (kind: string) => page.locator(`.know-offers button[data-focus^="${kind}-"]`);
    await offer("revise").click();
    const text = page.locator("dialog.know-dialog textarea");
    await text.fill(MINE);
    await wiki.write({
      slug: seed.articleSlug,
      title: "Billing questions",
      body: THEIRS,
      tags: ["billing"],
      expectedVersion: 3,
    });
    await inDialog(page, "Save").click();
    const mine = inDialog(page, "Save mine as the next version");
    await mine.waitFor();
    await accessible(page, "the two texts", out);
    const shown = await page.locator("dialog.know-dialog").innerText();
    if (!shown.includes(THEIRS.trim())) out.push("the newer text is not shown");
    if ((await text.inputValue()) !== MINE) out.push("what was typed was lost");
    if ((await now()).body.trim() !== THEIRS.trim()) out.push("the refused edit was written");
    await mine.click();
    await page.locator(".know-article", { hasText: MINE }).waitFor();
    const saved = await now();
    if (saved.version !== 5 || saved.body.trim() !== MINE) {
      out.push(`saving mine left version ${saved.version}: ${saved.body}`);
    }

    // Back to the first text, as a version of its own.
    await offer("rollback").click();
    await page.locator("dialog.know-dialog select").selectOption("1");
    await accessible(page, "the choice of a version", out);
    await inDialog(page, "Roll back").click();
    await page.locator(".know-article", { hasText: ARTICLE_TEXTS[0] }).waitFor();
    const back = await now();
    if (back.version !== 6 || back.body.trim() !== ARTICLE_TEXTS[0]) {
      out.push(`rolling back left version ${back.version}: ${back.body}`);
    }

    await offer("archive").click();
    await inDialog(page, "Archive it").click();
    await page.getByText("This article is archived.").waitFor();
    if ((await now()).status !== "archived") out.push("the article is not archived");
    await offer("unarchive").click();
    await inDialog(page, "Restore it").click();
    await offer("archive").waitFor();
    const last = await now();
    if (last.status === "archived" || last.version !== 6) {
      out.push(`after restoring, it is ${last.status} at version ${last.version}`);
    }
    const older = readdirSync(join(root, harness.specName, "versions", seed.articleSlug)).sort();
    if (older.join(" ") !== "1.md 2.md 3.md 4.md 5.md") {
      out.push(`the store keeps ${older.join(" ")}`);
    }
    session.assertClean();
    if (out.length > 0) throw new Error(`an article:\n  ${out.join("\n  ")}`);
  },
};
