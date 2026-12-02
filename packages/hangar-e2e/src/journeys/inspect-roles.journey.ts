/**
 * Who sees what of a run:
 *
 * - a service token that may read the harness but not its content sees that the run
 *   happened (its summary, with content left out and said so) and is refused its Why;
 * - an invited viewer sees the content, and is told raw records are for owners;
 * - the owner sees the raw lines, with the model's thinking labelled where it is, and
 *   thinking appears in no other view.
 *
 * The token is minted on this journey's throwaway Home as its owner, through the access
 * records' own library (a service is created with its first token, which no API call
 * does), with `h.read` and without the content right. Its secret is kept in memory only:
 * never printed or written.
 */
import { loadAccessSnapshot, openAccess } from "@crewhaus/access-control";
import { THINKING_CANARY } from "../seed/inspect";
import { waitFor } from "./a11y-states";
import { inviteLink } from "./access-invite";
import { chooseTab, openInspector, panelText } from "./inspect-shared";
import type { Journey } from "./journey";

/** Mint a read-only service token on Home's root as its owner; answers its secret, held in memory. */
async function mintReader(hangarRoot: string, harness: string): Promise<string> {
  const read = loadAccessSnapshot(hangarRoot);
  if (read.state !== "present" || read.snapshot.owner === undefined) {
    throw new Error("Home has no owner to mint a token as");
  }
  const done = await openAccess(hangarRoot).mintServiceToken(
    { principal: read.snapshot.owner },
    { service: "inspect-reader", permissions: ["h.read"], harnesses: [harness] },
  );
  if (!done.ok) throw new Error(`the token was not minted: ${done.reason}`);
  return done.result.secret;
}

export const inspectRoles: Journey = {
  id: "inspect-roles",
  shard: "smoke",
  proves:
    "A service token with h.read and no content right reads a run's summary with its content left out and said so, and is refused its Why; an invited viewer sees the content and is told raw records are for owners; the owner sees raw lines with model thinking labelled, and thinking is in no other view.",
  run: async (scope) => {
    const fleet = await scope.fleet({ seed: "inspect-roles", shapes: ["cli"], inspect: true });
    const [harness] = fleet.harnesses;
    const run = harness?.inspectRunId;
    if (harness === undefined || run === undefined) throw new Error("the fleet has no inspect run");
    const home = scope.home(fleet);
    const owner = await scope.session(home);
    const out: string[] = [];

    // A service token: h.read on this harness, no content right.
    const secret = await mintReader(home.hangarRoot, harness.id);
    const read = async (path: string) => {
      const res = await fetch(`${home.url}${path}`, {
        headers: {
          authorization: `Bearer ${secret}`,
          "CrewHaus-Protocol": "crewhaus.hangar.v1",
        },
      });
      return { status: res.status, body: (await res.json()) as Record<string, unknown> };
    };
    const summary = await read(`/api/v1/runs/${run}/inspect?harness=${harness.id}`);
    if (summary.status !== 200) out.push(`the token's summary answered ${summary.status}`);
    if (JSON.stringify(summary.body["hidden"]) !== '["content"]') {
      out.push(
        `the token's summary does not say content was left out: ${JSON.stringify(summary.body["hidden"])}`,
      );
    }
    const reasons = ((summary.body["gaps"] as Array<{ reason: string }> | undefined) ?? []).map(
      (g) => g.reason,
    );
    if (!reasons.includes("no-access"))
      out.push(`the token's summary names no no-access gap: ${reasons}`);
    if (summary.body["asked"] !== undefined) out.push("the token's summary carries what was asked");
    const tool = harness.inspect?.mainToolSpan ?? "";
    const why = await read(`/api/v1/runs/${run}/why/tool:${tool}?harness=${harness.id}`);
    const needs = (why.body["error"] as { needs?: string } | undefined)?.needs;
    if (why.status !== 403 || needs !== "h.read.content") {
      out.push(`the token's Why answered ${why.status}, needing ${needs}`);
    }

    // An invited viewer: the content, and the owners-only words on Raw.
    const viewer = await scope.session(home, {
      invite: { link: await inviteLink(owner, "viewer", harness.id), name: "Vee" },
      // Home refuses a viewer the raw lines: that refusal is this journey's to check.
      expectedStatuses: [{ pathname: `/api/v1/runs/${run}/raw`, status: 403 }],
    });
    await openInspector(viewer.page, `${harness.id}/run/${run}`);
    await waitFor(viewer.page, '[role="tabpanel"] .it-summary', "the viewer's summary");
    const seen = await panelText(viewer.page);
    if (!seen.includes("How do I export my data?"))
      out.push("a viewer does not see what was asked");
    await chooseTab(viewer.page, "Raw records", ".it-refusal");
    const raw = await panelText(viewer.page);
    if (!raw.includes("Raw records are for this harness's owners.")) {
      out.push(`a viewer's Raw says "${raw}"`);
    }
    if ((await viewer.page.locator('[role="tabpanel"] button').count()) !== 0) {
      out.push("a viewer's refused Raw offers a button to try again");
    }
    if ((await viewer.page.content()).includes(THINKING_CANARY)) {
      out.push("the model's thinking reached a viewer's page");
    }

    // The owner: raw lines, thinking labelled where it is.
    await openInspector(owner.page, `${harness.id}/run/${run}`, "raw");
    await waitFor(owner.page, '[role="tabpanel"] .it-raw-line', "the owner's raw lines");
    const ownerRaw = await panelText(owner.page);
    if (!ownerRaw.includes("Raw records, masked.")) out.push("the raw view has no banner");
    const labels = await owner.page.locator(".it-thinking").allInnerTexts();
    if (!labels.some((label) => /^Model thinking at payload\.content\[0\]$/.test(label.trim()))) {
      out.push(`the thinking block is not labelled at its place: ${JSON.stringify(labels)}`);
    }
    if (!ownerRaw.includes(THINKING_CANARY))
      out.push("the owner's raw view does not show the thinking");
    for (const [tab, ready] of [
      ["Summary", ".it-summary"],
      ["Timeline", ".it-entry"],
    ] as const) {
      await chooseTab(owner.page, tab, ready);
      if ((await panelText(owner.page)).includes(THINKING_CANARY)) {
        out.push(`the model's thinking shows in ${tab}`);
      }
    }
    owner.assertClean();
    viewer.assertClean();
    if (out.length > 0) throw new Error(`inspect, roles:\n  ${out.join("\n  ")}`);
  },
};
