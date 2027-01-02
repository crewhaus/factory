/**
 * What the accessibility journeys share: a fleet with everything the gated
 * screens show, the two answers no server gives here (a start refusal and a
 * spec conflict, mocked with `page.route`), and how to bring each screen to
 * each of its states. A route's first paint is not its whole UI, so the
 * states are swept too.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type {
  ErrorEnvelope,
  GithubAppView,
  GithubInstallationView,
  GithubStatus,
  QualityCriteria,
  QualityOverview,
  QualityTrends,
  RunList,
} from "@crewhaus/control-contract";
import { sampleArtifactDirName } from "@crewhaus/eval-runner";
import type { Page, Route } from "playwright";
import { type FakeThredz, fakeThredz } from "service-fakes";
import { runAxe } from "../a11y/axe";
import { TOURED_TEMPLATES } from "../a11y/gate";
import { reflowFinding } from "../a11y/reflow";
import { type Home, bootHome } from "../boot";
import { HARNESSES_ROUTE, HOME_ROUTE, type RouteHarness, routeFor } from "../console-routes";
import type { Fleet, SeededHarness } from "../seed/fleet";
import type { InspectSeed } from "../seed/inspect";
import type { ExpectedStatus, Session } from "../session";
import { settle } from "../settle";
import { letAssistantAct, modelOnLoopback, turnAssistantOn } from "./assistant-shared";
import type { JourneyScope } from "./journey";
import { type PlantedQuality, plantQuality } from "./planted-evals";

/**
 * Every list a Thredz panel reads, answered empty, so each panel renders. Articles and records
 * are the workspace's own, so a page that lists them has some.
 */
const THREDZ_PANEL_ROUTES = {
  "GET /schemas": { status: 200, body: { schemas: [] } },
  "GET /goals": { status: 200, body: { goals: [] } },
  "GET /tasks": { status: 200, body: { tasks: [] } },
  "GET /views": { status: 200, body: { views: [] } },
  "GET /dashboards": { status: 200, body: { dashboards: [] } },
  "GET /listeners": { status: 200, body: { listeners: [] } },
  "GET /listeners/events": { status: 200, body: { events: [] } },
  "GET /webhooks": { status: 200, body: { webhooks: [] } },
  "GET /webhooks/deliveries": { status: 200, body: { deliveries: [] } },
  "GET /connectors": { status: 200, body: { connectors: [] } },
  "GET /activity": { status: 200, body: { items: [] } },
  "GET /wiki/audit": { status: 200, body: { entries: [] } },
  "GET /keys": { status: 200, body: { keys: [] } },
  "GET /wiki/access": { status: 200, body: { grants: [] } },
} as const;

export type A11yFleet = {
  readonly fleet: Fleet;
  readonly home: Home;
  readonly harness: SeededHarness;
  readonly thredz: FakeThredz;
  readonly planted: PlantedQuality;
  /** The statuses the mocks below answer, for `openSession`. */
  readonly expectedStatuses: readonly ExpectedStatus[];
};

/**
 * A rich one-harness fleet wired to a fake Thredz that answers every panel, with its
 * spending period used up, so the Overview's spending limit offers its raise.
 */
export async function a11yFleet(scope: JourneyScope, seed: string): Promise<A11yFleet> {
  const thredz = fakeThredz({
    routes: THREDZ_PANEL_ROUTES,
    workspace: {
      articles: [{ slug: "opening-hours", title: "Opening hours", body: "Nine to five.\n" }],
      records: [{ id: "rec_acme", title: "Acme", status: "open", customFields: { seats: 4 } }],
    },
  });
  scope.defer(() => thredz.stop());
  // Built from parts, and only ever sent to the loopback fake.
  const key = ["thz", "e2e", "a11y0123456789ab"].join("_");
  const fleet = await scope.fleet({
    seed,
    shapes: ["cli"],
    rich: true,
    budget: "exhausted",
    // A canonical run with records, so the run inspector's views are swept.
    inspect: true,
    // Facts, an article and the runs that used them, so the Knowledge pages and the
    // inspector's views of an item are.
    knowledge: true,
    specExtra: [
      "thredz:",
      "  api_key: $THREDZ_API_KEY",
      `  base_url: ${thredz.baseUrl}`,
      "provability:\n  level: cited",
    ].join("\n"),
    envLines: [`THREDZ_API_KEY=${key}`],
  });
  const [harness] = fleet.harnesses;
  if (harness === undefined) throw new Error("the accessibility fleet has no harness");
  // Criteria, runs with a break between them, and a proof bundle, so the Quality views
  // draw everything they can.
  const planted = await plantQuality(harness, {
    seed,
    ...(harness.inspect !== undefined ? { proof: { sessionId: harness.inspect.evalSession } } : {}),
  });
  // The assistant is on, and may pause this harness, so what it adds to a page, its panel, its
  // cards and its rules are swept too.
  const model = modelOnLoopback(scope);
  model.script({
    content: [
      { type: "text", text: "It finished: its last check passed." },
      {
        type: "tool_use",
        name: "suggest",
        input: { operation: "controls.pause", params: {}, body: {}, reason: "To be safe." },
      },
      {
        type: "tool_use",
        name: "act",
        input: { operations: [{ operation: "controls.pause" }] },
      },
    ],
  });
  const home = bootHome(fleet, { assistant: { ...model.options, actReleased: true } });
  scope.defer(() => home.stop());
  await turnAssistantOn(home);
  await letAssistantAct(home, harness.id, "controls.pause");
  // One installed plugin, waiting for the owner's OK, so the plugin review is swept.
  mkdirSync(join(home.pluginsDir, "notes-pane"), { recursive: true });
  writeFileSync(
    join(home.pluginsDir, "notes-pane", "plugin.json"),
    JSON.stringify({
      name: "notes-pane",
      version: "1.0.0",
      panes: [{ id: "board", title: "Board", file: "board.html" }],
      permissions: { net: ["fetch:https://api.notes.test/**"], secrets: ["NOTES_API_KEY"] },
      integration: { protocol: "crewhaus.hangar.v1", events: ["run"] },
    }),
  );
  return {
    fleet,
    home,
    harness,
    thredz,
    planted,
    expectedStatuses: fleetExpectedStatuses(harness.id),
  };
}

