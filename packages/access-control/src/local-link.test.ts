/**
 * `localLinkOf` and `readLocalLink` tell "nobody is linked" from "the records can't say". Every case starts
 * from a Home that was really set up, and takes or changes one thing.
 */
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { mintId } from "@crewhaus/control-contract";
import { accessPaths } from "./paths";
import { type AccessSnapshot, localLinkOf, readLocalLink } from "./snapshot";
import { LOCAL, homeFixture, removeTempDirs, tempDir } from "./test-helpers";

afterEach(() => removeTempDirs());

const STRANGER = "local:kim@desk";

test("linked, or none while the records are whole", async () => {
  const fx = await homeFixture();
  const snapshot = fx.snapshot();
  expect(localLinkOf(snapshot, LOCAL)).toEqual({ state: "linked", principal: fx.owner });
  expect(localLinkOf(snapshot, STRANGER)).toEqual({ state: "none", setUp: true });
  // A link that ended, and one of a member who left, link nobody.
  const [link] = snapshot.links;
  const [owner] = snapshot.principals;
  if (link === undefined || owner === undefined) throw new Error("not set up");
  const ended: AccessSnapshot = { ...snapshot, links: [{ ...link, state: "revoked" }] };
  expect(localLinkOf(ended, LOCAL)).toEqual({ state: "none", setUp: true });
  const gone = mintId("prn");
  const left: AccessSnapshot = {
    ...snapshot,
    principals: [owner, { ...owner, id: gone, state: "removed" }],
    links: [
      { ...link, state: "revoked" },
      { ...link, id: mintId("lnk"), principal: gone },
    ],
  };
  expect(localLinkOf(left, LOCAL)).toEqual({ state: "none", setUp: true });
});

test("unknown, never none, while a part of the records is missing", async () => {
  const fx = await homeFixture();
  const whole = fx.snapshot();
  const [link] = whole.links;
  if (link === undefined) throw new Error("not set up");
  const { principals, links } = whole.subjects;
  const cases: Record<string, { snapshot: AccessSnapshot; who: string }> = {
    "no owner": { snapshot: { ...whole, owner: undefined }, who: STRANGER },
    "no principal rows": { snapshot: { ...whole, principals: [] }, who: LOCAL },
    "no link rows and no subjects": {
      snapshot: { ...whole, links: [], subjects: { v: 1, principals, links: {} } },
      who: LOCAL,
    },
    "a subject whose link row is missing": {
      snapshot: { ...whole, links: [{ ...link, id: mintId("lnk"), state: "revoked" }] },
      who: LOCAL,
    },
    "a link whose subject is missing": {
      snapshot: { ...whole, subjects: { v: 1, principals, links: {} } },
      who: LOCAL,
    },
    "a link whose subject names no local actor": {
      snapshot: { ...whole, subjects: { v: 1, principals, links: { [link.id]: "garbage" } } },
      who: LOCAL,
    },
    "a link whose principal is missing": {
      snapshot: { ...whole, links: [{ ...link, principal: mintId("prn") }] },
      who: LOCAL,
    },
    "the same user under another computer name": { snapshot: whole, who: "local:max@laptop.lan" },
  };
  expect(links[link.id]).toBe(LOCAL);
  for (const [name, { snapshot, who }] of Object.entries(cases)) {
    expect([name, localLinkOf(snapshot, who)]).toEqual([name, { state: "unknown" }]);
  }
});

test("a Home nobody set up links nobody, also once another part of it keeps a key there", () => {
  const root = tempDir();
  const never = { state: "none", setUp: false } as const;
  expect(readLocalLink(root, LOCAL)).toEqual(never);
  mkdirSync(join(root, "access", "keys"), { recursive: true });
  writeFileSync(join(root, "access", "keys", "stream-cursor.key"), "x");
  expect(readLocalLink(root, LOCAL)).toEqual(never);
  expect(readdirSync(join(root, "access"))).toEqual(["keys"]);
  // What setting up or signing in leaves says there were records.
  const paths = accessPaths();
  for (const rel of [paths.subjectKey, paths.signIn.devices, paths.signIn.sessions]) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), "");
    expect([rel, readLocalLink(root, LOCAL)]).toEqual([rel, { state: "unknown" }]);
    rmSync(join(root, rel));
  }
  writeFileSync(join(root, paths.revision), "{");
  expect(readLocalLink(root, LOCAL)).toEqual({ state: "unknown" });
});
