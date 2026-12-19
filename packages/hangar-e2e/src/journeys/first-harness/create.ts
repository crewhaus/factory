/**
 * The first leg: from what a person wants help with to a harness on this computer, through
 * the New harness screen. The repository is a fake GitHub's, and is only read.
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { openHangarRegistry } from "@crewhaus/harness-registry";
import type { Page } from "playwright";
import type { ExpectedStatus } from "../../session";
import {
  NEW_HARNESS,
  PROJECT,
  WAIT,
  answerQuestions,
  atPage,
  creationHome,
  fakeHost,
  isSaid,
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

/** Enter on a link that is none says why at the field, and the link typed stays until it goes. */
async function refusesALink(page: Page, expected: ExpectedStatus[]): Promise<void> {
  const crs = new URLSearchParams(new URL(page.url()).hash.split("?")[1]).get("session");
  expected.push({ pathname: `/api/v1/creation/${crs}/sources`, status: 400 });
  const link = page.getByLabel("A link", { exact: true });
  await link.fill("not a link");
  await link.press("Enter");
  await isSaid(page, "assertive", "That is not a link.");
  const told = await link.evaluate((node) => {
    const ids = (node.getAttribute("aria-describedby") ?? "").split(" ");
    const words = ids.map((id) => document.getElementById(id)?.textContent);
    return document.activeElement === node && words.includes("That is not a link.");
  });
  if (!told) throw new Error("the link's field does not say why it was refused");
  await page.getByRole("button", { name: "Go on", exact: true }).click();
  await isSaid(page, "assertive", "Add this link, or clear it, to go on.");
  if ((await link.inputValue()) !== "not a link") throw new Error("the typed link is gone");
  await link.fill("");
}

/** How many commands that make a harness Home wrote a receipt for. */
function receiptsOfGenerate(hangarRoot: string): number {
  const dir = join(hangarRoot, "control", "commands");
  const rows = readdirSync(dir)
    .filter((name) => name.endsWith(".jsonl"))
    .flatMap((name) => readFileSync(join(dir, name), "utf8").split("\n"))
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as { id?: string; kind?: string });
  return new Set(rows.filter((r) => r.kind === "creation.generate").map((r) => r.id)).size;
}

export async function bootstrapLeg(scope: JourneyScope): Promise<void> {
  const fake = projectHost({
    "README.md": `# Budget app\n\n${SAID}\n`,
    "package.json": `${JSON.stringify({ name: "budget-app", scripts: { test: "node --test" } })}\n`,
  });
  scope.defer(() => fake.stop());
  const fleet = await scope.fleet({ seed: "first-harness", shapes: ["cli"] });
  // The reading job waits until it is let go, so the page is seen while it works.
  const reading = Promise.withResolvers<void>();
  scope.defer(() => reading.resolve());
  const home = creationHome(scope, fleet, async (root, job) => {
    await reading.promise;
    return runHere(root, job, fakeHost(fake.url));
  });
  // The refusal of the link below, once its setup has an id.
  const expectedStatuses: ExpectedStatus[] = [];
  const viewport = { width: 1280, height: 900 };
  const session = await scope.session(home, { viewport, expectedStatuses });
  const { page } = session;

  await session.visit(NEW_HARNESS);
  await atPage(page, "What would you like help with?", false);
  await pageIsClean(page, "New harness, the start");
  await startFromRepository(page, () => refusesALink(page, expectedStatuses));

  // While Home reads, focus is on the line that says so; then it goes on with the person.
  const working = page.getByText(/^Working: /);
  await working.waitFor(WAIT);
  if (!(await working.evaluate((node) => node === document.activeElement))) {
    throw new Error("focus is not on the line that says the sources are being read");
  }
  await pageIsClean(page, "New harness, while its sources are read");
  reading.resolve();
  await atPage(page, "A few questions");
  await isSaid(page, "polite", "Your sources are read. A few questions.");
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
  await page.getByRole("button", { name: "Create it", exact: true }).dblclick();
  await atPage(page, "Your harness is made");
  const receipts = receiptsOfGenerate(home.hangarRoot);
  if (receipts !== 1) throw new Error(`two presses wrote ${receipts} receipts`);
  if ((await page.getByText("Not done: ").count()) !== 0) {
    throw new Error("the finished page says something was not done");
  }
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
