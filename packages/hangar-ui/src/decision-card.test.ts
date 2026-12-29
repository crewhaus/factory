/**
 * One decision card: who decided is the server's sentence, shown verbatim, whether a
 * delegation rule decided or a person did; the input, the places, what it supersedes,
 * the class it needs, what it is bound to and its fallback all reach the card; and the
 * card never words "decided by" itself. A refused choice says what changed and who won.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";

class FakeNode {
  readonly children: FakeNode[] = [];
  readonly attrs: Record<string, string> = {};
  readonly dataset: Record<string, string> = {};
  readonly style: Record<string, string> = {};
  readonly classes = new Set<string>();
  readonly listeners: Record<string, (event: object) => unknown> = {};
  parentNode: FakeNode | null = null;
  ownText = "";
  constructor(readonly tag: string) {}
  get className(): string {
    return [...this.classes].join(" ");
  }
  set className(value: string) {
    this.classes.clear();
    for (const c of value.split(/\s+/)) if (c !== "") this.classes.add(c);
  }
  get textContent(): string {
    return this.ownText + this.children.map((c) => c.textContent).join("");
  }
  set textContent(value: string) {
    this.children.length = 0;
    this.ownText = value;
  }
  setAttribute(name: string, value: string): void {
    this.attrs[name] = value;
  }
  addEventListener(name: string, fn: (event: object) => unknown): void {
    this.listeners[name] = fn;
  }
  appendChild<T extends FakeNode>(child: T): T {
    this.children.push(child);
    child.parentNode = this;
    return child;
  }
  replaceWith(next: FakeNode): void {
    const within = (this.parentNode as FakeNode).children;
    within.splice(within.indexOf(this), 1, next);
    next.parentNode = this.parentNode;
  }
  remove(): void {
    const within = (this.parentNode as FakeNode).children;
    within.splice(within.indexOf(this), 1);
  }
  contains(node: FakeNode): boolean {
    return this === node || this.children.some((c) => c.contains(node));
  }
  focus(): void {
    (document as unknown as { activeElement: FakeNode }).activeElement = this;
  }
}

const saved = {
  document: (globalThis as Record<string, unknown>)["document"],
  Node: (globalThis as Record<string, unknown>)["Node"],
};
beforeAll(() => {
  const g = globalThis as Record<string, unknown>;
  g["Node"] = FakeNode;
  g["document"] = {
    addEventListener: () => {},
    hidden: false,
    activeElement: null,
    body: new FakeNode("body"),
    createElement: (tag: string) => new FakeNode(tag),
    createTextNode: (value: string) => {
      const node = new FakeNode("#text");
      node.ownText = value;
      return node;
    },
  };
});
afterAll(() => {
  const g = globalThis as Record<string, unknown>;
  g["document"] = saved.document;
  g["Node"] = saved.Node;
});

// @ts-expect-error — hand-written browser JS, typed as text for the embed map
const card = await import("../assets/js/views/decision-card.js");

const DELEGATED =
  "Decided by delegation rule Merge reviewed pull requests (revision 2), turned on by Olive on 2 Nov 2026";

const MERGE = {
  id: "dec_01jc0000000000000000000003",
  kind: "merge",
  harness: "hrn_000000000000000a",
  ref: "hrn_000000000000000a/decision/dec_01jc0000000000000000000003",
  state: "granted",
  requiredClass: "maintainer",
  decision: "grant",
  resolvedBy: "delegation",
  delegation: { rule: "rule_01jc0000000000000000000002", revision: 2 },
  appliedBy: "prn_01jc00000000000000000000aa",
  decidedByText: DELEGATED,
};

const TOOL = {
  id: "appr_00000000000000e1",
  harness: "hrn_000000000000000a",
  toolName: "SendMessage",
  input: { channel: "ops", text: "ship it" },
  places: [{ path: "channels/ops" }],
  supersedes: { id: "appr_00000000000000e0" },
  runId: "run_00000000000000a0",
  requiredClass: "operator",
  bindingDigest: "abc123",
  fallback: "carry-on",
  expiresAt: "2099-01-01T00:00:00.000Z",
  state: "pending",
};

function all(node: FakeNode): FakeNode[] {
  return [node, ...node.children.flatMap(all)];
}

describe("a choice that was taken", () => {
  type Answer = { ok: boolean; status: number; body?: object; error?: object };
  const SETTINGS = {
    ...MERGE,
    kind: "agreement-approval",
    state: "pending",
    decision: undefined,
    decidedByText: undefined,
    subject: {
      crs: "crs_01m76e6f05hp514w9j4v3qymka",
      rows: ["publish"],
      settings: [{ id: "publish", label: "Publishing", consequence: "On its own" }],
    },
  };
  /** Press a choice on `decision`, which Home answers with `answer` and then reads as `now`. */
  const pressed = async (
    label: string,
    decision: object,
    answer: Answer,
    now: object | null,
    elsewhere?: FakeNode,
  ) => {
    const asked: string[] = [];
    const said: string[] = [];
    const page = new FakeNode("div");
    const deps = {
      announce: (words: string) => said.push(words),
      createAction: (id: string) => ({
        run: async () => {
          asked.push(id);
          return answer;
        },
      }),
      call: async (id: string, opts: { params: object }) => {
        asked.push(id);
        expect(opts.params).toEqual({
          ref: (decision as { ref?: string }).ref ?? expect.anything(),
        });
        return now === null ? { ok: false, status: 503, error: {} } : { ok: true, body: now };
      },
    };
    page.appendChild(card.renderDecisionCard(decision, { deps }) as FakeNode);
    const button = all(page).find((n) => n.tag === "button" && n.ownText === label) as FakeNode;
    (elsewhere ?? button).focus();
    button.listeners["click"]?.({});
    // Pressed again before Home answered: the same press.
    button.listeners["click"]?.({});
    await new Promise((done) => setImmediate(done));
    const on = (document as unknown as { activeElement: FakeNode }).activeElement;
    return {
      asked,
      said,
      text: page.textContent,
      status: all(page).find((n) => n.classes.has("decision-status"))?.textContent,
      on,
      buttons: all(page)
        .filter((n) => n.tag === "button")
        .map((n) => n.ownText),
    };
  };
  const took: Answer = { ok: true, status: 200, body: {} };

  for (const [what, label, decision, now, says, chip] of [
    [
      "settings that were saved",
      "Grant",
      SETTINGS,
      { ...SETTINGS, state: "consumed" },
      "Granted. The settings are saved.",
      "Used",
    ],
    ["settings refused", "Deny", SETTINGS, { ...SETTINGS, state: "denied" }, "Denied.", "Denied"],
    ["a tool", "Grant", TOOL, { ...TOOL, state: "granted" }, "Granted.", "Granted"],
  ] as const) {
    test(`${what}: the card is drawn again as it is now, with focus on what came of it`, async () => {
      const after = await pressed(label, decision, took, now);
      expect(after.asked).toEqual(["decisions.resolve", "decisions.get"]);
      expect([after.buttons, after.status, after.on.textContent]).toEqual([[], says, says]);
      expect(after.text).toContain(chip);
    });
  }

  test("a grant whose settings are not saved yet says so, and can be pressed again", async () => {
    const after = await pressed("Grant", SETTINGS, took, { ...SETTINGS, state: "granted" });
    expect(after.status).toBe("Granted. The settings are not saved yet.");
    expect(after.buttons).toEqual(["Grant"]);
  });

  test("when it cannot be read again, nothing is left to press", async () => {
    const after = await pressed("Grant", SETTINGS, took, null);
    expect([after.buttons, after.status, after.on.textContent]).toEqual([
      [],
      "Granted.",
      "Granted.",
    ]);
  });

  test("one that someone else decided, or that changed, is drawn as it is now", async () => {
    const won = { ok: false, status: 409, error: { code: "already_decided" } };
    const decided = await pressed("Deny", TOOL, won, { ...TOOL, state: "granted" });
    expect([decided.buttons, decided.status]).toEqual([[], "Someone already decided this."]);
    const moved = { ok: false, status: 412, error: {} };
    const changed = await pressed("Grant", TOOL, moved, { ...TOOL, bindingDigest: "def" });
    expect([changed.buttons, changed.status]).toEqual([
      ["Grant", "Deny"],
      "This changed since you opened it.",
    ]);
  });

  test("any other refusal leaves the card as it was, and focus stays with who went on", async () => {
    const no = { ok: false, status: 403, error: { message: "Only an owner can do that." } };
    const refused = await pressed("Grant", TOOL, no, TOOL);
    expect(refused.asked).toEqual(["decisions.resolve"]);
    expect([refused.buttons, refused.status]).toEqual([
      ["Grant", "Deny"],
      "Only an owner can do that.",
    ]);
    const link = new FakeNode("a");
    const after = await pressed("Grant", TOOL, took, { ...TOOL, state: "granted" }, link);
    expect(after.on).toBe(link);
    // They are told what came of it, since the line that says so did not take focus.
    expect(after.said).toEqual(["Granted."]);
    const here = await pressed("Grant", TOOL, took, { ...TOOL, state: "granted" });
    expect(here.said).toEqual([]);
  });

  test("a grant that could not be written is drawn as kept: granted again, and not refused", async () => {
    const message = "Your approval is kept, but the settings could not be written yet.";
    const no = { ok: false, status: 503, error: { reason: "not_written", message } };
    const kept = await pressed("Grant", SETTINGS, no, { ...SETTINGS, state: "granted" });
    expect([kept.buttons, kept.status, kept.on.textContent]).toEqual([["Grant"], message, message]);
    expect(kept.text).toContain("Granted, not written yet");
    // When it cannot be read again, both buttons stay: nothing says that it is decided.
    const unread = await pressed("Grant", SETTINGS, no, null);
    expect([unread.buttons, unread.status]).toEqual([["Grant", "Deny"], message]);
  });
});