/**
 * The failures every session over the accessibility fleet may meet: the two mocked
 * refusals, and the sign-in screen's own question. A journey that mocks more adds its own
 * to its session, so no other one excuses them.
 */
export function fleetExpectedStatuses(harnessId: string): readonly ExpectedStatus[] {
  return [
    { pathname: startPath(harnessId), status: 409 },
    { pathname: specPatchPath(harnessId), status: 412 },
    // The sign-in screen first asks whether Home answers this tab with no
    // credential at all (a trusted proxy, or --no-auth); this one does not.
    { pathname: "/api/version", status: 401 },
  ];
}

/** One screen the accessibility floor and the keyboard tour walk. */
export type TouredScreen = {
  readonly name: string;
  readonly route: string;
  /** What must be on it first, where an empty screen would pass every check. */
  readonly ready?: string;
};

/**
 * Every toured screen for one harness: the toured templates, and two pages whose template
 * alone is only the list to choose from: the seeded eval run's proof evidence, and the
 * planted run's failing case with the criterion behind it.
 */
export function touredScreens(world: {
  readonly harness: RouteHarness & { readonly inspect?: InspectSeed };
  readonly planted: Pick<PlantedQuality, "newerRun" | "failingCase">;
}): readonly TouredScreen[] {
  const { harness, planted } = world;
  const run = harness.inspect?.eval;
  if (run === undefined) throw new Error("the toured screens need a harness with an eval run");
  return [
    ...TOURED_TEMPLATES.map((template) => ({ name: template, route: routeFor(template, harness) })),
    {
      name: "#/h/:id/quality/proof with a run's claims",
      route: `${routeFor("#/h/:id/quality/proof", harness)}/${run}`,
      ready: "ol.proof-claims > li",
    },
    {
      name: "#/h/:id/quality/results with a failing case",
      route: `${routeFor("#/h/:id/quality/results", harness)}/${planted.newerRun}/${sampleArtifactDirName(planted.failingCase)}`,
      ready: '.check-list a[href*="?criterion="]',
    },
  ];
}

/** Wait for what a toured screen must show; again after every reload. */
export async function touredReady(page: Page, screen: TouredScreen): Promise<void> {
  if (screen.ready !== undefined) await waitFor(page, screen.ready, screen.name);
}

const startPath = (id: string): string => `/api/h/${encodeURIComponent(id)}/proc/start`;
const specPatchPath = (id: string): string => `/api/h/${encodeURIComponent(id)}/spec/patch`;

/** A preflight refusal, as `POST /proc/start` answers one. */
export const REFUSAL_BODY = {
  reason: "preflight-blocked",
  refused: [
    {
      id: "env-missing",
      area: "env",
      level: "blocking",
      message: "A variable the spec reads is not set.",
      remediation: "Set it in this harness's .env file.",
      acknowledgeable: true,
    },
  ],
  unforceable: [],
};

/** A spec conflict, as a revision-guarded write answers one. */
export function conflictBody(diff: string): unknown {
  return { error: "the spec changed on disk", current: { rev: "r2", diff } };
}

/**
 * Answer the start refusal and the spec conflict for this harness. Installed
 * before any visit, so every click that reaches them is answered here.
 */
export async function mockRefusals(
  page: Page,
  harnessId: string,
  opts: { readonly diff?: string; readonly refusal?: unknown } = {},
): Promise<void> {
  await page.route(`**${startPath(harnessId)}`, (route) =>
    route.fulfill({
      status: 409,
      contentType: "application/json",
      body: JSON.stringify(opts.refusal ?? REFUSAL_BODY),
    }),
  );
  await page.route(`**${specPatchPath(harnessId)}`, (route) =>
    route.fulfill({
      status: 412,
      contentType: "application/json",
      body: JSON.stringify(conflictBody(opts.diff ?? "-  temperature: 0.2\n+  temperature: 0.7\n")),
    }),
  );
}

/** The settings form's Save for the spec's instructions, a setting the optimizer may write. */
export const SPEC_SAVE = `[data-focus-key='save:["agent","instructions"]']`;

/**
 * Change the spec's instructions in the settings form, so its Save has an edit
 * to send: an unchanged control sends nothing.
 */
export async function editSpecInstructions(page: Page): Promise<void> {
  const field = page.locator(`[data-focus-key='input:["agent","instructions"]']`);
  await field.waitFor({ state: "visible", timeout: 10_000 });
  await field.fill("You are a fixture. Answer in one line.");
}

/** Change the spec's instructions and press their Save. */
export async function pressSpecSave(page: Page): Promise<void> {
  await editSpecInstructions(page);
  await page.locator(SPEC_SAVE).click();
}

/** Wait until `selector` matches something visible, or fail naming it. */
export async function waitFor(page: Page, selector: string, what: string): Promise<void> {
  try {
    await page.locator(selector).first().waitFor({ state: "visible", timeout: 10_000 });
  } catch {
    throw new Error(`${what}: nothing visible matches ${selector}`);
  }
}

/** Axe, then the reflow at 320 px; the width is put back. */
export async function accessible(page: Page, where: string, out: string[]): Promise<void> {
  const answer = await runAxe(page);
  const found = Object.entries(answer.violations).filter(([, n]) => n > 0);
  if (answer.passes === 0) out.push(`axe did not run on ${where}`);
  if (found.length > 0) out.push(`axe, ${where}: ${JSON.stringify(found)}`);
  const viewport = page.viewportSize();
  const reflow = await reflowFinding(page);
  if (reflow !== undefined) out.push(`reflow, ${where}: ${reflow.detail}`);
  if (viewport !== null) await page.setViewportSize(viewport);
}

/** Close every open dialog and tooltip, so the next state starts clean. */
export async function resetOverlays(page: Page): Promise<void> {
  await page.evaluate(async () => {
    // A dialog's `close` event, and the focus it gives back, come a task
    // later: wait for each one before the next state starts.
    const closed = [...document.querySelectorAll<HTMLDialogElement>("dialog[open]")].map(
      (dialog) =>
        new Promise<void>((resolve) => {
          dialog.addEventListener("close", () => setTimeout(resolve, 0), { once: true });
          setTimeout(resolve, 1_000);
          dialog.close();
        }),
    );
    await Promise.all(closed);
    (document.activeElement as HTMLElement | null)?.blur?.();
  });
}

