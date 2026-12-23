/** Which screen an address waits for, before a browser is asked. */
import { describe, expect, test } from "bun:test";
import { expectedMark } from "../settle";

const H = "hrn_0123456789abcdef";

describe("the ready mark an address waits for", () => {
  test("an address waits for its own screen, wherever the address bar is", () => {
    expect(expectedMark(`#/h/${H}/work/sources`, `#/h/${H}/work/reports`)).toBe(
      "#/h/:id/work/sources",
    );
    expect(expectedMark("#/nope", "")).toBe("notfound");
  });

  test("an object link waits for the page it became", () => {
    const link = `#/i/${H}/source/src_01ma6tbcqwx18mmqkgy3yh3f75`;
    expect(
      expectedMark(link, `#/h/${H}/work/sources/src_01ma6tbcqwx18mmqkgy3yh3f75?inspect=x`),
    ).toBe("#/h/:id/work/sources/:source");
    // Not replaced yet, or it opens nothing: the link's own screen.
    expect(expectedMark(link, link)).toBe("#/i/:ref");
    expect(expectedMark(link, "")).toBe("#/i/:ref");
  });

  test("a label waits for whichever screen is current", () => {
    expect(expectedMark("a reload", "#/home")).toBeNull();
  });
});
