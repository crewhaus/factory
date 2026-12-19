import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { isBelow, isUnder } from "./contained";

const PARENT = resolve("/srv/project");

describe("what is inside a folder", () => {
  for (const [path, under, below] of [
    [".", true, false],
    ["notes", true, true],
    ["..x", true, true],
    ["..x/deeper", true, true],
    ["...", true, true],
    ["a/../b", true, true],
    ["..", false, false],
    ["../x", false, false],
    ["../project-two", false, false],
    ["a/../../x", false, false],
    ["/", false, false],
    ["/etc/project", false, false],
  ] as const) {
    test(`${path}: ${below ? "inside" : under ? "the folder itself" : "outside"}`, () => {
      const child = resolve(PARENT, path);
      expect([isUnder(PARENT, child), isBelow(PARENT, child)]).toEqual([under, below]);
    });
  }

  test("a trailing separator changes nothing", () => {
    expect(isUnder("/srv/project/", "/srv/project")).toBe(true);
    expect(isBelow("/srv/project", "/srv/project/")).toBe(false);
  });
});
