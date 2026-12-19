/**
 * Two people and one new harness: someone who does not own Home sets it up, and gets it with
 * the safer settings. The owner opens the request from its link, reads each setting as it
 * would be and as it is now, and grants it there.
 */
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { refreshApproverProjections } from "@crewhaus/access-control";
import { openHangarRegistry } from "@crewhaus/harness-registry";
import { inviteLink } from "./access-invite";
import {
  NEW_HARNESS,
  PROJECT,
  WAIT,
  answerQuestions,
  atPage,
  creationHome,
  pageIsClean,
} from "./creation-shared";
import type { Journey } from "./journey";

const NAME = "shared-steward";
/** The request, where its own link opens it. */
const CARD = ".inspector-decision .decision-card";

export const creationApproval: Journey = {
  id: "creation-approval",
  shard: "system",
  proves:
    "Someone who does not own Home makes a harness and gets the safer settings. The owner follows the request's link, reads each setting beside what it is now, grants it, and the spec holds exactly those settings.",
  run: async (scope) => {
    const fleet = await scope.fleet({ seed: "creation-approval", shapes: ["cli"] });
    const home = creationHome(scope, fleet, async () => ({
      exitCode: 1,
      error: "nothing to read",
    }));
    const owner = await scope.session(home);
    const invite = { link: await inviteLink(owner, "maintainer", "home"), name: "Mae" };
    const member = await scope.session(home, { invite });

    const theirs = member.page;
    await member.visit(NEW_HARNESS);
    await atPage(theirs, "What would you like help with?", false);
    await theirs.getByRole("button", { name: "Start: Maintain a project", exact: true }).click();
    await atPage(theirs, "What it works from");
    await theirs.getByRole("button", { name: "Go on", exact: true }).click();
    await atPage(theirs, "A few questions");
    await answerQuestions(theirs, {
      "What should this harness be called?": NAME,
      "In one sentence, what should it do for this project?": "Keep the rounding right.",
      "Which repository should it work on? (owner/name)": PROJECT,
      "Which command runs the project's tests? Leave it empty if there is none.": "npm test",
    });
    await atPage(theirs, "What it may do");
    await theirs.getByRole("button", { name: "Save and go on", exact: true }).click();
    await atPage(theirs, "Check and create");
    await theirs.getByRole("button", { name: "Create it", exact: true }).click();
    await atPage(theirs, "Your harness is made");
    const request = theirs.getByRole("link", { name: "See the request", exact: true });
    const card = (await request.getAttribute("href")) ?? "";
    if (!/^#\/i\/hrn_[0-9a-f]+\/decision\/dec_[0-9a-z]+$/.test(card)) {
      throw new Error(`the request's link is "${card}"`);
    }
    const [folder] = readdirSync(home.harnessParent);
    const file = join(home.harnessParent, String(folder), "crewhaus.yaml");
    if (readFileSync(file, "utf8").includes("npm")) {
      throw new Error("the settings were written before the owner approved them");
    }

    // Home's own sweep does this: the new harness gets its list of who may decide.
    const harnesses = openHangarRegistry({ root: fleet.registryRoot, env: fleet.env })
      .list()
      .map(({ id, dir, groups }) => ({ id, dir, groups: [...groups] }));
    await refreshApproverProjections(home.hangarRoot, { harnesses, now: Date.now() });

    // Whoever may not decide it reads which settings, and has nothing to press.
    await request.click();
    const asksThem = theirs.locator(CARD);
    await asksThem.getByText("The owner sees each value.", { exact: true }).waitFor(WAIT);
    if ((await asksThem.getByRole("button").count()) !== 0) {
      throw new Error("a member may answer their own request");
    }

    // The link leads on to the harness's own page, with the request open over it.
    await owner.page.evaluate((hash) => {
      window.location.hash = hash;
    }, card);
    const asks = owner.page.locator(CARD);
    const settings = asks.getByRole("list", { name: "What it asks for", exact: true });
    await settings.waitFor(WAIT);
    const said = (await settings.locator(":scope > li").allTextContents()).join("\n");
    for (const held of [
      `Publishes on its own only to ${PROJECT}`,
      `Opens a pull request on ${PROJECT} only after npm test and the acceptance check pass`,
      "Now: Asks before it publishes anything",
      "Now: Checks are not required",
    ]) {
      if (!said.includes(held)) throw new Error(`the request does not say "${held}":\n${said}`);
    }
    await pageIsClean(owner.page, "The request for a new harness's settings");
    await asks.getByRole("button", { name: "Grant", exact: true }).click();
    // The card is drawn again as it is now, with nothing left to press and focus on what came of it.
    const came = asks.getByText("Granted. The settings are saved.", { exact: true });
    await came.waitFor(WAIT);
    if (!(await came.evaluate((node) => node === document.activeElement))) {
      throw new Error("focus is not on the line that says what came of the grant");
    }
    if ((await asks.getByRole("button").count()) !== 0) {
      throw new Error("a granted request still has buttons");
    }
    await asks.getByText("Used", { exact: true }).waitFor(WAIT);
    const spec = readFileSync(file, "utf8");
    for (const held of [`github:${PROJECT}`, "npm", "acceptance"]) {
      if (!spec.includes(held)) throw new Error(`the spec does not hold "${held}":\n${spec}`);
    }

    // The setup says nothing waits any more, and the card opens it.
    await asks.getByRole("link", { name: "Open the setup", exact: true }).click();
    await atPage(owner.page, "Your harness is made", false);
    if ((await owner.page.getByRole("link", { name: "See the request" }).count()) !== 0) {
      throw new Error("a settled request is still waited for");
    }
  },
};
