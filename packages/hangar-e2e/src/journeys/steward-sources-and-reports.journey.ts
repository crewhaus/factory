/**
 * A steward's sources and its weekly report, by keyboard alone: "Read the project now" lists
 * what the harness read, each with when it happened and when it was seen; once the code host
 * is gone, a check made elsewhere shows on the open page by itself, how long and why, and
 * "Check again" says it was not done and keeps focus. A declined pull request asks why once.
 * The report of that week names the reason, and a claim of it opens the source it is about.
 * Axe finds nothing on these pages, and each still reflows at 320 px.
 */
import { mintId } from "@crewhaus/control-contract";
import {
  appendConnection,
  connectionSubjectDigest,
  readConnectionBindings,
  writeConnectionBindings,
} from "@crewhaus/control-records";
import { createProjectTools, isoWeekOf } from "@crewhaus/tool-project";
import type { Page } from "playwright";
import { runAxe } from "../a11y/axe";
import { reflowFinding } from "../a11y/reflow";
import { routeFor } from "../console-routes";
import { settle } from "../settle";
import { waitFor } from "./a11y-states";
import { tabTo } from "./inspect-shared";
import type { Journey } from "./journey";
import { STEWARD_REPO, steward } from "./steward";

const COMMIT = "Say how exports round";
const ROUNDING = "# Rounding\n\nEvery export rounds currency half to even.\n";

/** Connect the steward's repository to Home, and bind it for reading in place of the seed's. */
async function bind(hangarRoot: string, dir: string): Promise<void> {
  const connection = mintId("con");
  const added = await appendConnection(hangarRoot, {
    v: 1,
    at: new Date().toISOString(),
    id: connection,
    event: "added",
    state: "pending",
    kind: "repository",
    provider: "github",
    owner: mintId("prn"),
    subjectDigest: await connectionSubjectDigest(hangarRoot, "github", STEWARD_REPO),
  });
  if (!added.ok) throw new Error(`the connection: ${added.reason}`);
  const read = readConnectionBindings(dir);
  const cleared = await writeConnectionBindings(
    dir,
    { clear: true },
    { expectedRev: read.state === "present" ? read.file.rev : 0 },
  );
  if (!cleared.ok) throw new Error(`the seeded bindings: ${cleared.reason}`);
  const bound = await writeConnectionBindings(
    dir,
    {
      set: "app",
      binding: {
        connection,
        kind: "repository",
        provider: "github",
        scope: "read",
        repo: STEWARD_REPO,
        boundAt: new Date().toISOString(),
        boundBy: "sys:home",
      },
    },
    { expectedRev: cleared.file.rev },
  );
  if (!bound.ok) throw new Error(`the binding: ${bound.reason}`);
}

/** Axe, then the reflow at 320 px; the width is put back. */
async function accessible(page: Page, where: string, out: string[]): Promise<void> {
  const answer = await runAxe(page);
  const found = Object.entries(answer.violations).filter(([, n]) => n > 0);
  if (answer.passes === 0) out.push(`axe did not run on ${where}`);
  if (found.length > 0) out.push(`axe, ${where}: ${JSON.stringify(found)}`);
  const viewport = page.viewportSize();
  const reflow = await reflowFinding(page);
  if (reflow !== undefined) out.push(`reflow, ${where}: ${reflow.detail}`);
  if (viewport !== null) await page.setViewportSize(viewport);
}

/** Check the repository again from outside the page's own controls, as another window would. */
async function checkElsewhere(page: Page, harness: string): Promise<void> {
  await page.evaluate(async (path) => {
    const secret = sessionStorage.getItem("hangar.session");
    const answer = await fetch(path, {
      method: "POST",
      headers: {
        "CrewHaus-Protocol": "crewhaus.hangar.v1",
        "content-type": "application/json",
        ...(secret ? { authorization: `Bearer ${secret}` } : {}),
      },
      body: "{}",
    });
    // A body nobody reads keeps its request open.
    await answer.text();
  }, `/api/v1/harnesses/${harness}/connections/app/sync`);
}

