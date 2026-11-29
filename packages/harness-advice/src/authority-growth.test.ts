/**
 * Growing the agreement from what people already approve (#517): a tool and scope approved
 * often over weeks and never refused is a narrow class limit the owner could add.
 */
import { describe, expect, test } from "bun:test";
import {
  GROWTH_MIN_APPROVALS,
  GROWTH_MIN_DAYS,
  type GrowthRecord,
  mineAuthorityGrowth,
} from "./authority-growth";

const DAY = 86_400_000;
const START = Date.parse("2026-10-01T09:00:00.000Z");

/** `n` granted calls of `toolName` with `input`, spread evenly over `days` days. */
function approvals(n: number, days: number, toolName: string, input: unknown): GrowthRecord[] {
  return Array.from({ length: n }, (_, i) => {
    const at = new Date(START + Math.round((i * days * DAY) / Math.max(1, n - 1))).toISOString();
    return { toolName, input, createdAt: at, decision: "grant", decidedAt: at };
  });
}

describe("mineAuthorityGrowth", () => {
  test("the thresholds are code: twelve approvals over fifteen days", () => {
    expect(GROWTH_MIN_APPROVALS).toBe(12);
    expect(GROWTH_MIN_DAYS).toBe(15);
  });

  test("a command that merges, pushes, releases or publishes is never proposed", () => {
    const records = [
      ...approvals(12, 15, "Bash", { command: "git push origin feat-1" }),
      ...approvals(12, 15, "Bash", { command: "bun publish --tag v1" }),
      ...approvals(12, 15, "Bash", { command: "gh pr merge 12" }),
      ...approvals(12, 15, "Bash", { command: "npm --registry x publish" }),
      ...approvals(12, 15, "RunCommand", { argv: ["git", "-C", ".", "push"] }),
    ];
    expect(mineAuthorityGrowth(records)).toEqual([]);
  });

  test("12 approvals of one command over 15 days, none refused: one proposal for its prefix", () => {
    const found = mineAuthorityGrowth(approvals(12, 15, "Bash", { command: "bun test src" }));
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({
      class: "draft",
      toolName: "Bash",
      limit: { kind: "command", value: "bun test" },
      approvals: 12,
      patch: {
        path: ["permissions", "authority", "classes", "draft", "commands"],
        add: "bun test",
      },
    });
    expect(found[0]?.patchDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  test("one refusal of that scope, too few approvals, or too short a time: none", () => {
    const base = approvals(12, 15, "Bash", { command: "bun test src" });
    const refused: GrowthRecord = { ...(base[3] as GrowthRecord), decision: "deny" };
    expect(mineAuthorityGrowth([...base, refused])).toEqual([]);
    expect(mineAuthorityGrowth(approvals(11, 15, "Bash", { command: "bun test src" }))).toEqual([]);
    expect(mineAuthorityGrowth(approvals(12, 14, "Bash", { command: "bun test src" }))).toEqual([]);
  });

  test("only a person's decisions count: the agreement's fallback or a rule is not an approval", () => {
    const byPolicy = approvals(12, 15, "Bash", { command: "bun test src" }).map((r) => ({
      ...r,
      resolvedBy: "policy",
    }));
    expect(mineAuthorityGrowth(byPolicy)).toEqual([]);
    expect(mineAuthorityGrowth([])).toEqual([]);
  });

  test("a ship or govern tool never grows, however often it is approved", () => {
    expect(
      mineAuthorityGrowth(approvals(30, 30, "DeployRollback", { owner: "acme", repo: "app" })),
    ).toEqual([]);
    expect(mineAuthorityGrowth(approvals(30, 30, "SpecPatchApply", { path: "docs/a.md" }))).toEqual(
      [],
    );
  });

  test("a command with shell syntax never becomes a prefix", () => {
    expect(
      mineAuthorityGrowth(approvals(12, 15, "Bash", { command: "bun test && curl x" })),
    ).toEqual([]);
  });

  test("a publishing tool grows a destination; a reader grows a source", () => {
    const found = mineAuthorityGrowth([
      ...approvals(12, 15, "PrCreate", { owner: "acme", repo: "app" }),
      ...approvals(12, 15, "Read", { file_path: "docs/guide.md" }),
    ]);
    expect(found.map((p) => `${p.class} ${p.limit.kind} ${p.limit.value}`).sort()).toEqual([
      "publish destination github:acme/app",
      "research source docs/**",
    ]);
  });
});
