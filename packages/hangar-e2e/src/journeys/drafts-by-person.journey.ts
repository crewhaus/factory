/**
 * What somebody typed and did not send is theirs: it is there when the same person's session
 * ran out and the browser signed them in again, and after a reload; and when somebody else signs
 * in to the same tab it is neither on a page nor in the tab. While Home doesn't say who is here,
 * it is asked again, what is typed is kept once it says, and a page that was somebody's is covered.
 */
import { routeFor } from "../console-routes";
import { type Session, joinFromInvite } from "../session";
import { settle } from "../settle";
import { accessible, waitFor } from "./a11y-states";
import { inviteLink } from "./access-invite";
import type { Journey } from "./journey";

const HALF = "Half an article, not sent.";
const MORE = "Half an article, and a word typed before Home said who is here.";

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
    "An article half edited is still there after the tab's session ran out and the browser signed the same person in again, and after a reload; while Home does not say who is signed in, what is typed is kept once it does, and after a sign-in the page is covered until then; once somebody else has signed in to that tab, it is on no page and in no storage of the tab.",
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
        // And for a while Home does not say who is signed in.
        { pathname: "/api/v1/me", status: 429 },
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

    const endSession = () =>
      page.evaluate(
        (ended) => sessionStorage.setItem("hangar.session", ended),
        `cha_${"A".repeat(43)}`,
      );
    const me = "**/api/v1/me";
    const silent = () =>
      page.route(me, (route) => route.fulfill({ status: 429, json: { error: { code: "busy" } } }));
    /** Home says who it is again, and the tab is told that it may. */
    const answers = async () => {
      await page.unroute(me);
      await page.evaluate(() => globalThis.dispatchEvent(new Event("online")));
    };

    // The session ran out: the next thing asked signs the same person in again.
    await endSession();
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

    // Home does not say who this is when the page is loaded: nothing is shown, and what is typed
    // is in the tab once it does, without a sign-in.
    await silent();
    await page.reload();
    await settle(page, article);
    if ((await edit()).includes(HALF)) throw new Error("a draft was shown to nobody knows who");
    await text.fill(MORE);
    await answers();
    await page.waitForFunction(
      (more) => Object.values({ ...sessionStorage }).some((kept) => String(kept).includes(more)),
      MORE,
    );
    await leave();

    // A sign-in after which Home does not say who came: the page is covered until it does.
    await silent();
    await endSession();
    await page.locator('.know-offers button[data-focus^="revise-"]').click();
    const cover = page.getByRole("dialog", { name: "Checking who is signed in" });
    await cover.waitFor();
    const out: string[] = [];
    await accessible(page, "the cover", out);
    if (out.length > 0) throw new Error(out.join("; "));
    await answers();
    await cover.waitFor({ state: "detached" });
    await text.waitFor();
    await page.waitForFunction(
      (more) =>
        (document.querySelector("dialog.know-dialog textarea") as HTMLTextAreaElement | null)
          ?.value === more,
      MORE,
    );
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
    if (shown.includes(HALF) || shown.includes(MORE))
      throw new Error("somebody else was shown the draft");
    await leave();
    owner.assertClean();
  },
};
