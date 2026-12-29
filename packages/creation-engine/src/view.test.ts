/**
 * A session as a person reads it: who may see it, what is hidden from whom, and that a
 * source, a made file or a cost is never shown as something it is not.
 */
import { afterAll, describe, expect, onTestFinished, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AgreementApprovalRow,
  type LedgerRecord,
  casAppend,
  decisionsLedger,
  readAgreementApprovals,
} from "@crewhaus/control-records";
import { projectAgreement } from "@crewhaus/control-service/agreement-view";
import { openHangarRegistry } from "@crewhaus/harness-registry";
import { OUTCOMES, SHAPE_TEMPLATES, shapeTemplate } from "./catalog";
import { generateHarness } from "./generation";
import { runCreationJob } from "./session/jobs";
import { addToTray, answerQuestion, editAgreement } from "./session/steps";
import {
  type OpenOptions,
  type SessionHead,
  openSession,
  readSession,
  sessionPaths,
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
  startedFrom,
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

  test("the checks shown are the ones that count now, and every other known one is a suggestion", async () => {
    const folder = realpathSync(mkdtempSync(join(tmpdir(), "creation-view-project-")));
    ROOTS.push(folder);
    writeFileSync(
      join(folder, "package.json"),
      JSON.stringify({ name: "widgets", scripts: { test: "vitest run" } }),
    );
    const maintaining = async (repo = "acme/widgets") => {
      const root = home();
      const { crs } = opened(root, { outcome: "maintain-project" });
      const source = addToTray(root, crs, { kind: "path", path: folder }, {});
      await runCreationJob(root, crs, "discover", {
        env: {},
        by: "sys:creation",
        mayReadFolders: true,
      });
      if (repo !== "") answerQuestion(root, crs, "repo", { text: repo });
      const checks = () => {
        const { agreement } = sessionView(root, crs, viewer(), { model: null });
        return {
          required: agreement?.checks,
          here: agreement?.checksOnThisComputer,
          suggested: agreement?.suggestedChecks,
        };
      };
      return {
        root,
        crs,
        checks,
        vitest: { argv: ["vitest", "run"], from: "project", source: source.id },
      };
    };

    // With no repository yet, what the person said is kept as they said it.
    for (const repo of ["acme/widgets", ""]) {
      const { root, crs, checks, vitest } = await maintaining(repo);
      expect(checks()).toEqual({ required: [], here: false, suggested: [vitest] } as never);
      answerQuestion(root, crs, "checks", { answer: "npm test" });
      answerQuestion(root, crs, "local-checks", { answer: "yes" });
      const npm = ["npm", "test"];
      expect(checks()).toEqual({ required: [npm], here: true, suggested: [vitest] } as never);

      // Left out and saved, a check can still be picked again; so can one only named once.
      editAgreement(root, crs, { checks: [["make", "lint"], npm] });
      editAgreement(root, crs, { checks: [], checksOnThisComputer: false });
      expect(checks()).toEqual({
        required: [],
        here: false,
        suggested: [{ argv: npm, from: "you" }, { argv: ["make", "lint"], from: "you" }, vitest],
      } as never);
      editAgreement(root, crs, { checks: [["vitest", "run"]] });
      expect(checks().required).toEqual([["vitest", "run"]]);
      answerQuestion(root, crs, "checks", { answer: "" });
      expect(checks().suggested).not.toContainEqual(vitest);
    }
  }, 20_000);

  test("the last word on the checks counts, whether it was a row or a tick", () => {
    const root = home();
    const { crs } = opened(root, { outcome: "maintain-project" });
    answerQuestion(root, crs, "repo", { text: "acme/widgets" });
    const binding = { host: "github", repo: "acme/widgets", base: "trunk" };
    editAgreement(root, crs, {
      rows: {
        checks: { project: { ...binding, checks: [["npm", "test"]] } },
        "local-checks": "this-computer",
      },
    });
    const shown = () => sessionView(root, crs, viewer(), { model: null }).agreement;
    expect([shown()?.checks, shown()?.checksOnThisComputer]).toEqual([[["npm", "test"]], true]);
    editAgreement(root, crs, { checks: [], checksOnThisComputer: false });
    expect([shown()?.checks, shown()?.checksOnThisComputer]).toEqual([[], false]);
    expect(shown()?.suggestedChecks).toEqual([]);
    // The rest of the row is as it was set.
    expect(shown()?.rows.find((r) => r.id === "checks")?.value).toEqual({
      project: { ...binding, pull_requests: { require: ["acceptance"] } },
    });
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

describe("what waits for the owner", () => {
  const DEC = "dec_01m9d71tf97bs89yc8be9e9zsg";
  const DIGEST = `sha256:${"a".repeat(64)}`;

  /** A setup whose creator's choices went to the owner, and the request to move on. */
  const askedFor = async () => {
    const root = home();
    const { crs } = opened(root, { outcome: "maintain-project" });
    for (const [question, text] of Object.entries({
      name: "steward",
      purpose: "Keep the dependencies fresh.",
      repo: "acme/widgets",
      checks: "bun test",
    })) {
      answerQuestion(root, crs, question, { text });
    }
    const dir = join(home(), "steward");
    let filed: Omit<AgreementApprovalRow, "state"> | undefined;
    const move = async (state: string, over: Record<string, unknown> = {}) => {
      const at = readAgreementApprovals(dir);
      const before = at.state === "present" ? at.rows.find((r) => r.id === DEC) : undefined;
      const { state: _, ...rest } = before ?? { ...(filed as object) };
      const done = await casAppend(decisionsLedger(dir), DEC, before?.state ?? null, {
        ...rest,
        ...over,
        state,
      } as unknown as LedgerRecord);
      expect(done.ok).toBe(true);
    };
    const made = await generateHarness(root, crs, {
      dir,
      owner: false,
      registry: openHangarRegistry({
        root: join(root, "..", "registry"),
        watchmeRoot: join(root, "..", "watchme"),
        env: {},
      }),
      check: () => [],
      fileApproval: async ({ harnessDir: _, ...subject }) => {
        filed = {
          id: DEC,
          kind: "agreement-approval",
          createdAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
          requiredClass: "owner",
          subject: {
            crs,
            specRev: subject.specRev,
            rows: subject.rows,
            rowsDigest: subject.rowsDigest,
          },
          bindingDigest: DIGEST,
          proposedBy: BEN,
        } as Omit<AgreementApprovalRow, "state">;
        await move("pending");
        return DEC;
      },
    });
    expect(made.ok).toBe(true);
    const shown = (owner: boolean) => {
      const view = sessionView(root, crs, viewer({ owner, managesHome: true }), {
        model: null,
      });
      if (view.agreement === null) throw new Error("nothing is agreed");
      return view.agreement;
    };
    const wanted = (filed as { subject: { rows: string[] } }).subject.rows;
    expect(wanted.length).toBeGreaterThan(0);
    return { root, crs, dir, move, shown, wanted };
  };

  test("is what was asked, whoever looks, with the values that were sent", async () => {
    const { root, crs, move, shown, wanted } = await askedFor();
    const values = (owner: boolean) =>
      shown(owner)
        .rows.filter((r) => wanted.includes(r.id))
        .map((r) => r.value);
    const sent = JSON.parse(readFileSync(sessionPaths(root, crs).approval, "utf8")) as {
      rows: { id: string; value: unknown }[];
    };
    for (const owner of [true, false]) {
      expect(shown(owner).pending).toEqual(wanted);
      expect(values(owner)).toEqual(
        wanted.map((id) => sent.rows.find((r) => r.id === id)?.value ?? null),
      );
    }
    // Granted and not written yet, it still waits; settled, nothing does.
    const by = { decision: "grant", decidedAt: new Date().toISOString(), decidedByPrincipal: ANA };
    await move("granted", { ...by, decidedVia: "home" });
    expect(shown(true).pending).toEqual(wanted);
    await move("consumed", { consumedAt: new Date().toISOString() });
    for (const owner of [true, false]) {
      expect([shown(owner).pending, shown(owner).notApproved]).toEqual([[], undefined]);
      expect(values(owner)).toEqual(
        wanted.map((id) => sent.rows.find((r) => r.id === id)?.value ?? null),
      );
    }
  }, 20_000);

  for (const [ending, state, over] of [
    ["denied", "denied", { decision: "deny", decidedByPrincipal: ANA, decidedVia: "home" }],
    ["expired", null, {}],
    ["superseded", "superseded", { supersededReason: "re-asked" }],
  ] as const) {
    test(`once it is ${ending}, the settings are the ones the harness was made with`, async () => {
      const { dir, move, shown, wanted } = await askedFor();
      if (state !== null) {
        const at = "decision" in over ? { decidedAt: new Date().toISOString() } : {};
        await move(state, { ...over, ...at });
      }
      const later = Date.now() + (state === null ? 2 * 86_400_000 : 0);
      const clock = spyOn(Date, "now").mockReturnValue(later);
      onTestFinished(() => clock.mockRestore());
      const made = projectAgreement(readFileSync(join(dir, "crewhaus.yaml"), "utf8"));
      for (const owner of [true, false]) {
        const agreement = shown(owner);
        expect([agreement.pending, agreement.notApproved]).toEqual([[], wanted]);
        expect(agreement.rows.map((r) => [r.id, r.value])).toEqual(
          made.map((r) => [r.id, r.value]),
        );
        expect([agreement.checks, agreement.checksOnThisComputer]).toEqual([[], false]);
      }
    }, 20_000);
  }

  test("a request that cannot be found is not shown as granted", async () => {
    const { dir, shown, wanted } = await askedFor();
    rmSync(join(dir, ".crewhaus"), { recursive: true });
    for (const owner of [true, false]) expect(shown(owner).pending).toEqual(wanted);
  }, 20_000);
});

describe("the rows about a project's checks", () => {
  const rowIds = (over: Partial<OpenOptions>): string[] => {
    const root = home();
    const { crs } = opened(root, over);
    for (const [question, text] of Object.entries({
      purpose: "Help out.",
      topic: "Widgets.",
      task: "Summarise.",
      repo: "acme/widgets",
    })) {
      try {
        answerQuestion(root, crs, question, { text });
      } catch {} // Each outcome asks some of these.
    }
    const view = sessionView(root, crs, viewer({ managesHome: true }), { model: null });
    return (view.agreement?.rows ?? []).map((r) => r.id);
  };

  test("are there for a harness that maintains a project, and for no other outcome or shape", () => {
    for (const { id } of OUTCOMES) {
      const ids = rowIds({ outcome: id });
      expect([id, ids.length > 0]).toEqual([id, true]);
      const checks = ids.filter((row) => row === "checks" || row === "local-checks");
      expect([id, checks]).toEqual([
        id,
        id === "maintain-project" ? ["checks", "local-checks"] : [],
      ]);
    }
    for (const { id } of SHAPE_TEMPLATES) {
      const ids = rowIds({ outcome: "something-else", template: id });
      expect([id, ids.length > 0, ids.includes("checks"), ids.includes("local-checks")]).toEqual([
        id,
        true,
        false,
        false,
      ]);
    }
  });
});

describe("a session in a list", () => {
  test("whose answers cannot be read has no name, and is refused when it is opened", () => {
    const root = home();
    const { crs } = opened(root, { outcome: "something-else" });
    answerQuestion(root, crs, "purpose", { text: "Help out." });
    const file = join(sessionPaths(root, crs).drafts, "answers.json");
    for (const broken of ["{", "[]", '{"rev":1}']) {
      writeFileSync(file, broken);
      expect(sessionSummary(root, readSession(root, crs).head, viewer()).name).toBeNull();
      expect(() => sessionView(root, crs, viewer(), { model: null })).toThrow(
        "This setup's answers cannot be read now.",
      );
      expect(() => answerQuestion(root, crs, "name", { text: "x" })).toThrow("cannot be read now");
      expect(readFileSync(file, "utf8")).toBe(broken);
    }
  });

  test("is named by its repository until the person names it, and never by a folder", () => {
    const root = home();
    const { crs } = opened(root, { outcome: "maintain-project" });
    const named = () => sessionSummary(root, readSession(root, crs).head, viewer()).name;
    expect(named()).toBeNull();
    const folder = realpathSync(mkdtempSync(join(tmpdir(), "creation-view-folder-")));
    ROOTS.push(folder);
    addToTray(root, crs, { kind: "path", path: folder }, {});
    expect(named()).toBeNull();
    answerQuestion(root, crs, "repo", { answer: "acme/widgets" }, {});
    expect(named()).toBe("acme/widgets");
    answerQuestion(root, crs, "name", { unknown: true }, {});
    expect(named()).toBe("acme/widgets");
    answerQuestion(root, crs, "name", { answer: "budget-steward" }, {});
    expect(named()).toBe("budget-steward");
  });

  test("says the shape it started from, else what it helps with, else who made it", () => {
    const of = (over: Partial<Parameters<typeof startedFrom>[0]>) =>
      startedFrom({ template: null, outcome: null, from: "cli", ...over });
    expect(of({ template: "cli", outcome: "something-else" })).toBe(shapeTemplate("cli")?.title);
    expect(of({ outcome: "maintain-project" })).toBe("Maintain a project");
    expect(of({})).toBe("(from init)");
    expect(of({ from: "demo" })).toBe("(an example harness)");
  });
});
