import { join } from "node:path";
/**
 * Search tells nobody about what they may not see: a reader without the content right finds no
 * fact by its words, a member of one harness finds nothing of another, neither in a list nor in
 * a count, and the words somebody typed are in no address.
 */
import { loadAccessSnapshot, openAccess } from "@crewhaus/access-control";
import { createMemoryStore } from "@crewhaus/memory-store";
import { routeFor } from "../console-routes";
import type { SeededHarness } from "../seed/fleet";
import { accessible } from "./a11y-states";
import { inviteLink } from "./access-invite";
import type { Journey } from "./journey";
import { searchFor } from "./knowledge-states";

type Answer = { readonly total: number; readonly items: readonly unknown[] };

/** A service token that may search and read one harness, and not its content. Kept in memory. */
async function mintReader(hangarRoot: string, harness: string): Promise<string> {
  const read = loadAccessSnapshot(hangarRoot);
  if (read.state !== "present" || read.snapshot.owner === undefined) {
    throw new Error("Home has no owner to mint a token as");
  }
  const done = await openAccess(hangarRoot).mintServiceToken(
    { principal: read.snapshot.owner },
    { service: "knowledge-reader", permissions: ["home.read", "h.read"], harnesses: [harness] },
  );
  if (!done.ok) throw new Error(`the token was not minted: ${done.reason}`);
  return done.result.secret;
}

export const knowledgeSearchRoles: Journey = {
  id: "knowledge-search-roles",
  shard: "smoke",
  proves:
    "A reader without the content right finds no fact by its words and is given none of them; a member of one harness finds its facts, and of another harness's nothing, in the list, in the count or in the answer; the words typed are in no address, neither the page's nor a request's.",
  run: async (scope) => {
    const fleet = await scope.fleet({
      seed: "knowledge-search",
      shapes: ["cli", "channel"],
      knowledge: true,
    });
    const [mine, other] = fleet.harnesses as readonly [SeededHarness, SeededHarness];
    // One word in each harness that is nowhere else, built from parts.
    const word = (who: string): string => ["zanzibar", who].join("");
    for (const [harness, who] of [
      [mine, "mine"],
      [other, "other"],
    ] as const) {
      await createMemoryStore({
        specName: harness.specName,
        rootDir: join(harness.dir, ".crewhaus", "memories"),
      }).remember(`The code word is ${word(who)}.`);
    }
    const home = scope.home(fleet);
    const owner = await scope.session(home);
    const out: string[] = [];

    const secret = await mintReader(home.hangarRoot, mine.id);
    const ask = async (q: string): Promise<Answer & { text: string; status: number }> => {
      const res = await fetch(`${home.url}/api/v1/search`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${secret}`,
          "CrewHaus-Protocol": "crewhaus.hangar.v1",
          "content-type": "application/json",
        },
        body: JSON.stringify({ q }),
      });
      const text = await res.text();
      return { ...(JSON.parse(text) as Answer), text, status: res.status };
    };
    const names = await ask("getting started");
    if (names.status !== 200 || names.total === 0) {
      out.push(`a reader without content finds no name either: ${names.status} ${names.text}`);
    }
    for (const q of [word("mine"), word("other")]) {
      const found = await ask(q);
      if (found.total !== 0 || found.items.length !== 0 || found.text.includes(q)) {
        out.push(`a reader without content was told: ${found.text}`);
      }
    }

    const viewer = await scope.session(home, {
      invite: { link: await inviteLink(owner, "viewer", mine.id), name: "Vee" },
    });
    const { page } = viewer;
    const asked: string[] = [];
    page.on("request", (request) => asked.push(request.url()));
    await viewer.visit(routeFor("#/h/:id/knowledge/search", mine));
    await searchFor(page, word("mine"));
    const hit = page.locator(".know-row");
    await hit.first().waitFor();
    if ((await hit.count()) !== 1) out.push(`a member finds ${await hit.count()} of their own`);
    await accessible(page, "the search", out);
    await searchFor(page, word("other"));
    await page.getByText("Nothing here matches.").waitFor();
    const page2 = await page.locator("#view").innerText();
    if (!page2.includes("0 results.")) out.push("the count says there is more");
    if (page2.includes(other.specName)) out.push("the page names the other harness");
    // The whole of Home, asked as this member: still nothing.
    const everywhere = await page.evaluate(async (q) => {
      const session = sessionStorage.getItem("hangar.session");
      const res = await fetch("/api/v1/search", {
        method: "POST",
        headers: {
          "CrewHaus-Protocol": "crewhaus.hangar.v1",
          "content-type": "application/json",
          ...(session ? { authorization: `Bearer ${session}` } : {}),
        },
        body: JSON.stringify({ q }),
      });
      return await res.text();
    }, word("other"));
    if ((JSON.parse(everywhere) as Answer).total !== 0 || everywhere.includes(other.id)) {
      out.push(`a member of one harness was told of the other: ${everywhere}`);
    }

    const addresses = [
      ...asked,
      page.url(),
      ...(await page.evaluate(() => [
        JSON.stringify(globalThis.history.state),
        JSON.stringify({ ...sessionStorage }),
        JSON.stringify({ ...localStorage }),
      ])),
    ];
    if (asked.length < 5) out.push("the page's requests were not seen");
    const told = addresses.filter((address) => address.includes("zanzibar"));
    if (told.length > 0) out.push(`the words typed are in: ${told.join(", ")}`);
    viewer.assertClean();
    owner.assertClean();
    if (out.length > 0) throw new Error(`searching:\n  ${out.join("\n  ")}`);
  },
};
