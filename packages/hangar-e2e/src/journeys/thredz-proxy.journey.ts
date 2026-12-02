/** The console reaches Thredz through the server, and the key stays there. */
import { mintRunId } from "@crewhaus/control-contract";
import { append, runsLedger } from "@crewhaus/control-records";
import { fakeThredz } from "service-fakes";
import { routeFor } from "../console-routes";
import { responseRecorder, unreadResponses, whereReceived } from "../responses";
import type { Journey } from "./journey";

export const thredzProxy: Journey = {
  id: "thredz-proxy",
  shard: "smoke",
  proves:
    "A harness wired to Thredz shows its tab through the server's proxy, the server sends the key upstream, and from before sign-in on the key is in no response header or body the browser receives, nor in any frame of the live streams its pages read, Home's fleet stream included while the key is used.",
  run: async (scope) => {
    // The tab opens on the wiki list, which the status defaults do not cover.
    const thredz = fakeThredz({
      routes: { "GET /wiki/articles": { status: 200, body: { articles: [] } } },
    });
    scope.defer(() => thredz.stop());
    // Built from parts, and only ever sent to the loopback fake.
    const key = ["thz", "e2e", "0123456789abcdef"].join("_");
    const fleet = await scope.fleet({
      seed: "thredz",
      shapes: ["cli"],
      specExtra: ["thredz:", "  api_key: $THREDZ_API_KEY", `  base_url: ${thredz.baseUrl}`].join(
        "\n",
      ),
      envLines: [`THREDZ_API_KEY=${key}`],
    });
    const [harness] = fleet.harnesses;
    if (harness === undefined) throw new Error("the Thredz fleet has no harness");
    // From before sign-in, because the first load is when the harness list arrives.
    const recorder = responseRecorder();
    const session = await scope.session(scope.home(fleet), {
      onResponse: recorder.observe,
      onStreamFrames: recorder.observeFrames,
    });
    // Home's page keeps its fleet stream open. A run starting is a change it reports,
    // so at least one frame of it is read, and searched with everything else below.
    const fleetFrames = () => recorder.streams().get("/api/v1/events") ?? [];
    const dataFrames = () =>
      fleetFrames()
        .join("\n\n")
        .match(/^data: /gm)?.length ?? 0;
    const ledgerRun = (): string => {
      const id = mintRunId();
      const written = append(runsLedger(harness.dir), {
        id,
        state: "running",
        at: new Date().toISOString(),
        trigger: { kind: "cli" },
      });
      if (!written.ok) throw new Error(`the run ledger: ${written.reason}`);
      return id;
    };
    /** A wait for the projector's next pass, not an assertion on time. */
    const until = async (done: () => boolean): Promise<boolean> => {
      for (let waited = 0; waited < 30_000; waited += 250) {
        if (done()) return true;
        await Bun.sleep(250);
      }
      return done();
    };
    ledgerRun();
    if (!(await until(() => dataFrames() > 0)))
      throw new Error("no frame of the fleet stream was read, so it was not checked");

    // A second tab of the same session stays on Home, so the fleet stream is read while
    // the key is used, not only before. It opens from the first, which hands it the
    // session, and every response it receives is recorded too.
    const { page } = session;
    session.context.on("response", (response) => {
      let from: unknown = null;
      try {
        from = response.frame().page();
      } catch {
        // The new tab's first document, requested before its frame existed: not the first tab's.
      }
      if (from !== page) recorder.observe(response);
    });
    const streamsBefore = fleetFrames().length;
    const [homeTab] = await Promise.all([
      session.context.waitForEvent("page"),
      page.evaluate(() => {
        globalThis.open("/#/", "_blank");
      }),
    ]);
    if (!(await until(() => fleetFrames().length > streamsBefore)))
      throw new Error("the second tab opened no fleet stream, so it was not checked");

    await session.visit(routeFor("#/h/:id/knowledge/thredz", harness));
    session.assertClean();
    // With a key and an answering workspace, there is no refusal to show.
    if ((await page.locator(".error-card").count()) > 0) {
      const text = await page.locator(".error-card").first().innerText();
      throw new Error(`the Thredz tab shows a refusal: ${text}`);
    }

    const calls = thredz.calls();
    const stats = calls.find((call) => call.method === "GET" && call.path === "/wiki/stats");
    if (stats === undefined) {
      throw new Error(`the tab did not reach Thredz: ${JSON.stringify(calls)}`);
    }
    if (stats.apiKeyHeader !== "present" && stats.authorization !== "present") {
      throw new Error("the server called Thredz without the key");
    }

    // A barrier: a change made after the key was used. A stream delivers its frames in
    // order, so once the second tab has read the frame about it, every frame sent before
    // it, the key's use included, was captured.
    const barrier = ledgerRun();
    if (!(await until(() => (recorder.framesOf("/api/v1/events") ?? "").includes(barrier))))
      throw new Error("the fleet stream's frame about a later run was not read");

    const responses = await recorder.received();
    const unread = unreadResponses(responses);
    if (unread.length > 0) throw new Error(`these responses went unread: ${unread.join(", ")}`);
    // The search that finds nothing below must be able to find something: the
    // harness list carries the id, and every response carries a content type.
    if (!whereReceived(responses, harness.id).includes("body of /api/harnesses")) {
      throw new Error("the harness list was not read, so the first load was not checked");
    }
    if (!whereReceived(responses, harness.id).includes("frames of /api/v1/events")) {
      throw new Error("the fleet stream's frames were not searched");
    }
    if (!whereReceived(responses, "text/html").some((place) => place.includes(" header of "))) {
      throw new Error("no response header was read, so headers were not checked");
    }
    const leaks = whereReceived(responses, key);
    if (leaks.length > 0) throw new Error(`the key reached the browser: ${leaks.join(", ")}`);
    for (const tab of [page, homeTab]) {
      if ((await tab.content()).includes(key)) {
        throw new Error("the key reached the browser in the document");
      }
    }
  },
};
