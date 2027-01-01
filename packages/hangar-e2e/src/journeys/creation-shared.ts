/**
 * What the creation journeys share: a Home whose reading jobs run in this process against a
 * fake GitHub, and the walk through the New harness screen. Not a journey.
 */
import { join } from "node:path";
import {
  CREATION_JOB_SUFFIXES,
  type JobDeps,
  runCreationJob,
} from "@crewhaus/creation-engine/session";
import type { Page } from "playwright";
import { type FakeGitHub, fakeGitHub } from "service-fakes";
import { spacedReflowFinding } from "../a11y/reflow";
import { type Home, bootHome } from "../boot";
import type { Fleet } from "../seed/fleet";
import { axeClean } from "./interrupted-retry.journey";
import type { JourneyScope } from "./journey";

export const PROJECT = "acme/budget-app";
/** The variable the repository's token is read from, as a person names it on the page. */
export const TOKEN_VARIABLE = "BUDGET_APP_HOST";
/** A token of the fake host's own, made here: no other host would take it. */
export const HOST_TOKEN = ["e2e", "creation", "host"].join("-");
export const NEW_HARNESS = "#/harnesses/new";
const WIDE = { width: 1280, height: 900 };
/** A page waits on Home, and reading a repository on git. A wait, never an assertion on time. */
export const WAIT = { timeout: 30_000 };

/** The fake host with the project on it. It answers only a request that carries the token. */
export function projectHost(files: Readonly<Record<string, string>>): FakeGitHub {
  const fake = fakeGitHub({ repos: [PROJECT], requireToken: HOST_TOKEN });
  fake.writeOnBranch(PROJECT, "main", files);
  return fake;
}

/**
 * What a reading job reads with, when the code host is the fake one at `url`. The connection's
 * credential names that host as its server: a credential is lent to its own server only.
 */
export function fakeHost(url: string): JobDeps {
  return {
    env: { PATH: process.env["PATH"], [TOKEN_VARIABLE]: HOST_TOKEN },
    by: "sys:executor",
    mayReadFolders: true,
    server: { api: url, git: url },
    allowPrivateTarget: true,
    credentialOf: () => ({
      ok: true,
      credentialRef: { kind: "env", name: TOKEN_VARIABLE },
      apiOrigin: url,
    }),
  };
}

export type RunJob = NonNullable<NonNullable<Parameters<typeof bootHome>[1]>["runJob"]>;
type CreationJob = { readonly crs: string; readonly suffix: "discover" | "fetch" | "reflect" };

/**
 * Boot Home over `fleet` with its creation jobs run by `run`; `onStop` hears Home stop the job.
 * A job on a harness that was made is run by `made`.
 */
export function creationHome(
  scope: JourneyScope,
  fleet: Fleet,
  run: (
    root: string,
    job: CreationJob,
    onStop: (stopped: () => void) => void,
  ) => Promise<{ exitCode?: number; error?: string }>,
  made?: RunJob,
): Home {
  const at: { root?: string } = {};
  const runJob: RunJob = (job, ctx) => {
    if (made !== undefined && job.harnessDir !== undefined) return made(job, ctx);
    const suffix = CREATION_JOB_SUFFIXES[job.kind as keyof typeof CREATION_JOB_SUFFIXES];
    if (job.crs === undefined || suffix === undefined || at.root === undefined) {
      return Promise.resolve({ exitCode: 1, error: `no ${job.kind} job here` });
    }
    return run(at.root, { crs: job.crs, suffix }, (stopped) =>
      ctx.register({ terminate: stopped, forceKill: stopped }),
    );
  };
  const home = bootHome(fleet, { runJob });
  at.root = join(home.hangarRoot, "creation");
  scope.defer(() => home.stop());
  return home;
}

/** A creation job run here, against the fake host. */
export async function runHere(root: string, job: CreationJob, deps: JobDeps) {
  const answer = await runCreationJob(root, job.crs, job.suffix, deps);
  return answer.state === "failed"
    ? { exitCode: 1, error: answer.detail ?? "it failed" }
    : { exitCode: 0 };
}

