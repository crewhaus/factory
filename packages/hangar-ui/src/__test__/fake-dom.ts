/**
 * Just enough DOM for a view's test to follow what is drawn, where focus is, and what a
 * live region said. A node that is taken away loses focus, as in a browser. Test-only.
 */

/** A node that knows where focus is, and loses it when it is taken away. */
export class FakeNode {
  readonly children: FakeNode[] = [];
  readonly attrs: Record<string, string> = {};
  readonly listeners: Record<string, Array<(event: unknown) => unknown>> = {};
  readonly dataset: Record<string, string> = {};
  readonly style = { setProperty: (): void => undefined };
  readonly classList = { add: (): void => undefined, remove: (): void => undefined };
  className = "";
  ownText = "";
  value = "";
  checked = false;
  hidden = false;
  disabled = false;
  open = false;
  files: { readonly name: string; text(): Promise<string> }[] = [];
  parentNode: FakeNode | null = null;
  constructor(readonly tag: string) {}
  get id(): string {
    return this.attrs["id"] ?? "";
  }
  set id(value: string) {
    this.attrs["id"] = value;
  }
  contains(node: FakeNode | null): boolean {
    for (let at = node; at !== null; at = at.parentNode) if (at === this) return true;
    return false;
  }
  get isConnected(): boolean {
    return fakeBody.contains(this);
  }
  get textContent(): string {
    return this.ownText + this.children.map((c) => c.textContent).join("");
  }
  set textContent(value: string) {
    for (const child of [...this.children]) this.removeChild(child);
    this.ownText = value;
    if (this.attrs["data-live"] !== undefined && value !== "") said.push(value);
  }
  get firstChild(): FakeNode | null {
    return this.children[0] ?? null;
  }
  setAttribute(name: string, value: string): void {
    this.attrs[name] = value;
    if (name === "checked") this.checked = true;
    if (name === "hidden") this.hidden = true;
    if (name === "disabled") this.disabled = true;
    if (name === "value") this.value = value;
  }
  getAttribute(name: string): string | null {
    return this.attrs[name] ?? null;
  }
  removeAttribute(name: string): void {
    delete this.attrs[name];
  }
  addEventListener(name: string, fn: (event: unknown) => unknown): void {
    this.listeners[name] = [...(this.listeners[name] ?? []), fn];
  }
  appendChild<T extends FakeNode>(child: T): T {
    child.parentNode?.removeChild(child);
    child.parentNode = this;
    this.children.push(child);
    return child;
  }
  append(...nodes: FakeNode[]): void {
    for (const node of nodes) this.appendChild(node);
  }
  removeChild(child: FakeNode): void {
    const on = fakeDocument.activeElement;
    this.children.splice(this.children.indexOf(child), 1);
    child.parentNode = null;
    if (child.contains(on)) fakeDocument.activeElement = fakeBody;
  }
  remove(): void {
    this.parentNode?.removeChild(this);
  }
  replaceChildren(...nodes: FakeNode[]): void {
    this.textContent = "";
    for (const node of nodes) this.appendChild(node);
  }
  replaceWith(next: FakeNode): void {
    const parent = this.parentNode as FakeNode;
    const at = parent.children.indexOf(this);
    next.parentNode?.removeChild(next);
    parent.removeChild(this);
    parent.children.splice(at, 0, next);
    next.parentNode = parent;
  }
  /** The first field under it: all a dialog looks for. */
  querySelector(): FakeNode | null {
    return under(this).find((n) => ["input", "select", "textarea"].includes(n.tag)) ?? null;
  }
  focus(): void {
    if (this.isConnected) fakeDocument.activeElement = this;
  }
  showModal(): void {
    this.open = true;
  }
  close(): void {
    this.open = false;
  }
  fire(name: string, event: object = {}): void {
    const given = { preventDefault: () => {}, stopPropagation: () => {}, target: this, ...event };
    for (const fn of this.listeners[name] ?? []) void fn(given);
  }
  click(): void {
    if (!this.disabled) this.fire("click");
  }
}

/** Every text a live region was given, in order. */
export const said: string[] = [];
export const fakeBody = new FakeNode("body");

/** Every node under `node`, in document order. */
export const under = (node: FakeNode): FakeNode[] =>
  node.children.flatMap((child) => [child, ...under(child)]);

export const fakeDocument = {
  activeElement: fakeBody as FakeNode,
  body: fakeBody,
  createElement: (tag: string) => new FakeNode(tag),
  createTextNode: (value: string) => {
    const node = new FakeNode("#text");
    node.ownText = value;
    return node;
  },
  getElementById: (id: string) => under(fakeBody).find((n) => n.id === id) ?? null,
  querySelectorAll: (): FakeNode[] => [],
};

/** Put the double in place of the browser's own; answers what puts everything back. */
export function installFakeDom(over: Readonly<Record<string, unknown>> = {}): () => void {
  const g = globalThis as Record<string, unknown>;
  const given: Record<string, unknown> = {
    document: fakeDocument,
    Node: FakeNode,
    HTMLElement: FakeNode,
    ...over,
  };
  const before = Object.fromEntries(Object.keys(given).map((name) => [name, g[name]]));
  Object.assign(g, given);
  return () => {
    // Taken off the page, the live regions are made anew for whoever speaks next.
    clearFakeDom();
    for (const [name, value] of Object.entries(before)) {
      if (value === undefined) Reflect.deleteProperty(g, name);
      else g[name] = value;
    }
  };
}

/** An empty page, with nothing said and nothing in focus. */
export function clearFakeDom(): void {
  fakeBody.textContent = "";
  fakeDocument.activeElement = fakeBody;
  said.length = 0;
}

/** Let every answer arrive, and everything that waits a turn happen. */
export async function settled(turns = 12): Promise<void> {
  for (let i = 0; i < turns; i += 1) await new Promise((done) => setImmediate(done));
}
