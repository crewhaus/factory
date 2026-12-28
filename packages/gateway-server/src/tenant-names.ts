/**
 * Which tenant an id names. Every door a tenant's name comes in by asks here: a
 * client token (`./index`) and a queued run (`./managed-runs`).
 *
 * Tenant ids are told apart without letter case, declared or not, so one name
 * is one tenant with one spelling:
 *
 *   - a declared tenant (`tenantOverrides`) is named as it is declared;
 *   - any other is named as this process first served it or, when it has not
 *     served it yet, as its entry in the tenants root is spelled. A root that
 *     is not there yet has no entries; one that cannot be read refuses;
 *   - a reserved name (`RESERVED_TENANT_IDS`) is Home's own, spelled exactly.
 *
 * Spellings are compared as the root lists them, so the answer is the same on
 * every system.
 */
import { readdirSync } from "node:fs";
import { dirname } from "node:path";
import { type Tenant, buildTenant } from "@crewhaus/tenancy";
import { HOME_RUN_TENANT, isReservedTenantName } from "./coded";

export type NamedTenant =
  | { readonly ok: true; readonly tenant: Tenant }
  /** `reason` reads on from the id's name: "tenant_id <reason>". It carries no path. */
  | { readonly ok: false; readonly reason: string };

export type TenantNamesOptions = {
  /** The declared tenants, by id. */
  readonly tenantOverrides?: Readonly<Record<string, Tenant>>;
  /** Where every other tenant's state lies; absent, `buildTenant`'s default. */
  readonly tenantsRoot?: string;
};

const OTHER_CASE: NamedTenant = Object.freeze({
  ok: false,
  reason: "differs from another tenant's only in letter case",
});

/**
 * The undeclared ids this process has served, by tenants root and lower-cased id.
 * One table for the process: the gateway and the queued runs serve the same tenants.
 */
const servedByRoot = new Map<string, Map<string, string>>();

/** What the root lists, `[]` when it is not there yet, `undefined` when it cannot be read. */
function entriesOf(root: string): readonly string[] | undefined {
  try {
    return readdirSync(root);
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT" ? [] : undefined;
  }
}

/**
 * Answers which tenant an id names. An id that is served is remembered, in the
 * same step that checks it, so two spellings that arrive at once are not both
 * served. Throws `TenancyError` for an id outside the tenant id grammar.
 */
export function createTenantNames(opts: TenantNamesOptions): (id: string) => NamedTenant {
  const declared = opts.tenantOverrides ?? {};
  const declaredNames = new Set(Object.keys(declared).map((id) => id.toLowerCase()));
  return (id) => {
    const own = Object.hasOwn(declared, id) ? declared[id] : undefined;
    if (own !== undefined) return { ok: true, tenant: own };
    if (isReservedTenantName(id) && id !== HOME_RUN_TENANT) {
      return { ok: false, reason: "is reserved" };
    }
    const name = id.toLowerCase();
    if (declaredNames.has(name)) return OTHER_CASE;
    const tenant = buildTenant(
      id,
      opts.tenantsRoot !== undefined ? { tenantsRoot: opts.tenantsRoot } : {},
    );
    // `<tenantsRoot>/<id>/sessions`
    const root = dirname(dirname(tenant.sessionRoot));
    const served = servedByRoot.get(root) ?? new Map<string, string>();
    const first = served.get(name);
    if (first === undefined) {
      const entries = entriesOf(root);
      if (entries === undefined) {
        return { ok: false, reason: "cannot be checked: the tenants root cannot be read" };
      }
      if (!entries.includes(id) && entries.some((entry) => entry.toLowerCase() === name)) {
        return OTHER_CASE;
      }
      servedByRoot.set(root, served.set(name, id));
    } else if (first !== id) {
      return OTHER_CASE;
    }
    return { ok: true, tenant };
  };
}
