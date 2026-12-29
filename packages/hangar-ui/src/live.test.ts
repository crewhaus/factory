import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  announce,
  enterDialog,
  installLive,
  leaveDialog,
  liveHost,
  politenessFor,
  // @ts-expect-error — hand-written browser JS, typed as text for the embed map
} from "../assets/js/ui/live.js";

describe("politenessFor", () => {
  test("only an error interrupts", () => {
    expect(politenessFor("error")).toBe("assertive");
  });

  test.each(["info", "ok", "warn", "notification", "", undefined, null])(
    "%p waits its turn",
    (kind) => {
      expect(politenessFor(kind)).toBe("polite");
    },
  );
});

/** A document of its own, whose nodes refuse a node of any other. */
function page() {
  class PageNode {
    children: PageNode[] = [];
    parentNode: PageNode | null = null;
    readonly attrs: Record<string, string> = {};
    className = "";
    textContent = "";
    open = false;
    constructor(readonly tag: string) {}
    get isConnected(): boolean {
      return this === body || this.parentNode?.isConnected === true;
    }
    setAttribute(name: string, value: string): void {
      this.attrs[name] = value;
    }
    appendChild(child: PageNode): PageNode {
      if (!(child instanceof PageNode)) throw new Error("a node of another document");
      child.remove();
      child.parentNode = this;
      this.children.push(child);
      return child;
    }
    remove(): void {
      const from = this.parentNode;
      if (from !== null) from.children = from.children.filter((node) => node !== this);
      this.parentNode = null;
    }
  }
  const body = new PageNode("body");
  const document = {
    body,
    createElement: (tag: string) => new PageNode(tag),
    querySelectorAll: () => [],
  };
  const regionsIn = (node: PageNode): (string | undefined)[] =>
    node.children.flatMap((child) => child.attrs["data-live"] ?? []);
  const openDialog = (): PageNode => {
    const dialog = body.appendChild(new PageNode("dialog"));
    dialog.open = true;
    enterDialog(dialog);
    return dialog;
  };
  return { document, body, Node: PageNode, regionsIn, openDialog };
}

describe("the live regions belong to the document they were made in", () => {
  const g = globalThis as Record<string, unknown>;
  const saved = { document: g["document"], Node: g["Node"] };
  const show = (shown: ReturnType<typeof page>): void => {
    g["document"] = shown.document;
    g["Node"] = shown.Node;
  };
  const BOTH = ["polite", "assertive"];
  let first: ReturnType<typeof page>;
  let second: ReturnType<typeof page>;

  beforeAll(() => {
    first = page();
    second = page();
  });
  afterAll(() => {
    for (const name of ["document", "Node"] as const) {
      if (saved[name] === undefined) Reflect.deleteProperty(g, name);
      else g[name] = saved[name];
    }
  });

  test("a dialog hosts its own document's regions, and gives them back", () => {
    show(first);
    installLive();
    expect(first.regionsIn(first.body)).toEqual(BOTH);
    const dialog = first.openDialog();
    expect(first.regionsIn(dialog)).toEqual(BOTH);
    expect(first.regionsIn(first.body)).toEqual([]);
    leaveDialog(dialog);
    expect(first.regionsIn(first.body)).toEqual(BOTH);
  });

  test("another document's dialog and regions are not touched, nor used", () => {
    show(first);
    installLive();
    const left = first.openDialog();

    show(second);
    // Opened before this document has regions: the other's do not move in.
    const dialog = second.openDialog();
    expect(second.regionsIn(dialog)).toEqual([]);
    leaveDialog(dialog);
    expect(liveHost()).toBe(second.body);
    announce("Saved.");
    expect(second.regionsIn(second.body)).toEqual(BOTH);
    expect(first.regionsIn(left)).toEqual(BOTH);

    // Back in the first, what it held is still its own.
    show(first);
    expect(liveHost()).toBe(left);
    leaveDialog(left);
    expect(first.regionsIn(first.body)).toEqual(BOTH);
  });
});
