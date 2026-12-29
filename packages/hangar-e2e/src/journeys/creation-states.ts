/**
 * The states of New harness's last pages, for the accessibility sweep: a build at work, a
 * rehearsal that completed and one that failed, checks that are missing, what the owner has to
 * confirm, and the activated harness. Each is drawn from answers this file gives in the
 * server's place. Not a journey.
 */
import {
  type CreationSessionView,
  type DeploymentGatesAnswer,
  type NotificationPreferences,
  type RehearsalAnswer,
  mintId,
} from "@crewhaus/control-contract";
import type { Page } from "playwright";
import type { RouteHarness } from "../console-routes";
import { type MockAnswer, type ScreenState, mockedState, waitFor } from "./a11y-states";

const TEMPLATE = "#/harnesses/new";
const AT = new Date(0).toISOString();

/** Every state, over `harness` as the one the setup made. */
export function creationStates(harness: RouteHarness): ScreenState[] {
  const [crs, deployment, rh] = [mintId("crs"), mintId("dep"), mintId("rh")];
  const build = { deployment, state: "prepared", stale: false, byLastStep: true } as const;
  const session: CreationSessionView = {
    id: crs,
    state: "generated",
    outcome: "maintain-project",
    name: "budget-steward",
    template: null,
    from: "home",
    createdAt: AT,
    mine: true,
    next: "rehearse",
    harness: harness.id,
    rev: 9,
    steps: [
      { step: "generate", state: "succeeded" },
      { step: "build", state: "succeeded" },
    ],
    busy: null,
    sources: [],
    intent: { rev: 1, value: {} },
    answersRev: 1,
    questions: [],
    missing: [],
    problem: null,
    claims: [],
    agreement: null,
    deployment: null,
    built: {
      build,
      rehearsal: null,
      triedSinceBuild: false,
      rehearsable: true,
      runsContinuously: true,
      sandbox: true,
      example: { id: "rehearsal_01", text: "Keep the currency rounding right." },
      start: null,
    },
    reflection: { available: false, model: null, reason: null },
    cost: { usdMicros: 0, capUsdMicros: 0, label: "$0.00" },
    folder: "/srv/budget-steward",
    made: 4,
    removed: false,
    kept: [],
    approval: null,
    note: null,
  };
  const built = session.built as NonNullable<CreationSessionView["built"]>;
  const rehearsal: RehearsalAnswer = {
    rehearsal: {
      id: rh,
      harness: harness.id,
      state: "completed",
      deployment,
      artifactDigest: `sha256:${"b".repeat(64)}`,
      input: { kind: "case", ref: "rehearsal_01" },
      effects: { captured: 1, local: 2 },
      asks: 1,
      code: "none",
      cost: { usdMicros: 22_500, unpriced: false },
      startedAt: AT,
      endedAt: AT,
    },
    notes: ["Rehearsed as if you had accepted this work."],
    estimate: { jobsPerWeek: 5, from: "default", usdMicrosPerWeek: 112_500 },
    shown: {
      job: "Keep the currency rounding right.",
      answer: "I rounded it the same way everywhere.",
      effects: [{ tool: "WorkspacePublish", preview: '{"title":"Round it"}', why: "external" }],
      asked: [{ tool: "WorkspacePublish", preview: '{"title":"Round it"}' }],
      sources: [{ tool: "Read", what: "README.md" }],
      // One line longer than any screen: it scrolls in its own box.
      diff: `--- a/round.js\n+++ b/round.js\n+export const round = ${"cents + ".repeat(60)}0;\n`,
    },
    note: null,
  };
  const passed = (gate: string) => ({ gate, result: "passed" }) as const;
  type Gates = DeploymentGatesAnswer["gates"];
  const gates = (list: Gates, owner: boolean): DeploymentGatesAnswer => ({
    harness: harness.id,
    deployment,
    owner,
    gates: list,
  });
  const preferences: NotificationPreferences = {
    mine: {},
    updatedAt: null,
    owner: true,
    sinks: [],
    last24h: { sent: 0, failed: 0, truncated: false },
  };

  const at = `/api/v1/creation/${crs}`;
  const answer = (pathname: string, body: unknown): MockAnswer => ({ pathname, status: 200, body });
  const held = (over: Partial<CreationSessionView>) =>
    answer(at, { session: { ...session, ...over } });
  const state = (
    name: string,
    answers: readonly MockAnswer[],
    ready: string,
    then: (page: Page) => Promise<void> = async () => {},
  ): ScreenState => {
    const mocked = mockedState(answers, ready, name);
    return {
      template: TEMPLATE,
      state: name,
      route: `${TEMPLATE}?session=${crs}`,
      ...mocked,
      open: async (page) => {
        await mocked.open(page);
        await then(page);
      },
    };
  };
  const rehearsed = (over: Partial<RehearsalAnswer["rehearsal"]>, next: "rehearse" | "activate") =>
    [
      held({
        next,
        built: {
          ...built,
          rehearsal: { id: rh, state: over.state ?? "completed", byLastStep: true },
        },
      }),
      answer(`/api/v1/harnesses/${harness.id}/rehearsals/${rh}`, {
        ...rehearsal,
        rehearsal: { ...rehearsal.rehearsal, ...over },
        ...(over.state === "failed" ? { shown: null, note: "It kept nothing to show." } : {}),
      }),
    ] as const;
  const activation = (list: Gates, owner: boolean) => [
    held({ state: "ready", next: "activate" }),
    answer(`${at}/gates`, gates(list, owner)),
    answer("/api/v1/me/notifications", preferences),
  ];
  const missing: Gates = [
    passed("protected-environment"),
    {
      gate: "rehearsal",
      result: "not-run",
      say: "This build was not rehearsed.",
      verb: `crewhaus rehearse run --deployment ${deployment}`,
    },
    {
      gate: "connections",
      result: "failed",
      say: "Two things are missing.",
      findings: [
        { say: "ANTHROPIC_API_KEY is not set. Set it in this harness's .env file." },
        {
          say: "The repository project is connected to read only, and this harness opens pull requests.",
          verb: `crewhaus repo bind project ${mintId("con")} --scope propose`,
        },
      ],
    },
    passed("authority"),
    passed("decisions"),
    passed("spend"),
  ];
  const confirms: Gates = missing
    .filter(({ gate }) => gate !== "spend")
    .map(({ gate }) => passed(gate));
  return [
    state(
      "building",
      [
        held({
          next: "build",
          steps: [{ step: "build", state: "working" }],
          built: { ...built, build: null },
        }),
      ],
      "#create-at-work",
    ),
    state("rehearsal completed", rehearsed({}, "rehearse"), "#create-rehearsal-title", (page) =>
      page.getByRole("button", { name: "Something's wrong", exact: true }).click(),
    ),
    state(
      "rehearsal failed",
      rehearsed({ state: "failed", reason: "credentials" }, "rehearse"),
      "#create-rehearsal-title",
    ),
    state("checks missing", activation(missing, true), ".create-gates .gate", (page) =>
      page.getByLabel("This computer, as an installed service", { exact: true }).check(),
    ),
    state(
      "the owner confirms",
      activation(
        [
          ...confirms,
          {
            gate: "spend",
            result: "needs-owner",
            say: "Nothing limits what it spends.",
            ack: ["unbounded-spend"],
          },
        ],
        true,
      ),
      "#create-ack-unbounded-spend",
    ),
    state(
      "activated",
      [
        held({
          state: "activated",
          next: null,
          steps: [{ step: "activate", state: "succeeded" }],
          built: { ...built, build: { ...build, state: "active" } },
        }),
      ],
      ".availability-list li",
      (page) => waitFor(page, '#view a:has-text("Open the harness")', "the way to the harness"),
    ),
  ];
}
