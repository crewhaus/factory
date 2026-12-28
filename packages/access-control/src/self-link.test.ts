/**
 * A person links their own GitHub account once GitHub has verified it: only to themselves,
 * only GitHub, with no other right over access, and recorded as verified by GitHub.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { mintId } from "@crewhaus/control-contract";
import { readSubjects, subjectsText } from "./files";
import { unlinkOwn } from "./personal";
import { filesUnder, homeFixture, ok, removeTempDirs } from "./test-helpers";
import { listLinks, listMembers } from "./views";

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

describe("the name of a linked GitHub account", () => {
  const named = (login: string) => ({ ...VERIFIED, login });
  const file = (home: { readonly root: string }) => join(home.root, "access", "subjects.json");

  test("is in the names file alone, and in the list of links; no member's view or answer has it", async () => {
    const { home, viv } = await withViewer();
    const before = readFileSync(file(home), "utf8");
    expect(before).not.toContain("logins");
    const done = ok(
      await home.access.linkSelf({ principal: viv }, "github:9001", named("viv-codes")),
    );
    expect(JSON.stringify(done)).not.toContain("viv-codes");
    const holding = filesUnder(home.root).filter((rel) =>
      readFileSync(join(home.root, rel), "utf8").includes("viv-codes"),
    );
    expect(holding).toEqual([join("access", "subjects.json")]);
    const rows = listLinks(home.snapshot()).filter((l) => l.provider === "github");
    expect(rows).toMatchObject([{ principal: viv, login: "viv-codes" }]);
    expect(JSON.stringify(listMembers(home.snapshot(), Date.now()))).not.toContain("viv-codes");
  });

  test("goes with the link: by the owner, by oneself, and with the member", async () => {
    const { home, viv } = await withViewer();
    const ctx = { root: home.root, now: home.clock.now, harnesses: () => [], domains: new Map() };
    const text = () => readFileSync(file(home), "utf8");
    const link = async (id: number) =>
      ok(await home.access.linkSelf({ principal: viv }, `github:${id}`, named("viv-codes"))).link
        .id;
    const first = await link(9001);
    ok(await home.access.unlink(home.actor, first));
    expect(text()).not.toMatch(/viv-codes|github:9001|logins/);
    const second = await link(9002);
    ok(await unlinkOwn(ctx, viv, second));
    expect(text()).not.toMatch(/viv-codes|github:9002|logins/);
    expect(linked(home).map((l) => l.state)).toEqual(["revoked", "revoked"]);
    await link(9003);
    expect(text()).toContain("viv-codes");
    ok(await home.access.removeMember(home.actor, viv));
    expect(text()).not.toMatch(/viv-codes|github:9003|logins/);
  });

  test("one that is no GitHub login is not kept, and a file without one is as it was", async () => {
    const { home, viv } = await withViewer();
    for (const [i, login] of ["", "-viv", "viv codes", "a".repeat(40), "viv\u202e"].entries()) {
      ok(await home.access.linkSelf({ principal: viv }, `github:${9100 + i}`, named(login)));
      expect(readFileSync(file(home), "utf8")).not.toContain("logins");
    }
    const read = readSubjects(home.root);
    if (read.state !== "present") throw new Error("present");
    const { principals, links } = read.value;
    const sorted = JSON.parse(readFileSync(file(home), "utf8"));
    expect(subjectsText({ v: 1, principals, links, logins: {} })).toBe(
      `${JSON.stringify({ v: 1, principals: sorted.principals, links: sorted.links }, null, 2)}\n`,
    );
  });

  test("a record of names of the wrong shape is the file's fault, as any other is", async () => {
    const { home, viv } = await withViewer();
    const { id } = ok(
      await home.access.linkSelf({ principal: viv }, "github:9001", named("viv")),
    ).link;
    const body = JSON.parse(readFileSync(file(home), "utf8"));
    expect(body.logins).toEqual({ [id]: "viv" });
    for (const logins of [[], "viv", null, { [id]: 7 }, { viv: "viv" }]) {
      writeFileSync(file(home), JSON.stringify({ ...body, logins }));
      expect(readSubjects(home.root).state).toBe("unreadable");
    }
  });
});
