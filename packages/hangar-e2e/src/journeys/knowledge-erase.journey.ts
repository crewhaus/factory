/**
 * Deleting something about a person: it is marked first, a dry run says what goes and what
 * stays, the harness's name has to be typed, and then it is in no file of the harness.
 */
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { createMemoryStore } from "@crewhaus/memory-store";
import { routeFor } from "../console-routes";
import { accessible, waitFor } from "./a11y-states";
import type { Journey } from "./journey";
import { inDialog, openRow } from "./knowledge-states";

/** Every file under `dir` that holds `words`, by its path. */
function holding(dir: string, words: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .filter((path) => readFileSync(path, "latin1").includes(words));
}

export const knowledgeErase: Journey = {
  id: "knowledge-erase",
  shard: "smoke",
  proves:
    "A fact marked as personal data is shown under another id, and only then offers its deletion; the dry run names what goes and what stays; a wrong name leaves no button to press; the right one deletes it, its words are in no file of the harness, and the page names what stays; no dialog has an axe violation or scrolls sideways at 320 px.",
  run: async (scope) => {
    const fleet = await scope.fleet({ seed: "knowledge-erase", shapes: ["cli"], knowledge: true });
    const [harness] = fleet.harnesses;
    if (harness === undefined) throw new Error("the fleet has no harness");
    // Built from parts, so what finds it finds the fact and not this file.
    const marker = ["lives", "at", "Elm", "Street", "e2e"].join("-");
    const words = `The customer ${marker}.`;
    await createMemoryStore({
      specName: harness.specName,
      rootDir: join(harness.dir, ".crewhaus", "memories"),
    }).remember(words);
    if (holding(harness.dir, marker).length === 0) throw new Error("the fact is in no file");
    const session = await scope.session(scope.home(fleet));
    const { page } = session;
    const out: string[] = [];
    const memory = routeFor("#/h/:id/knowledge/memory", harness);
    await session.visit(memory);
    await openRow(page, marker);
    const panel = page.locator('[role="tabpanel"]');
    const inspected = () =>
      page.evaluate(() =>
        new URLSearchParams(globalThis.location.hash.split("?")[1]).get("inspect"),
      );
    const offer = (kind: string) => panel.locator(`button[data-focus^="${kind}-"]`);
    const erase = offer("erase");
    if ((await erase.count()) !== 0) {
      out.push("a fact nobody marked can be deleted");
    }
    const was = await inspected();
    await offer("mark").click();
    await inDialog(page, "Mark it").click();
    await erase.waitFor();
    if ((await inspected()) === was) out.push("the marked fact is shown under its old id");
    if ((await panel.innerText()).includes(marker))
      out.push("the marked fact still shows its words");
    await accessible(page, "the marked fact", out);

    await erase.click();
    await inDialog(page, "See what it would delete").click();
    await waitFor(page, 'dialog.know-dialog h3:text-is("Will delete")', "the dry run");
    await accessible(page, "the dry run", out);
    const name = page.locator('dialog.know-dialog input[type="text"]');
    await name.fill("someone-else");
    if (await inDialog(page, "Delete it").isVisible()) out.push("a wrong name can go on");
    await name.fill(harness.specName);
    await inDialog(page, "Delete it").click();
    await waitFor(page, 'dialog.know-dialog h3:text-is("Still there")', "what stays");
    const said = await page.locator("dialog.know-dialog").innerText();
    if (!said.includes("Deleted.") || !said.includes("Backups you made.")) {
      out.push(`the result says: ${said}`);
    }
    await accessible(page, "what stays", out);
    const left = holding(harness.dir, marker);
    if (left.length > 0) out.push(`its words are still in ${left.join(", ")}`);
    await inDialog(page, "Close").click();
    await page.locator("aside.inspector").waitFor({ state: "detached" });
    const focus = await page.evaluate(() => document.activeElement?.tagName ?? "");
    if (focus === "BODY" || focus === "") out.push("closing it lost the reader's place");
    session.assertClean();
    if (out.length > 0) throw new Error(`deleting:\n  ${out.join("\n  ")}`);
  },
};
