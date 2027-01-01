/**
 * Deployments: what a refused activation leaves under its button, and that the button keeps
 * focus while it works.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
// @ts-expect-error — hand-written browser JS, typed as text for the embed map
import { refusalModel, renderDeploy } from "../assets/js/views/deploy.js";

const CTX = { id: "hrn_0123456789abcdef", dir: "/srv/a harness" };
const DEP = "dep_01m76e6f05hp514w9j4v3qymka";

const GATES = [
  { gate: "protected-environment", result: "passed" },
  {
    gate: "rehearsal",
    result: "not-run",
    say: "This build was not rehearsed.",
    verb: `crewhaus rehearse run --deployment ${DEP}`,
  },
  {
    gate: "connections",
    result: "failed",
    say: "Web is down. Api is down.",
    verb: "crewhaus repo sync web",
    findings: [
      { say: "Web is down.", verb: "crewhaus repo sync web" },
      { say: "Api is down.", verb: "crewhaus repo sync api" },
    ],
  },
  {
    gate: "authority",
    result: "failed",
    say: "Build it again.",
    verb: "crewhaus compile crewhaus.yaml --stage",
  },
  {
    gate: "spend",
    result: "needs-owner",
    say: "It has no budget in dollars.",
    ack: ["unbounded-spend"],
  },
];
const REFUSED = { message: "This build was not rehearsed.", gates: GATES };

/** Just enough of a page to press a button in it. */
class FakeNode {
  readonly children: FakeNode[] = [];
  readonly attrs: Record<string, string> = {};
  readonly listeners: Record<string, Array<(event: unknown) => unknown>> = {};
  readonly dataset: Record<string, string> = {};
  readonly style = { setProperty: (): void => undefined };
  readonly classList = { add: (): void => undefined, remove: (): void => undefined };
  className = "";
  ownText = "";
  constructor(readonly tag: string) {}
  get textContent(): string {
    return this.ownText + this.children.map((c) => c.textContent).join("");
  }
  set textContent(value: string) {
    this.children.splice(0);
    this.ownText = value;
  }
  get firstChild(): FakeNode | null {
    return this.children[0] ?? null;
  }
  setAttribute(name: string, value: string): void {
    this.attrs[name] = value;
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
  appendChild(child: FakeNode): FakeNode {
    this.children.push(child);
    return child;
  }
  append(...nodes: FakeNode[]): void {
    this.children.push(...nodes);
  }
  removeChild(child: FakeNode): void {
    this.children.splice(this.children.indexOf(child), 1);
  }
  replaceChildren(...nodes: FakeNode[]): void {
    this.children.splice(0, this.children.length, ...nodes);
  }
}
const under = (node: FakeNode): FakeNode[] => node.children.flatMap((c) => [c, ...under(c)]);

const g = globalThis as Record<string, unknown>;
const before = { document: g["document"], Node: g["Node"], fetch: g["fetch"] };
let asked: string[] = [];
let answer: () => Response = () => Response.json({});
beforeAll(() => {
  const body = new FakeNode("body");
  g["Node"] = FakeNode;
  g["document"] = {
    body,
    cookie: "",
    createElement: (tag: string) => new FakeNode(tag),
    createTextNode: (value: string) => {
      const node = new FakeNode("#text");
      node.ownText = value;
      return node;
    },
    getElementById: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: () => undefined,
  };
  g["fetch"] = async (url: string | URL | Request, init?: RequestInit) => {
    if (init?.method === "POST") {
      asked.push(String(url));
      return answer();
    }
    const record = { id: DEP, state: "prepared", artifact: { digest: "sha256:1" } };
    return Response.json({ deployments: [{ verified: true, record }], path: "x", note: null });
  };
});
afterAll(() => Object.assign(g, before));

describe("a refused activation", () => {
  test("lists each check that is not passed, each problem with a command that runs for this harness", () => {
    const model = refusalModel(REFUSED, DEP, CTX);
    expect(model.message).toBe("This build was not rehearsed.");
    expect(
      model.rows.map((r: { name: string; word: string; problems: { command: string }[] }) => [
        r.name,
        r.word,
        r.problems.map((p) => p.command),
      ]),
    ).toEqual([
      [
        "Rehearsal",
        "Not done yet",
        [`crewhaus rehearse run --deployment ${DEP} --harness ${CTX.id}`],
      ],
      [
        "Keys and connections",
        "Failed",
        [
          `crewhaus repo sync web --harness ${CTX.id}`,
          `crewhaus repo sync api --harness ${CTX.id}`,
        ],
      ],
      [
        "What it may do",
        "Failed",
        ["cd '/srv/a harness' && crewhaus compile crewhaus.yaml --stage"],
      ],
      ["Spending", "Needs the owner", [""]],
    ]);
    expect(model.accept).toBe(
      `crewhaus deploy activate ${DEP} --harness ${CTX.id} --ack unbounded-spend`,
    );
  });

  test("with no list says its message, and the command when there is one", () => {
    const model = refusalModel({ message: "Not kept.", verb: "crewhaus compile x" }, DEP, CTX);
    expect(model.rows[0].problems[0].command).toBe("cd '/srv/a harness' && crewhaus compile x");
    expect(refusalModel(null, DEP, CTX)).toEqual({
      message: "The build was not activated",
      rows: [],
      accept: "",
    });
  });

  test("stays under the button in a polite region, and the button is never disabled", async () => {
    const root = new FakeNode("div");
    await renderDeploy(root, CTX);
    const button = under(root).find((n) => n.attrs["aria-label"] === `Activate this build, ${DEP}`);
    const region = under(root).find((n) => n.attrs["role"] === "status");
    if (button === undefined || region === undefined) throw new Error("not drawn");
    // Its name, which holds the build, begins with the words it shows.
    expect(button.textContent).toBe("Activate this build");
    expect([region.attrs["aria-live"], region.textContent]).toEqual(["polite", ""]);
    asked = [];
    answer = () => Response.json(REFUSED, { status: 409 });
    const press = button.listeners["click"]?.[0] as (event: unknown) => Promise<void>;
    const [first, second] = [press({}), press({})];
    expect([button.attrs["aria-disabled"], button.attrs["disabled"]]).toEqual(["true", undefined]);
    await Promise.all([first, second]);
    // Pressed twice while it worked: asked once.
    expect(asked).toHaveLength(1);
    expect(button.attrs["aria-disabled"]).toBe("false");
    for (const text of [
      "Rehearsal",
      "Not done yet",
      "Web is down.",
      "Api is down.",
      "crewhaus repo sync api",
      "--ack unbounded-spend",
    ]) {
      expect(region.textContent).toContain(text);
    }
    // Asked again, it says what is so now and nothing of before.
    answer = () => Response.json({ message: "Another build was activated." }, { status: 409 });
    await press({});
    expect(region.textContent).toBe("Another build was activated.");
  });
});
