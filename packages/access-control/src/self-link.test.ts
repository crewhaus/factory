/**
 * A person links their own GitHub account once GitHub has verified it: only to themselves,
 * only GitHub, with no other right over access, and recorded as verified by GitHub.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mintId } from "@crewhaus/control-contract";
import { homeFixture, ok, removeTempDirs } from "./test-helpers";

afterAll(removeTempDirs);

const VERIFIED = { verifiedVia: "github" } as const;

/** Every link but the owner's first one, which Home made for their OS user. */
const linked = (home: Awaited<ReturnType<typeof homeFixture>>) =>
  home.snapshot().links.filter((link) => link.provider !== "local");

async function withViewer() {
  const home = await homeFixture();
  const granted = ok(
    await home.access.grant(home.actor, {
      member: "Viv",
      create: true,
      role: "viewer",
      scope: "home",
    }),
  );
  return { home, viv: granted.principal };
}

describe("linking one's own account", () => {
  test("a viewer links themselves, and only themselves; GitHub is named as who verified it", async () => {
    const { home, viv } = await withViewer();
    const done = ok(await home.access.linkSelf({ principal: viv }, "github:9001", VERIFIED));
    expect(done.principal).toBe(viv);
    expect(done.createdMember).toBe(false);
    expect(linked(home)).toMatchObject([
      { principal: viv, provider: "github", verifiedVia: "github", state: "active" },
    ]);
    // The same right does not let them link anyone as an owner does.
    const other = await home.access.link(
      { principal: viv },
      { member: viv, subject: "github:9002" },
    );
    expect(other.ok).toBe(false);
    expect(linked(home)).toHaveLength(1);
  });

  test("another provider, an account someone holds, and a person Home does not know are refused", async () => {
    const { home, viv } = await withViewer();
    for (const subject of ["slack:T1:U1", "proxy:x-user:viv", "github:not-a-number"]) {
      const refused = await home.access.linkSelf({ principal: viv }, subject, VERIFIED);
      expect(!refused.ok && refused.code).toBe("invalid");
    }
    ok(await home.access.linkSelf(home.actor, "github:9001", VERIFIED));
    const taken = await home.access.linkSelf({ principal: viv }, "github:9001", VERIFIED);
    expect(!taken.ok && taken.code).toBe("conflict");
    const stranger = await home.access.linkSelf(
      { principal: mintId("prn") },
      "github:9003",
      VERIFIED,
    );
    expect(stranger.ok).toBe(false);
    expect(linked(home).map((l) => l.principal)).toEqual([home.owner]);
  });
});
