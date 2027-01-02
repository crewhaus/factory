/**
 * A dialog that stays in front: one that opens after it is under it, and it closes only when it
 * is closed.
 */
import { afterAll, beforeAll, beforeEach, expect, spyOn, test } from "bun:test";
// @ts-expect-error — hand-written browser JS, typed as text for the embed map
import { openDialog } from "../assets/js/ui/dialog.js";
// @ts-expect-error — hand-written browser JS, typed as text for the embed map
import { installLive } from "../assets/js/ui/live.js";
import { FakeNode, clearFakeDom, fakeDocument, installFakeDom, under } from "./__test__/fake-dom";

let restoreDom: () => void;
beforeAll(() => {
  restoreDom = installFakeDom();
});
afterAll(() => restoreDom());
beforeEach(() => clearFakeDom());

test("a dialog that opens over one in front is put under it, and the one in front stays open", () => {
  installLive();
  const shown: FakeNode[] = [];
  const real = FakeNode.prototype.showModal;
  const spy = spyOn(FakeNode.prototype, "showModal").mockImplementation(function (this: FakeNode) {
    shown.push(this);
    real.call(this);
  });
  try {
    let closed = 0;
    const open = (title: string, more: object = {}) =>
      openDialog({ title, body: "x", initialFocus: "heading", ...more }) as {
        node: FakeNode;
        close: () => void;
      };
    const cover = open("Cover", { inFront: true, onClose: () => void closed++ });
    const other = open("Other");
    expect(shown).toEqual([cover.node, other.node, cover.node]);
    expect(cover.node.contains(fakeDocument.activeElement)).toBe(true);
    // A browser tells of the closing it was raised by a task later.
    cover.node.fire("close");
    expect([closed, cover.node.isConnected]).toEqual([0, true]);
    // What is said is said where it can be heard: in the one on top.
    const regions = () =>
      under(cover.node).filter((n) => n.attrs["data-live"] !== undefined).length;
    expect(regions()).toBe(2);
    cover.close();
    cover.node.fire("close");
    expect([closed, cover.node.isConnected, other.node.isConnected]).toEqual([1, false, true]);
    // With it gone, the next one is on top as ever.
    const last = open("Last");
    expect(shown.at(-1)).toBe(last.node);
    last.close();
    other.close();
  } finally {
    spy.mockRestore();
  }
});
