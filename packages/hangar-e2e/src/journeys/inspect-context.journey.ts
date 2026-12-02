/**
 * Context used: a recalled memory the runtime hid for safety is shown as an object, with
 * the rules it matched, and its text never reaches the browser: not in any response
 * header or body, not in any frame of a live stream the page reads, and not in the
 * document.
 */
import { responseRecorder, unreadResponses, whereReceived } from "../responses";
import { HIDDEN_MEMORY_CANARY, HIDDEN_MEMORY_RULES } from "../seed/inspect";
import { waitFor } from "./a11y-states";
import { openInspector, panelText } from "./inspect-shared";
import type { Journey } from "./journey";

export const inspectContext: Journey = {
  id: "inspect-context",
  shard: "smoke",
  proves:
    'A recalled memory hidden for safety shows "Hidden for safety" with the rules it matched in Context used, and its text is in no response, no stream frame and not in the document.',
  run: async (scope) => {
    const fleet = await scope.fleet({ seed: "inspect-context", shapes: ["cli"], inspect: true });
    const [harness] = fleet.harnesses;
    const seeded = harness?.inspect;
    if (harness === undefined || seeded === undefined)
      throw new Error("the fleet has no inspect run");
    const recorder = responseRecorder();
    const session = await scope.session(scope.home(fleet), {
      onResponse: recorder.observe,
      onStreamFrames: recorder.observeFrames,
    });
    const { page } = session;
    const out: string[] = [];

    await openInspector(page, `${harness.id}/run/${seeded.main}`, "context");
    await waitFor(page, '[role="tabpanel"] .it-call', "the model calls");
    const first = page.locator(".it-call", { hasText: "Context for model call 1 of 2" }).first();
    await first.locator("summary").click();
    await waitFor(page, ".it-call[open] .it-hidden-item", "the hidden memory");
    const text = await panelText(page);
    if (!text.includes("Hidden for safety"))
      out.push("the hidden memory is not marked Hidden for safety");
    for (const rule of HIDDEN_MEMORY_RULES) {
      if (!text.includes(rule)) out.push(`the hidden memory does not name its rule ${rule}`);
    }
    if (!text.includes(seeded.hiddenMemoryId))
      out.push("the hidden memory is not shown as an object");
    if (!text.includes("Recalled: 3 requested, 2 returned"))
      out.push("what was available is not counted");

    const responses = await recorder.received();
    // The search below can find what it looks for: the memory's id is in the context's answer.
    if (
      !whereReceived(responses, seeded.hiddenMemoryId).some((place) => place.includes("/context/"))
    ) {
      out.push("the context's answer was not read, so it was not searched");
    }
    const unread = unreadResponses(responses);
    if (unread.length > 0) out.push(`these responses went unread: ${unread.join(", ")}`);
    const leaks = whereReceived(responses, HIDDEN_MEMORY_CANARY);
    if (leaks.length > 0) out.push(`the hidden text reached the browser: ${leaks.join(", ")}`);
    if ((await page.content()).includes(HIDDEN_MEMORY_CANARY)) {
      out.push("the hidden text is in the document");
    }
    session.assertClean();
    if (out.length > 0) throw new Error(`inspect, context:\n  ${out.join("\n  ")}`);
  },
};
