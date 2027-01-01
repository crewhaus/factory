/**
 * A research assistant from someone's own documents: a file is added, the topic answered, and
 * the harness is built, rehearsed and activated. What it is asked comes from the setup, and one
 * that only runs when it is asked is offered no place to run.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fakeModel } from "service-fakes";
import {
  NEW_HARNESS,
  WAIT,
  answerQuestions,
  atPage,
  creationHome,
  pageIsClean,
  runHere,
} from "./creation-shared";
import type { Journey } from "./journey";
import {
  allPassed,
  buildIt,
  commandsHere,
  isActivated,
  madeIn,
  modelKeys,
  rehearseIt,
  setKeys,
} from "./made-shared";

const NAME = "heat-pump-reader";
const TOPIC = "How heat pumps do in old houses.";
const NOTES = "# Reading list\n\nThe survey of 1920s terraces is the one to start from.\n";
const REPORT = "Heat pumps do well in old houses once the draughts are stopped.";

export const researchAssistant: Journey = {
  id: "research-assistant",
  shard: "system",
  proves:
    "A person who wants a topic researched adds a document, answers what it is about, and gets a harness whose rehearsal is asked their own topic. A rehearsal they correct becomes one more example. It is activated with no question of where it runs, because it runs when it is asked.",
  // A build and a rehearsal are child processes of their own.
  deadlineMs: 600_000,
  run: async (scope) => {
    const model = fakeModel({ defaultReply: REPORT });
    scope.defer(() => model.stop());
    const fleet = await scope.fleet({ seed: "research-assistant", shapes: ["cli"] });
    const home: ReturnType<typeof creationHome> = creationHome(
      scope,
      fleet,
      (root, job) => runHere(root, job, { env: { PATH: process.env["PATH"] }, by: "sys:executor" }),
      commandsHere(fleet, () => home.hangarRoot),
    );
    const viewport = { width: 1280, height: 900 };
    const session = await scope.session(home, { viewport });
    const { page } = session;

    await session.visit(NEW_HARNESS);
    await atPage(page, "What would you like help with?", false);
    await page.getByRole("button", { name: "Start: Research a topic", exact: true }).click();
    await atPage(page, "What it works from");
    const document = { name: "reading.md", mimeType: "text/markdown", buffer: Buffer.from(NOTES) };
    await page.getByLabel("Files", { exact: true }).setInputFiles(document);
    await page.locator(".create-sources").getByText("reading.md", { exact: true }).waitFor(WAIT);
    // The page takes one press at a time, and may still be saving the file: press until it reads.
    const read = page.getByRole("button", { name: "Read these", exact: true });
    const questions = page.getByRole("heading", { level: 2, name: "A few questions", exact: true });
    for (let press = 0; press < 10 && !(await questions.isVisible()); press += 1) {
      if (await read.isVisible()) await read.click();
      await questions.waitFor({ timeout: 3_000 }).catch(() => {});
    }
    await atPage(page, "A few questions", false);
    await answerQuestions(page, {
      "What should this harness be called?": NAME,
      "What should it research?": TOPIC,
    });
    await atPage(page, "What it may do");
    await page.getByRole("button", { name: "Save and go on", exact: true }).click();
    await atPage(page, "Check and create");
    await page.getByRole("button", { name: "Create it", exact: true }).click();
    await atPage(page, "Your harness is made");

    const dir = madeIn(home.harnessParent);
    setKeys(dir, modelKeys(model.url));
    await buildIt(page);
    // The setup's own job is what it was made for, in the person's words.
    await page.getByText(TOPIC, { exact: true }).waitFor(WAIT);
    await rehearseIt(page);
    if (!JSON.stringify(model.requests().map((r) => r.body)).includes(TOPIC)) {
      throw new Error("the model was never asked about the topic");
    }
    const file = join(dir, "eval", "dataset.jsonl");
    const before = readFileSync(file, "utf8");
    await page.getByRole("button", { name: "Something's wrong", exact: true }).click();
    const better = "Say which houses the survey left out.";
    await page.getByLabel("What should it have answered?", { exact: true }).fill(better);
    await page.getByRole("button", { name: "Keep it as an example", exact: true }).click();
    await page.getByText(/^Kept as one of its examples\./).waitFor(WAIT);
    const after = readFileSync(file, "utf8");
    if (!after.startsWith(before) || !after.slice(before.length).includes(better)) {
      throw new Error("the corrected answer is not one line more among its examples");
    }
    await pageIsClean(page, "New harness, a corrected rehearsal");

    await page.getByRole("button", { name: "Go on", exact: true }).click();
    await atPage(page, "Activate");
    await allPassed(page);
    if ((await page.getByText("Where does it run?", { exact: true }).count()) !== 0) {
      throw new Error("one that runs when it is asked is asked for a place");
    }
    await page.getByRole("checkbox", { name: /^Send me a daily summary/ }).uncheck();
    await page.getByRole("button", { name: "Activate it", exact: true }).click();
    await isActivated(page);
    if ((await page.locator("#create-notice").count()) !== 0) {
      throw new Error("a choice that was not ticked was saved");
    }
  },
};
