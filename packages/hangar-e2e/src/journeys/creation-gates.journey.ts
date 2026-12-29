/**
 * An activation that is held: a new harness has no key for its model, and its repository is
 * connected to read only. The page names both, each with what fixes it. The person does what it
 * says, looks again, and activates.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isId } from "@crewhaus/control-contract";
import { appendConnection, foldConnections } from "@crewhaus/control-records";
import type { Locator } from "playwright";
import { fakeModel } from "service-fakes";
import type { ExpectedStatus } from "../session";
import {
  HOST_TOKEN,
  NEW_HARNESS,
  TOKEN_VARIABLE,
  WAIT,
  answerQuestions,
  atPage,
  creationHome,
  fakeHost,
  pageIsClean,
  projectHost,
  runHere,
  startFromRepository,
} from "./creation-shared";
import type { Journey } from "./journey";
import {
  allPassed,
  buildIt,
  checkLine,
  commandsHere,
  crewhaus,
  isActivated,
  madeIn,
  modelKeys,
  rehearseIt,
  setKeys,
} from "./made-shared";

const NAME = "held-steward";

/** The `crewhaus repo` command a check names, as its words. */
async function commandIn(line: Locator): Promise<string[]> {
  const all = await line.locator("code").allTextContents();
  const command = all.find((text) => text.startsWith("crewhaus repo bind "));
  if (command === undefined) throw new Error(`no such command among ${JSON.stringify(all)}`);
  return command.split(" ");
}

/** What a check of the connection on GitHub leaves on record. No journey asks GitHub. */
async function wasChecked(hangarRoot: string, id: string): Promise<void> {
  const fold = foldConnections(hangarRoot);
  const held = fold.ok ? fold.connections.find((c) => c.id === id) : undefined;
  if (held === undefined) throw new Error(`Home holds no ${id}`);
  const { kind, provider, owner, subjectDigest, credentialRef } = held;
  const wrote = await appendConnection(hangarRoot, {
    v: 1,
    at: new Date().toISOString(),
    id,
    event: "state",
    state: "connected",
    kind,
    provider,
    owner,
    subjectDigest,
    ...(credentialRef !== undefined ? { credentialRef } : {}),
  });
  if (!wrote.ok) throw new Error(wrote.reason);
}

export const creationGates: Journey = {
  id: "creation-gates",
  shard: "system",
  proves:
    "A build whose model has no key, and whose repository is connected to read only, is not activated: the page names each, with the command that fixes it, and nothing is written. With the key set and that command run, the same page says every check passed, and activates it.",
  // Two builds' worth of child processes, and the command the page names.
  deadlineMs: 600_000,
  run: async (scope) => {
    const fake = projectHost({ "README.md": "# Budget app\n" });
    scope.defer(() => fake.stop());
    const model = fakeModel({ defaultReply: "There is nothing to change today." });
    scope.defer(() => model.stop());
    const fleet = await scope.fleet({ seed: "creation-gates", shapes: ["cli"] });
    const home: ReturnType<typeof creationHome> = creationHome(
      scope,
      fleet,
      (root, job) => runHere(root, job, fakeHost(fake.url)),
      commandsHere(fleet, () => home.hangarRoot),
    );
    const expectedStatuses: ExpectedStatus[] = [];
    const viewport = { width: 1280, height: 900 };
    const session = await scope.session(home, { viewport, expectedStatuses });
    const { page } = session;

    await session.visit(NEW_HARNESS);
    await atPage(page, "What would you like help with?", false);
    await startFromRepository(page);
    await atPage(page, "A few questions");
    await answerQuestions(page, {
      "What should this harness be called?": NAME,
      "In one sentence, what should it do for this project?": "Keep the notes tidy.",
    });
    await atPage(page, "What it may do");
    await page.getByRole("button", { name: "Save and go on", exact: true }).click();
    await atPage(page, "Check and create");
    await page.getByRole("button", { name: "Create it", exact: true }).click();
    await atPage(page, "Your harness is made");
    const dir = madeIn(home.harnessParent);
    const crs = new URLSearchParams(new URL(page.url()).hash.split("?")[1]).get("session");

    // It is rehearsed with a key, which is then gone.
    setKeys(dir, modelKeys(model.url));
    await buildIt(page);
    await rehearseIt(page);
    setKeys(dir, { ANTHROPIC_API_KEY: "" });
    await page.getByRole("button", { name: "Go on", exact: true }).click();
    await atPage(page, "Activate");
    const keys = checkLine(page, "Keys and connections");
    await keys.getByText("Failed", { exact: true }).waitFor(WAIT);
    await keys
      .getByText(/ANTHROPIC_API_KEY/)
      .first()
      .waitFor(WAIT);
    // Home is connected to the project, and the harness may not use that yet: the page names
    // the command. The person lets it read only, which is not what it needs.
    const bind = await commandIn(keys);
    const [, , , name = "", connection = ""] = bind;
    if (!isId("con", connection)) throw new Error(`the page says: ${bind.join(" ")}`);
    await wasChecked(home.hangarRoot, connection);
    const env = { CREWHAUS_HANGAR_ROOT: home.hangarRoot };
    const run = async (argv: readonly string[]) => {
      const done = await crewhaus(fleet, argv.slice(1), dir, env);
      if (done.exitCode !== 0) throw new Error(`${argv.join(" ")}: ${done.said}`);
    };
    await run(["crewhaus", "repo", "bind", name, connection, "--scope", "read"]);
    await page.reload();
    await atPage(page, "Activate", false);
    await keys
      .getByText(/is connected to read only, and this harness opens pull requests\./)
      .waitFor(WAIT);
    const fix = await commandIn(keys);
    if (fix.join(" ") !== bind.join(" ")) throw new Error(`it names another: ${fix.join(" ")}`);
    await pageIsClean(page, "New harness, held by its checks");

    // Pressed all the same, it is refused in the same words, and nothing runs.
    expectedStatuses.push({ pathname: `/api/v1/creation/${crs}/activate`, status: 409 });
    const activate = page.getByRole("button", { name: "Activate it", exact: true });
    await activate.click();
    await page
      .locator("p.reason")
      .getByText(/read only/)
      .waitFor(WAIT);
    if (!(await activate.evaluate((node) => node === document.activeElement))) {
      throw new Error("a refused activation took the focus away");
    }
    const ledger = readFileSync(
      join(dir, ".crewhaus", "run", "control", "deployments.jsonl"),
      "utf8",
    );
    if (ledger.includes('"state":"active"')) throw new Error("a held build was activated");

    // The person does what the page says, word for word, and looks again.
    await run(fix);
    setKeys(dir, { ...modelKeys(model.url), [TOKEN_VARIABLE]: HOST_TOKEN });
    await page.reload();
    await atPage(page, "Activate", false);
    await allPassed(page);
    await page.getByLabel("Start it once it is activated", { exact: true }).uncheck();
    await activate.click();
    await isActivated(page);
  },
};
