/**
 * Connect GitHub from Home (#522), by keyboard, against a fake GitHub: an app for the
 * owner's account, its repositories, an organization that has to approve, a harness's
 * access, the owner's own account, and Disconnect. Each way back puts focus on the step
 * that changed and says politely what happened, from Home and never from the address. Every
 * stop is axe-clean and reflows at 320 px.
 *
 * GitHub's own pages are answered here, each a page with one link back, so the browser
 * returns as it does from GitHub: by a top-level navigation that carries only the flow's
 * cookie. Any other request that leaves this computer fails the journey.
 */
import type { Page, Route } from "playwright";
import { fakeGitHub } from "service-fakes";
import { reflowFinding } from "../a11y/reflow";
import { type Home, bootHome } from "../boot";
import type { Session } from "../session";
import { settle } from "../settle";
import { focusSeen, pressEnterOn, tabTo } from "./by-keyboard";
import { axeClean } from "./interrupted-retry.journey";
import type { Journey } from "./journey";

const WIDE = { width: 1280, height: 900 } as const;
const PAGE = "#/connections/github";

type Manifest = Record<string, unknown> & {
  readonly redirect_url: string;
  readonly setup_url: string;
};

/** One of GitHub's pages, as far as this journey goes: a title and one link back to Home. */
const backPage = (title: string, href: URL): string =>
  `<!doctype html><html lang="en"><title>${title}</title><h1>${title}</h1>` +
  `<p><a href="${href.href.replaceAll("&", "&amp;").replaceAll('"', "&quot;")}">Back to Home</a></p></html>`;

function check(ok: boolean, says: string): asserts ok {
  if (!ok) throw new Error(says);
}

