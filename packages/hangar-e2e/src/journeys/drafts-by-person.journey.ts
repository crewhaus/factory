/**
 * What somebody typed and did not send is theirs: it is there when the same person's session
 * ran out and the browser signed them in again, and after a reload; and when somebody else signs
 * in to the same tab it is neither on a page nor in the tab.
 */
import { routeFor } from "../console-routes";
import { type Session, joinFromInvite } from "../session";
import { settle } from "../settle";
import { waitFor } from "./a11y-states";
import { inviteLink } from "./access-invite";
import type { Journey } from "./journey";

const HALF = "Half an article, not sent.";

/** Every draft this tab keeps. */
const draftsIn = (session: Session): Promise<string[]> =>
  session.page.evaluate(() =>
    Object.entries({ ...sessionStorage })
      .filter(([name]) => name.startsWith("hangar.draft."))
      .map(([, text]) => String(text)),
  );

export const draftsByPerson: Journey = {
  id: "drafts-by-person",
  shard: "smoke",
  proves:
    "An article half edited is still there after the tab's session ran out and the browser signed the same person in again, and after a reload; once somebody else has signed in to that tab, it is on no page and in no storage of the tab.",
  run: async (scope) => {
    const fleet = await scope.fleet({ seed: "drafts", shapes: ["cli"], knowledge: true });
    const [harness] = fleet.harnesses;
    const seed = harness?.knowledge;
    if (harness === undefined || seed === undefined) throw new Error("the fleet has no knowledge");
    const home = scope.home(fleet);
    const item = `/api/v1/harnesses/${harness.id}/knowledge/items/${seed.article}`;
    const owner = await scope.session(home, {
      // The session is taken away below: what the page asks next is answered 401, once each.
      expectedStatuses: [
        { pathname: item, status: 401 },
        { pathname: "/api/v1/me", status: 401 },
        { pathname: "/api/v1", status: 401 },
      ],
    });
    const { page } = owner;
    const link = await inviteLink(owner, "maintainer", "home");
    const article = `${routeFor("#/h/:id/knowledge/wiki", harness)}/${seed.articleSlug}`;
    const text = page.locator("dialog.know-dialog textarea");
    const edit = async (): Promise<string> => {
      await page.locator('.know-offers button[data-focus^="revise-"]').click();
      await text.waitFor();
      return await text.inputValue();
    };
    const leave = () => page.locator("dialog.know-dialog").getByText("Cancel").click();

    await owner.visit(article);
    await waitFor(page, ".know-offers", "the article");
    await edit();
    await text.fill(HALF);
    await leave();

    // The session ran out: the next thing asked signs the same person in again.
    await page.evaluate(
      (ended) => sessionStorage.setItem("hangar.session", ended),
      `cha_${"A".repeat(43)}`,
    );
    await edit();
    await page.waitForFunction(
      (half) =>
        document.querySelector("dialog.know-dialog textarea")?.matches("textarea") === true &&
        (document.querySelector("dialog.know-dialog textarea") as HTMLTextAreaElement).value ===
          half,
      HALF,
    );
    await leave();
    await page.reload();
    await settle(page, article);
    if ((await edit()) !== HALF) throw new Error("after a reload the draft is not there");
    await leave();

    // Somebody else signs in to this same tab.
    await joinFromInvite(page, owner.context, { link, name: "Vee" }, "drafts-by-person");
    await waitFor(page, "#view h1", "Home, as somebody else");
    await settle(page, "Home, as somebody else");
    const left = await draftsIn(owner);
    if (left.length > 0) throw new Error(`the tab still keeps ${left.join(", ")}`);
    await owner.visit(article);
    await waitFor(page, ".know-offers", "the article, for somebody else");
    const shown = await edit();
    if (shown.includes(HALF)) throw new Error("somebody else was shown the draft");
    await leave();
    owner.assertClean();
  },
};