/** Press a key with nothing focused, the way a key from the page itself arrives. */
export async function pressOnPage(page: Page, key: string): Promise<void> {
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur?.());
  await page.keyboard.press(key);
}

/** The memory fabric's and the Thredz tab's panels, as the screens name them. */
export const MEMORY_PANELS = [
  "Facts",
  "Continuity",
  "Wiki",
  "Dream",
  "Watchme",
  "Learning",
  "Knowledge",
] as const;
export const THREDZ_PANELS = [
  "Wiki",
  "Records",
  "Goals & tasks",
  "Views & dashboards",
  "Automations",
  "Graph",
  "Keys",
] as const;

/** The sign-in screen has no route of its own: it is what a tab with nothing shows. */
export const SIGN_IN_TEMPLATE = "#/sign-in";

/**
 * Bring a signed-in tab to the sign-in screen: drop its session, forget its key, and
 * reload. Leaves the tab signed out, so it comes last in anything that uses it.
 */
export async function showSignInScreen(page: Page): Promise<void> {
  await page.evaluate(async () => {
    sessionStorage.removeItem("hangar.session");
    await new Promise<void>((resolve) => {
      const request = indexedDB.deleteDatabase("crewhaus-home");
      request.onsuccess = () => resolve();
      request.onerror = () => resolve();
      request.onblocked = () => resolve();
    });
  });
  await page.reload();
  await waitFor(page, "#sign-in-title", "the sign-in screen");
  await settle(page, "the sign-in screen");
}

export type ScreenState = {
  /** The gated template the state belongs to. */
  readonly template: string;
  /** A short name: the row is `<template>><state>`. */
  readonly state: string;
  /** The route to visit before opening it. */
  readonly route: string;
  /** Bring the screen to the state. */
  open(page: Page): Promise<void>;
  /** Undo what `open` installed (a mocked answer), so it reaches no later state. */
  leave?(page: Page): Promise<void>;
};

