/**
 * A setup the computer stopped twice: once when the repository was copied and not yet read,
 * once when the spec was written and the harness not yet registered. Each time the page says
 * which step stopped, and picking it up again repeats nothing that was done.
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { openHangarRegistry } from "@crewhaus/harness-registry";
import {
  NEW_HARNESS,
  WAIT,
  answerQuestions,
  atPage,
  cancelSetup,
  creationHome,
  fakeHost,
  projectHost,
  runHere,
  startFromRepository,
} from "./creation-shared";
import type { Journey } from "./journey";

const NAME = "steady-steward";
const SCRIPT = join(import.meta.dir, "interrupted-creation", "stop-after.ts");

/** Run one command that is killed partway; anything but a kill is the journey's own fault. */
async function stopped(args: readonly string[]): Promise<void> {
  const child = Bun.spawn([process.execPath, SCRIPT, ...args], {
    env: { PATH: process.env["PATH"] ?? "" },
    stdout: "ignore",
    stderr: "pipe",
  });
  await child.exited;
  if (child.signalCode !== "SIGKILL") {
    throw new Error(`the command was not stopped: ${await new Response(child.stderr).text()}`);
  }
}

export const interruptedCreation: Journey = {
  id: "interrupted-creation",
  shard: "system",
  proves:
    "A setup killed after the repository was copied, and again after the spec was written, says which step stopped. Picked up again it copies the repository no second time, and ends with one folder, one spec and one registry entry. A setup cancelled while its sources are read stops, and starts again from the link; a harness that is removed says so and is gone.",
  run: async (scope) => {
    const fake = projectHost({ "README.md": "# Budget app\n" });
    scope.defer(() => fake.stop());
    const copies = () => fake.requests().filter((r) => r.includes("git-upload-pack")).length;

    const fleet = await scope.fleet({ seed: "interrupted-creation", shapes: ["cli"] });
    let jobs = 0;
    // The first setup's reading is held until it is cancelled.
    const held = Promise.withResolvers<void>();
    scope.defer(() => held.resolve());
    const home = creationHome(scope, fleet, async (root, job, onStop) => {
      jobs += 1;
      if (jobs === 1) {
        onStop(() => held.resolve());
        await held.promise;
        return { exitCode: 1, error: "it was cancelled" };
      }
      if (jobs > 2) return runHere(root, job, fakeHost(fake.url));
      await stopped(["clone", root, job.crs, fake.url]);
      return { exitCode: 1, error: "the job was killed" };
    });
    const session = await scope.session(home);
    const { page } = session;
    await session.visit(NEW_HARNESS);
    await atPage(page, "What would you like help with?", false);
    await startFromRepository(page);
    await page.getByText(/^Working: /).waitFor(WAIT);
    await cancelSetup(page);
    await page.getByRole("link", { name: "Start a new harness", exact: true }).click();
    await atPage(page, "What would you like help with?", false);
    await startFromRepository(page);

    await page.getByText(/^Reading your sources stopped\./).waitFor(WAIT);
    const copied = copies();
    if (copied === 0) throw new Error("the repository was never copied");
    await page.getByRole("button", { name: "Try again", exact: true }).click();
    await atPage(page, "A few questions", false);
    if (copies() !== copied) throw new Error("the repository was copied a second time");

    await answerQuestions(page, {
      "What should this harness be called?": NAME,
      "In one sentence, what should it do for this project?": "Keep the rounding right.",
    });
    await atPage(page, "What it may do");
    await page.getByRole("button", { name: "Save and go on", exact: true }).click();
    await atPage(page, "Check and create");

    // The computer stops between the spec and the registry entry.
    const address = new URL(page.url()).hash;
    const crs = new URLSearchParams(address.split("?")[1]).get("session") ?? "";
    const dir = join(home.harnessParent, NAME);
    const root = join(home.hangarRoot, "creation");
    await stopped(["spec", root, crs, fleet.registryRoot, dir]);
    const written = readFileSync(join(dir, "crewhaus.yaml"), "utf8");

    await page.reload();
    await page.getByText(/^Creating stopped\./).waitFor(WAIT);
    await page.getByRole("button", { name: "Create it", exact: true }).click();
    await atPage(page, "Your harness is made");

    if (readdirSync(home.harnessParent).length !== 1) throw new Error("there is a second folder");
    const specs = readdirSync(dir).filter((name) => /\.ya?ml$/.test(name));
    if (specs.length !== 1) throw new Error(`there are ${specs.length} specs: ${specs.join(", ")}`);
    if (readFileSync(join(dir, "crewhaus.yaml"), "utf8") !== written) {
      throw new Error("the spec changed when the setup was picked up again");
    }
    const entries = openHangarRegistry({ root: fleet.registryRoot, env: fleet.env })
      .list()
      .filter((entry) => entry.specName === NAME);
    if (entries.length !== 1) throw new Error(`it is registered ${entries.length} times`);
    if (copies() !== copied) throw new Error("the repository was copied a second time");

    // Removed again: the page says so, offers no way to open it, and the folder is gone.
    await page.getByRole("button", { name: "Remove what it made…", exact: true }).click();
    await page.getByLabel(`Type ${NAME} to remove this harness.`, { exact: true }).fill(NAME);
    await page.getByRole("button", { name: "Remove these", exact: true }).click();
    await atPage(page, "This harness was removed");
    for (const name of ["Open the harness", "See the request"]) {
      if ((await page.getByRole("link", { name, exact: true }).count()) !== 0) {
        throw new Error(`a removed harness still offers "${name}"`);
      }
    }
    if (existsSync(dir)) throw new Error("the removed harness's folder is still there");
    await page.reload();
    await atPage(page, "This harness was removed", false);
  },
};