export const githubConnect: Journey = {
  id: "github-connect",
  shard: "smoke",
  proves:
    "By keyboard alone, an owner connects GitHub from Home, chooses repositories, waits for an organization's approval, refreshes a harness's access, links their account and disconnects; each way back focuses the step that changed and says what Home knows of it, and an address alone claims nothing.",
  run: async (scope) => {
    const fake = fakeGitHub();
    scope.defer(() => fake.stop());
    const fleet = await scope.fleet({ seed: "github-connect", shapes: ["cli"] });
    const [harness] = fleet.harnesses;
    if (harness === undefined) throw new Error("the fleet has no harness");
    const server = { web: fake.url, api: fake.url };
    const home = bootHome(fleet, {
      github: { ports: { allowLoopback: true, serverFor: () => server } },
    });
    scope.defer(() => home.stop());

    const session = await scope.session(home, { viewport: WIDE });
    const { page } = session;
    const github = await standInForGithub(session, home, fake);

    // ---- Nothing is connected yet ---------------------------------------------------
    await session.visit(PAGE);
    await page.getByRole("heading", { name: "Connect GitHub" }).waitFor({ timeout: 15_000 });
    await stop(page, "nothing connected");
    await pressEnterOn(page, button(page, "Continue to GitHub"), "Continue to GitHub");

    // Home's page of its own takes the browser there; GitHub sends it back.
    await page.getByRole("heading", { name: "Create your GitHub App" }).waitFor();
    await axeClean(page, "the page that goes to GitHub");
    await pressEnterOn(page, button(page, "Continue to GitHub"), "the form's button");
    github.owner = { login: "sam", type: "User" };
    await backFrom(page, "Create GitHub App");
    const card = page.locator(".github-card", { hasText: "sam, on github.com." });
    await arrived(page, card.locator("h2"), "Your GitHub App is created");
    const first = fake.apps().at(-1);
    check(first !== undefined, "GitHub made no app");
    await stop(page, "the app is created");

    // ---- Its repositories --------------------------------------------------------------
    let sams = 0;
    github.install = () => {
      sams = fake.install(first.id, { account: "sam", repos: ["sam/notes", "sam/site"] });
      return "install";
    };
    await pressEnterOn(page, button(page, "Continue to GitHub"), "Continue to GitHub");
    await backFrom(page, "Install the app");
    await arrived(page, card.locator("h3"), "GitHub is connected");
    await card.getByText("2 repositories of sam.").waitFor();
    await stop(page, "two repositories");
    // One is taken off on GitHub: the page counts what the app reaches now.
    for (const [covered, says] of [
      [["sam/notes"], "1 repository of sam."],
      [[], "No repositories yet. Choose some on GitHub."],
      [["sam/notes", "sam/site"], "2 repositories of sam."],
    ] as const) {
      fake.coverRepositories(sams, covered);
      await act(page, button(card, "Check now"), "Check now, for sam");
      await card.getByText(says).waitFor({ timeout: 15_000 });
      await focusSeen(page, button(card, "Check now"), "Check now, once it was pressed");
    }

    // ---- An organization whose owners have to approve --------------------------------------
    await pressEnterOn(page, button(page, "Connect another account"), "Connect another account");
    await tabTo(page, page.locator("#github-where-personal"), "My account");
    await page.keyboard.press("ArrowDown");
    await tabTo(page, page.getByLabel("The organization's name"), "the organization's name");
    await page.keyboard.type("acme");
    await stop(page, "the steps, for an organization");
    await pressEnterOn(page, page.locator("#github-go"), "Continue to GitHub");
    await page.getByRole("heading", { name: "Create your GitHub App" }).waitFor();
    github.owner = { login: "acme", type: "Organization" };
    await pressEnterOn(page, button(page, "Continue to GitHub"), "the form's button");
    await backFrom(page, "Create GitHub App");
    const org = page.locator(".github-card", { hasText: "acme, on github.com." });
    await arrived(page, org.locator("h2"), "Your GitHub App is created");
    const second = fake.apps().at(-1);
    check(second !== undefined && second.id !== first.id, "GitHub made no second app");
    github.install = () => "request";
    await pressEnterOn(page, button(org, "Continue to GitHub"), "Continue to GitHub, for acme");
    await backFrom(page, "Install the app");
    await arrived(page, org.locator("h3"), "GitHub asked the organization's owners to approve");
    await org.getByText("Waiting for approval from acme's owners.").waitFor();
    await stop(page, "waiting for approval");
    const installed = fake.install(second.id, { account: "acme", repos: ["acme/widgets"] });
    await act(page, button(org, "Check now"), "Check now, for acme");
    await org.getByText("1 repository of acme.").waitFor({ timeout: 15_000 });
    await focusSeen(page, button(org, "Check now"), "Check now, once it was pressed");

    // ---- A harness's access ---------------------------------------------------------------
    await bind(home, harness.id, "acme/widgets");
    await session.visit("#/connections");
    await session.visit(PAGE);
    const line = page.locator(".github-harnesses li").first();
    await line.getByText("GitHub access has not been issued yet.").waitFor({ timeout: 15_000 });
    await stop(page, "a harness with no access yet");
    await act(page, button(line, "Refresh now"), "Refresh now");
    await line.getByText(/GitHub access until .+; Home renews it while it runs\./).waitFor({
      timeout: 15_000,
    });
    await focusSeen(page, line.locator("p").first(), "the harness's line, once it has access");
    check(liveTokens(fake) === 1, `${liveTokens(fake)} tokens are out, not the harness's one`);

    // ---- The owner's own account ------------------------------------------------------------
    await pressEnterOn(page, button(page, "Link GitHub"), "Link GitHub");
    await backFrom(page, "Sign in to GitHub");
    await arrived(page, page.locator("#github-account"), "Your GitHub account is linked");
    await page.getByText("Linked as @sam on GitHub").waitFor();
    await stop(page, "an account linked");
    await session.visit("#/settings/account");
    await page.getByText("Linked as @sam on GitHub").waitFor({ timeout: 15_000 });
    await stop(page, "linked, in Your account");

    // ---- Removed on GitHub, then disconnected ----------------------------------------------------
    await session.visit(PAGE);
    await org.waitFor({ timeout: 15_000 });
    fake.uninstall(installed);
    await act(page, button(org, "Check now"), "Check now, once it was removed");
    await button(org, "Install it again").waitFor({ timeout: 15_000 });
    await stop(page, "removed on GitHub");
    for (const name of [
      (await org.locator("h2").textContent()) ?? "",
      (await card.locator("h2").textContent()) ?? "",
    ]) {
      const cardOf = page.locator(".github-card", { has: page.getByRole("heading", { name }) });
      await pressEnterOn(page, button(cardOf, "Disconnect"), `Disconnect ${name}`);
      const dialog = page.locator("dialog[open]");
      await dialog.waitFor();
      const confirm = button(dialog, "Disconnect");
      check(await confirm.isDisabled(), "Disconnect was open before the name was typed");
      await axeClean(page, "the disconnect dialog");
      await focusSeen(page, dialog.locator("input"), "the name to type");
      await page.keyboard.type(name);
      await pressEnterOn(page, confirm, "the dialog's Disconnect");
      const result = page.locator("#github-result");
      await page.getByRole("heading", { name: `${name} is disconnected` }).waitFor({
        timeout: 15_000,
      });
      await focusSeen(page, result, "the result of the disconnect");
      // Its last line is an address of GitHub's, longest for an organization's app.
      await stop(page, `${name} disconnected`);
    }
    await page.getByRole("heading", { name: "Connect GitHub" }).waitFor();
    check((await page.locator(".github-card").count()) === 0, "an app is still listed");
    check(liveTokens(fake) === 0, "a token is still valid once its app is disconnected");

    // ---- An address claims nothing by itself -------------------------------------------------------
    const crafted = await session.context.newPage();
    await crafted.goto(`${home.url}/${PAGE}?flow=cmd_${"0".repeat(26)}&outcome=installed`);
    await crafted.getByText("You're back from GitHub").first().waitFor({ timeout: 15_000 });
    await settle(crafted, "a crafted address");
    await crafted.waitForTimeout(200);
    const words = await crafted.locator("body").innerText();
    const said = await polite(crafted);
    for (const text of [words, said]) {
      check(!/GitHub is connected|is created|is linked/.test(text), `it claimed: ${text}`);
    }
    check(!crafted.url().includes("flow="), "the crafted address stayed");
    await crafted.close();

    noStrays(github);

    await plainPage(await scope.session(home, { viewport: WIDE }), home, fake);
  },
};