/** Every state the sweep covers, for one harness. */
export function screenStates(
  harness: RouteHarness & { readonly inspect?: InspectSeed },
): readonly ScreenState[] {
  const h = (template: string): string => routeFor(template, harness);
  const panel = (nav: string, label: string) => async (page: Page) => {
    await page.locator(`nav[aria-label="${nav}"] button`, { hasText: label }).first().click();
    await settle(page, `${nav} ${label}`);
    await waitFor(page, `nav[aria-label="${nav}"] [aria-current="true"]`, label);
  };
  /** The panel's own Close, and nothing of this conversation left for the next state. */
  const closeAssistant = async (page: Page): Promise<void> => {
    await page
      .locator("[data-assistant]")
      .getByRole("button", { name: /^Close/ })
      .click();
    await page.evaluate(() => sessionStorage.removeItem("hangar.assistant"));
  };
  const openAssistant = async (page: Page): Promise<void> => {
    await page.locator("#view").getByRole("button", { name: "Ask about this" }).first().click();
    await waitFor(page, "[data-assistant] #assistant-question", "the assistant's question field");
  };
  const states: ScreenState[] = [
    {
      template: "#/h/:id",
      state: "assistant empty",
      route: h("#/h/:id"),
      open: openAssistant,
      leave: closeAssistant,
    },
    {
      template: "#/h/:id",
      state: "assistant answer and suggestion",
      route: h("#/h/:id"),
      open: async (page) => {
        await openAssistant(page);
        await page.locator("#assistant-question").fill("Should I pause it?");
        await page.keyboard.press("Enter");
        await waitFor(page, "[data-assistant] .suggestion", "the suggestion's card");
        await page.locator(".assistant-used > summary").first().click();
      },
      leave: closeAssistant,
    },
    {
      template: "#/h/:id",
      state: "assistant plan, cancelled",
      route: h("#/h/:id"),
      open: async (page) => {
        await openAssistant(page);
        await page.locator("#assistant-question").fill("Please pause it.");
        await page.keyboard.press("Enter");
        await waitFor(page, "[data-assistant] .plan", "the plan's card");
        await page.locator(".plan").getByRole("button", { name: "Cancel" }).click();
        await page.locator(".plan").getByText("Nothing was done").waitFor({ timeout: 10_000 });
      },
      leave: closeAssistant,
    },
    {
      template: "#/settings/home",
      state: "assistant rule choices",
      route: "#/settings/home",
      open: async (page) => {
        await page.getByRole("button", { name: "Let the assistant carry out actions" }).click();
        await waitFor(page, ".assistant-choices", "the choices of a rule for the assistant");
      },
    },
    {
      template: "#/settings/home",
      state: "assistant card",
      route: "#/settings/home",
      open: async (page) => {
        await waitFor(page, ".assistant-card form.assistant-limits", "the assistant's limits");
      },
    },
    {
      template: HOME_ROUTE,
      state: "bindings sheet",
      route: HOME_ROUTE,
      open: async (page) => {
        await pressOnPage(page, "?");
        await waitFor(page, "dialog.sheet[open]", "the bindings sheet");
      },
    },
    {
      template: HOME_ROUTE,
      state: "command menu empty",
      route: HOME_ROUTE,
      open: async (page) => {
        await pressOnPage(page, "/");
        await waitFor(page, "dialog.omni-panel[open]", "the command menu");
      },
    },
    {
      template: HOME_ROUTE,
      state: "command menu results",
      route: HOME_ROUTE,
      open: async (page) => {
        await pressOnPage(page, "/");
        await page.keyboard.type("fleet");
        await waitFor(page, '[role="option"]', "a search result");
      },
    },
    {
      template: HOME_ROUTE,
      state: "command menu armed action",
      route: HOME_ROUTE,
      open: async (page) => {
        await pressOnPage(page, "/");
        await page.keyboard.type("start fleet");
        await waitFor(page, ".omni-action", "a proposed action");
        await page.locator(".omni-action").first().click();
        await waitFor(page, ".omni-confirm-row", "the action's confirm row");
      },
    },
    {
      template: HOME_ROUTE,
      state: "header list open",
      route: HOME_ROUTE,
      // Help on a wide screen; the Menu, which holds the destinations, Settings
      // and Help, on a narrow one.
      open: async (page) => {
        const narrow = await page.evaluate(() => globalThis.innerWidth < 720);
        await page
          .locator(narrow ? "button.menu-toggle" : 'button[aria-controls="help-menu"]')
          .click();
        await waitFor(
          page,
          narrow ? "#narrow-menu .menu-link" : "#help-menu .menu-link",
          "the open header list",
        );
      },
    },
    {
      template: HOME_ROUTE,
      state: "settings list open",
      route: HOME_ROUTE,
      open: async (page) => {
        const narrow = await page.evaluate(() => globalThis.innerWidth < 720);
        await page
          .locator(narrow ? "button.menu-toggle" : 'button[aria-controls="settings-menu"]')
          .click();
        await waitFor(
          page,
          narrow ? "#narrow-menu .menu-link" : "#settings-menu .menu-link",
          "the open settings list",
        );
      },
    },
    {
      template: "#/h/:id/setup",
      state: "sub-view list open",
      route: h("#/h/:id/setup"),
      // A disclosure on a narrow screen, a rail on a wide one: open it if it folds.
      open: async (page) => {
        const toggle = page.locator("button.subview-toggle");
        if (await toggle.isVisible()) await toggle.click();
        await waitFor(page, ".subview-list .subview-link", "the sub-view list");
      },
    },
    {
      template: "#/h/:id",
      state: "inspector open",
      route: h("#/h/:id"),
      // An object link: the harness's page with the inspector over it, a side panel on a
      // wide screen and a full-screen dialog on a narrow one.
      open: async (page) => {
        await page.evaluate((hash) => {
          globalThis.location.hash = hash;
        }, `#/i/home/harness/${harness.id}`);
        await waitFor(page, "aside.inspector h2, dialog.inspector-full[open] h2", "the inspector");
      },
    },
    {
      template: "#/h/:id/work/runs",
      state: "run inspector open",
      route: h("#/h/:id/work/runs"),
      open: async (page) => {
        await page.evaluate(
          (hash) => {
            globalThis.location.hash = hash;
          },
          `#/i/${harness.id}/exec/${harness.runId ?? ""}`,
        );
        await waitFor(
          page,
          "aside.inspector h2, dialog.inspector-full[open] h2",
          "the run's inspector",
        );
      },
    },
    ...runInspectorStates(harness),
    ...githubStates(harness),
    {
      template: HARNESSES_ROUTE,
      state: "More open",
      route: HARNESSES_ROUTE,
      // A row's More list, wholly on the screen at every width.
      open: async (page) => {
        await page.locator(".action-bar .more-menu > summary").first().click();
        await waitFor(page, ".more-menu[open] .more-list", "a row's More list");
        const box = await page.evaluate(async () => {
          // The list is placed when the menu's toggle event has run: two frames on.
          for (let i = 0; i < 2; i++) await new Promise((r) => requestAnimationFrame(r));
          const r = (
            document.querySelector(".more-menu[open] .more-list") as HTMLElement
          ).getBoundingClientRect();
          return { left: r.left, right: r.right, width: globalThis.innerWidth };
        });
        if (box.left < 0 || box.right > box.width) {
          throw new Error(`the More list lies outside the screen: ${JSON.stringify(box)}`);
        }
      },
    },
    {
      template: "#/h/:id/work/items",
      state: "add work typed",
      route: h("#/h/:id/work/items"),
      open: async (page) => {
        await page.locator("#work-add-title").fill("Check the weekly report");
        await waitFor(page, "form.work-add .twin-cmd", "the add form and its command");
      },
    },
    {
      template: "#/h/:id/work/items/:wi",
      state: "decline reason chosen",
      route: h("#/h/:id/work/items/:wi"),
      open: async (page) => {
        await page.locator('select[id^="work-decline-"]').first().selectOption("needs-evidence");
        await page.locator('input[id^="work-decline-note-"]').first().fill("Show the reports.");
        await waitFor(page, ".work-action .twin-cmd", "the decline form and its command");
      },
    },
    {
      template: "#/h/:id/work/sources",
      state: "copies and left-out sources open",
      route: h("#/h/:id/work/sources"),
      // Also the connection that could not be checked, whose badge names how long and why.
      open: async (page) => {
        await page.locator("#view .project-row button[aria-expanded]").first().click();
        await page.locator("#view details.fold > summary").first().click();
        await waitFor(page, ".project-copies:not([hidden]) a", "the copies");
        await page.getByText("Not checked for 3 days: GitHub unreachable").waitFor();
      },
    },
    {
      template: "#/h/:id/work/sources",
      state: "a usage file typed",
      route: h("#/h/:id/work/sources"),
      open: async (page) => {
        await page.locator("#project-usage-path").fill("/srv/exports/usage.csv");
        await waitFor(page, "#project-usage-kept", "what is kept of a usage file");
      },
    },
    {
      template: "#/h/:id/work/sources/:source",
      state: "left out",
      route: h("#/h/:id/work/sources"),
      open: async (page) => {
        await page.locator("#view details.fold > summary").first().click();
        await page.locator("#view details.fold .project-row a").first().click();
        await page.getByText("It looked like it holds a secret.").waitFor();
      },
    },
    {
      template: "#/h/:id/work/reports/:week",
      state: "no report that week",
      route: h("#/h/:id/work/reports/:week").replace(/[^/]+$/, "2020-W01"),
      open: async (page) => {
        await waitFor(page, "#view .project-page .twin-cmd", "the command that shows one");
      },
    },
    {
      template: HARNESSES_ROUTE,
      state: "tooltip open",
      route: HARNESSES_ROUTE,
      open: async (page) => {
        await page.locator("#view button[data-tip]").first().focus();
        await waitFor(page, ".tip", "the tooltip");
      },
    },
    {
      template: "#/home/needs-you",
      state: "a verdict to confirm",
      route: "#/home/needs-you?kind=permission",
      open: async (page) => {
        await page.locator('.attention-verdict[data-choice="grant"]').first().click();
        await waitFor(page, "dialog[open] .attention-form", "the confirm step");
      },
    },
    {
      template: "#/home/needs-you",
      state: "put off",
      route: "#/home/needs-you?kind=permission",
      open: async (page) => {
        await page.locator('button[data-act="defer"]').first().click();
        await waitFor(page, "dialog[open] .attention-set", "the times to put it off until");
      },
    },
    {
      template: "#/home/needs-you",
      state: "given to someone",
      route: "#/home/needs-you?kind=permission",
      open: async (page) => {
        await page.locator('button[data-act="assign"]').first().click();
        await waitFor(page, "dialog[open] select[name=to]", "who it can be given to");
      },
    },
    {
      template: "#/home/needs-you",
      state: "a discussion",
      route: "#/home/needs-you?kind=permission",
      open: async (page) => {
        await page.locator(".attention-thread summary").first().click();
        await waitFor(page, ".attention-discuss textarea", "the discussion's form");
      },
    },
    {
      template: "#/home/needs-you",
      state: "the settled ones too",
      route: "#/home/needs-you",
      open: async (page) => {
        await page.locator('button.toggle:has-text("Show settled")').click();
        await settle(page, "the settled items");
        await waitFor(page, '.toggle[aria-pressed="true"]', "Show settled, pressed");
      },
    },
    {
      template: "#/settings/notifications",
      state: "both cards, a sink disabled with its reason, and a summary preview",
      route: "#/settings/notifications",
      open: async (page) => {
        await waitFor(page, "#your-notifications-title", "your notifications");
        await waitFor(page, "#home-notifications-title", "Home's notifications");
        // Slack is not connected in this fleet: its box is disabled, its reason in words.
        await waitFor(page, "text=Connect Slack in Home first", "the Slack sink's reason");
        await page.getByRole("button", { name: "Preview", exact: true }).click();
        await waitFor(page, ".notif-preview pre, .notif-preview p", "the summary preview");
        await settle(page, "the notification settings");
      },
    },
    {
      template: "#/settings/plugins",
      state: "plugin review",
      route: "#/settings/plugins",
      open: async (page) => {
        await page.getByRole("button", { name: "Review" }).first().click();
        await waitFor(page, "form.plugin-review fieldset legend", "the plugin review");
      },
    },
    {
      template: "#/home/changes",
      state: "a kind off",
      route: "#/home/changes",
      open: async (page) => {
        await page
          .locator('[aria-label="activity kinds"] button[aria-pressed="true"]')
          .first()
          .click();
        await waitFor(
          page,
          '[aria-label="activity kinds"] button[aria-pressed="false"]',
          "a kind off",
        );
      },
    },
    {
      template: "#/home/changes",
      state: "every kind off",
      route: "#/home/changes",
      open: async (page) => {
        const on = page.locator('[aria-label="activity kinds"] button[aria-pressed="true"]');
        while ((await on.count()) > 0) await on.first().click();
        await waitFor(page, '[data-cause="filtered"]', "the filtered empty state");
      },
    },
    {
      template: "#/h/:id/overview/needs-you",
      state: "why this matters open",
      route: h("#/h/:id/overview/needs-you"),
      open: async (page) => {
        await page.locator("summary", { hasText: "Why this matters" }).first().click();
        await waitFor(page, "details[open] .adv-explain", "the open disclosure");
      },
    },
    {
      template: "#/h/:id/setup/spec",
      state: "value dialog",
      route: h("#/h/:id/setup/spec"),
      open: async (page) => {
        await page.getByRole("button", { name: "Edit any path…" }).click();
        await waitFor(page, "dialog[open] textarea", "the value dialog");
      },
    },
    {
      template: "#/h/:id/setup/spec",
      state: "typed confirm",
      route: h("#/h/:id/setup/spec"),
      open: async (page) => {
        await page.getByRole("button", { name: "Pin to…" }).first().click();
        await waitFor(page, "dialog[open] input[placeholder]", "the typed confirm");
      },
    },
    {
      template: "#/h/:id/setup/spec",
      state: "view dialog",
      route: h("#/h/:id/setup/spec"),
      open: async (page) => {
        await page.getByRole("button", { name: "View", exact: true }).first().click();
        await settle(page, "the view dialog");
        await waitFor(page, "dialog[open] pre", "the view dialog");
      },
    },
    {
      template: "#/h/:id/setup/spec",
      state: "conflict view",
      route: h("#/h/:id/setup/spec"),
      open: async (page) => {
        await pressSpecSave(page);
        await waitFor(page, "dialog[open] .conflict", "the conflict view");
      },
    },
    {
      template: "#/h/:id",
      state: "refusal dialog",
      route: h("#/h/:id"),
      open: async (page) => {
        await page.getByRole("button", { name: "Start", exact: true }).first().click();
        await waitFor(page, "dialog[open] .refusal-list", "the refusal dialog");
      },
    },
  ];
  for (const label of MEMORY_PANELS) {
    states.push({
      template: "#/h/:id/knowledge/memory",
      state: `panel ${label}`,
      route: `${h("#/h/:id/knowledge/memory")}/facts`,
      open: panel("memory fabric panels", label),
    });
  }
  for (const label of THREDZ_PANELS) {
    states.push({
      template: "#/h/:id/knowledge/thredz",
      state: `panel ${label}`,
      route: h("#/h/:id/knowledge/thredz"),
      open: panel("thredz panels", label),
    });
  }
  for (const [state, prefs] of [
    ["text size larger", { textSize: "larger" }],
    ["more contrast", { contrast: "more" }],
    ["compact density", { density: "compact" }],
  ] as const) {
    states.push({
      template: HARNESSES_ROUTE,
      state,
      route: HARNESSES_ROUTE,
      open: async (page) => {
        await setPrefs(page, prefs);
        await waitFor(page, "table.fleet tbody.row-group", "the harness list after a reload");
      },
    });
  }
  // The seeded period is used up: the Overview's spending limit offers its raise.
  states.push({
    template: "#/h/:id",
    state: "budget raise form open",
    route: h("#/h/:id"),
    open: async (page) => {
      await waitFor(page, "details.budget-raise-wrap > summary", "the raise for a used-up limit");
      await page.locator("details.budget-raise-wrap > summary").click();
      await waitFor(page, "details.budget-raise-wrap[open] form.budget-raise", "the raise form");
    },
  });
  states.push(...qualityStates(harness));
  // Last: they leave the tab signed out.
  states.push({
    template: SIGN_IN_TEMPLATE,
    state: "first paint",
    route: HOME_ROUTE,
    open: showSignInScreen,
  });
  states.push({
    template: SIGN_IN_TEMPLATE,
    state: "a link refused",
    route: HOME_ROUTE,
    open: async (page) => {
      await showSignInScreen(page);
      await page.getByLabel("Sign-in link").fill("not a link");
      await page.getByLabel("Sign-in link").press("Enter");
      await waitFor(page, ".sign-in-message strong", "the refusal on the sign-in screen");
    },
  });
  return states;
}

