/**
 * Clearing what a harness is in the middle of: a list first, nothing moves when the list is no
 * longer true, and what was moved comes back byte for byte.
 */
import { join } from "node:path";
import { createContinuityStore } from "@crewhaus/continuity-store";
import { routeFor } from "../console-routes";
import { digestTree } from "../seed/fleet";
import { accessible, waitFor } from "./a11y-states";
import type { Journey } from "./journey";
import { inDialog } from "./knowledge-states";

const LATE = "A plan made meanwhile";

export const knowledgeClear: Journey = {
  id: "knowledge-clear",
  shard: "smoke",
  proves:
    "A plan written after the list was shown refuses the clear and moves nothing; the new list names it, a second press moves everything to the trash, and Restore brings every byte back; the dialog has no axe violation and does not scroll sideways at 320 px.",
  run: async (scope) => {
    const fleet = await scope.fleet({ seed: "knowledge-clear", shapes: ["cli"], knowledge: true });
    const [harness] = fleet.harnesses;
    if (harness === undefined) throw new Error("the fleet has no harness");
    const state = join(harness.dir, ".crewhaus", "state");
    const session = await scope.session(scope.home(fleet), {
      expectedStatuses: [
        { pathname: `/api/v1/harnesses/${harness.id}/knowledge/working/clear`, status: 412 },
      ],
    });
    const { page } = session;
    const out: string[] = [];
    await session.visit(routeFor("#/h/:id/knowledge/memory", harness));
    await page.getByRole("button", { name: "Clear working memory…" }).click();
    await inDialog(page, "See what would move").click();
    const files = page.locator("dialog.know-dialog .know-files li");
    await files.first().waitFor();
    const listed = await files.count();
    await accessible(page, "what a clear would move", out);

    const store = createContinuityStore({
      specName: harness.specName,
      rootDir: state,
    });
    const late = await store.createPlan({ title: LATE, steps: ["One"] });
    const before = digestTree(state);
    await inDialog(page, "Move to the trash").click();
    await page
      .locator("dialog.know-dialog .know-status", { hasText: "Something changed" })
      .waitFor();
    if (digestTree(state) !== before) out.push("the refused clear moved something");
    if ((await files.count()) !== listed + 1) {
      out.push(`the new list names ${await files.count()} files, after ${listed}`);
    }
    await inDialog(page, "Move to the trash").click();
    await inDialog(page, "Restore").waitFor();
    await accessible(page, "what was cleared", out);
    if ((await store.getPlan(late.id)) !== null) out.push("the second press moved nothing");
    await inDialog(page, "Restore").click();
    await waitFor(page, `.know-row:has-text("${LATE}")`, "the plan that came back");
    if (digestTree(state) !== before) out.push("Restore did not bring every byte back");
    session.assertClean();
    if (out.length > 0) throw new Error(`clearing:\n  ${out.join("\n  ")}`);
  },
};
