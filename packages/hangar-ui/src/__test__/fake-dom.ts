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
  readonly classList = {
    add: (): void => undefined,
    remove: (): void => undefined,
    toggle: (): void => undefined,
  };
  className = "";
  ownText = "";
  value = "";
  checked = false;
  hidden = false;
  disabled = false;
  open = false;
  scrollTop = 0;
  scrollHeight = 0;
  clientHeight = 0;
  /** Where the caret is in a field, as a browser keeps it. */
  selectionStart: number | null = null;
  selectionEnd: number | null = null;
  setSelectionRange(start: number, end: number): void {
    this.selectionStart = start;
    this.selectionEnd = end;
  }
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
  get childNodes(): readonly FakeNode[] {
    return this.children;
  }
  get nextSibling(): FakeNode | null {
    const beside = this.parentNode?.children ?? [];
    return beside[beside.indexOf(this) + 1] ?? null;
  }
  get tagName(): string {
    return this.tag.toUpperCase();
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
  /** Put `child` before `at`, or last: a node that is on the page is taken off it first. */
  insertBefore<T extends FakeNode>(child: T, at: FakeNode | null): T {
    child.parentNode?.removeChild(child);
    child.parentNode = this;
    this.children.splice(at === null ? this.children.length : this.children.indexOf(at), 0, child);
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
  replaceChildren(...nodes: (FakeNode | string)[]): void {
    this.textContent = "";
    for (const node of nodes) {
      this.appendChild(typeof node === "string" ? fakeDocument.createTextNode(node) : node);
    }
  }
  replaceWith(next: FakeNode): void {
    const parent = this.parentNode as FakeNode;
    const at = parent.children.indexOf(this);
    next.parentNode?.removeChild(next);
    parent.removeChild(this);
    parent.children.splice(at, 0, next);
    next.parentNode = parent;
  }
  querySelectorAll(tagName: string): readonly FakeNode[] {
    return under(this).filter((n) => n.tagName === tagName.toUpperCase());
  }
  /**
   * The first field under it, which is all a dialog looks for; or the first node a selector
   * names by its tag alone, by one `.class` or by one `data-` value.
   */
  querySelector(selector = "input"): FakeNode | null {
    const named = /^\[data-([a-z]+)="(.*)"\]$/.exec(selector);
    if (named !== null) {
      return under(this).find((n) => n.dataset[named[1] as string] === named[2]) ?? null;
    }
    const name = /^\.([\w-]+)$/.exec(selector)?.[1];
    if (name !== undefined) {
      return under(this).find((n) => n.className.split(" ").includes(name)) ?? null;
    }
    if (/^(?:a|button|h[1-6]|tbody|form)$/.test(selector)) {
      return under(this).find((n) => n.tag === selector) ?? null;
    }
    return under(this).find((n) => ["input", "select", "textarea"].includes(n.tag)) ?? null;
  }
  before(...nodes: FakeNode[]): void {
    for (const node of nodes) this.parentNode?.insertBefore(node, this);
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
  createElementNS: (_ns: string, tag: string) => new FakeNode(tag),
  createTextNode: (value: string) => {
    const node = new FakeNode("#text");
    node.ownText = value;
    return node;
  },
  getElementById: (id: string) => under(fakeBody).find((n) => n.id === id) ?? null,
  querySelectorAll: (): FakeNode[] => [],
};

/**
 * Put the double in place of the browser's own; answers what puts everything back. Every
 * test file of a run shares the one page, so it is empty on the way in and on the way out.
 */
export function installFakeDom(over: Readonly<Record<string, unknown>> = {}): () => void {
  const g = globalThis as Record<string, unknown>;
  const given: Record<string, unknown> = {
    document: fakeDocument,
    Node: FakeNode,
    HTMLElement: FakeNode,
    ...over,
  };
  const before = Object.fromEntries(Object.keys(given).map((name) => [name, g[name]]));
  clearFakeDom();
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