type Fake = ReturnType<typeof fakeGitHub>;

/** Tokens GitHub issued and has not been asked to end. */
const liveTokens = (fake: Fake): number => {
  const revoked = new Set(fake.revokedTokens());
  return fake.issuedTokens().filter(({ token }) => !revoked.has(token)).length;
};
type Scope = Page | ReturnType<Page["locator"]>;

const button = (on: Scope, name: string) => on.getByRole("button", { name, exact: true }).first();

/** What the polite region holds. */
const polite = (page: Page): Promise<string> =>
  page.evaluate(() => document.querySelector('[data-live="polite"]')?.textContent ?? "");

/** Axe at the width the page has and at 320 px, and no sideways scroll there. */
async function stop(page: Page, what: string): Promise<void> {
  await settle(page, what);
  await axeClean(page, `GitHub, ${what} (1280 px)`);
  const wide = await reflowFinding(page);
  if (wide !== undefined) throw new Error(`GitHub, ${what}, at 320 px: ${wide.detail}`);
  await axeClean(page, `GitHub, ${what} (320 px)`);
  await page.setViewportSize(WIDE);
}

/** Press a button and wait until the page has read its state again. */
async function act(page: Page, target: ReturnType<Page["locator"]>, what: string) {
  await pressEnterOn(page, target, what);
  await settle(page, what);
}

/** Follow the one link of a page that stands in for GitHub's. */
async function backFrom(page: Page, title: string): Promise<void> {
  await page.getByRole("heading", { name: title }).waitFor({ timeout: 15_000 });
  await pressEnterOn(page, page.getByRole("link", { name: "Back to Home" }), "the way back");
}

/** Back on Home's page: focus on the changed step, its words said, and the address cleared. */
async function arrived(
  page: Page,
  heading: ReturnType<Page["locator"]>,
  says: string,
): Promise<void> {
  await page.getByText(says).first().waitFor({ timeout: 15_000 });
  await settle(page, says);
  await focusSeen(page, heading, `the step ${says} is about`);
  await page
    .waitForFunction(
      (text) => document.querySelector('[data-live="polite"]')?.textContent?.includes(text),
      says,
      { timeout: 5_000 },
    )
    .catch(async () => {
      throw new Error(`"${says}" was not said politely; "${await polite(page)}" was`);
    });
  const { hash } = new URL(page.url());
  check(hash === PAGE, `the address still says ${hash}`);
}

/**
 * GitHub's pages for this browser: the new-app form, the install page and the sign-in, each
 * answered with one link back that carries the state it was given.
 */
