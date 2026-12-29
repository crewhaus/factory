/**
 * The second leg: from the made harness to one that runs. The build and the rehearsal are the
 * real commands. The rehearsal opens a copy of the project, changes a file and would open a pull
 * request: the change is shown, and the host is written to not once.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fakeModel } from "service-fakes";
import { HOST_TOKEN, PROJECT, TOKEN_VARIABLE, WAIT, atPage, pageIsClean } from "../creation-shared";
import type { JourneyScope } from "../journey";
import {
  allPassed,
  buildIt,
  checkLine,
  isActivated,
  modelKeys,
  rehearseIt,
  setKeys,
} from "../made-shared";
import type { FirstHarness } from "./create";

const PULL_REQUEST = "Round currency the same way in every export";
const FIXED = "export const round = (cents) => Math.round(cents);";
const ANSWER = "I rounded it the same way everywhere, and opened a pull request.";

/** A model that opens the project for its item, changes one file, and proposes the change. */
function stewardModel() {
  let wi = "";
  return fakeModel({
    answer: (prompt) => {
      wi = /wi_[0-9a-z]{26}/.exec(prompt)?.[0] ?? wi;
      const tree = /worktree\\*":\\*"([^"\\]+)/.exec(prompt)?.[1];
      const use = (name: string, input: unknown) => ({
        content: [{ type: "tool_use" as const, name, input }],
        inputTokens: 1_000,
        outputTokens: 100,
      });
      if (prompt.includes(PULL_REQUEST)) return ANSWER;
      if (prompt.includes(FIXED)) {
        return use("WorkspacePublish", {
          work: wi,
          title: PULL_REQUEST,
          summary: "Two exports rounded differently.",
          justification: "Keep the currency rounding right.",
        });
      }
      if (tree !== undefined) {
        return use("Write", { path: `${tree}/round.js`, content: `${FIXED}\n` });
      }
      return use("WorkspaceOpen", { work: wi });
    },
  });
}

/**
 * Name the fake host as the project's own server and the variable its token is in, as a person
 * whose GitHub is their own does: a connection's credential is lent to GitHub itself only.
 */
function onItsOwnServer(dir: string, url: string): void {
  const file = join(dir, "crewhaus.yaml");
  let spec = readFileSync(file, "utf8");
  const put = (line: RegExp, more: (indent: string) => string[]) => {
    const [found, indent = ""] = line.exec(spec) ?? [];
    if (found === undefined) throw new Error(`the spec has no line like ${line}:\n${spec}`);
    spec = spec.replace(found, [found, ...more(indent)].join("\n"));
  };
  put(new RegExp(`^( +)repo: ["']?${PROJECT}["']?$`, "m"), (indent) => [
    `${indent}server: { api: "${url}", git: "${url}" }`,
    `${indent}allow_private_target: true`,
  ]);
  put(/^agent:$/m, () => ["  tool_config:", `    codehost: { token_env: ${TOKEN_VARIABLE} }`]);
  writeFileSync(file, spec);
}

export async function buildAndRehearseLeg(scope: JourneyScope, made: FirstHarness): Promise<void> {
  const { fake, dir, session, address } = made;
  const { page } = session;
  const model = stewardModel();
  scope.defer(() => model.stop());
  setKeys(dir, {
    ...modelKeys(model.url),
    [TOKEN_VARIABLE]: HOST_TOKEN,
    // This shape names no judge of its own: its owner accepts the built-in one.
    CREWHAUS_ALLOW_RULE_BASED_JUSTIFICATION: "1",
  });
  onItsOwnServer(dir, fake.url);

  await session.visit(address);
  await atPage(page, "Your harness is made", false);
  await buildIt(page);
  await pageIsClean(page, "New harness, built");

  const asked = fake.writes().length;
  await rehearseIt(page);
  const shown = page.getByRole("region", { name: /^The rehearsal/ });
  const change = shown.getByRole("region", { name: "The change its pull request would hold" });
  await change.getByText(`+${FIXED}`).waitFor(WAIT);
  await shown.getByText("It would have asked you first.").waitFor(WAIT);
  await shown.getByText(ANSWER, { exact: true }).waitFor(WAIT);
  await shown.getByText(/^This job cost \$\d/).waitFor(WAIT);
  await shown.getByLabel("Jobs a week", { exact: true }).fill("20");
  await shown.getByText(/^About \$\d+\.\d+ a week for 20 jobs\.$/).waitFor(WAIT);
  await pageIsClean(page, "New harness, rehearsed");
  if (fake.writes().length !== asked) {
    throw new Error(`the rehearsal wrote to the host: ${JSON.stringify(fake.writes())}`);
  }

  await page.getByRole("button", { name: "Go on", exact: true }).click();
  await atPage(page, "Activate");
  await allPassed(page);
  await checkLine(page, "Keys and connections").getByText("Keys are set.").waitFor(WAIT);
  await pageIsClean(page, "New harness, activate");
  // A server is explained and is no button: nothing here would start it there.
  await page.getByLabel("Run continuously on a server", { exact: true }).check();
  const activate = page.getByRole("button", { name: "Activate it", exact: true });
  if (await activate.isVisible()) throw new Error("it can be activated on a server from here");
  await page.getByLabel("This computer", { exact: true }).check();
  // It is not started: what it runs on comes from the package registry, which no journey asks.
  await page.getByLabel("Start it once it is activated", { exact: true }).uncheck();
  const summary = page.getByRole("checkbox", { name: /^Send me a daily summary/ });
  if (!(await summary.isChecked())) throw new Error("the daily summary does not start ticked");
  await activate.click();
  await isActivated(page);
  await page.getByText("You get a daily summary", { exact: false }).waitFor(WAIT);
  const says = page.locator("#create-start-says");
  if ((await says.textContent(WAIT)) !== "Its packages have to be installed before it starts.") {
    throw new Error(`it is not said how to start it: ${await says.textContent()}`);
  }
  await pageIsClean(page, "New harness, activated");
  if (fake.writes().length !== asked) throw new Error("the activation wrote to the host");

  // It is the person's own: their settings page shows it, set for nine in the morning.
  await session.visit("#/settings/notifications");
  await page.locator('input[type="time"]').first().waitFor(WAIT);
  const times = await page
    .locator('input[type="time"]')
    .evaluateAll((all) => all.map((input) => (input as HTMLInputElement).value));
  if (!times.includes("09:00")) throw new Error(`the daily summary is not set: ${times}`);
}