/** Wait for a page's heading; after a person's own move, focus is on it. */
export async function atPage(page: Page, title: string, focused = true): Promise<void> {
  const heading = page.getByRole("heading", { level: 2, name: title, exact: true });
  await heading.waitFor(WAIT);
  if (!focused) return;
  const on = await heading.evaluate((node) => node === document.activeElement);
  if (!on) throw new Error(`${title}: focus did not move to the page's heading`);
}

/** The page is axe-clean wide and at 320 px, where it never scrolls sideways in any font. */
export async function pageIsClean(page: Page, where: string): Promise<void> {
  await axeClean(page, `${where} (1280 px)`);
  const wide = await spacedReflowFinding(page);
  if (wide !== undefined) throw new Error(`${where} at 320 px: ${wide.detail}`);
  await axeClean(page, `${where} (320 px)`);
  await page.setViewportSize(WIDE);
}

/** What a live region was last told, once it says `text`. */
export async function isSaid(
  page: Page,
  which: "polite" | "assertive",
  text: string,
): Promise<void> {
  await page
    .locator(`[data-live="${which}"]`)
    .getByText(text, { exact: true })
    .waitFor({
      ...WAIT,
      state: "attached",
    });
}

/** Pick "Maintain a project", connect the fake repository, and have it read. */
export async function startFromRepository(
  page: Page,
  first: () => Promise<void> = async () => {},
): Promise<void> {
  await page.getByRole("button", { name: "Start: Maintain a project", exact: true }).click();
  await atPage(page, "What it works from");
  await first();
  await page.getByLabel("A repository", { exact: true }).fill(PROJECT);
  await page.getByLabel("The variable its token is in", { exact: true }).fill(TOKEN_VARIABLE);
  await page.getByRole("button", { name: "Add repository", exact: true }).click();
  await page.locator(".create-sources").getByText(PROJECT, { exact: true }).waitFor(WAIT);
  await page.getByRole("button", { name: "Read these", exact: true }).click();
}

/** Press the way out and say yes: the setup is cancelled, and the page says so. */
export async function cancelSetup(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Cancel this setup", exact: true }).click();
  const stay = page.getByRole("button", { name: "Keep going", exact: true });
  await stay.waitFor(WAIT);
  if (!(await stay.evaluate((node) => node === document.activeElement))) {
    throw new Error("focus is not on Keep going");
  }
  await page.keyboard.press("Escape");
  const first = page.getByRole("button", { name: "Cancel this setup", exact: true });
  if (!(await first.evaluate((node) => node === document.activeElement))) {
    throw new Error("Escape did not give focus back to the button that asked");
  }
  await first.click();
  await page.getByRole("button", { name: "Cancel setup", exact: true }).click();
  await atPage(page, "This setup was cancelled");
}

/** The field says `message`, to everyone: it has focus, and is described by it. */
export async function isRefusedAt(page: Page, label: string, message: string): Promise<void> {
  await isSaid(page, "assertive", message);
  const told = await page.getByLabel(label, { exact: true }).evaluate((node, said) => {
    const ids = (node.getAttribute("aria-describedby") ?? "").split(" ");
    const words = ids.map((id) => document.getElementById(id)?.textContent);
    return document.activeElement === node && words.includes(said);
  }, message);
  if (!told) throw new Error(`"${label}" does not say: ${message}`);
}

/** Answer every question, taking what Home already knows; answers how many were asked. */
export async function answerQuestions(
  page: Page,
  answers: Readonly<Record<string, string>>,
  each: (asked: number) => Promise<void> = async () => {},
): Promise<number> {
  let asked = 0;
  const progress = page.locator(".create-page").getByText(/^Question \d+ of \d+$/);
  for (;;) {
    const place = (await progress.textContent(WAIT)) ?? "";
    asked += 1;
    for (const [label, text] of Object.entries(answers)) {
      const input = page.getByLabel(label, { exact: true });
      if ((await input.count()) === 1) await input.fill(text);
    }
    await each(asked);
    await page.getByRole("button", { name: "Save and go on", exact: true }).click();
    await page
      .locator(".create-page")
      .getByText(place, { exact: true })
      .waitFor({ ...WAIT, state: "detached" });
    if ((await progress.count()) === 0) return asked;
    if (asked > 20) throw new Error("the questions never ended");
  }
}
