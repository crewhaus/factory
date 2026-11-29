/**
 * The people domain: people-service's checker is a `DomainChecker` (checked by the type
 * below), and the domains the CLI registers refuse a request that names no profile.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DomainChecker } from "@crewhaus/access-control";
import { peopleDomainChecker } from "@crewhaus/people-service";
import { peopleDomains } from "./people-domains";

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

// The checker is assignable to access-control's own type: a structural drift fails typecheck.
const asDomain: DomainChecker = peopleDomainChecker({ row: () => undefined });

describe("peopleDomains", () => {
  test("registers the people checker, which refuses a request with no profile named", () => {
    const hangarRoot = realpathSync(mkdtempSync(join(tmpdir(), "people-domains-")));
    dirs.push(hangarRoot);
    const domains = peopleDomains(hangarRoot);
    expect(Object.keys(domains)).toEqual(["people"]);
    const request = {
      actor: { principal: "prn_01jc0000000000000000000001" },
      principal: { id: "prn_01jc0000000000000000000001" },
      permission: "people.erase",
      target: { scope: "home" },
      now: 0,
    } as unknown as Parameters<DomainChecker>[0];
    expect(domains["people"]?.(request).allow).toBe(false);
    expect(asDomain(request).allow).toBe(false);
  });
});