/** The control a page's reader is on, by the name the page gives it. */
const focused = (page: Page): Promise<string | undefined> =>
  page.evaluate(() => (document.activeElement as HTMLElement | null)?.dataset?.["focus"]);

export const stewardSourcesAndReports: Journey = {
  id: "steward-sources-and-reports",
  shard: "smoke",
  proves:
    "By keyboard alone, a person reads a steward's project, sees when each source happened and was seen, sees a check that failed on the open page with no reload, answers once why a pull request was declined, and follows a claim of the weekly report to its source; no page has an axe violation or scrolls sideways at 320 px.",
  run: async (scope) => {
    const fleet = await scope.fleet({ seed: "steward-sources", shapes: ["cli"] });
    const [harness] = fleet.harnesses;
    if (harness === undefined) throw new Error("the fleet has no harness");
    const home = scope.home(fleet);
    await home.server.scheduler.idle();
    const s = await steward(harness.dir);
    let running = true;
    const stop = async (): Promise<void> => {
      if (running) await s.stop();
      running = false;
    };
    scope.defer(stop);
    s.fake.writeOnBranch(
      STEWARD_REPO,
      "main",
      {
        "README.md": "# Budget app\n\nExports a budget every week.\n",
        "docs/a-rounding.md": ROUNDING,
        "docs/b-rounding.md": ROUNDING,
      },
      COMMIT,
    );
    const published = await s.publish();
    if (!published.ok || published.pr !== 1) {
      throw new Error(`the publish answered ${JSON.stringify(published)}`);
    }
    await bind(home.hangarRoot, harness.dir);
    const out: string[] = [];
    const session = await scope.session(home);
    const { page } = session;
    const sources = routeFor("#/h/:id/work/sources", harness);

    // Read the project, from the page.
    await session.visit(sources);
    await waitFor(page, '[data-focus="read"]', "the button that reads the project");
    await page.evaluate(() => {
      (globalThis as unknown as { drawnOnce: boolean }).drawnOnce = true;
    });
    await tabTo(page, '[data-focus="read"]');
    await page.keyboard.press("Enter");
    const row = page.locator(".project-row", { hasText: "with the same text" }).first();
    await row.waitFor({ timeout: 60_000 });
    await page.getByText(/^Checked /).waitFor();
    if ((await focused(page)) !== "read") out.push("reading the project lost the reader's place");
    // A commit says both times. A file's own date is not known, and it says that.
    const commit = page.locator(".project-row", { hasText: COMMIT }).first();
    const times = commit.locator(".project-times time");
    const said = await commit.locator(".project-times").innerText();
    if ((await times.count()) !== 2 || !/Happened .*Seen /s.test(said)) {
      out.push(`the commit says "${said}"`);
    }
    const file = await row.locator(":scope > .project-times").innerText();
    if (!/^Happened: not known .*Seen /s.test(file)) out.push(`the file says "${file}"`);
    for (const title of await times.evaluateAll((all) => all.map((t) => t.getAttribute("title")))) {
      if (!/^\d{1,2} [A-Z][a-z]+ \d{4}, \d\d:\d\d UTC$/.test(title ?? "")) {
        out.push(`a time's whole date reads "${title}"`);
      }
    }
    await accessible(page, "the sources", out);

    // A maintainer closes the pull request, and then the code host goes away. A check asked
    // for elsewhere shows on the open page by itself.
    s.fake.closePull(STEWARD_REPO, 1);
    const tracked = await s.track();
    if (tracked.moved !== 1) out.push(`the tracker answered ${JSON.stringify(tracked)}`);
    await stop();
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    const badge = page.getByText(/^Not checked for less than an hour: GitHub unreachable$/);
    await checkElsewhere(page, harness.id);
    await badge.first().waitFor({ timeout: 60_000 });
    const again = '[data-focus="check-app"]';
    await tabTo(page, again);
    await page.keyboard.press("Enter");
    await page
      .locator('[data-status="check-app"]', { hasText: "Not done: " })
      .waitFor({ timeout: 60_000 });
    if ((await focused(page)) !== "check-app") out.push("Check again lost the reader's place");
    if ((await badge.count()) === 0) out.push("the badge is gone after Check again");
    const same = await page.evaluate(
      () => (globalThis as unknown as { drawnOnce?: boolean }).drawnOnce === true,
    );
    if (!same) out.push("the page was loaded again");
    await accessible(page, "the sources, not checked", out);

    // Far down the page, the offer to show what changed is in sight and covers nothing in use.
    const viewport = page.viewportSize();
    await page.setViewportSize({ width: 1000, height: 320 });
    const last = page
      .locator(".project-page")
      .locator("a:visible, button:visible, summary:visible")
      .last();
    await last.focus();
    await checkElsewhere(page, harness.id);
    const offer = page.locator(".project-notice p");
    await offer.waitFor({ timeout: 60_000 });
    const seen = await page.evaluate(() => {
      const box = document.querySelector(".project-notice")?.getBoundingClientRect();
      const at = document.activeElement?.getBoundingClientRect();
      return {
        scrolled: globalThis.scrollY,
        offer: box === undefined ? null : [box.top, box.bottom],
        focus: at === undefined ? null : [at.top, at.bottom],
        height: globalThis.innerHeight,
      };
    });
    const [top = -1, bottom = -1] = seen.offer ?? [];
    const [from = -1, to = -1] = seen.focus ?? [];
    if (
      seen.scrolled === 0 ||
      top < 0 ||
      bottom > seen.height ||
      from < bottom ||
      to > seen.height
    ) {
      out.push(`the offer and the reader's place: ${JSON.stringify(seen)}`);
    }
    if (viewport !== null) await page.setViewportSize(viewport);

    if (out.length > 0) throw new Error(`a steward's sources:\n  ${out.join("\n  ")}`);
    await declinedAndReported(page, out);
    if (out.length > 0) throw new Error(`a steward's report:\n  ${out.join("\n  ")}`);
    session.assertClean();

    async function declinedAndReported(page: Page, out: string[]): Promise<void> {
      if (harness === undefined) return;
      const item = `${routeFor("#/h/:id/work/items", harness)}/${s.wi}`;
      await session.visit(item);
      await waitFor(page, "form.work-why", "the question a declined pull request asks");
      await accessible(page, "the question", out);
      await tabTo(page, 'form.work-why input[type="radio"]');
      await page.keyboard.press("Space");
      const reason = await page
        .locator('form.work-why input[type="radio"]:checked')
        .evaluate((node) => node.closest("label")?.textContent?.trim() ?? "");
      await tabTo(page, 'form.work-why button[type="submit"]');
      await page.keyboard.press("Enter");
      await page.getByText(`Declined because: ${reason.toLowerCase()}`).waitFor();
      if ((await page.locator("form.work-why").count()) !== 0) out.push("it asked again");

      // The harness writes its report, from its records, with its own tool.
      const now = Date.now();
      const week = isoWeekOf(now);
      const { projectReport } = createProjectTools({ harnessDir: harness.dir, now: () => now });
      await projectReport.execute({});
      await session.visit(routeFor("#/h/:id/work/reports", harness));
      await accessible(page, "the reports", out);
      await tabTo(page, `.project-row a[href$="/reports/${week}"]`);
      await page.keyboard.press("Enter");
      await waitFor(page, ".project-part", "the report's sections");
      await settle(page, "the report");
      const declined = await page.locator("#view").innerText();
      if (!declined.toLowerCase().includes(`declined: ${reason.toLowerCase()}`)) {
        out.push(`the report does not give the reason "${reason}"`);
      }
      await accessible(page, "the report", out);
      const claim = '.project-part a[href*="/source/"]';
      await tabTo(page, claim);
      const src = await page.evaluate(
        () => /src_[0-9a-z]+/.exec((document.activeElement as HTMLAnchorElement).hash)?.[0] ?? "",
      );
      await page.keyboard.press("Enter");
      await waitFor(page, "#view .project-page .project-times", "the claim's source");
      const landed = await page.evaluate(() => globalThis.location.hash);
      if (src === "" || !landed.includes(`/work/sources/${src}`)) {
        out.push(`the claim about ${src} landed on ${landed}`);
      }
      await settle(page, landed);
      await accessible(page, "the source", out);
    }
  },
};
