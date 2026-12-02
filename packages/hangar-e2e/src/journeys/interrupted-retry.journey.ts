/**
 * Interrupted and retried, in a browser: a managed harness's run that was interrupted is
 * listed under Runs › Stopped short with its words, [Retry] and the command that does the
 * same. Reached by the keyboard alone, [Retry] starts exactly one new run linked to it by
 * `attemptOf`, focus lands on the list's heading, and the run is not offered again. The
 * list has no axe violation in either theme, and at 320 px the page never scrolls sideways.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { mintRunId } from "@crewhaus/control-contract";
import { append, controlPaths, readPage, runsLedger } from "@crewhaus/control-records";
import type { Page } from "playwright";
import { runAxe } from "../a11y/axe";
import { reflowFinding } from "../a11y/reflow";
import { routeFor } from "../console-routes";
import type { Journey } from "./journey";

/** Axe over the page, failing with each rule and where it hit. */
export async function axeClean(page: Page, where: string): Promise<void> {
  const result = await runAxe(page);
  if (result.passes === 0) throw new Error(`axe did not run on ${where}`);
  const hits = Object.entries(result.violations);
  if (hits.length > 0) {
    const named = hits.map(([rule, n]) => `${rule} (${n}): ${result.samples[rule]?.join(", ")}`);
    throw new Error(`axe found violations on ${where}:\n  ${named.join("\n  ")}`);
  }
}

/** Press Tab until the focused element is a button named `name`, or give up. */
export async function tabTo(page: Page, name: string, max = 300): Promise<void> {
  for (let i = 0; i < max; i++) {
    await page.keyboard.press("Tab");
    const at = await page.evaluate(() => {
      const node = document.activeElement;
      return node instanceof HTMLButtonElement ? (node.textContent ?? "").trim() : "";
    });
    if (at === name) return;
  }
  throw new Error(`Tab never reached a "${name}" button`);
}

export const interruptedRetry: Journey = {
  id: "interrupted-retry",
  shard: "axe",
  proves:
    "An interrupted run is listed under Stopped short with its words, Retry and its command; Retry, reached and pressed by the keyboard alone, starts one run linked by attemptOf and moves focus to the list's heading, and the list is axe-clean in both themes and reflows at 320 px.",
  run: async (scope) => {
    const fleet = await scope.fleet({ seed: "interrupted-retry", shapes: ["managed"] });
    const [harness] = fleet.harnesses;
    if (harness === undefined) throw new Error("the fleet has no harness");
    // A compiled managed bundle, so a retry can queue for its daemon.
    mkdirSync(join(harness.dir, "dist"), { recursive: true });
    writeFileSync(join(harness.dir, "dist", "daemon.ts"), "// bundle\n");
    writeFileSync(
      join(harness.dir, "dist", "package.json"),
      JSON.stringify({
        name: "crewhaus-compiled-bundle",
        crewhaus: { specHash: "x", compiledWith: "0.9.0" },
      }),
    );
    // A run the daemon was carrying when it stopped, its request kept.
    const run = mintRunId();
    const at = new Date().toISOString();
    for (const row of [
      { state: "queued", tenant: "home", by: "sys:reconcile" },
      { state: "running", tenant: "home" },
      { state: "interrupted", tenant: "home" },
    ]) {
      const written = append(runsLedger(harness.dir), {
        id: run,
        at,
        trigger: { kind: "api" },
        ...row,
      });
      if (!written.ok) throw new Error(written.reason);
    }
    const inputs = join(harness.dir, controlPaths(harness.dir).inputsDir);
    mkdirSync(inputs, { recursive: true });
    writeFileSync(
      join(inputs, `${run}.json`),
      `${JSON.stringify({ v: 1, run, input: "Brief." })}\n`,
    );

    const home = scope.home(fleet);
    const route = routeFor("#/h/:id/work/runs", harness);
    const item = ".recovery-item";

    // Light theme: the list's words, its twin, axe at both widths, and reflow.
    const light = await scope.session(home, {
      theme: "light",
      viewport: { width: 1280, height: 800 },
    });
    await light.visit(route);
    await light.page.locator(item).first().waitFor({ timeout: 15_000 });
    const words = (await light.page.locator(item).first().textContent()) ?? "";
    if (!words.includes("Interrupted when the daemon stopped. Nothing ran twice.")) {
      throw new Error(`the stopped-short row says "${words}"`);
    }
    const twin = await light.page
      .locator(`${item} code.twin-cmd`)
      .filter({ hasText: `crewhaus runs retry ${run} --harness ${harness.id}` })
      .count();
    if (twin !== 1) throw new Error("the Retry button shows no command-line twin");
    await axeClean(light.page, "Stopped short (light, 1280 px)");
    const wide = await reflowFinding(light.page);
    if (wide !== undefined) throw new Error(`Stopped short at 320 px: ${wide.detail}`);
    await axeClean(light.page, "Stopped short (light, 320 px)");

    // Dark theme, keyboard only: Tab to Retry, press Enter.
    const dark = await scope.session(home, {
      theme: "dark",
      viewport: { width: 1280, height: 800 },
    });
    await dark.visit(route);
    await dark.page.locator(item).first().waitFor({ timeout: 15_000 });
    await axeClean(dark.page, "Stopped short (dark, 1280 px)");
    await tabTo(dark.page, "Retry");
    await dark.page.keyboard.press("Enter");
    await dark.page.waitForFunction(() => document.activeElement?.id === "recovery-title", null, {
      timeout: 15_000,
    });
    const attempts = readPage(runsLedger(harness.dir), { limit: 512 }).items.filter(
      (line) => line.record["attemptOf"] === run,
    );
    if (attempts.length !== 1) {
      throw new Error(`Retry wrote ${attempts.length} rows linked to the run, not 1`);
    }
    if ((await dark.page.getByRole("button", { name: "Retry" }).count()) !== 0) {
      throw new Error("the retried run is offered Retry again");
    }
    await axeClean(dark.page, "Stopped short after a retry (dark)");
    const narrow = await reflowFinding(dark.page);
    if (narrow !== undefined) throw new Error(`Stopped short at 320 px: ${narrow.detail}`);
  },
};
