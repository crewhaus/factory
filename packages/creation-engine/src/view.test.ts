/**
 * A session as a person reads it: who may see it, what is hidden from whom, and that a
 * source, a made file or a cost is never shown as something it is not.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addToTray, answerQuestion } from "./session/steps";
import {
  type OpenOptions,
  type SessionHead,
  openSession,
  readSession,
  transition,
  underLease,
  writeDraft,
} from "./session/store";
import {
  REFLECTION_NOT_RELEASED,
  REFLECTION_NO_MODEL,
  type SessionViewer,
  costLabel,
  maySeeSession,
  plannedGeneration,
  plannedName,
  reflectionView,
  resourceId,
  resourceView,
  sessionSummary,
  sessionView,
  startedBy,
} from "./view";

const ROOTS: string[] = [];
const home = (): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "creation-view-")));
  ROOTS.push(dir);
  return join(dir, "creation");
};
afterAll(() => {
  for (const dir of ROOTS) rmSync(dir, { recursive: true, force: true });
});

const ANA = "prn_01m9d71tf97bs89yc8be9e9zsg";
const BEN = "prn_01m9d71tf97bs89yc8be9e9zsh";
const TOKEN = "crd_01m9d71tf97bs89yc8be9e9zsg";
const viewer = (over: Partial<SessionViewer> = {}): SessionViewer => ({
  actor: ANA,
  managesHome: false,
  managesRegistry: true,
  owner: false,
  ...over,
});
const opened = (root: string, over: Partial<OpenOptions> = {}): SessionHead =>
  openSession({ root, outcome: "something-else", createdBy: ANA, from: "home", ...over });

describe("who may see a session", () => {
  test("the person who started it and whoever manages Home, and nobody else", () => {
    const head = opened(home());
    expect(maySeeSession(head, viewer())).toBe(true);
    expect(maySeeSession(head, viewer({ actor: BEN }))).toBe(false);
    expect(maySeeSession(head, viewer({ actor: BEN, managesHome: true }))).toBe(true);
  });

  test("a token sees only what was started with that same token", () => {
    const root = home();
    const own = opened(root, { credential: TOKEN });
    const persons = opened(root);
    const token = viewer({ credential: TOKEN });
    expect([maySeeSession(own, token), maySeeSession(persons, token)]).toEqual([true, false]);
    const other = viewer({ credential: "crd_01m9d71tf97bs89yc8be9e9zsh" });
    expect(maySeeSession(own, other)).toBe(false);
    // Managing Home is a person's right: it opens nothing more to a token.
    expect(maySeeSession(persons, { ...token, managesHome: true })).toBe(false);
  });

  test("with no account, the person at this computer started what init and the terminal did", () => {
    const root = home();
    const { actor: _, ...local } = viewer();
    expect(startedBy(opened(root, { createdBy: null }), local)).toBe(true);
    expect(startedBy(opened(root, { createdBy: `local:#${"a".repeat(64)}` }), local)).toBe(true);
    expect(startedBy(opened(root), local)).toBe(false);
    expect(maySeeSession(opened(root, { createdBy: null }), local)).toBe(false);
  });
});

describe("what a session shows", () => {
  test("a folder only to who may see folders; everyone else is told it is hidden", () => {
    const root = home();
    const { crs } = opened(root);
    const folder = realpathSync(mkdtempSync(join(tmpdir(), "creation-view-folder-")));
    ROOTS.push(folder);
    const source = addToTray(root, crs, { kind: "path", path: folder }, {});
    const hidden = { note: "Folders are hidden.", needs: "home.registry.manage" };
    const shown = sessionView(root, crs, viewer(), { model: null, hidden });
    expect(shown.sources).toMatchObject([{ id: source.id, kind: "path", target: folder }]);
    expect(shown.note).toBeNull();
    const kept = sessionView(root, crs, viewer({ managesRegistry: false }), {
      model: null,
      hidden,
    });
    expect(kept.sources).toMatchObject([{ id: source.id, target: null }]);
    expect(kept).toMatchObject({ note: hidden.note, needs: hidden.needs, folder: null });
    expect(JSON.stringify(kept)).not.toContain(folder);
  });

  test("the questions carry the answers given, and what is still missing", () => {
    const root = home();
    const { crs } = opened(root);
    answerQuestion(root, crs, "name", { text: "notes" });
    const view = sessionView(root, crs, viewer(), { model: null });
    expect(view.questions.find((q) => q.id === "name")?.answer).toBe("notes");
    expect(view.missing).toContain("purpose");
    expect(view.missing).not.toContain("name");
    expect(sessionSummary(root, readSession(root, crs).head, viewer())).toMatchObject({
      id: crs,
      mine: true,
      harness: null,
    });
  });

  test("a saved answer that makes no harness is named with its question, and nothing else is hidden", () => {
    const root = home();
    const { crs } = opened(root);
    answerQuestion(root, crs, "name", { text: "notes" });
    answerQuestion(root, crs, "purpose", { text: "Take notes." });
    const read = () => sessionView(root, crs, viewer(), { model: null });
    expect(read()).toMatchObject({ problem: null, agreement: { pending: expect.any(Array) } });
    writeDraft(root, crs, "answers", { name: "notes", purpose: "Take notes.", budget: "lots" });
    expect(read()).toMatchObject({
      problem: { question: "budget", message: "Give an amount in dollars, like 20." },
      agreement: null,
    });
    // It can be put right: the answer that repairs it is saved.
    answerQuestion(root, crs, "budget", { text: "$20" });
    expect(read().problem).toBeNull();
  });

  test("a session that has picked nothing to make has no problem to show", () => {
    const root = home();
    const { crs } = opened(root, { outcome: null });
    expect(sessionView(root, crs, viewer(), { model: null })).toMatchObject({
      problem: null,
      missing: [],
    });
  });

  test("a planned harness is called by the whole name its spec carries", () => {
    const root = home();
    const { crs } = opened(root);
    answerQuestion(root, crs, "name", { text: "My Harness" });
    const planned = plannedGeneration(root, readSession(root, crs).head, true);
    if (!("plan" in planned)) throw new Error(planned.problem.message);
    expect(plannedName(planned.plan)).toBe("My Harness");
  });

  test("a step whose command stopped reads as unknown, and reading changes nothing", () => {
    const root = home();
    const { crs } = opened(root);
    transition(root, crs, "discover", "working");
    const before = readFileSync(join(root, crs, "session.json"), "utf8");
    const steps = sessionView(root, crs, viewer(), { model: null }).steps;
    expect(steps.find((s) => s.step === "discover")?.state).toBe("unknown");
    expect(readFileSync(join(root, crs, "session.json"), "utf8")).toBe(before);
    // While the command runs, it is at work.
    underLease(root, crs, { what: "reading your sources" }, () => {
      transition(root, crs, "discover", "working");
      const view = sessionView(root, crs, viewer(), { model: null });
      expect(view.busy).toBe("reading your sources");
      expect(view.steps.find((s) => s.step === "discover")?.state).toBe("working");
    });
  });

  test("a cost with no known price says so, and is never shown as free", () => {
    expect(costLabel(null)).toBe("Cost unknown");
    expect(costLabel(1_250_000)).toBe("$1.25");
  });

  test("reading with a model says why it is off", () => {
    expect(reflectionView("acme/large")).toEqual({
      available: false,
      model: "acme/large",
      reason: REFLECTION_NOT_RELEASED,
    });
    expect(reflectionView(null, true).reason).toBe(REFLECTION_NO_MODEL);
    expect(reflectionView("acme/large", true)).toMatchObject({ available: true, reason: null });
  });

  test("a made file is named by an id, and its path only to who may see folders", () => {
    const item = {
      kind: "harness-dir",
      path: "/srv/harnesses/notes",
      confirmName: "notes",
    } as never;
    expect(resourceId(item)).toMatch(/^harness-dir\.[0-9a-f]{16}$/);
    expect(resourceView(item, viewer())).toMatchObject({
      label: "/srv/harnesses/notes",
      confirmName: "notes",
    });
    const hidden = resourceView(item, viewer({ managesRegistry: false }), "It was edited.");
    expect(hidden).toEqual({
      id: resourceId(item),
      kind: "harness-dir",
      label: null,
      kept: "It was edited.",
    });
  });
});