/**
 * A canonical run's inspector with each of its views open: Summary, a step's "Why did
 * this happen?" opened from the Timeline, Context used, Raw records, Play back and the
 * Run again dialog. Only for a fleet seeded with runs that have records.
 */
function runInspectorStates(harness: RouteHarness): ScreenState[] {
  const run = harness.inspectRunId;
  if (run === undefined) return [];
  const route = routeFor("#/h/:id/work/runs", harness);
  const at =
    (tab: string, ready: string, then?: (page: Page) => Promise<void>) => async (page: Page) => {
      await page.evaluate((hash) => {
        globalThis.location.hash = hash;
      }, `#/i/${harness.id}/run/${run}?inspect-tab=${tab}`);
      await waitFor(page, `[role="tabpanel"] ${ready}`, `the run inspector's ${tab}`);
      await settle(page, `inspector ${tab}`);
      if (then !== undefined) await then(page);
    };
  const state = (name: string, open: (page: Page) => Promise<void>): ScreenState => ({
    template: "#/h/:id/work/runs",
    state: `run inspector ${name}`,
    route,
    open,
  });
  return [
    state("summary", at("summary", ".it-summary .it-actions")),
    state(
      "why from the timeline",
      at("timeline", ".it-entry .it-why", async (page) => {
        await page.locator(".it-entry .it-why").first().click();
        await waitFor(page, '[role="tabpanel"] .it-why-section', "a step's Why");
      }),
    ),
    state("context used", at("context", ".it-call")),
    state("raw records", at("raw", ".it-raw-line")),
    state(
      "play back",
      at("timeline", ".it-entry", async (page) => {
        await page.getByRole("button", { name: "Play back", exact: true }).first().click();
        await waitFor(page, ".it-playback-list li", "Play back's steps");
      }),
    ),
    state(
      "run again dialog",
      at("summary", ".it-run-again button", async (page) => {
        await page.locator(".it-run-again button").first().click();
        await waitFor(page, "dialog[open] .it-equivalents", "the Run again dialog");
      }),
    ),
  ];
}

