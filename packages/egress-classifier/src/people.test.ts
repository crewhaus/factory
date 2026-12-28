/**
 * Projected profile notes at the sink side: a note's words are found in an
 * outbound payload however short they are, however long the run, and they block
 * at every external sink. An override makes them warn at one; the runtime passes
 * it only for a tool that every grant the conversation used names.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  DATA_LINEAGE_CAP,
  createRunContext,
  tagContent,
  tagPeopleContent,
} from "@crewhaus/run-context";
import { _clearEgressCache, classifyEgress, peopleMatchCount } from "./index";

afterEach(() => {
  _clearEgressCache();
});

describe("profile notes in an outbound payload", () => {
  test("a four-letter value of a note is caught on a configured sink", async () => {
    const ctx = createRunContext();
    tagPeopleContent(ctx, ["- [food] vegan", "vegan"]);
    const out = await classifyEgress(
      JSON.stringify({ query: "restaurants for a Vegan dinner" }),
      ctx,
      {
        sinkId: "WebSearch",
        sinkScope: "external-configured",
      },
    );
    expect(out.originsFound).toEqual(["people"]);
    expect(out.verdict).toBe("block");
  });

  test("300 other tags after the note do not evict it", async () => {
    const ctx = createRunContext();
    tagPeopleContent(ctx, ["Prefers short daily updates; vegan"]);
    for (let i = 0; i < 300; i++) {
      tagContent(ctx, `tool output line number ${i} with enough length`, "tool");
    }
    expect(ctx.dataLineage?.size).toBe(DATA_LINEAGE_CAP);
    const out = await classifyEgress("send them something vegan", ctx, {
      sinkId: "SendMessage",
      sinkScope: "external-dynamic",
    });
    expect(out.originsFound).toContain("people");
    expect(out.verdict).toBe("block");
  });

  test("a short value matches only a whole word", () => {
    const lineage = new Map<string, "people">([["vegan", "people"]]);
    expect(peopleMatchCount("veganism is a word", lineage)).toBe(0);
    expect(peopleMatchCount("pavegan", lineage)).toBe(0);
    expect(peopleMatchCount("a vegan, please", lineage)).toBe(1);
  });

  test("a note re-encoded as base64 is still found", () => {
    const lineage = new Map<string, "people">([["prefers detailed answers", "people"]]);
    const encoded = Buffer.from("he prefers detailed answers always").toString("base64");
    expect(peopleMatchCount(`payload=${encoded}`, lineage)).toBe(1);
  });

  test("a sink the grant names warns; any other blocks", async () => {
    const ctx = createRunContext();
    tagPeopleContent(ctx, ["vegan"]);
    const named = await classifyEgress("book a vegan table", ctx, {
      sinkId: "BookTable",
      sinkScope: "external-configured",
      override: { people: "warn" },
      bypassCache: true,
    });
    const other = await classifyEgress("book a vegan table", ctx, {
      sinkId: "Fetch",
      sinkScope: "external-configured",
      bypassCache: true,
    });
    expect(named.verdict).toBe("warn");
    expect(other.verdict).toBe("block");
  });

  test("a cached verdict is recomputed once a note is tagged", async () => {
    const ctx = createRunContext();
    tagContent(ctx, "some unrelated tool output of length", "tool");
    const before = await classifyEgress("a vegan lunch", ctx, {
      sinkId: "Fetch",
      sinkScope: "external-dynamic",
    });
    expect(before.verdict).toBe("pass");
    tagPeopleContent(ctx, ["vegan"]);
    const after = await classifyEgress("a vegan lunch", ctx, {
      sinkId: "Fetch",
      sinkScope: "external-dynamic",
    });
    expect(after.fromCache).toBe(false);
    expect(after.verdict).toBe("block");
  });

  test("with no people lineage the verdict is the generic one", async () => {
    const ctx = createRunContext();
    const out = await classifyEgress("a vegan lunch", ctx, {
      sinkId: "Fetch",
      sinkScope: "external-dynamic",
    });
    expect(out.verdict).toBe("pass");
    expect(out.originsFound).toEqual([]);
  });
});