describe("the decision card", () => {
  test("a delegated decision's text is the server's, verbatim, and names no person", () => {
    const model = card.decisionCardModel(MERGE, Date.parse("2026-11-20T00:00:00Z"));
    expect(model.decidedByText).toBe(DELEGATED);
    expect(model.title).toBe("Merge");
    expect(model.stateWords).toBe("Granted");
    expect(model.classNeeded).toBe("Needs a Maintainer");
    const drawn = card.renderDecisionCard(MERGE) as FakeNode;
    const texts = all(drawn).map((n) => n.ownText);
    expect(texts).toContain(DELEGATED);
    expect(drawn.textContent).not.toContain(MERGE.appliedBy);
  });

  test("a person's decision reads as the server words it", () => {
    const person = {
      ...TOOL,
      state: "granted",
      decision: "grant",
      decidedByText: "Decided by Sam",
    };
    const drawn = card.renderDecisionCard(person) as FakeNode;
    expect(all(drawn).map((n) => n.ownText)).toContain("Decided by Sam");
  });

  test("the model never words who decided: a row without the server's text shows none", () => {
    const model = card.decisionCardModel(
      {
        ...TOOL,
        state: "granted",
        decision: "grant",
        decidedBy: "Sam",
        decidedByPrincipal: "prn_x",
      },
      0,
    );
    expect(model.decidedByText).toBeNull();
    const drawn = card.renderDecisionCard({
      ...TOOL,
      state: "granted",
      decidedBy: "Sam",
    }) as FakeNode;
    expect(drawn.textContent.toLowerCase()).not.toContain("decided by");
  });

  test("input, places, what it supersedes, class, binding and fallback all reach the card", () => {
    const model = card.decisionCardModel(TOOL, Date.parse("2026-11-20T00:00:00Z"));
    expect(model.input).toEqual({ shown: true, value: TOOL.input });
    expect(model.places).toEqual(TOOL.places);
    expect(model.supersedes).toEqual(TOOL.supersedes);
    expect(model.classNeeded).toBe("Needs an Operator");
    expect(model.binding).toBe("Bound to this run and this spec revision");
    expect(model.fallback).toBe("If no one answers in time, it carries on with other work.");
    expect(model.runHref).toBe("#/i/hrn_000000000000000a/run/run_00000000000000a0");
    expect(model.expect).toBe("abc123");
    expect(model.choices).toEqual(["grant", "deny"]);
    const text = (card.renderDecisionCard(TOOL) as FakeNode).textContent;
    for (const piece of ["ship it", "channels/ops", "appr_00000000000000e0", "Needs an Operator"]) {
      expect(`${piece}: ${text.includes(piece)}`).toBe(`${piece}: true`);
    }
  });

  test("withheld input says so, and no input key means none is shown", () => {
    expect(
      card.decisionCardModel({ ...TOOL, input: undefined, inputWithheld: true }, 0).input?.shown,
    ).toBe(false);
    expect(card.decisionCardModel(MERGE, 0).input).toBeNull();
  });

  test("input withheld for private notes says so in place of the content words, and is still decided", () => {
    const { input: _input, ...rest } = TOOL as Record<string, unknown>;
    const about = { ...rest, inputWithheld: true, hidden: ["people"] };
    const model = card.decisionCardModel(about, 0);
    expect(model.input).toEqual({
      shown: false,
      note: "Used private profile notes, so what it sent is hidden. It can still be allowed or refused.",
    });
    expect(model.choices).toEqual(["grant", "deny"]);
    const text = (card.renderDecisionCard(about) as FakeNode).textContent;
    expect(text).toContain("Used private profile notes, so what it sent is hidden.");
    expect(text).not.toContain("may not read");
    expect(card.decisionCardModel({ ...about, state: "denied" }, 0).input).toEqual({
      shown: false,
      note: "Used private profile notes, so what it sent is hidden.",
    });
    expect(card.decisionCardModel({ ...rest, inputWithheld: true }, 0).input).toEqual({
      shown: false,
      note: "You may not read this harness's content, so the input is hidden.",
    });
  });

  test("a choice sends the binding digest as expect, through one action", async () => {
    const sent: unknown[] = [];
    const model = card.decisionCardModel(TOOL, 0);
    const answer = await card.chooseDecision(model, "grant", {
      createAction: (id: string, opts: unknown) => {
        sent.push({ id, opts });
        return { key: "k", run: async () => ({ ok: true, status: 200, body: {} }) };
      },
    });
    expect(answer.ok).toBe(true);
    expect(sent).toEqual([
      {
        id: "decisions.resolve",
        opts: {
          params: { ref: "hrn_000000000000000a/decision/appr_00000000000000e1" },
          body: { choice: "grant", expect: "abc123" },
        },
      },
    ]);
  });

  test("a refused choice says it changed, or who won and through which door", () => {
    expect(
      card.choiceRefusalWords({ ok: false, status: 412, error: { code: "precondition_failed" } }),
    ).toBe("This changed since you opened it.");
    expect(
      card.choiceRefusalWords({
        ok: false,
        status: 409,
        error: {
          code: "already_decided",
          current: { decidedByText: "Decided by Ana", surface: "slack" },
        },
      }),
    ).toBe("Someone already decided this. Decided by Ana. It was decided in Slack.");
  });

  test("a deployment vote is named, links to its inbox item and offers no choice decisions.resolve cannot find", () => {
    const quorum = {
      id: "dec_01jc0000000000000000000009",
      kind: "deploy-quorum",
      harness: "hrn_000000000000000a",
      ref: "hrn_000000000000000a/decision/dec_01jc0000000000000000000009",
      state: "pending",
      requiredClass: "maintainer",
      createdAt: "2026-11-01T00:00:00Z",
    };
    const model = card.decisionCardModel(quorum, Date.parse("2026-11-20T00:00:00Z"));
    expect(model.title).toBe("Vote on a deployment");
    expect(model.choices).toEqual([]);
    expect(model.voteHref).toBe(
      "#/home/needs-you?harness=hrn_000000000000000a&kind=deploy-approval",
    );
    const drawn = card.renderDecisionCard(quorum) as FakeNode;
    const nodes = all(drawn);
    expect(nodes.filter((n) => n.tag === "button")).toEqual([]);
    const link = nodes.find((n) => n.tag === "a" && n.ownText === "Vote in the inbox");
    expect(link?.attrs["href"]).toBe(model.voteHref);
  });

  describe("a request for the settings of a new harness", () => {
    const crs = "crs_01m76e6f05hp514w9j4v3qymka";
    const setting = (label: string, over = {}) => ({
      id: "publish",
      label,
      value: { policy: "auto" },
      consequence: "Publishes on its own only to acme/widgets",
      details: ['permissions.authority.classes.publish: {"policy":"auto"}'],
      before: null,
      beforeConsequence: "Asks before it publishes anything",
      beforeDetails: [],
      ...over,
    });
    const asked = (subject = {}, over = {}) => ({
      ...MERGE,
      kind: "agreement-approval",
      state: "pending",
      decision: undefined,
      decidedByText: undefined,
      requiredClass: "owner",
      bindingDigest: "sha256:abc",
      subject: { crs, rows: ["publish", "as-written:permissions.rules"], ...subject },
      ...over,
    });
    const drawn = (decision: object) => {
      const nodes = all(card.renderDecisionCard(decision) as FakeNode);
      return {
        text: nodes[0]?.textContent ?? "",
        buttons: nodes.filter((n) => n.tag === "button").map((n) => n.ownText),
        link: nodes.find((n) => n.ownText === "Open the setup")?.attrs["href"],
        details: nodes.find((n) => n.tag === "details")?.textContent,
        list: nodes.find((n) => n.attrs["aria-label"] === "What it asks for"),
      };
    };

    test("who may decide it reads each setting as it would be and as it is now", () => {
      const settings = [setting("Open pull requests"), setting("Spending limit", { details: [] })];
      const shown = drawn(asked({ settings }));
      expect(shown.list?.children.map((li) => li.textContent)).toEqual([
        "Open pull requests: Publishes on its own only to acme/widgetsNow: Asks before it publishes anything",
        "Spending limit: Publishes on its own only to acme/widgetsNow: Asks before it publishes anything",
      ]);
      expect(shown.details).toContain('classes.publish: {"policy":"auto"}');
      expect(shown.buttons).toEqual(["Grant", "Deny"]);
      expect(shown.link).toBe(`#/harnesses/new?session=${crs}`);
      expect(shown.text).toContain("For the settings as they were chosen.");
      expect(shown.text).not.toContain("this run");
    });

    test("one that is out of date or cannot be shown is not granted, and can be refused", () => {
      const stale = "The harness's settings changed after this was sent.";
      const old = drawn(asked({ outOfDate: stale }));
      expect(old.text).toContain(`Out of date, so it cannot be granted. ${stale}`);
      expect(old.buttons).toEqual(["Deny"]);
      const unread = drawn(asked({ settingsUnavailable: "They cannot be shown." }));
      expect(unread.text).toContain("They cannot be shown.");
      expect(unread.buttons).toEqual(["Deny"]);
      // Even beside settings, what is out of date is never granted.
      const both = asked({ outOfDate: stale, settings: [setting("Tools")] });
      expect(card.decisionCardModel(both, 0).choices).toEqual(["deny"]);
    });

    test("one that nobody can decide now says what to do first, and has nothing to press", () => {
      const first = "Home is still setting up who decides. Try again in a minute.";
      for (const over of [{}, { settings: [setting("Tools")] }]) {
        const shown = drawn(asked({ settingsUnavailable: first, undecidable: true, ...over }));
        expect(shown.buttons).toEqual([]);
      }
      expect(drawn(asked({ settingsUnavailable: first, undecidable: true })).text).toContain(first);
    });

    test("everyone else reads which settings, and has nothing to press", () => {
      const shown = drawn(asked());
      expect(shown.list?.children.map((li) => li.textContent)).toEqual([
        "Open pull requests and post updates",
        "A setting kept as written (permissions.rules)",
      ]);
      expect(shown.text).toContain("The owner sees each value.");
      expect([shown.buttons, shown.details]).toEqual([[], undefined]);
      const settled = drawn(asked({}, { state: "denied" }));
      expect(settled.text).not.toContain("The owner sees each value.");
    });

    test("the labels are the agreement's own", async () => {
      const { projectAgreement } = (await import(
        join(import.meta.dir, "..", "..", "control-service", "src", "agreement-view.ts")
      )) as { projectAgreement: (spec: string) => { id: string; label: string }[] };
      const rows = projectAgreement("name: a\ntarget: cli\n").filter((r) => r.id !== "ship");
      expect(rows.length).toBeGreaterThan(7);
      for (const { id, label } of rows) expect(card.settingLabel(id)).toBe(label);
    });

    test("a grant that is not written yet is granted again, and a settled one is not", () => {
      const granted = asked({ settings: [setting("Tools")] }, { state: "granted" });
      expect(card.decisionCardModel(granted, 0)).toMatchObject({
        choices: ["grant"],
        stateWords: "Granted, not written yet",
      });
      expect(card.decisionCardModel({ ...granted, state: "consumed" }, 0).choices).toEqual([]);
    });

    test("only an answer someone gave is said to be one; any other refusal is the server's", () => {
      for (const [status, code, reason] of [
        [409, "conflict", "out_of_date"],
        [409, "conflict", "approvers_unsynced"],
        [503, "unavailable", "not_written"],
        [412, "precondition_failed", "expired"],
      ] as const) {
        const message = `Why: ${reason}.`;
        expect(card.choiceRefusalWords({ status, error: { code, reason, message } })).toBe(message);
      }
    });
  });
});