const GITHUB_STATUS_PATH = "/api/v1/connections/github";

/**
 * The GitHub page over a mocked answer, since each of these needs an app on GitHub: a harness
 * whose access ran out, a request that waits for approval, a permission not granted yet, an
 * app removed on GitHub, and the typed confirmation of a disconnect.
 */
function githubStates(harness: RouteHarness): ScreenState[] {
  const id = (n: number) => `con_${String(n).repeat(26)}`;
  const settings = "https://github.com/organizations/acme/settings";
  const installation: GithubInstallationView = {
    connection: id(2),
    state: "connected",
    account: "acme",
    selection: "selected",
    repositories: 2,
    permissions: { metadata: "read", contents: "write" },
    lacks: [],
    settingsUrl: `${settings}/installations/7`,
  };
  const app: GithubAppView = {
    connection: id(1),
    state: "connected",
    name: "CrewHaus for acme",
    host: "github.com",
    account: "acme",
    accountType: "organization",
    access: "propose",
    issuesWrite: false,
    updates: "polling",
    configured: { pem: true, webhook: true, client: true },
    settingsUrl: `${settings}/apps/crewhaus-for-acme`,
    uninstalled: false,
    recording: false,
    installations: [installation],
  };
  const state = (
    name: string,
    over: Partial<GithubAppView>,
    ready: string,
    then?: (page: Page) => Promise<void>,
  ): ScreenState => {
    const body: GithubStatus = {
      present: true,
      note: null,
      verb: null,
      store: "file",
      apps: [{ ...app, ...over }],
      bound: [
        {
          harness: harness.id,
          binding: "app",
          repo: "acme/app",
          leaseUntil: null,
          why: "expired",
          note: null,
          verb: `crewhaus github refresh --harness ${harness.id}`,
        },
      ],
      truncated: false,
      address: null,
    };
    const at = (url: URL) => url.pathname === GITHUB_STATUS_PATH;
    return {
      template: "#/connections/github",
      state: name,
      route: "#/connections/github",
      open: async (page) => {
        await page.route(at, (route) =>
          route.fulfill({ contentType: "application/json", body: JSON.stringify(body) }),
        );
        await page.reload();
        await settle(page, `GitHub: ${name}`);
        await waitFor(page, `.github-card:has-text("${ready}")`, name);
        if (then !== undefined) await then(page);
      },
      leave: (page) => page.unroute(at),
    };
  };
  return [
    state("access expired", {}, "Connected", (page) =>
      waitFor(page, ".github-harnesses button", "Refresh now"),
    ),
    state(
      "waiting for approval",
      { installations: [{ ...installation, state: "waiting", repositories: 0 }] },
      "Waiting for approval from acme's owners",
    ),
    state(
      "permission missing",
      { installations: [{ ...installation, lacks: ["pull_requests:write"] }] },
      "An owner of acme has to accept",
    ),
    state("removed on GitHub", { installations: [], uninstalled: true }, "Install it again"),
    state("key missing", { configured: { pem: false, webhook: true, client: true } }, "new key"),
    state("disconnect dialog", {}, "Connected", async (page) => {
      await page.getByRole("button", { name: "Disconnect", exact: true }).click();
      await waitFor(page, "dialog[open] input", "the disconnect dialog");
    }),
  ];
}

/** Store exactly these Readability choices (the rest default) and reload,
 *  so the page boots with them. */
export async function setPrefs(
  page: Page,
  prefs: Readonly<Record<string, unknown>>,
): Promise<void> {
  await page.evaluate((patch) => {
    localStorage.setItem("hangar.prefs", JSON.stringify({ v: 1, ...patch }));
  }, prefs);
  await page.reload();
  await settle(page, "a reload");
}

