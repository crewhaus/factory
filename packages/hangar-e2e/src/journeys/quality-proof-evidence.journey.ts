/**
 * Proof evidence, claim by claim: a run's Why opens its proof, where each claim shows its
 * rung's word and the fixed line saying what that rung does not show, and an assumed
 * claim says what it assumes, on a harness with no build too. A crew harness with no build
 * says it can't be told yet whether proof checks run, and which command finds out; once
 * built, it says proof checks aren't wired for it, on its Quality header and on a run's
 * proof alike. A managed harness whose tenants root lies outside its folder says Home can't
 * read its proof records, built or not.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "playwright";
import { routeFor } from "../console-routes";
import { freshVisit, waitFor } from "./a11y-states";
import { openInspector } from "./inspect-shared";
import type { Journey } from "./journey";
import { RUNG_LIMITATIONS, plantQuality } from "./planted-evals";

const UNTOLD_NOTE = "It can't be told yet whether proof checks run.";
const FIND_OUT = "Run crewhaus compile to find out.";
const CREW_NOTE = "Proof checks aren't wired for crew harnesses yet.";
const OUTSIDE_NOTE =
  "Proof records are kept outside this harness's folder, so Home can't read them.";

/** The Quality header's text. */
async function headerText(page: Page): Promise<string> {
  await waitFor(page, ".quality-header .card-title + p", "the Quality header");
  return await page.locator(".quality-header").innerText();
}

