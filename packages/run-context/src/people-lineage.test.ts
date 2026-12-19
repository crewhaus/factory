import { describe, expect, test } from "bun:test";
import { mintRunId } from "@crewhaus/control-contract";
import {
  DATA_LINEAGE_CAP,
  PEOPLE_LINEAGE_CAP,
  type RunContext,
  createRunContext,
  currentLocality,
  fenceCovers,
  intersectFences,
  lineageOf,
  runWithScope,
  tagContent,
  tagPeopleContent,
} from "./index";

describe("tagPeopleContent", () => {
  test("tags each note whole and each value of four characters or more", () => {
    const ctx = createRunContext();
    tagPeopleContent(ctx, ["vegan; no nuts", "Prefers short daily updates"]);
    const keys = [...(ctx.peopleLineage?.keys() ?? [])];
    expect(keys).toContain("vegan; no nuts");
    expect(keys).toContain("vegan");
    expect(keys).toContain("no nuts");
    expect(keys).toContain("Prefers short daily updates");
    expect(keys).not.toContain("no");
  });

  test("never touches the generic lineage, and the generic lineage never evicts a note", () => {
    const ctx = createRunContext();
    tagPeopleContent(ctx, ["vegan"]);
    expect(ctx.dataLineage).toBeUndefined();
    for (let i = 0; i < DATA_LINEAGE_CAP + 50; i++) {
      tagContent(ctx, `a long enough tool output line ${i}`, "tool");
    }
    expect(ctx.peopleLineage?.get("vegan")).toBe("people");
  });

  test("past its cap the new pieces are left out and nothing held moves", () => {
    const ctx = createRunContext();
    tagPeopleContent(ctx, ["first note"]);
    tagPeopleContent(
      ctx,
      Array.from({ length: PEOPLE_LINEAGE_CAP + 10 }, (_, i) => `note number ${i}`),
    );
    expect(ctx.peopleLineage?.size).toBe(PEOPLE_LINEAGE_CAP);
    expect([...(ctx.peopleLineage?.keys() ?? [])][0]).toBe("first note");
  });

  test("a child shares its parent's notes, tagged before or after it starts", () => {
    const parent = createRunContext();
    tagPeopleContent(parent, ["vegan"]);
    const child = createRunContext(lineageOf(parent));
    expect(child.peopleLineage?.get("vegan")).toBe("people");
    tagPeopleContent(parent, ["allergic to tree nuts"]);
    expect(child.peopleLineage?.get("allergic to tree nuts")).toBe("people");
  });

  test("contexts made in one run's scope share its notes", () => {
    const [first, later] = runWithScope({ runId: mintRunId() }, () => [
      createRunContext(),
      createRunContext(),
    ]);
    tagPeopleContent(first as RunContext, ["vegan"]);
    expect(later?.peopleLineage?.get("vegan")).toBe("people");
    expect(later?.parent).toBe(first?.runId);
  });

  test("a nested fence narrows the one around it, never widens it", () => {
    const listed = {
      mode: "listed",
      providers: ["anthropic", "openai"],
      hosts: ["a.example"],
    } as const;
    const narrower = {
      mode: "listed",
      providers: ["openai", "groq"],
      hosts: ["b.example"],
    } as const;
    runWithScope({ locality: { mode: "this-computer" } }, () => {
      runWithScope({ locality: listed }, () => {
        expect(currentLocality()).toEqual({ mode: "this-computer" });
      });
    });
    runWithScope({ locality: listed }, () => {
      runWithScope({ locality: narrower }, () => {
        expect(currentLocality()).toEqual({ mode: "listed", providers: ["openai"], hosts: [] });
      });
      runWithScope({}, () => expect(currentLocality()).toEqual(listed));
    });
    expect(intersectFences(undefined, listed)).toEqual(listed);
    expect(fenceCovers({ mode: "this-computer" }, listed)).toBe(true);
    expect(fenceCovers(listed, { mode: "this-computer" })).toBe(false);
    expect(fenceCovers(undefined, listed)).toBe(false);
    expect(fenceCovers({ mode: "listed", providers: ["openai"], hosts: [] }, listed)).toBe(true);
    expect(fenceCovers(narrower, listed)).toBe(false);
  });
});
