/**
 * What the journeys past a made harness share: the commands Home's jobs stand for, run as real
 * child processes against a model on loopback, and the walk through the pages that build a
 * harness, rehearse it and activate it. Not a journey.
 */
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "playwright";
import type { Fleet } from "../seed/fleet";
import { childEnv, crewhausArgv } from "../system";
import { type RunJob, WAIT, atPage } from "./creation-shared";

/** A build and a rehearsal are whole child processes. A wait, never an assertion on time. */
const LONG = { timeout: 120_000 };

/** What one `crewhaus` command said, and how it ended. */
export type Said = { readonly exitCode: number; readonly said: string };

/** Run `crewhaus` in `cwd` with an environment that is spelled out, as a person's shell would. */
export async function crewhaus(
  fleet: Fleet,
  argv: readonly string[],
  cwd: string,
  env: Readonly<Record<string, string>> = {},
): Promise<Said> {
  const child = Bun.spawn([...crewhausArgv(), ...argv], {
    cwd,
    env: { ...commandEnv(fleet), ...env },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { exitCode: await child.exited, said: `${out}${err}` };
}

/** The sandbox's environment without its model key: a harness holds its own. */
function commandEnv(fleet: Fleet): Record<string, string> {
  const { ANTHROPIC_API_KEY: _, ...env } = childEnv(fleet.dir);
  return { ...env, ...fleet.env };
}

/** The runner of a harness's jobs: each is the command it stands for, told its receipt's id. */
export function commandsHere(fleet: Fleet, hangarRoot: () => string): RunJob {
  return async (job, ctx) => {
    const child = Bun.spawn([...crewhausArgv(), ...job.argv], {
      cwd: String(job.harnessDir),
      env: {
        ...commandEnv(fleet),
        CREWHAUS_HANGAR_ROOT: hangarRoot(),
        CREWHAUS_HOME_JOB: "1",
        ...(job.commandId !== undefined ? { CREWHAUS_HOME_JOB_COMMAND: job.commandId } : {}),
      },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    ctx.register({ terminate: () => child.kill(), forceKill: () => child.kill("SIGKILL") });
    const [out, err] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    const exitCode = await child.exited;
    return exitCode === 0 ? { exitCode } : { exitCode, error: `${err}${out}`.trim() };
  };
}

/** The one harness made under `parent`. */
export function madeIn(parent: string): string {
  const [name, ...others] = readdirSync(parent);
  if (name === undefined || others.length > 0) {
    throw new Error(`${others.length + (name === undefined ? 0 : 1)} harnesses were made`);
  }
  return join(parent, name);
}

/** Add lines to the harness's own `.env`, as a person does. */
export function setKeys(dir: string, keys: Readonly<Record<string, string>>): void {
  const file = join(dir, ".env");
  const held = readdirSync(dir).includes(".env") ? readFileSync(file, "utf8") : "";
  const lines = Object.entries(keys).map(([name, value]) => `${name}=${value}\n`);
  writeFileSync(file, `${held}${held === "" || held.endsWith("\n") ? "" : "\n"}${lines.join("")}`);
}

/** The key and the address of a model on loopback, as a harness holds them. */
export const modelKeys = (url: string): Record<string, string> => ({
  // Built from parts, and only ever sent to the loopback fake.
  ANTHROPIC_API_KEY: ["e2e", "model", "4711"].join("-"),
  ANTHROPIC_BASE_URL: url,
});

/**
 * Press a button that starts a job, and hear how it ended: `says` when it went well. Anything
 * else said is the journey's failure at once, with what the page shows. Focus stays on it.
 */
async function pressAndWait(page: Page, name: string, id: string, says: string): Promise<void> {
  await page.getByRole("button", { name, exact: true }).click();
  const ended =
    /^(It is built|It was not built|The rehearsal is done|The rehearsal did not finish)\.$/;
  const heard = page.locator('[data-live="polite"]').getByText(ended);
  await heard.waitFor({ ...LONG, state: "attached" });
  if ((await heard.textContent()) !== says) {
    throw new Error(`"${name}" did not go well: ${await page.locator(".create-page").innerText()}`);
  }
  const on = await page.evaluate(() => document.activeElement?.id);
  if (on !== id) throw new Error(`"${name}" lost focus to "${on}"`);
}

/** From the made harness's page: build it, and see that it was built. */
export async function buildIt(page: Page): Promise<void> {
  // A press that never lands is a failure that says so, not a journey that never ends.
  page.setDefaultTimeout(WAIT.timeout);
  await page.getByRole("button", { name: "Build and rehearse it", exact: true }).click();
  await atPage(page, "Build and rehearse");
  await pressAndWait(page, "Build it", "create-build", "It is built.");
  await page.getByText("Not checked: you haven't allowed running code").waitFor(WAIT);
}

/** Rehearse the build with the job it was set up for, and see it completed. */
export async function rehearseIt(page: Page): Promise<void> {
  await pressAndWait(page, "Rehearse it", "create-rehearse", "The rehearsal is done.");
  await page.getByRole("heading", { level: 3, name: /^The rehearsal Completed$/ }).waitFor(WAIT);
}

/** The line of one check, by the name a person knows it by. */
export const checkLine = (page: Page, name: string) =>
  page.locator(".create-gates .gate").filter({ has: page.getByText(name, { exact: true }) });

/** Every check says it is passed. */
export async function allPassed(page: Page): Promise<void> {
  const lines = page.locator(".create-gates .gate");
  await lines.first().waitFor(WAIT);
  const words = await lines.locator(".dot-label").allTextContents();
  if (words.length !== 6 || words.some((word) => word !== "Passed")) {
    throw new Error(`the checks say ${JSON.stringify(await lines.allTextContents())}`);
  }
}

/** The end of the setup: it is activated, and "Where it runs" says what happens to it. */
export async function isActivated(page: Page): Promise<void> {
  await atPage(page, "Your harness is activated");
  const where = page.getByRole("region", { name: "Where it runs", exact: true });
  await where.locator(".availability-list li").first().waitFor(WAIT);
}