export const qualityProofEvidence: Journey = {
  id: "quality-proof-evidence",
  shard: "smoke",
  proves:
    "Open proof on a run's Why lands on that run's proof evidence, where every claim shows its text, its rung's word and what that rung does not show, and an assumed claim says what it assumes; a crew harness with no build says it can't be told yet whether proof checks run and names the command that finds out, and once built says proof checks aren't wired, on its header and its run's proof; a managed harness whose proof records are kept outside its folder says so.",
  run: async (scope) => {
    const seed = "quality-proof-evidence";
    const fleet = await scope.fleet({
      seed,
      shapes: ["cli", "crew", "managed"],
      inspect: true,
      specExtra: "provability:\n  level: cited",
      // Outside every harness folder: only the managed harness reads it.
      envLines: [`CREWHAUS_TENANTS_ROOT=${scope.tempDir("hangar-e2e-tenants-")}`],
    });
    const byTarget = (target: string) => {
      const found = fleet.harnesses.find((h) => h.target === target);
      if (found?.inspect === undefined) throw new Error(`the fleet has no ${target} inspect run`);
      return { harness: found, inspect: found.inspect };
    };
    const cli = byTarget("cli");
    const crew = byTarget("crew");
    const managed = byTarget("managed");
    const planted = await plantQuality(cli.harness, {
      seed,
      proof: { sessionId: cli.inspect.evalSession },
    });
    const session = await scope.session(scope.home(fleet));
    const { page } = session;
    const out: string[] = [];

    // The eval run's answer, its Why open, as the inspector shows it.
    const h = cli.harness.id;
    await openInspector(page, `${h}/run/${cli.inspect.eval}`);
    await page.evaluate(
      ({ id, run, span }) => {
        globalThis.location.hash = `#/h/${id}/work/runs/${run}?inspect=${encodeURIComponent(`${id}/run/${run}`)}&inspect-tab=why&inspect-at=${encodeURIComponent(`answer:${span}`)}`;
      },
      { id: h, run: cli.inspect.eval, span: cli.inspect.evalAnswerSpan },
    );
    await waitFor(page, '[role="tabpanel"] .it-check', "the answer's checks");
    const proof = `${routeFor("#/h/:id/quality/proof", cli.harness)}/${cli.inspect.eval}`;
    const open = page.locator('[role="tabpanel"] a', { hasText: "Open proof" });
    if ((await open.count()) !== 1) out.push(`the Why has ${await open.count()} Open proof links`);
    await open.first().click();
    await page.waitForFunction((want) => globalThis.location.hash === want, proof, {
      timeout: 10_000,
    });
    await session.visit(proof);
    await waitFor(page, "ol.proof-claims > li", "the run's claims");
    const items = await page
      .locator("ol.proof-claims > li")
      .evaluateAll((lis) => lis.map((li) => (li as HTMLElement).innerText));
    if (items.length !== planted.claims.length) {
      out.push(`the proof lists ${items.length} claims, not ${planted.claims.length}`);
    }
    for (const claim of planted.claims) {
      const item = items.find((text) => text.includes(claim.text));
      if (item === undefined) {
        out.push(`no claim reads "${claim.text}"`);
        continue;
      }
      const [word, limitation] = RUNG_LIMITATIONS[claim.rung];
      if (!new RegExp(`(^|\\n)${word}\\b`).test(item)) {
        out.push(`the ${claim.rung} claim does not read "${word}": ${JSON.stringify(item)}`);
      }
      if (!item.includes(limitation)) {
        out.push(`the ${claim.rung} claim does not say "${limitation}"`);
      }
      if (claim.assumption !== undefined && !item.includes(`Assumes: ${claim.assumption}`)) {
        out.push(`the ${claim.rung} claim does not say what it assumes`);
      }
    }
    const assumed = items.filter((text) => text.includes("Assumes: ")).length;
    if (assumed !== 1) out.push(`${assumed} claims say what they assume, not 1`);

    // crew, with no build yet: nobody can tell, and the command that finds out is named.
    const crewQuality = routeFor("#/h/:id/quality", crew.harness);
    await session.visit(crewQuality);
    const unbuilt = await headerText(page);
    for (const words of [UNTOLD_NOTE, FIND_OUT]) {
      if (!unbuilt.includes(words)) {
        out.push(`the unbuilt crew harness's header does not say "${words}": ${unbuilt}`);
      }
    }
    for (const words of ["Proof checks on", "Proof checks run"]) {
      if (unbuilt.includes(words)) out.push(`the unbuilt crew harness's header says "${words}"`);
    }

    // A crew build, stamped as compile stamps one, so Home can tell what its shape runs.
    // A stand-in that never runs; 0.9.0 is the first release whose builds say so.
    const crewDist = join(crew.harness.dir, "dist");
    mkdirSync(crewDist, { recursive: true });
    writeFileSync(join(crewDist, "daemon.ts"), "// stand-in\n");
    writeFileSync(
      join(crewDist, "package.json"),
      `${JSON.stringify({
        name: "crewhaus-compiled-bundle",
        crewhaus: { specHash: "h", compiledWith: "0.9.0" },
      })}\n`,
    );
    // Built: not wired, on the header and on a run's proof.
    await freshVisit(session, crewQuality);
    if (!(await headerText(page)).includes(CREW_NOTE)) {
      out.push("the crew harness's header does not say proof checks aren't wired");
    }
    await session.visit(`${routeFor("#/h/:id/quality/proof", crew.harness)}/${crew.inspect.eval}`);
    await waitFor(page, 'section[aria-label="Proof evidence"] .empty-msg', "the crew run's proof");
    const crewProof = await page.locator('section[aria-label="Proof evidence"]').innerText();
    if (!crewProof.includes(CREW_NOTE)) {
      out.push(`the crew run's proof says ${JSON.stringify(crewProof)}`);
    }
    if ((await page.locator("ol.proof-claims").count()) !== 0) {
      out.push("the crew run's proof lists claims");
    }

    // managed: the tenants root is outside its folder.
    await session.visit(routeFor("#/h/:id/quality", managed.harness));
    if (!(await headerText(page)).includes(OUTSIDE_NOTE)) {
      out.push("the managed harness's header does not say its proof records are outside it");
    }

    session.assertClean();
    if (out.length > 0) throw new Error(`quality, proof evidence:\n  ${out.join("\n  ")}`);
  },
};
