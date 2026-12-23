import { describe, expect, test } from "bun:test";
import {
  type Claim,
  type ExcerptLike,
  PROVENANCE_LABELS,
  extractProjectClaims,
  selectQuestions,
  verifyProvenance,
} from "./claims";

const excerpt = (
  ref: string,
  text: string,
  verdict: "clean" | "redacted" = "clean",
): ExcerptLike => ({
  ref,
  chunks: [{ span: [0, text.length], text, verdict }],
});

const README =
  "# Widgets\n\n[![ci](badge.svg)](x)\n\nWidgets keeps your widgets tidy.\nIt runs anywhere.\n\n## Install\n";
const MANIFEST = JSON.stringify(
  { name: "widgets", description: "Tidy widgets for everyone", scripts: { test: "bun test src" } },
  null,
  2,
);

describe("project claims", () => {
  test("quote the README's first paragraph, the manifest description and the test command, with their spans", () => {
    const claims = extractProjectClaims([
      excerpt("repo:project/README.md", README),
      excerpt("repo:project/package.json", MANIFEST),
      excerpt("repo:project/CONTRIBUTING.md", "# Contributing\n\nOpen an issue first.\n"),
      excerpt("repo:project/AGENTS.md", "# Agents\n"),
    ]);
    const byFact = new Map(claims.map((c) => [c.fact, c]));
    const readme = byFact.get("readme") as Claim;
    expect(readme.kind).toBe("project");
    expect(readme.text).toBe("Widgets keeps your widgets tidy.\nIt runs anywhere.");
    const [from, to] = readme.span as readonly [number, number];
    expect(README.slice(from, to)).toBe(readme.quote as string);
    expect(byFact.get("description")?.text).toBe("Tidy widgets for everyone");
    const t = byFact.get("test-command") as Claim;
    expect(t.argv).toEqual(["bun", "test", "src"]);
    expect(t.text).toContain("bun test");
    const [tf, tt] = t.span as readonly [number, number];
    expect(MANIFEST.slice(tf, tt)).toBe("bun test src");
    expect(byFact.has("contributing")).toBe(true);
    expect(byFact.has("agents")).toBe(true);
  });

  test("a source left out as instructions gives none", () => {
    expect(extractProjectClaims([excerpt("repo:project/README.md", README, "redacted")])).toEqual(
      [],
    );
    expect(
      extractProjectClaims([{ ...excerpt("repo:project/README.md", README), state: "omitted" }]),
    ).toEqual([]);
  });

  test("label each kind the way a person reads it", () => {
    expect(PROVENANCE_LABELS).toEqual({
      user: "You told me",
      project: "The project says",
      inferred: "I inferred",
    });
  });
});

describe("verifyProvenance", () => {
  const excerpts = [excerpt("repo:project/README.md", README)];
  const claim = (quote: string): Claim => ({
    id: "clm_x",
    kind: "project",
    text: "It keeps widgets tidy.",
    quote,
    source: "repo:project/README.md",
  });

  test("keeps a project claim whose quote is in a checked excerpt", () => {
    expect(verifyProvenance([claim("keeps your widgets tidy")], excerpts)[0]?.kind).toBe("project");
  });

  test("makes a claim whose quote is absent an inference, without its quote", () => {
    const [out] = verifyProvenance([claim("deletes every widget")], excerpts);
    expect(out?.kind).toBe("inferred");
    expect(out?.quote).toBeUndefined();
    expect(out?.source).toBeUndefined();
  });

  test("compares through the text fold, so a look-alike character matches only what it folds to", () => {
    // Fullwidth letters fold to ASCII: the quote is found.
    expect(verifyProvenance([claim("ｋeeps your widgets tidy")], excerpts)[0]?.kind).toBe(
      "project",
    );
  });

  test("does not find a quote in an excerpt left out as instructions", () => {
    const hidden = [excerpt("repo:project/README.md", README, "redacted")];
    expect(verifyProvenance([claim("keeps your widgets tidy")], hidden)[0]?.kind).toBe("inferred");
  });
});

describe("selectQuestions", () => {
  test("drops a question that maps to no setting, and ranks authority, budget, scope, style", () => {
    const { next, queue } = selectQuestions(
      [
        { id: "name", text: "Name?", class: "style" },
        { id: "mood", text: "How do you feel?", class: "authority" },
        { id: "budget", text: "Budget?", class: "budget" },
        { id: "checks", text: "Checks?", class: "authority" },
        { id: "repo", text: "Repo?", class: "scope" },
      ],
      { name: ["name"], budget: ["budget.usd"], checks: ["repositories"], repo: ["repositories"] },
    );
    expect(queue.map((q) => q.id)).toEqual(["checks", "budget", "repo", "name"]);
    expect(next?.id).toBe("checks");
  });
});
