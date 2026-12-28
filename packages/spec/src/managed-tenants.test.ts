/**
 * A managed spec's `tenants`: no entry takes an id reserved for Home's own runs, and every
 * entry is its own name when letter case is left out.
 */
import { describe, expect, test } from "bun:test";
import { MANAGED_RESERVED_TENANT_IDS, parseSpec, parseSpecIssues, specJsonSchema } from "./index";

const withTenants = (...ids: readonly string[]): string =>
  `name: a\ntarget: managed\nagent: {model: claude-opus-4-7, instructions: Help.}\ntenants:\n${ids
    .map((id) => `  - {id: ${id}, budget: {maxInputTokens: 1, maxOutputTokens: 1}}\n`)
    .join("")}`;

/** What each issue says and where. */
const issuesOf = (...ids: readonly string[]) =>
  parseSpecIssues(withTenants(...ids)).map(({ path, message }) => ({ path, message }));

describe("a managed spec's tenants", () => {
  test("a reserved id is refused in any letter case, at the entry that declares it", () => {
    expect(MANAGED_RESERVED_TENANT_IDS.size).toBeGreaterThan(0);
    for (const reserved of MANAGED_RESERVED_TENANT_IDS) {
      const capital = `${reserved.slice(0, 1).toUpperCase()}${reserved.slice(1)}`;
      for (const id of [reserved, reserved.toUpperCase(), capital]) {
        expect(issuesOf(id)).toEqual([
          {
            path: ["tenants", 0, "id"],
            message: `tenant id "${id}" is reserved for the runs Home starts; give this tenant another id`,
          },
        ]);
        expect(() => parseSpec(withTenants("tenant-a", id))).toThrow("is reserved");
      }
    }
  });

  test("two ids that differ only in letter case are refused, at the later entry", () => {
    expect(issuesOf("acme", "other", "Acme")).toEqual([
      {
        path: ["tenants", 2, "id"],
        message:
          'tenant ids "acme" and "Acme" are the same name but for letter case; give each tenant its own id',
      },
    ]);
  });

  test("an id declared twice is refused, and each offending entry has one issue", () => {
    const twice = 'tenant id "acme" is declared twice';
    expect(issuesOf("acme", "acme")).toEqual([{ path: ["tenants", 1, "id"], message: twice }]);
    expect(issuesOf("acme", "ACME", "acme", "HOME", "HOME").map((i) => i.path)).toEqual([
      ["tenants", 1, "id"],
      ["tenants", 2, "id"],
      ["tenants", 3, "id"],
      ["tenants", 4, "id"],
    ]);
  });

  test("ids that are each their own name parse, one that only resembles a reserved id included", () => {
    for (const ids of [["tenant-a", "tenant-b"], ["home-team"], ["Acme", "acme-2"]]) {
      const spec = parseSpec(withTenants(...ids)) as { tenants?: ReadonlyArray<{ id: string }> };
      expect(spec.tenants?.map((t) => t.id)).toEqual(ids);
    }
  });

  test("the JSON Schema describes tenants as a list of at least one plain object", () => {
    const seen: unknown[] = [];
    const walk = (node: unknown): void => {
      if (typeof node !== "object" || node === null) return;
      const properties = (node as { properties?: Record<string, unknown> }).properties;
      if (properties?.["tenants"] !== undefined) seen.push(properties["tenants"]);
      for (const value of Object.values(node)) walk(value);
    };
    walk(specJsonSchema());
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({
      type: "array",
      minItems: 1,
      items: { type: "object", required: ["id", "budget"], additionalProperties: false },
    });
  });
});