/** Leave the Readability choices as a fresh device has them, and reload. */
export async function clearPrefs(page: Page): Promise<void> {
  await page.evaluate(() => localStorage.removeItem("hangar.prefs"));
  await page.reload();
  await settle(page, "a reload");
}

/** Show `route` freshly drawn: a visit, or a reload when the page is on it
 *  already (setting the same hash changes nothing). */
export async function freshVisit(session: Session, route: string): Promise<void> {
  const here = await session.page.evaluate(() => globalThis.location.hash);
  if (here === route) {
    await session.page.reload();
    await settle(session.page, route);
  } else await session.visit(route);
}

/** Visit a route, bring it to a state, and leave the session on it. */
export async function enterState(session: Session, state: ScreenState): Promise<void> {
  await resetOverlays(session.page);
  await freshVisit(session, state.route);
  await state.open(session.page);
  await settle(session.page, `${state.template} ${state.state}`);
}

// ---------------------------------------------------------------------------
// The Quality section's states
// ---------------------------------------------------------------------------

/** One mocked answer: a JSON body at a status, for exactly this path. */
export type MockAnswer = {
  readonly pathname: string;
  readonly status: number;
  readonly body: unknown;
};

const enc = encodeURIComponent;
/** The v1 quality reads, by the paths the contract gives them. */
const qualityPath = (id: string, tail = ""): string =>
  `/api/v1/harnesses/${enc(id)}/quality${tail}`;
const runsListPath = (id: string): string => `/api/v1/harnesses/${enc(id)}/runs`;
const proofPath = (run: string): string => `/api/v1/runs/${enc(run)}/proof`;
/** The legacy reads Results, Cases and Feedback make (hangar-ui's route table). */
const evalsPath = (id: string): string => `/api/h/${enc(id)}/evals`;
const DATASET_TAILS = ["data/datasets", "data/status", "data/quarantine"] as const;
const FEEDBACK_TAILS = [
  "feedback",
  "feedback/fewshot",
  "feedback/faq",
  "feedback/lessons",
  "feedback/advice",
  "feedback/reactions",
] as const;
const legacyPath = (id: string, tail: string): string => `/api/h/${enc(id)}/${tail}`;

/** The status every mocked failure answers: a refusal, which the session excuses by path. */
const REFUSED = 403;
const refusedV1 = {
  error: {
    code: "forbidden",
    message: "You can't read this. Ask an owner for access.",
    retryable: false,
    needs: "h.read",
  },
} satisfies ErrorEnvelope;
/** A legacy route's refusal, in its own `{error}` shape. */
const refusedLegacy = { error: "forbidden" };
const absent = (note: string) => ({ present: false, note, verb: null });

/** Every path a Quality state answers with a failure, for the session that mocks them. */
export function qualityExpectedStatuses(
  harness: RouteHarness & { readonly inspect?: InspectSeed },
): ExpectedStatus[] {
  return [
    qualityPath(harness.id),
    evalsPath(harness.id),
    ...DATASET_TAILS.map((tail) => legacyPath(harness.id, tail)),
    ...FEEDBACK_TAILS.map((tail) => legacyPath(harness.id, tail)),
    qualityPath(harness.id, "/criteria"),
    ...(harness.inspect !== undefined ? [proofPath(harness.inspect.eval)] : []),
  ].map((pathname) => ({ pathname, status: REFUSED }));
}

/**
 * A state drawn from mocked answers: `open` installs them, reloads (the route was
 * already drawn unmocked) and waits for `ready`; `leave` removes exactly them.
 */
export function mockedState(
  answers: readonly MockAnswer[],
  ready: string,
  what: string,
): Pick<ScreenState, "open" | "leave"> {
  const byPath = new Map(answers.map((answer) => [answer.pathname, answer]));
  const matcher = (url: URL): boolean => byPath.has(url.pathname);
  const handler = (route: Route): Promise<void> => {
    const answer = byPath.get(new URL(route.request().url()).pathname);
    if (answer === undefined) return route.continue();
    return route.fulfill({
      status: answer.status,
      contentType: "application/json",
      body: JSON.stringify(answer.body),
    });
  };
  return {
    open: async (page) => {
      await page.route(matcher, handler);
      await page.reload();
      await settle(page, "a reload");
      await waitFor(page, ready, what);
    },
    leave: async (page) => {
      await page.unroute(matcher, handler);
    },
  };
}

/** A state of the route as the fixture draws it: wait for `ready`. */
const drawn =
  (ready: string, what: string) =>
  async (page: Page): Promise<void> => {
    await waitFor(page, ready, what);
  };

/**
 * Every Quality view in each state it can draw: empty, populated, error, and, where
 * the view draws one, not comparable (a labelled break in a trend). Empty and error
 * states are mocked; populated ones are the planted fixture. Results, Cases, Feedback,
 * Criteria, Graders and Proof evidence draw no comparability state, so they have none.
 */
