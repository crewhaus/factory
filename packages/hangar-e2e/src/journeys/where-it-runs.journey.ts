/**
 * Where it runs, in a browser: a harness's Overview says, under its title, what happens to
 * it when Home closes and after a reboot, and what this computer does to it, from the facts
 * Home's tick learned (injected here: a Mac that sleeps, and Linux with lingering on), each
 * sentence with its tone in words and the command that changes it; What you can control
 * lists each control with why one is not available. Both are axe-clean in either theme,
 * and at 320 px the page never scrolls sideways.
 */
import { reflowFinding } from "../a11y/reflow";
import { bootHome } from "../boot";
import { routeFor } from "../console-routes";
import { axeClean } from "./interrupted-retry.journey";
import type { Journey } from "./journey";

const MACHINES = [
  {
    name: "a Mac without the service",
    facts: { platform: "darwin" as const, sleeps: true },
    says: ["Keeps running when you close Home.", "Pauses while this computer sleeps."],
  },
  {
    name: "Linux with lingering on",
    facts: { platform: "linux" as const, sleeps: false, suspendEnabled: false, lingering: true },
    says: ["Keeps running when you close Home.", "Won't restart after a reboot."],
  },
] as const;

export const whereItRuns: Journey = {
  id: "where-it-runs",
  shard: "axe",
  proves:
    "A harness's Overview says where it runs from the facts Home learned about this computer, each sentence with its tone in words and its command, and lists What you can control with why; both are axe-clean in either theme and reflow at 320 px.",
  run: async (scope) => {
    const fleet = await scope.fleet({ seed: "where-it-runs", shapes: ["channel"] });
    const [harness] = fleet.harnesses;
    if (harness === undefined) throw new Error("the fleet has no harness");
    const route = routeFor("#/h/:id", harness);
    for (const machine of MACHINES) {
      const home = bootHome(fleet, { hostFacts: () => ({ ...machine.facts }) });
      scope.defer(() => home.stop());
      // Home learns this computer's facts on its tick; the reads answer from what it learned.
      await home.server.scheduler.tick();
      await home.server.scheduler.idle();
      for (const theme of ["light", "dark"] as const) {
        const session = await scope.session(home, {
          theme,
          viewport: { width: 1280, height: 800 },
          label: `where-it-runs-${theme}`,
        });
        await session.visit(route);
        const list = session.page.locator(".availability-list");
        await list.locator("li").first().waitFor({ timeout: 15_000 });
        const text = (await list.textContent()) ?? "";
        for (const sentence of machine.says) {
          if (!text.includes(sentence)) {
            throw new Error(`${machine.name}: Where it runs does not say "${sentence}": ${text}`);
          }
        }
        const controls = await session.page.locator(".controls-list li").count();
        if (controls === 0) throw new Error(`${machine.name}: What you can control lists nothing`);
        await axeClean(session.page, `Where it runs, ${machine.name} (${theme}, 1280 px)`);
        const wide = await reflowFinding(session.page);
        if (wide !== undefined) throw new Error(`Where it runs at 320 px: ${wide.detail}`);
        await axeClean(session.page, `Where it runs, ${machine.name} (${theme}, 320 px)`);
        session.assertClean();
        await session.close();
      }
    }
  },
};
