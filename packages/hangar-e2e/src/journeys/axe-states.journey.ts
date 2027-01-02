/**
 * A route's first paint is not its whole UI. This sweeps the screens' other
 * states — every overlay, the header's lists, a section's sub-view list, an
 * inbox verdict to confirm, an item put off, given to someone or discussed, a
 * filtered digest, an open disclosure, each panel of the older memory tools and of
 * the Thredz screen, each view of something a harness knows and the dialogs that change it,
 * a search with results and with none, New harness's build, rehearsal and activation, the harness list under
 * each Readability choice, and every
 * Quality view empty, populated (a failing case's page included) and refused,
 * and the Quality index not comparable — with the same matrix and the same verdict as the first-paint
 * sweep: any violation fails.
 *
 * Its rows are `<template>><state>`, written to their own artifact
 * (`axe-states-report.json`).
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AXE_TAGS, runAxe } from "../a11y/axe";
import { rowKey, sortReport } from "../a11y/baseline";
import { GATE_THEMES, GATE_WIDTHS, gateMessage, gateVerdict } from "../a11y/gate";
import {
  type ScreenState,
  a11yFleet,
  enterState,
  mockRefusals,
  qualityExpectedStatuses,
  screenStates,
} from "./a11y-states";
import { creationStates } from "./creation-states";
import type { Journey } from "./journey";
import { knowledgeStates } from "./knowledge-states";

/** Every state swept, in the order one tab goes through them: the last ones sign it out. */
export const sweptStates = (
  harness: Parameters<typeof screenStates>[0] & Parameters<typeof knowledgeStates>[0],
): readonly ScreenState[] => [
  ...creationStates(harness),
  ...knowledgeStates(harness),
  ...screenStates(harness),
];

export const axeStates: Journey = {
  id: "axe-states",
  shard: "axe",
  // Every state in two themes at two widths, the Quality views' mocked ones reloading.
  deadlineMs: 600_000,
  proves:
    "Every overlay and state of the screens — the dialogs, the command menu, the header's Help, Settings and Menu lists, a section's sub-view list, the tooltip, an inbox verdict to confirm, an item put off, given to someone or discussed, a filtered digest, every memory and Thredz panel, every view of something a harness knows with a correction, a clear and a deletion before they are made, a list its filters empty, a search with results and with none, what each Thredz key reaches, New harness building, rehearsed and activated, each Readability choice, and every Quality view empty, populated and refused, and the Quality index not comparable — has no axe violation in either theme at either width.",
  run: async (scope) => {
    const world = await a11yFleet(scope, "axe-states");
    if (world.harness.knowledge === undefined) throw new Error("the fleet knows nothing to show");
    const states = sweptStates(world.harness);
    const rows: Record<string, Record<string, number>> = {};
    const samples: Record<string, Readonly<Record<string, readonly string[]>>> = {};
    const notRun: string[] = [];
    const strays: string[] = [];
    let version = "";
    for (const theme of GATE_THEMES) {
      for (const width of GATE_WIDTHS) {
        const session = await scope.session(world.home, {
          label: `axe-states-${theme}-${width}`,
          theme,
          viewport: { width, height: 800 },
          expectedStatuses: [...world.expectedStatuses, ...qualityExpectedStatuses(world.harness)],
        });
        await mockRefusals(session.page, world.harness.id);
        for (const state of states) {
          await enterState(session, state);
          // A value that was never there, drawn as a word, is a broken state too.
          const stray = /^(null|undefined|\[object Object\])$/m.exec(
            await session.page.locator("body").innerText(),
          );
          if (stray !== null) {
            strays.push(`${state.template}>${state.state} ${theme} ${width}: "${stray[0]}"`);
          }
          const result = await runAxe(session.page);
          await state.leave?.(session.page);
          version = result.version;
          const template = `${state.template}>${state.state}`;
          if (result.passes === 0) notRun.push(`${template} ${theme} ${width}`);
          rows[rowKey(template, theme, width)] = { ...result.violations };
          samples[rowKey(template, theme, width)] = result.samples;
        }
        session.assertClean();
        await session.close();
      }
    }
    const report = sortReport({ schema: 1, axe: version, tags: [...AXE_TAGS], rows });
    const artifacts = process.env["HANGAR_E2E_ARTIFACTS"];
    if (artifacts !== undefined && artifacts !== "") {
      mkdirSync(artifacts, { recursive: true });
      writeFileSync(
        join(artifacts, "axe-states-report.json"),
        `${JSON.stringify(report, null, 2)}\n`,
      );
    }
    if (notRun.length > 0) throw new Error(`axe did not run on: ${notRun.join(", ")}`);
    if (strays.length > 0)
      throw new Error(`a state shows a missing value:\n  ${strays.join("\n  ")}`);
    const verdict = gateVerdict(
      report,
      states.map((state) => `${state.template}>${state.state}`),
    );
    if (verdict.failures.length > 0 || verdict.missing.length > 0) {
      throw new Error(gateMessage(verdict, samples));
    }
  },
};
