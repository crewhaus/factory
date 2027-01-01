/**
 * Deployments: how each build's checks stood, what one still needs, a rehearsal of it, and the
 * way back to an earlier build, which names both builds before anything is sent. And the
 * Overview's word for a build that was activated without its checks, or without a rehearsal.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { join } from "node:path";
// @ts-expect-error — hand-written browser JS, typed as text for the embed map
import { resetDiscovery } from "../assets/js/v1.js";
// @ts-expect-error — hand-written browser JS, typed as text for the embed map
import { BUILD_COPY } from "../assets/js/views/create-build.js";
// @ts-expect-error — hand-written browser JS, typed as text for the embed map
import { renderDeploy, rollbackTwin } from "../assets/js/views/deploy.js";
// @ts-expect-error — hand-written browser JS, typed as text for the embed map
import { activationNotice } from "../assets/js/views/overview-cards.js";
import {
  type FakeNode,
  clearFakeDom,
  fakeBody,
  fakeDocument,
  installFakeDom,
  under,
} from "./__test__/fake-dom";

const { OPERATIONS } = (await import(
  join(import.meta.dir, "..", "..", "control-contract", "src", "index.ts")
)) as { OPERATIONS: readonly { id: string; method: string; path: string }[] };

const CTX = { id: "hrn_0123456789abcdef", dir: "/srv/helper" };
const dep = (n: number) => `dep_01m76e6f05hp514w9j4v3qym${n}a`;
const RH = "rh_01m76e6f05hp514w9j4v3qymka";
const row = (n: number, state: string, more = {}) => ({
  verified: true,
  record: {
    id: dep(n),
    state,
    artifact: { digest: `sha256:${String(n).repeat(64)}` },
    activatedAt: `2026-12-0${n}T10:00:00.000Z`,
    ...more,
  },
});
const ROWS = [
  row(5, "prepared", { kept: true }),
  row(4, "active", { gates: "acknowledged", kept: true }),
  row(3, "superseded", { gates: "passed", kept: true }),
  row(2, "superseded", { gates: ["protected-environment"], kept: false }),
];

type Sent = { readonly id: string; readonly params: Record<string, string>; readonly body: object };

describe("the page of a harness's builds", () => {
  let restore: () => void;
  let wait: { mockRestore(): void };
  let sent: Sent[] = [];
  let rows = ROWS;
  let on: Record<string, (sent: Sent) => { status?: number; body: object }> = {};

  const home = async (path: string, init: RequestInit = {}): Promise<Response> => {
    const [at = ""] = path.split("?");
    if (at === "/api/v1") return Response.json({ operations: OPERATIONS });
    if (at === "/api/jobs") {
      return Response.json(
        on["jobs"]?.({} as Sent).body ?? { pending: [], running: [], recent: [] },
      );
    }
    if (at.startsWith("/api/h/")) return Response.json({ deployments: rows, path: "x" });
    for (const op of OPERATIONS) {
      const shape = op.path.replace(/\{(\w+)\}/g, "(?<$1>[^/]+)");
      const found = op.method === (init.method ?? "GET") ? new RegExp(`^${shape}$`).exec(at) : null;
      if (found === null) continue;
      const one = {
        id: op.id,
        params: { ...found.groups } as Record<string, string>,
        body: init.body ? (JSON.parse(String(init.body)) as object) : {},
      };
      sent.push(one);
      const { status = 200, body } = on[op.id]?.(one) ?? { body: {} };
      return Response.json(body, { status });
    }
    throw new Error(`no operation answers ${init.method} ${path}`);
  };

  beforeAll(() => {
    restore = installFakeDom({ fetch: home });
    const real = globalThis.setTimeout;
    wait = spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void) =>
      real(fn, 0)) as unknown as typeof setTimeout);
  });
  afterAll(() => {
    wait.mockRestore();
    restore();
  });
  beforeEach(() => {
    resetDiscovery();
    clearFakeDom();
    [sent, on, rows] = [[], {}, ROWS];
  });

  const settled = async () => {
    for (let i = 0; i < 16; i += 1) {
      await new Promise((done) => setImmediate(done));
      await new Promise((done) => setTimeout(done, 0));
    }
  };
  async function open(query: Record<string, string> = {}): Promise<void> {
    const root = fakeDocument.createElement("main");
    fakeBody.appendChild(root);
    await renderDeploy(root, { ...CTX, route: { query } });
    await settled();
  }
  const labelled = (label: string) =>
    under(fakeBody).find((n) => n.attrs["aria-label"] === label) as FakeNode;
  /** What the rehearsal's own status line says now. */
  const status = () =>
    under(fakeDocument.getElementById("deploy-rehearsal") as FakeNode).find(
      (n) => n.tag === "p" && n.attrs["role"] === "status",
    )?.textContent;
  const button = (text: string) =>
    under(fakeBody).find((n) => n.tag === "button" && n.textContent === text) as FakeNode;
  const press = async (node: FakeNode) => {
    node.focus();
    node.click();
    await settled();
  };

  test("the Checks column says how each stood, and one from before they were asked says not run", async () => {
    await open();
    const rows = under(fakeBody)
      .filter((n) => n.tag === "tr")
      .slice(1);
    const column = rows.map((r) => r.children[5]?.textContent);
    expect(column).toEqual(["—", "Confirmed by the owner", "Passed", "Not run"]);
  });

  test("what is missing is listed with its command, and nothing is sent that changes anything", async () => {
    await open();
    on["deployments.gates"] = () => ({
      body: {
        gates: [
          {
            gate: "rehearsal",
            result: "not-run",
            say: "This build was not rehearsed.",
            verb: "crewhaus rehearse run",
          },
          { gate: "spend", result: "passed" },
        ],
      },
    });
    await press(labelled(`See what's missing for build ${dep(5)}`));
    const text = fakeBody.textContent;
    expect(text).toContain("This build was not rehearsed.");
    expect(text).toContain(`crewhaus rehearse run --harness ${CTX.id}`);
    expect(sent.map((s) => s.id)).toEqual(["deployments.gates"]);
    on["deployments.gates"] = () => ({ body: { gates: [{ gate: "spend", result: "passed" }] } });
    await press(labelled(`See what's missing for build ${dep(5)}`));
    expect(fakeBody.textContent).toContain("Nothing is missing. It can be activated.");
  });

  test("only an earlier build whose copy is kept can be run again, and both are named first", async () => {
    await open();
    expect(labelled(`Roll back to this build, ${dep(2)}`)).toBeUndefined();
    const opener = labelled(`Roll back to this build, ${dep(3)}`);
    await press(opener);
    const dialog = under(fakeBody).find((n) => n.tag === "dialog") as FakeNode;
    for (const named of [dep(3), dep(4), rollbackTwin(dep(3), dep(4), CTX.id)]) {
      expect(dialog.textContent).toContain(named);
    }
    // Focus is on the answer that changes nothing.
    expect(fakeDocument.activeElement.textContent).toBe("Keep the active build");
    await press(button("Keep the active build"));
    expect([sent, fakeDocument.activeElement]).toEqual([[], opener]);

    on["deployments.rollback"] = () => ({
      status: 403,
      body: { error: { code: "forbidden", message: "Only the owner may go back to this build." } },
    });
    await press(opener);
    await press(button("Roll back"));
    expect(sent.at(-1)).toMatchObject({
      id: "deployments.rollback",
      body: { from: dep(4), to: dep(3) },
    });
    expect(fakeBody.textContent).toContain("Only the owner may go back to this build.");
  });

  test("another build runs by now: nothing is done, and the page shows which", async () => {
    await open();
    on["deployments.rollback"] = () => ({
      status: 409,
      body: {
        error: { code: "conflict", reason: "build_changed", message: "Another build runs now." },
      },
    });
    rows = [
      row(6, "active", { gates: "passed", kept: true }),
      row(4, "superseded", { gates: "passed", kept: true }),
      ...ROWS.slice(2),
    ];
    await press(labelled(`Roll back to this build, ${dep(3)}`));
    await press(button("Roll back"));
    expect(sent.at(-1)?.body).toEqual({ from: dep(4), to: dep(3) });
    const shown = fakeBody.textContent;
    expect([shown.includes("Another build runs now."), shown.includes(dep(6))]).toEqual([
      true,
      true,
    ]);
    // The button that was pressed is gone: focus is on what is said of it.
    expect(fakeDocument.activeElement.textContent).toBe("Another build runs now.");
  });

  test("a rollback says that the earlier build is active, and what is left to do before it runs", async () => {
    const active = "The earlier build is the active one now.";
    for (const [display, body, says] of [
      [{ state: "running" }, {}, `${active} Restart the harness to run it.`],
      [{ state: "stopped" }, {}, `${active} It is used the next time the harness starts.`],
      [
        undefined,
        { savedSpecDiffers: true },
        `${active} A harness that is running keeps its build until it is restarted. Your saved settings are other ones: the next build uses them.`,
      ],
    ] as const) {
      clearFakeDom();
      rows = ROWS;
      await open();
      on["deployments.rollback"] = () => ({ body });
      on["harnesses.get"] = () => ({ body: { display } });
      await press(labelled(`Roll back to this build, ${dep(3)}`));
      const dialog = under(fakeBody).find((n) => n.tag === "dialog") as FakeNode;
      expect(dialog.textContent).toContain("This one becomes active");
      await press(button("Roll back"));
      expect(fakeDocument.activeElement.textContent).toBe(says);
      expect(fakeBody.textContent).not.toContain("runs again");
    }
  });

  test("an activation puts focus on what came of it, and each button's name begins with its words", async () => {
    await open();
    const named = under(fakeBody)
      .filter((n) => n.tag === "button" && n.attrs["aria-label"] !== undefined)
      .map((n) => [n.textContent, n.attrs["aria-label"] ?? ""] as const)
      .filter(([words]) => words !== "");
    expect(named.filter(([words, name]) => !name.startsWith(words))).toEqual([]);
    // The four that name a build are among them.
    expect(named.map(([words]) => words)).toEqual(
      expect.arrayContaining([
        "Activate this build",
        "See what's missing",
        "Rehearse",
        "Roll back to this build",
      ]),
    );
    on["deployments.activate"] = () => ({ body: { ok: true } });
    await press(labelled(`Activate this build, ${dep(5)}`));
    expect(fakeDocument.activeElement.textContent).toBe(`Activated ${dep(5)}.`);
  });

  test("a rehearsal of a build is typed there, and what it showed is drawn when it ended", async () => {
    await open();
    await press(labelled(`Rehearse build ${dep(5)}`));
    expect(fakeDocument.activeElement.textContent).toBe(`Rehearse ${dep(5)}`);
    // Home did not say that a sandbox is there, so none is offered.
    expect(fakeDocument.getElementById("deploy-rehearse-code-sandbox")).toBeNull();
    await press(button("Rehearse it"));
    expect(sent.map((s) => s.id)).not.toContain("rehearsals.create");
    const field = fakeDocument.getElementById("deploy-rehearse-text") as FakeNode;
    field.value = "Tidy my notes.";
    let looks = 0;
    on["rehearsals.list"] = () => {
      looks += 1;
      const old = { id: "rh_01m76e6f05hp514w9j4v3qymzz", deployment: dep(5), state: "failed" };
      const mine = { id: RH, deployment: dep(5), state: looks > 2 ? "completed" : "running" };
      return { body: { items: looks > 1 ? [mine, old] : [old] } };
    };
    on["rehearsals.create"] = () => ({ status: 202, body: { job: "job_1" } });
    on["rehearsals.get"] = () => ({
      body: {
        rehearsal: {
          id: RH,
          state: "completed",
          code: "none",
          cost: { usdMicros: null, unpriced: true },
        },
        notes: [],
        estimate: null,
        shown: { answer: "Tidied.", effects: [], asked: [], sources: [], diff: null },
        note: null,
      },
    });
    await press(button("Rehearse it"));
    const create = sent.find((s) => s.id === "rehearsals.create");
    expect(create?.body).toEqual({ deployment: dep(5), input: "Tidy my notes." });
    expect(sent.find((s) => s.id === "rehearsals.get")?.params["rh"]).toBe(RH);
    expect(fakeBody.textContent).toContain("Tidied.");
    expect(fakeBody.textContent).toContain("Cost unknown");
    expect(fakeBody.textContent).not.toContain("$0");
    expect(status()).toBe(BUILD_COPY.rehearsed);
  });

  test("a sandbox is offered only where Home says there is one", async () => {
    for (const sandbox of [true, false]) {
      clearFakeDom();
      on["rehearsals.list"] = () => ({ body: { items: [], sandbox } });
      await open();
      await press(labelled(`Rehearse build ${dep(5)}`));
      const choice = fakeDocument.getElementById("deploy-rehearse-code-sandbox");
      expect([sandbox, choice !== null]).toEqual([sandbox, sandbox]);
      expect(fakeDocument.getElementById("deploy-rehearse-code-host")).not.toBeNull();
    }
  });

  /** Rehearse the newest build, with this row for it and this job behind it. */
  const rehearsing = async (row: object, job: object | undefined) => {
    await open();
    await press(labelled(`Rehearse build ${dep(5)}`));
    (fakeDocument.getElementById("deploy-rehearse-text") as FakeNode).value = "Tidy my notes.";
    let isSent = false;
    on["rehearsals.create"] = () => {
      isSent = true;
      return { status: 202, body: { job: "job_1" } };
    };
    on["rehearsals.list"] = () => ({
      body: { items: isSent ? [{ id: RH, deployment: dep(5), ...row }] : [] },
    });
    on["jobs"] = () => ({
      body: { recent: job === undefined ? [] : [{ jobId: "job_1", ...job }] },
    });
    await press(button("Rehearse it"));
  };

  test("a rehearsal that did not complete is said to be one, with why, and never to be done", async () => {
    for (const [state, reason, why] of [
      ["failed", "budget", " Its spending limit is used up."],
      ["skipped", "rehearsal-unsupported", " A harness of this kind can't be rehearsed."],
      ["cancelled", undefined, ""],
    ] as const) {
      clearFakeDom();
      await rehearsing({ state, ...(reason !== undefined ? { reason } : {}) }, undefined);
      expect([state, status()]).toEqual([state, `${BUILD_COPY.notRehearsed}${why}`]);
    }
  });

  test("the wait ends with the job, whatever the rehearsal's row still says", async () => {
    await rehearsing({ state: "running" }, { state: "failed", error: "It was stopped." });
    expect(status()).toBe(`${BUILD_COPY.notRehearsed} It was stopped.`);
    expect(button("Rehearse it").attrs["aria-disabled"]).toBe("false");
    const looked = sent.length;
    await settled();
    expect(sent.length).toBe(looked);
  });

  test("a job that left no rehearsal says why in its own words", async () => {
    await open();
    await press(labelled(`Rehearse build ${dep(5)}`));
    (fakeDocument.getElementById("deploy-rehearse-text") as FakeNode).value = "Tidy my notes.";
    on["rehearsals.create"] = () => ({ status: 202, body: { job: "job_1" } });
    on["jobs"] = () => ({
      body: {
        recent: [{ jobId: "job_1", state: "failed", error: "Build it again with this CrewHaus." }],
      },
    });
    await press(button("Rehearse it"));
    expect(fakeBody.textContent).toContain("Build it again with this CrewHaus.");
    expect(button("Rehearse it").attrs["aria-disabled"]).toBe("false");
  });

  test("an address that names a rehearsal shows it, or says that it can't be shown", async () => {
    on["rehearsals.get"] = () => ({
      status: 404,
      body: { error: { code: "not_found", message: "This harness has no rehearsal by that id." } },
    });
    await open({ rehearsal: RH });
    expect(fakeBody.textContent).toContain("The rehearsal can't be shown now.");
    expect(BUILD_COPY.rehearsed.length).toBeGreaterThan(0);
  });
});

test("the Overview says what the running build went without, and nothing when it went without nothing", () => {
  const build = (gates: unknown, more = {}) => ({ state: "active", gates, ...more });
  expect(activationNotice(build("not-run"))?.title).toBe("Activated without checks");
  const skipped = { gateResults: [{ gate: "rehearsal", result: "acknowledged" }] };
  expect(activationNotice(build("acknowledged", skipped))?.title).toBe("Rehearsal skipped");
  const spend = { gateResults: [{ gate: "spend", result: "acknowledged" }] };
  expect(activationNotice(build("acknowledged", spend))).toBeNull();
  expect(activationNotice(build("passed"))).toBeNull();
  expect(activationNotice({ state: "prepared" })).toBeNull();
  expect(activationNotice(null)).toBeNull();
});