async function standInForGithub({ context }: Session, home: Home, fake: Fake) {
  const github: {
    owner: { login: string; type: string };
    install: () => "install" | "request";
    /** Requests that would have left this computer. */
    readonly strays: string[];
  } = { owner: { login: "sam", type: "User" }, install: () => "install", strays: [] };
  const own = new URL(home.url).origin;
  let last: Manifest | undefined;
  context.on("request", (request) => {
    const { hostname, href } = new URL(request.url());
    if (request.redirectedFrom() !== null && hostname !== "127.0.0.1") github.strays.push(href);
  });
  const answer = (route: Route, title: string, to: string, query: Record<string, string>) => {
    const href = new URL(to);
    for (const [name, value] of Object.entries(query)) href.searchParams.set(name, value);
    return route.fulfill({ contentType: "text/html", body: backPage(title, href) });
  };
  await context.route(
    (url) => url.origin !== own || url.pathname.startsWith("/oauth/github/go/"),
    async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.origin === own) {
        // A redirect is followed past every handler here, so Home's is taken in a step of its
        // own: the page it leads to is asked for by a navigation, which these answer.
        const sent = await route.fetch({ maxRedirects: 0 });
        const to = sent.headers()["location"];
        if (to === undefined) return route.fulfill({ response: sent });
        const next = to.replaceAll("&", "&amp;").replaceAll('"', "&quot;");
        return route.fulfill({
          contentType: "text/html",
          body: `<!doctype html><title>On to GitHub</title><meta http-equiv="refresh" content="0;url=${next}">`,
        });
      }
      const state = url.searchParams.get("state") ?? "";
      if (url.origin === fake.url && url.pathname === "/login/oauth/authorize") {
        const code = fake.authorizeUser(url.searchParams.get("client_id") ?? "", {
          id: 4242,
          login: "sam",
        });
        return answer(route, "Sign in to GitHub", url.searchParams.get("redirect_uri") ?? "", {
          code,
          state,
        });
      }
      if (url.origin === "https://github.com" && url.pathname.endsWith("/settings/apps/new")) {
        const posted = new URLSearchParams(request.postData() ?? "").get("manifest") ?? "{}";
        last = JSON.parse(posted) as Manifest;
        const code = fake.submitManifest(last, github.owner);
        return answer(route, "Create GitHub App", last.redirect_url, { code, state });
      }
      const installs = /^\/apps\/[^/]+\/installations\/new$/.test(url.pathname);
      if (url.origin === "https://github.com" && installs && last !== undefined) {
        return answer(route, "Install the app", last.setup_url, {
          setup_action: github.install(),
          state,
        });
      }
      // A favicon the browser asks a stand-in page for is no request of Home's.
      if (url.origin === "https://github.com" && url.pathname === "/favicon.ico") {
        return route.fulfill({ status: 204, body: "" });
      }
      github.strays.push(`${request.method()} ${url.origin}${url.pathname}`);
      return route.abort();
    },
  );
  return github;
}

const noStrays = ({ strays }: { readonly strays: readonly string[] }): void =>
  check(strays.length === 0, `requests that would have left this computer: ${strays.join(", ")}`);

/** Bind a repository to a harness with Home's own key, as `crewhaus repo bind` does. */
async function bind(home: Home, harness: string, repo: string): Promise<void> {
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`${home.url}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${home.token}`,
        "content-type": "application/json",
        "idempotency-key": `github-connect-${method}-${path.length}`,
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    check(res.ok, `${method} ${path} answered ${res.status}: ${text}`);
    return JSON.parse(text) as Record<string, unknown>;
  };
  const listed = await call("GET", "/api/v1/connections");
  const found = (listed["items"] as { id: string; repo?: string; label?: string }[]).find(
    (c) => c.repo === repo || c.label === repo,
  );
  check(found !== undefined, `${repo} is no connection: ${JSON.stringify(listed["items"])}`);
  const done = await call("POST", `/api/v1/harnesses/${harness}/connections`, {
    name: "app",
    connection: found.id,
    scope: "read",
  });
  const state = (done["receipt"] as { state?: string } | undefined)?.state;
  check(state === "succeeded", `the bind is ${state}: ${JSON.stringify(done)}`);
}

/** Signed out while GitHub was open, a browser gets the plain page, which says what happened. */
async function plainPage(session: Session, home: Home, fake: Fake): Promise<void> {
  const { page } = session;
  const github = await standInForGithub(session, home, fake);
  await session.visit(PAGE);
  await pressEnterOn(page, button(page, "Continue to GitHub"), "Continue to GitHub");
  await page.getByRole("heading", { name: "Create your GitHub App" }).waitFor();
  const secret = await page.evaluate(() => sessionStorage.getItem("hangar.session"));
  await pressEnterOn(page, button(page, "Continue to GitHub"), "the form's button");
  await page.getByRole("heading", { name: "Create GitHub App" }).waitFor();
  const out = await fetch(`${home.url}/api/v1/auth/sign-out`, {
    method: "POST",
    headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
    body: "{}",
  });
  check(out.ok, `signing out answered ${out.status}`);
  await pressEnterOn(page, page.getByRole("link", { name: "Back to Home" }), "the way back");
  await page.getByRole("heading", { name: "Your GitHub App is created" }).waitFor({
    timeout: 15_000,
  });
  check(new URL(page.url()).pathname === "/oauth/github/manifest", `went to ${page.url()}`);
  await stop(page, "the plain page");
  noStrays(github);
}
