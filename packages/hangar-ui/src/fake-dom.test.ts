/**
 * The test files of one run share one fake page: each finds it empty when it is installed,
 * whatever stood on it, and it is emptied again as the browser's own names are put back.
 */
import { expect, test } from "bun:test";
import {
  FakeNode,
  clearFakeDom,
  fakeBody,
  fakeDocument,
  installFakeDom,
  said,
  under,
} from "./__test__/fake-dom";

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
  // A file before this one may have spoken after it had put the page back.
  clearFakeDom();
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