export function qualityStates(
  harness: RouteHarness & { readonly inspect?: InspectSeed },
): ScreenState[] {
  const id = harness.id;
  const row = (
    template: string,
    state: string,
    parts: Pick<ScreenState, "open" | "leave">,
    route = routeFor(template, harness),
  ): ScreenState => ({ template, state, route, ...parts });
  const INDEX = "#/h/:id/quality";
  const RESULTS = "#/h/:id/quality/results";
  const DATASETS = "#/h/:id/quality/datasets";
  const FEEDBACK = "#/h/:id/quality/feedback";
  const CRITERIA = "#/h/:id/quality/criteria";
  const GRADERS = "#/h/:id/quality/graders";
  const PROOF = "#/h/:id/quality/proof";
  const noCriteria = "No criteria yet. Criteria say what a good answer looks like.";
  const emptyCriteria = {
    status: 200,
    pathname: qualityPath(id, "/criteria"),
    body: { ...absent(noCriteria), criteria: [], revision: null } satisfies QualityCriteria,
  };
  const refusedCriteria = {
    status: REFUSED,
    pathname: qualityPath(id, "/criteria"),
    body: refusedV1,
  };
  const states: ScreenState[] = [
    row(
      INDEX,
      "empty",
      mockedState(
        [
          {
            status: 200,
            pathname: qualityPath(id),
            body: {
              ...absent("Not measured yet."),
              verb: "crewhaus eval",
              harness: id,
              health: "not_measured",
              criteria: null,
              latest: [],
              changes: [],
              proof: { state: "not-declared", note: "Proof checks are off for this harness." },
              freshness: "direct-fold",
              asOf: new Date(0).toISOString(),
            } satisfies QualityOverview,
          },
          {
            status: 200,
            pathname: qualityPath(id, "/trends"),
            body: { ...absent("Not measured yet."), series: [], moves: [] } satisfies QualityTrends,
          },
        ],
        ".quality-header .empty-msg",
        "the Quality header's empty state",
      ),
    ),
    row(INDEX, "populated", {
      open: drawn('section[aria-label="Trends"] table', "the Quality header and its trends"),
    }),
    row(
      INDEX,
      "error",
      mockedState(
        [{ status: REFUSED, pathname: qualityPath(id), body: refusedV1 }],
        '.quality-header p[role="status"]',
        "the Quality header's refusal",
      ),
    ),
    row(INDEX, "not comparable", {
      open: async (page) => {
        await waitFor(page, "tr.trend-break", "a labelled break in a trend");
        await page.locator("tr.trend-break").first().scrollIntoViewIfNeeded();
      },
    }),
    row(
      RESULTS,
      "empty",
      mockedState(
        [{ status: 200, pathname: evalsPath(id), body: { runs: [], baselines: {} } }],
        "#view .empty-msg",
        "Results with no runs",
      ),
    ),
    row(RESULTS, "populated", {
      // The history lists the newest run first: the planted run with its cases.
      open: async (page) => {
        await waitFor(page, "table.fleet tbody a.name-link", "a run in the history");
        await page.locator("table.fleet tbody a.name-link").first().click();
        await settle(page, "a run's page");
        await waitFor(page, ".filter-bar", "the newest run's cases");
      },
    }),
    row(RESULTS, "populated: a failing case", {
      // The newest run's failing case, whose failed check names its criterion.
      open: async (page) => {
        await waitFor(page, "table.fleet tbody a.name-link", "a run in the history");
        await page.locator("table.fleet tbody a.name-link").first().click();
        await settle(page, "a run's page");
        const failing = page
          .locator('[role="region"][aria-label="Samples"] table tbody tr', {
            has: page.locator("td", { hasText: /^\s*fail\s*$/ }),
          })
          .locator("a");
        await failing.first().click();
        await settle(page, "a case's page");
        await waitFor(page, '.check-list a[href*="?criterion="]', "the failed check's criterion");
      },
    }),
    row(
      RESULTS,
      "error",
      mockedState(
        [{ status: REFUSED, pathname: evalsPath(id), body: refusedLegacy }],
        ".card.error-card",
        "Results' refusal",
      ),
    ),
    row(
      DATASETS,
      "empty",
      mockedState(
        DATASET_TAILS.map((tail) => ({
          status: 200,
          pathname: legacyPath(id, tail),
          body: absent("No datasets yet."),
        })),
        "#view .card .empty-msg",
        "Cases with nothing recorded",
      ),
    ),
    row(DATASETS, "populated", { open: drawn("#view .tab-body form.row-editor", "Cases") }),
    row(
      DATASETS,
      "error",
      mockedState(
        DATASET_TAILS.map((tail) => ({
          status: REFUSED,
          pathname: legacyPath(id, tail),
          body: refusedLegacy,
        })),
        `#view .card p:text-is("unavailable (HTTP ${REFUSED})")`,
        "Cases' refusals",
      ),
    ),
    row(
      FEEDBACK,
      "empty",
      mockedState(
        FEEDBACK_TAILS.map((tail) => ({
          status: 200,
          pathname: legacyPath(id, tail),
          body: absent("Nothing recorded yet."),
        })),
        "#view .card .empty-msg",
        "Feedback with nothing recorded",
      ),
    ),
    row(FEEDBACK, "populated", {
      open: drawn("#view .tab-body .card .card-title + *", "Feedback"),
    }),
    row(
      FEEDBACK,
      "error",
      mockedState(
        FEEDBACK_TAILS.map((tail) => ({
          status: REFUSED,
          pathname: legacyPath(id, tail),
          body: refusedLegacy,
        })),
        `#view .card p:text-is("unavailable (HTTP ${REFUSED})")`,
        "Feedback's refusals",
      ),
    ),
    row(
      CRITERIA,
      "empty",
      mockedState(
        [emptyCriteria],
        'section[aria-label="Criteria"] .empty-msg',
        "Criteria with none",
      ),
    ),
    row(CRITERIA, "populated", {
      open: drawn('section[aria-label="Criteria"] table tbody tr', "the planted criteria"),
    }),
    row(
      CRITERIA,
      "error",
      mockedState(
        [refusedCriteria],
        'section[aria-label="Criteria"] p[role="status"]',
        "Criteria's refusal",
      ),
    ),
    row(
      GRADERS,
      "empty",
      mockedState([emptyCriteria], 'section[aria-label="Graders"] .empty-msg', "no graders"),
    ),
    row(GRADERS, "populated", {
      open: drawn('section[aria-label="Graders"] table tbody tr', "the planted graders"),
    }),
    row(
      GRADERS,
      "error",
      mockedState(
        [refusedCriteria],
        'section[aria-label="Graders"] p[role="status"]',
        "Graders' refusal",
      ),
    ),
    row(
      PROOF,
      "empty",
      mockedState(
        [
          {
            status: 200,
            pathname: runsListPath(id),
            body: { items: [], snapshotAt: new Date(0).toISOString() } satisfies RunList,
          },
        ],
        'section[aria-label="Proof evidence"] .empty-msg',
        "the run picker with no run",
      ),
    ),
  ];
  const run = harness.inspect?.eval;
  if (run !== undefined) {
    const route = `${routeFor(PROOF, harness)}/${run}`;
    states.push(
      row(PROOF, "populated", { open: drawn("ol.proof-claims > li", "the run's claims") }, route),
      row(
        PROOF,
        "error",
        mockedState(
          [{ status: REFUSED, pathname: proofPath(run), body: refusedV1 }],
          'section[aria-label="Proof evidence"] p[role="status"]',
          "the proof read's refusal",
        ),
        route,
      ),
    );
  }
  return states;
}
