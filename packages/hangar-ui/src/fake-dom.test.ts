/**
 * The test files of one run share one fake page: each finds it empty, whatever stood on it,
 * and leaves it empty, with the browser's own names as they were.
 */
import { expect, test } from "bun:test";
import { FakeNode, fakeBody, fakeDocument, installFakeDom, said, under } from "./__test__/fake-dom";

const EMPTY = [0, true, 0];
const page = () => [under(fakeBody).length, fakeDocument.activeElement === fakeBody, said.length];
/** A field on the page, in focus, and a word said. */
function fill(): void {
  const field = fakeBody.appendChild(new FakeNode("div")).appendChild(new FakeNode("input"));
  field.focus();
  said.push("Turned on.");
  expect(page()).toEqual([2, false, 1]);
}

test("the page is empty once it is installed, and once it is put back", () => {
  const g = globalThis as Record<string, unknown>;
  const before = g["document"];
  fill();
  const restore = installFakeDom();
  try {
    expect(page()).toEqual(EMPTY);
    expect(g["document"] === fakeDocument).toBe(true);
    fill();
  } finally {
    restore();
  }
  expect(page()).toEqual(EMPTY);
  expect(g["document"] === before).toBe(true);
});
