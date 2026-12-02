/**
 * Play back and Run again over a real run: `crewhaus run` against a loopback model,
 * then Home over what it left. Play back steps through the record and asks Home for
 * nothing but timeline pages, and the model hears nothing more. Run again starts a new
 * run with the recorded request: it has a new id, the model is asked again, and the new
 * run says what it repeats.
 */
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readPage, runsLedger } from "@crewhaus/control-records";
import { makeFixtureHarness } from "@crewhaus/hangar-server";
import { openHangarRegistry } from "@crewhaus/harness-registry";
import { fakeModel } from "service-fakes";
import { childEnv, crewhausArgv, runCrewhaus, spawnHangar } from "../system";
import { waitFor } from "./a11y-states";
import { chooseTab, openInspector, panelText, v1Read } from "./inspect-shared";
import type { Journey } from "./journey";

const CANONICAL = /^run_[0-9a-hjkmnp-tv-z]{26}$/;

export const inspectReplay: Journey = {
  id: "inspect-replay",
  shard: "system",
  proves:
    "Play back over a run made against a loopback model asks Home only for timeline pages and the model for nothing; Run again makes a new run with a new id that asks the model again and says which run it repeats.",
  run: async (scope) => {
    const model = fakeModel({ defaultReply: "Hello from the fake model." });
    scope.defer(() => model.stop());
    const sandbox = scope.tempDir("hangar-e2e-replay-");
    const env = childEnv(sandbox, model.url);
    const harnessDir = makeFixtureHarness(join(sandbox, "harness"), { specName: "inspect-replay" });
    // The harness carries its own `crewhaus`, as a project that installs it does: the one
    // under test, so a run Home starts runs this code and never one found on PATH.
    const bin = join(harnessDir, "node_modules", ".bin");
    mkdirSync(bin, { recursive: true });
    const quoted = crewhausArgv().map((word) => `'${word.replaceAll("'", "'\\''")}'`);
    writeFileSync(join(bin, "crewhaus"), `#!/bin/sh\nexec ${quoted.join(" ")} "$@"\n`);
    chmodSync(join(bin, "crewhaus"), 0o755);
    const made = await runCrewhaus(harnessDir, env, "hello");
    if (made.exitCode !== 0) {
      throw new Error(`crewhaus run exited ${made.exitCode}:\n${made.stdout}\n${made.stderr}`);
    }
    const rows = readPage(runsLedger(harnessDir), { limit: 100 }).items.map((item) => item.record);
    const run = rows
      .map((row) => row["id"])
      .find((id): id is string => typeof id === "string" && CANONICAL.test(id));
    if (run === undefined) throw new Error(`crewhaus run recorded no run: ${JSON.stringify(rows)}`);
    const entry = openHangarRegistry({ root: join(sandbox, "registry"), env })
      .list()
      .find((row) => row.specName === "inspect-replay");
    if (entry === undefined) throw new Error("the run did not register its harness");
    const hangar = await spawnHangar(env, sandbox);
    scope.defer(async () => {
      await hangar.stop();
    });
    const session = await scope.session(hangar.home);
    const { page } = session;
    const out: string[] = [];
    const asked = model.count();

    // Play back: only timeline pages are read, and the model hears nothing.
    await openInspector(page, `${entry.id}/run/${run}`, "timeline");
    await waitFor(page, '[role="tabpanel"] .it-entry', "the run's timeline");
    const requests: string[] = [];
    page.on("request", (request) => {
      const { pathname } = new URL(request.url());
      if (pathname.startsWith("/api/")) requests.push(pathname);
    });
    await page
      .locator('[role="tabpanel"] .it-actions button', { hasText: "Play back" })
      .first()
      .click();
    await waitFor(page, ".it-playback-list li", "Play back's steps");
    const banner = await panelText(page);
    if (!banner.includes("Playing back what was recorded. Nothing runs again.")) {
      out.push("Play back does not say that nothing runs again");
    }
    await page.getByRole("button", { name: "Step", exact: true }).click();
    await page.getByRole("button", { name: "Play back", exact: true }).click();
    await page.waitForFunction(
      () => document.querySelector('.it-playback-list [aria-current="step"]') !== null,
    );
    await page.waitForTimeout(1500); // let it play a few steps: a wait, not an assertion
    const pause = page.getByRole("button", { name: "Pause", exact: true });
    if (await pause.isVisible()) await pause.click();
    if (requests.length === 0) out.push("Play back read nothing, so its reads were not checked");
    const other = requests.filter((path) => path !== `/api/v1/runs/${run}/timeline`);
    if (other.length > 0)
      out.push(`Play back asked Home for more than timeline pages: ${other.join(", ")}`);
    if (model.count() !== asked)
      out.push(`Play back asked the model ${model.count() - asked} time(s)`);
    await page.getByRole("button", { name: "Stop playing back" }).click();

    // Run again: a new run, which asks the model again.
    await chooseTab(page, "Summary", ".it-actions");
    const offered = page.locator(".it-run-again button");
    if ((await offered.count()) === 0) {
      const why = await page.locator(".it-run-again").innerText();
      throw new Error(`Run again is not offered for this cli harness: "${why}"`);
    }
    await offered.click();
    await waitFor(page, "dialog[open] .it-equivalents", "the Run again dialog");
    const words = await page.locator("dialog[open] .modal-body > p").first().innerText();
    if (!words.startsWith("Run again as a new run? It starts fresh with the same request.")) {
      out.push(`the Run again dialog says "${words}"`);
    }
    // Home answers `runs.create` once the new run's job has started, and the dialog says
    // "Starting…" until then: the wait is on that answer, bounded by the journey's own budget.
    const created = `/api/v1/harnesses/${entry.id}/runs`;
    const answered = page.waitForResponse(
      (r) => r.request().method() === "POST" && new URL(r.url()).pathname === created,
      { timeout: 90_000 },
    );
    const clicked = Date.now();
    await page.locator("dialog[open] .modal-actions button.btn-primary").click();
    const dialogSays = () =>
      page
        .locator("dialog[open] .it-status")
        .innerText({ timeout: 1_000 })
        .catch(() => "(no dialog open)");
    const response = await answered.catch(async (err: unknown) => {
      throw new Error(
        `Run again: Home did not answer runs.create in ${Date.now() - clicked} ms; the dialog says "${await dialogSays()}" (${String(err)})`,
      );
    });
    const tookMs = Date.now() - clicked;
    // A slow answer passes, but says so in the log: it is Home's latency, not the view's.
    if (tookMs > 10_000) console.info(`inspect-replay: runs.create answered in ${tookMs} ms`);
    const answer = (await response.json().catch(() => null)) as {
      run?: { id?: unknown };
    } | null;
    const fresh = answer?.run?.id;
    if (response.status() !== 202 || typeof fresh !== "string" || !CANONICAL.test(fresh)) {
      throw new Error(
        `Run again: runs.create answered ${response.status()} in ${tookMs} ms, naming run ${JSON.stringify(fresh ?? null)}; the dialog says "${await dialogSays()}"`,
      );
    }
    if (fresh === run) out.push(`Run again answered with the run it repeats, ${run}`);
    // The view opens the run Home named, as soon as it is named.
    await page
      .waitForFunction((id) => decodeURIComponent(location.hash).includes(`/run/${id}`), fresh, {
        timeout: 10_000,
      })
      .catch(async () => {
        const at = decodeURIComponent(await page.evaluate(() => location.hash));
        throw new Error(
          `Run again: runs.create answered ${fresh} in ${tookMs} ms, but the view is at ${at}`,
        );
      });
    await waitFor(page, '[role="tabpanel"] .it-summary', "the new run's summary");
    const summary = await panelText(page);
    if (!summary.includes(`Run again of run ${run}`))
      out.push("the new run does not say which run it repeats");
    // A wait for the new run's job to reach the model, not an assertion on time.
    for (let waited = 0; model.count() === asked && waited < 90_000; waited += 500) {
      await Bun.sleep(500);
    }
    if (model.count() === asked) {
      const state = await v1Read(page, `/api/v1/runs/${fresh}?harness=${entry.id}`);
      out.push(`the new run did not ask the model: ${JSON.stringify(state?.body ?? null)}`);
    }
    session.assertClean();
    if (out.length > 0) throw new Error(`inspect, play back and run again:\n  ${out.join("\n  ")}`);
  },
};
