/**
 * A harness that keeps its wiki in Thredz: the copy in its folder can't be edited as if it were
 * the one it reads, the page says which key and which space it uses and what each reaches, and
 * an article written here while Thredz was away goes there once. No response holds a key.
 */
import { fakeThredz } from "service-fakes";
import { routeFor } from "../console-routes";
import { responseRecorder, unreadResponses, whereReceived } from "../responses";
import { accessible, waitFor } from "./a11y-states";
import type { Journey } from "./journey";
import { inDialog } from "./knowledge-states";

export const knowledgeThredz: Journey = {
  id: "knowledge-thredz",
  shard: "smoke",
  proves:
    "On a harness that keeps its wiki in Thredz, a local copy offers no Edit and says why; the Thredz page names the crew's key and a role's, each space, and what each reaches, with the reason where it reaches nothing, as text; an article saved here while Thredz was away is added there by one call; no response the browser received holds a key; no page has an axe violation or scrolls sideways at 320 px.",
  run: async (scope) => {
    const thredz = fakeThredz({
      workspace: {
        spaces: ["notes"],
        articles: [{ slug: "opening-hours", title: "Opening hours", body: "Nine to five.\n" }],
      },
    });
    scope.defer(() => thredz.stop());
    // Built from parts, and only ever sent to the loopback fake.
    const keys = ["crew", "writer"].map((who) => ["thz", "e2e", `${who}0123456789`].join("_"));
    const fleet = await scope.fleet({
      seed: "knowledge-thredz",
      shapes: ["crew"],
      knowledge: true,
      specExtra: [
        "thredz:",
        "  api_key: $THREDZ_API_KEY",
        `  base_url: ${thredz.baseUrl}`,
        "  roles:",
        "    writer:",
        "      api_key: $THREDZ_WRITER_KEY",
        "      space: notes",
      ].join("\n"),
      envLines: [`THREDZ_API_KEY=${keys[0]}`, `THREDZ_WRITER_KEY=${keys[1]}`],
    });
    const [harness] = fleet.harnesses;
    const seed = harness?.knowledge;
    if (harness === undefined || seed === undefined) throw new Error("the fleet has no knowledge");
    const recorder = responseRecorder();
    const session = await scope.session(scope.home(fleet), {
      onResponse: recorder.observe,
      onStreamFrames: recorder.observeFrames,
    });
    const { page } = session;
    const out: string[] = [];

    await session.visit(`${routeFor("#/h/:id/knowledge/wiki", harness)}/${seed.articleSlug}`);
    await waitFor(page, ".know-offers", "what the copy offers");
    const offers = await page.locator(".know-offers").innerText();
    if ((await page.getByRole("button", { name: "Edit" }).count()) !== 0) {
      out.push("the copy can be edited");
    }
    if (!offers.includes("does not read this copy")) out.push(`the copy says: ${offers}`);

    await session.visit(routeFor("#/h/:id/knowledge/thredz", harness));
    await waitFor(page, ".know-key table tbody tr", "what each key reaches");
    const reach = await page.locator(".know-key").allInnerTexts();
    if (reach.length !== 2) out.push(`${reach.length} keys are shown`);
    if (!reach[0]?.includes("The crew's key")) out.push(`the first key reads: ${reach[0]}`);
    if (!/Role writer[\s\S]*Space notes/.test(reach[1] ?? "")) out.push(`the second: ${reach[1]}`);
    const held = page.locator(".know-key tbody tr", { hasText: "Keys" }).first();
    const why = await held.locator("td").allInnerTexts();
    if (why[0] !== "No" || (why[2] ?? "").length < 10) {
      out.push(`a key with no admin rights says: ${why.join(" | ")}`);
    }
    if ((await page.locator(".know-key :is(button, input, select)").count()) !== 0) {
      out.push("a control stands in the table of what a key reaches");
    }
    await accessible(page, "the Thredz page", out);

    // One article was written here while Thredz was away: it goes there once.
    await session.visit(routeFor("#/h/:id/knowledge", harness));
    await accessible(page, "the Summary", out);
    const row = page.locator(".project-row", { hasText: "Billing questions" });
    await row.getByRole("button", { name: "Save to Thredz…" }).click();
    await inDialog(page, "Save to Thredz").click();
    await page.locator("dialog.know-dialog").waitFor({ state: "detached" });
    const sent = thredz.calls().filter((c) => c.method === "POST" && c.path === "/wiki/articles");
    if (sent.length !== 1) out.push(`${sent.length} articles were sent`);
    const there = thredz.article(seed.articleSlug);
    if (there?.version !== 1 || !there.body.includes("within one day")) {
      out.push(`Thredz holds ${JSON.stringify(there)}`);
    }

    session.assertClean();
    const responses = await recorder.received();
    const unread = unreadResponses(responses);
    if (unread.length > 0) out.push(`these responses went unread: ${unread.join(", ")}`);
    // The search that finds nothing below can find something: a role's name is in the answer.
    if (whereReceived(responses, "role:writer").length === 0) out.push("the keys were not read");
    for (const key of keys) {
      const leaks = whereReceived(responses, key);
      if (leaks.length > 0) out.push(`a key reached the browser: ${leaks.join(", ")}`);
    }
    if (out.length > 0) throw new Error(`a wiki in Thredz:\n  ${out.join("\n  ")}`);
  },
};
