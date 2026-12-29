import { afterAll, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { type AccessSnapshot, localActorOf, localPrincipalOf } from "@crewhaus/access-control";
import { type ApproverProjection, mintId } from "@crewhaus/control-contract";
import type { ApproverRead } from "@crewhaus/control-records";
import {
  type DecideAtClassInput,
  type HomeRecordsRead,
  homeOwnership,
  isChangeDecideClass,
  mayDecideAtClass,
  readHomeRecords,
} from "./decide-class";
import { IDENTITY, linkLocalMember, removeTempDirs, setUpOwner, tempDir } from "./test-helpers";

afterAll(removeTempDirs);

const NOW = Date.parse("2026-12-01T00:00:00.000Z");
const ROOT = "/homes/one";
const OWNER = mintId("prn");
const LIST_OWNER = mintId("prn");
const MAINTAINER = mintId("prn");
const LISTED_OWNER = mintId("prn");
const OPERATOR = mintId("prn");
const LAPSED = mintId("prn");

/** A present list; `accessRoot: null` writes one that names no Home. */
function listed(accessRoot: string | null = ROOT): ApproverRead {
  const projection: ApproverProjection = {
    v: 1,
    epoch: 1,
    generatedAt: new Date(NOW).toISOString(),
    harness: "hrn_00000000000000c1",
    owner: LIST_OWNER,
    governedSince: new Date(NOW - 86_400_000).toISOString(),
    members: [
      { principal: MAINTAINER, decide: "maintainer" },
      { principal: LISTED_OWNER, decide: "owner" },
      { principal: OPERATOR, decide: "operator" },
      { principal: LAPSED, decide: "owner", until: new Date(NOW - 1).toISOString() },
    ],
    links: [],
    ...(accessRoot !== null ? { accessRoot } : {}),
  };
  return { state: "present", projection };
}

const decides = (over: Partial<DecideAtClassInput>): boolean =>
  mayDecideAtClass({
    read: listed(),
    who: { principal: MAINTAINER },
    requiredClass: "maintainer",
    now: NOW,
    homeRoot: ROOT,
    homeOwner: () => OWNER,
    ...over,
  });

describe("who may act at a decision class on a harness", () => {
  test("a present list decides by its members now, and its owner always may", () => {
    const cases: ReadonlyArray<readonly [string, "maintainer" | "owner", boolean]> = [
      [MAINTAINER, "maintainer", true],
      [MAINTAINER, "owner", false],
      [LISTED_OWNER, "owner", true],
      [LISTED_OWNER, "maintainer", true],
      [OPERATOR, "maintainer", false],
      [LAPSED, "owner", false],
      [LIST_OWNER, "owner", true],
      // Home's owner, not on the list, decides by the list like anyone else.
      [OWNER, "maintainer", false],
    ];
    for (const [principal, requiredClass, want] of cases) {
      expect(
        `${principal} ${requiredClass}: ${decides({ who: { principal }, requiredClass })}`,
      ).toBe(`${principal} ${requiredClass}: ${want}`);
    }
  });

  test("nobody, and a service principal, never decide", () => {
    expect(decides({ who: {} })).toBe(false);
    expect(decides({ who: { principal: LIST_OWNER, service: true } })).toBe(false);
    expect(decides({ read: { state: "absent" }, who: { principal: OWNER, service: true } })).toBe(
      false,
    );
  });

  test("a list another Home wrote, or one that names no Home, decides nothing here", () => {
    expect(decides({ read: listed("/homes/two"), who: { principal: LIST_OWNER } })).toBe(false);
    expect(decides({ read: listed(null), who: { principal: LIST_OWNER } })).toBe(false);
    // The positive control: the same list, written by this Home.
    expect(decides({ read: listed(ROOT), who: { principal: LIST_OWNER } })).toBe(true);
  });

  test("where no list exists only Home's owner decides; Home's owner is asked only there", () => {
    let asked = 0;
    const homeOwner = (): string => {
      asked += 1;
      return OWNER;
    };
    const absent: ApproverRead = { state: "absent" };
    expect(
      decides({ read: absent, who: { principal: OWNER }, requiredClass: "owner", homeOwner }),
    ).toBe(true);
    expect(decides({ read: absent, who: { principal: MAINTAINER }, homeOwner })).toBe(false);
    expect(decides({ read: absent, who: { principal: OWNER }, homeOwner: () => undefined })).toBe(
      false,
    );
    expect(asked).toBe(2);
    expect(decides({ homeOwner })).toBe(true);
    expect(asked).toBe(2);
  });

  test("a list that cannot be read decides nothing", () => {
    const unreadable: ApproverRead = { state: "unreadable", reason: "torn" };
    expect(decides({ read: unreadable, who: { principal: LIST_OWNER } })).toBe(false);
    expect(decides({ read: unreadable, who: { principal: OWNER }, requiredClass: "owner" })).toBe(
      false,
    );
  });

  test("only the two classes are classes", () => {
    expect(isChangeDecideClass("maintainer")).toBe(true);
    expect(isChangeDecideClass("owner")).toBe(true);
    expect(isChangeDecideClass("operator")).toBe(false);
    expect(isChangeDecideClass(undefined)).toBe(false);
    const operator = "operator" as unknown as "owner";
    expect(decides({ who: { principal: LIST_OWNER }, requiredClass: operator })).toBe(false);
  });
});

describe("who owns a Home, by its own access records", () => {
  /** Records with this owner, or none. Only the owner is read of them. */
  const present = (owner: string | undefined): HomeRecordsRead => ({
    state: "present",
    snapshot: { owner } as unknown as AccessSnapshot,
  });

  test("the owner on record alone; with none on record, whom no principal names; never when unread", () => {
    const table: ReadonlyArray<
      readonly [string, HomeRecordsRead, string | undefined, ReturnType<typeof homeOwnership>]
    > = [
      ["its owner", present(OWNER), OWNER, "owner"],
      ["somebody else", present(OWNER), MAINTAINER, "not-owner"],
      ["nobody the records name", present(OWNER), undefined, "not-owner"],
      ["no owner on record, the local user", present(undefined), undefined, "owner"],
      ["no owner on record, a named person", present(undefined), MAINTAINER, "not-owner"],
      ["no records, the local user", { state: "absent" }, undefined, "owner"],
      ["no records, a named person", { state: "absent" }, MAINTAINER, "not-owner"],
      ["records not read, the owner", { state: "unreadable", reason: "x" }, OWNER, "unreadable"],
      ["records not read, nobody", { state: "unreadable", reason: "x" }, undefined, "unreadable"],
      ["a read that threw", "unreadable", undefined, "unreadable"],
    ];
    for (const [what, records, principal, want] of table) {
      expect([what, homeOwnership(records, principal)]).toEqual([what, want]);
    }
  });

  test("the records are read from a Hangar root, and what cannot be read says so", async () => {
    const root = tempDir("decide-class-home-");
    expect(readHomeRecords(root)).toEqual({ state: "absent" });
    const owner = await setUpOwner(root);
    const member = linkLocalMember(root, { username: "rae", hostname: "laptop" }, owner);
    const read = readHomeRecords(root);
    if (read === "unreadable" || read.state !== "present") throw new Error("not read");
    expect(localPrincipalOf(read.snapshot, localActorOf(IDENTITY))).toBe(owner);
    expect([homeOwnership(read, owner), homeOwnership(read, member)]).toEqual([
      "owner",
      "not-owner",
    ]);
    writeFileSync(join(root, "access", "grants.jsonl"), "{not json\n");
    expect(homeOwnership(readHomeRecords(root), owner)).toBe("unreadable");
  });
});
