/**
 * What changed in who has access: `diffAccess` names each change by ids and roles, and
 * `openAccessWatch` delivers the changes another writer made, in order, to every listener.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { type AccessChange, diffAccess, openAccessWatch } from "./changes";
import { homeFixture, ok, removeTempDirs } from "./test-helpers";

afterAll(removeTempDirs);

async function withMember() {
  const home = await homeFixture();
  const a = home.addHarness("a");
  const granted = ok(
    await home.access.grant(home.actor, {
      member: "Ana",
      create: true,
      role: "operator",
      scope: `harness:${a.id}`,
    }),
  );
  return { home, a, granted };
}

describe("diffAccess", () => {
  test("types each change and names no one by name", async () => {
    const { home, granted } = await withMember();
    const service = ok(
      await home.access.mintServiceToken(home.actor, {
        service: "portal",
        permissions: [],
        harnesses: [],
      }),
    );
    const before = home.snapshot();
    ok(await home.access.revoke(home.actor, granted.grant.id));
    ok(await home.access.removeMember(home.actor, service.principal));
    const changes = diffAccess(before, home.snapshot());
    expect(changes).toEqual([
      {
        kind: "grant.revoked",
        grant: granted.grant.id,
        principal: granted.principal,
        role: "operator",
        scope: granted.grant.scope,
      },
      { kind: "service.revoked", principal: service.principal },
      { kind: "service.epoch", principal: service.principal, scopedEpoch: 1 },
      { kind: "credential.revoked", credential: service.token.id, principal: service.principal },
    ]);
    expect(JSON.stringify(changes)).not.toContain("Ana");
    expect(JSON.stringify(changes)).not.toContain("portal");
  });

  test("a lowered role and a removed member are named as such", () => {
    const base = {
      epoch: 1,
      owner: undefined,
      ownerGrant: undefined,
      tokens: [],
      invites: [],
      links: [],
      governed: [],
      subjects: { v: 1 as const, principals: {}, links: {} },
    };
    const principal = { id: "prn_a", kind: "member" as const, at: "t", by: "prn_o" };
    const grant = {
      id: "grt_a",
      principal: "prn_a",
      scope: "home",
      grantedBy: "prn_o",
      at: "t",
      by: "prn_o",
      state: "active" as const,
    };
    const changes = diffAccess(
      {
        ...base,
        principals: [{ ...principal, state: "active" }],
        grants: [{ ...grant, role: "maintainer" }],
      },
      {
        ...base,
        principals: [{ ...principal, state: "removed" }],
        grants: [{ ...grant, role: "viewer" }],
      },
    );
    expect(changes.map((c) => c.kind)).toEqual(["grant.lowered", "member.removed"]);
  });
});

describe("openAccessWatch", () => {
  test("delivers changes in order, isolates a throwing listener, and is quiet when nothing moved", async () => {
    const { home, granted } = await withMember();
    const watch = openAccessWatch(home.root);
    const heard: Array<{ kinds: string[]; rev: number }> = [];
    // A people cache stands in for a real subscriber.
    const cache = new Map<string, string>([[granted.principal, "Ana"]]);
    watch.onChange(() => {
      throw new Error("a listener that breaks");
    });
    watch.onChange((changes: readonly AccessChange[], rev) => {
      heard.push({ kinds: changes.map((c) => c.kind), rev });
      for (const change of changes) {
        if (change.kind === "member.removed") cache.delete(change.principal);
      }
    });
    watch.check();
    expect(heard).toEqual([]);
    watch.check();
    expect(heard).toEqual([]);

    const revoked = ok(await home.access.revoke(home.actor, granted.grant.id));
    expect(revoked.kind).toBe("grant");
    watch.check();
    ok(await home.access.removeMember(home.actor, granted.principal));
    watch.check();
    watch.check();
    expect(heard.map((h) => h.kinds)).toEqual([["grant.revoked"], ["member.removed"]]);
    expect(heard[0]?.rev).toBeLessThan(heard[1]?.rev ?? 0);
    expect(cache.has(granted.principal)).toBe(false);
  });
});
