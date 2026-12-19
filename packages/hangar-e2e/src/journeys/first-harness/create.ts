/**
 * The first leg: from what a person wants help with to a harness on this computer, through
 * the New harness screen. The repository is a fake GitHub's, and is only read.
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { openHangarRegistry } from "@crewhaus/harness-registry";
import {
  NEW_HARNESS,
  PROJECT,
  WAIT,
  answerQuestions,
  atPage,
  creationHome,
  fakeHost,
  pageIsClean,
  projectHost,
  runHere,
  startFromRepository,
} from "../creation-shared";
import type { JourneyScope } from "../journey";

const NAME = "budget-steward";
/** What the project says of itself, written as a page would be: shown as words, never as a page. */
const SAID = `Budget app keeps a <img src="x" onerror="document.title='run'"> household's spending.`;
const NEXT = "Build and rehearse arrive with the next update. Finish now with the CLI:" as const;

export async function bootstrapLeg(scope: JourneyScope): Promise<void> {
  const fake = projectHost({
    "README.md": `# Budget app\n\n${SAID}\n`,
    "package.json": `${JSON.stringify({ name: "budget-app", scripts: { test: "node --test" } })}\n`,
  });
  scope.defer(() => fake.stop());
  const fleet = await scope.fleet({ seed: "first-harness", shapes: ["cli"] });
  const home = creationHome(scope, fleet, (root, job) => runHere(root, job, fakeHost(fake.url)));
  const session = await scope.session(home, { viewport: { width: 1280, height: 900 } });
  const { page } = session;

  await session.visit(NEW_HARNESS);
  await atPage(page, "What would you like help with?", false);
  await pageIsClean(page, "New harness, the start");
  await startFromRepository(page);

  await atPage(page, "A few questions");
  // What was read is on the page, in the project's own words, and so is where each came from.
  const understood = page.getByRole("region", { name: "What I understand", exact: true });
  await understood.getByText("The project says", { exact: true }).first().waitFor(WAIT);
  await understood.getByText(SAID).first().waitFor(WAIT);
  if ((await page.locator("#view img").count()) !== 0 || (await page.title()) === "run") {
    throw new Error("the page took what the project says for markup");
  }
  const asked = await answerQuestions(
    page,
    {
      "What should this harness be called?": NAME,
      "In one sentence, what should it do for this project?": "Keep the currency rounding right.",
    },
    async (n) => {
      if (n === 1) await pageIsClean(page, "New harness, a question");
    },
  );
  if (asked < 4) throw new Error(`only ${asked} questions were asked`);

  await atPage(page, "What it may do");
  await pageIsClean(page, "New harness, the agreement");
  await page.getByRole("button", { name: "Save and go on", exact: true }).click();

  await atPage(page, "Check and create");
  await pageIsClean(page, "New harness, the summary");
  const address = new URL(page.url()).hash;
  await page.getByRole("button", { name: "Create it", exact: true }).click();
  await atPage(page, "Your harness is made");
  await page.getByText(NEXT, { exact: true }).waitFor(WAIT);
  await page.getByText("crewhaus compile crewhaus.yaml -o dist", { exact: true }).waitFor(WAIT);
  await pageIsClean(page, "New harness, made");

  // One harness, in a folder of its own, registered once, working on the project it was given.
  const made = readdirSync(home.harnessParent);
  if (made.length !== 1) throw new Error(`the harness is in ${made.length} folders`);
  const dir = join(home.harnessParent, made[0] as string);
  const spec = readFileSync(join(dir, "crewhaus.yaml"), "utf8");
  for (const held of [`name: ${NAME}`, PROJECT]) {
    if (!spec.includes(held)) throw new Error(`the spec does not say "${held}":\n${spec}`);
  }
  if (!existsSync(join(dir, "eval"))) throw new Error("the harness has no checks of its own");
  const entries = openHangarRegistry({ root: fleet.registryRoot, env: fleet.env })
    .list()
    .filter((entry) => entry.specName === NAME);
  if (entries.length !== 1) throw new Error(`it is registered ${entries.length} times`);
  if (fake.writes().length !== 0) {
    throw new Error(`the repository was written to: ${JSON.stringify(fake.writes())}`);
  }

  // The same address shows the same answer later, and the harness opens from it.
  if (new URL(page.url()).hash !== address) throw new Error("the address lost its setup");
  await page.reload();
  await atPage(page, "Your harness is made", false);
  await page.getByRole("link", { name: "Open the harness", exact: true }).click();
  await page.getByRole("heading", { level: 1, name: NAME }).first().waitFor(WAIT);
}
