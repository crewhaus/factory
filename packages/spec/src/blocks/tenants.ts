import type { z } from "zod";

/**
 * Tenant ids no managed spec may declare, in any letter case: they belong to the runs Home
 * starts on a managed daemon. This is the gateway's own set (`RESERVED_TENANT_IDS` in
 * `@crewhaus/gateway-server`), restated because this package does not depend on a server;
 * `scripts/default-on-changes.test.ts` pins the two equal.
 */
export const MANAGED_RESERVED_TENANT_IDS: ReadonlySet<string> = new Set(["home"]);

/**
 * The checks on a managed spec's `tenants` as a list: no id is reserved, and every id is its
 * own name when letter case is left out. One issue per offending entry, at its `id`; of two
 * entries that share a name, the later one is reported.
 */
export function managedTenantsIssues(
  tenants: ReadonlyArray<{ readonly id: string }>,
  ctx: z.RefinementCtx,
): void {
  const declared = new Set<string>();
  const byName = new Map<string, string>();
  tenants.forEach(({ id }, index) => {
    const name = id.toLowerCase();
    const earlier = byName.get(name);
    const quoted = JSON.stringify(id);
    let message: string | undefined;
    if (MANAGED_RESERVED_TENANT_IDS.has(name)) {
      message = `tenant id ${quoted} is reserved for the runs Home starts; give this tenant another id`;
    } else if (declared.has(id)) {
      message = `tenant id ${quoted} is declared twice`;
    } else if (earlier !== undefined) {
      message = `tenant ids ${JSON.stringify(earlier)} and ${quoted} are the same name but for letter case; give each tenant its own id`;
    }
    declared.add(id);
    if (earlier === undefined) byName.set(name, id);
    if (message !== undefined) ctx.addIssue({ code: "custom", path: [index, "id"], message });
  });
}
