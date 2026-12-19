import { afterAll, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mintId } from "@crewhaus/control-contract";
import { appendConnection, connectionSubjectDigest } from "@crewhaus/control-records";
import { type FlowBinding, flowCookieName, startFlow, storeAppSecrets } from "@crewhaus/github-app";
import { createHomeSecrets } from "@crewhaus/secrets-manager";
import { fakeGitHub } from "service-fakes";
import { removeRoots, seedHome } from "../../github-app/src/test-helpers";
import {
  type GithubServing,
  flowPage,
  githubArea,
  githubCallback,
  githubPages,
  githubReceiver,
} from "./github";
import { HOME_AREAS, homeCompositionProblems } from "./v1/areas";

const made: string[] = [];
afterAll(() => {
  for (const d of made) rmSync(d, { recursive: true, force: true });
});

async function homeWithApp(
  opts: { readonly webhooks?: boolean } = {},
): Promise<{ serving: GithubServing; con: string; hook: string }> {
  const root = mkdtempSync(join(tmpdir(), "home-github-"));
  made.push(root);
  const secrets = await createHomeSecrets(root);
  const con = mintId("con");
  const line = {
    v: 1 as const,
    at: "2026-12-09T12:00:00.000Z",
    id: con,
    event: "added" as const,
    state: "creating" as const,
    kind: "github-app" as const,
    provider: "github" as const,
    owner: mintId("prn"),
    subjectDigest: await connectionSubjectDigest(root, "github", `app:${con}`),
    access: "read" as const,
    issuesWrite: false,
    webhooks: opts.webhooks ?? true,
  };
  expect((await appendConnection(root, line)).ok).toBe(true);
  expect(
    (await appendConnection(root, { ...line, event: "state", state: "connected", appId: 42 })).ok,
  ).toBe(true);
  // Built at run time from parts: nothing secret-shaped is committed.
  const hook = ["hook", "secret", String(Date.now())].join("-");
  await storeAppSecrets(secrets, con, {
    pem: "x",
    webhook: hook,
    clientId: "c",
    clientSecret: "s",
  });
  return {
    serving: {
      hangarRoot: root,
      secrets: async () => secrets,
      submit: (() => Promise.reject(new Error("nothing is submitted here"))) as never,
      ports: {},
      now: Date.now,
    },
    con,
    hook,
  };
}

const sign = (body: string, secret: string) =>
  `sha256=${createHmac("sha256", secret).update(body, "utf8").digest("hex")}`;

describe("GitHub's webhook receiver", () => {
  test("a delivery is accepted only under the app's own secret, at the app's own path", async () => {
    const { serving, con, hook } = await homeWithApp();
    const receiver = githubReceiver(serving);
    const body = JSON.stringify({ action: "created", installation: { id: 7 } });
    const at = (path: string, signature: string) =>
      new Request(`http://127.0.0.1/hooks/github/${path}`, {
        method: "POST",
        headers: { "x-hub-signature-256": signature, "x-github-delivery": "d-1" },
        body,
      });
    expect(await receiver.verify(at(con, sign(body, hook)), body, {} as never)).toBe(true);
    expect(await receiver.verify(at(con, sign(body, `${hook}x`)), body, {} as never)).toBe(false);
    expect(await receiver.verify(at(con, sign(`${body} `, hook)), body, {} as never)).toBe(false);
    expect(await receiver.verify(at(mintId("con"), sign(body, hook)), body, {} as never)).toBe(
      false,
    );
    expect(receiver.dedupeRef(at(con, ""), body)).toBe(`${con}:d-1`);
    expect(receiver.dedupeRef(at("not-a-con", ""), body)).toBeUndefined();
    expect(receiver.origin).toBe("source");
  });

  test("an app that receives no webhooks has no delivery to accept", async () => {
    const { serving, con, hook } = await homeWithApp({ webhooks: false });
    const body = JSON.stringify({ action: "created", installation: { id: 7 } });
    const req = new Request(`http://127.0.0.1/hooks/github/${con}`, {
      method: "POST",
      headers: { "x-hub-signature-256": sign(body, hook), "x-github-delivery": "d-1" },
      body,
    });
    expect(await githubReceiver(serving).verify(req, body, {} as never)).toBe(false);
  });

  test("a delivery syncs the app its path names, and asks nothing of another", async () => {
    const fake = fakeGitHub();
    try {
      const seeded = await seedHome(fake);
      const other = mintId("con");
      const line = {
        v: 1 as const,
        at: "2026-12-09T12:00:00.000Z",
        id: other,
        event: "added" as const,
        state: "creating" as const,
        kind: "github-app" as const,
        provider: "github" as const,
        owner: mintId("prn"),
        subjectDigest: await connectionSubjectDigest(seeded.hangarRoot, "github", `app:${other}`),
        access: "read" as const,
        issuesWrite: false,
        webhooks: true,
      };
      for (const next of [
        line,
        { ...line, event: "state" as const, state: "connected" as const, appId: 999 },
      ]) {
        expect(await appendConnection(seeded.hangarRoot, next)).toEqual({ ok: true });
      }
      const receiver = githubReceiver({
        hangarRoot: seeded.hangarRoot,
        secrets: async () => seeded.secrets,
        submit: (() => Promise.reject(new Error("a delivery has its own receipt"))) as never,
        ports: seeded.ports,
        now: Date.now,
      });
      const raw = JSON.stringify({
        action: "created",
        installation: { id: 31_337, app_id: seeded.app.appId },
      });
      const deliver = (con: string) =>
        receiver.handle(
          {
            provider: "github",
            origin: "source",
            receivedAt: "2026-12-09T12:00:00.000Z",
            path: `/hooks/github/${con}`,
            deliveryDigest: "0".repeat(32),
            headers: new Headers({ "x-github-event": "installation", "x-github-delivery": "d-1" }),
            body: raw,
            receipt: { id: mintId("cmd") } as never,
            classified: {} as never,
          },
          {} as never,
        );
      const asked = () => fake.requests().filter((r) => r.includes("/app/installations")).length;
      const before = asked();
      // The other app's key is not here, so its sync fails, and the seeded app is left alone.
      expect(await deliver(other)).toMatchObject({
        state: "failed",
        effects: [{ kind: "sync", ref: `home/connection/${other}`, status: "failed" }],
      });
      expect(asked()).toBe(before);
      expect(await deliver(seeded.app.con)).toMatchObject({
        state: "succeeded",
        effects: [{ kind: "sync", ref: `home/connection/${seeded.app.con}`, status: "done" }],
      });
      expect(asked()).toBeGreaterThan(before);
    } finally {
      await fake.stop();
      removeRoots();
    }
  }, 20_000); // A whole Home and its app are made, and a loopback GitHub is asked.
});

describe("GitHub's browser pages", () => {
  const NOW = Date.parse("2026-12-09T12:00:00.000Z");

  function open(now = { at: NOW }) {
    const root = mkdtempSync(join(tmpdir(), "home-github-pages-"));
    made.push(root);
    const pages = githubPages({ hangarRoot: root, now: () => now.at });
    const start = () =>
      startFlow(
        root,
        {
          purpose: "manifest",
          principal: mintId("prn"),
          host: "127.0.0.1:7777",
          connection: mintId("con"),
        },
        () => now.at,
      );
    const get = (path: string, flow?: FlowBinding, method = "GET") =>
      pages.open(
        new Request(`http://127.0.0.1:7777${path}`, {
          method,
          headers:
            flow === undefined
              ? {}
              : { cookie: `${flowCookieName(flow.digest)}=${flow.browser}; other=1` },
        }),
      );
    return { pages, start, get };
  }
  const FORM = "https://github.com/settings/apps/new?state=abc";

  test("the app's page escapes the manifest, carries no script, and posts only to GitHub", async () => {
    const page = flowPage({
      status: 200,
      heading: "Create your GitHub App",
      next: "GitHub asks you to confirm.",
      form: { target: FORM, manifest: JSON.stringify({ name: '"><script>alert(1)</script>' }) },
    });
    const doc = await page.text();
    expect(doc).not.toContain("<script");
    expect(doc).toContain("&quot;&gt;&lt;script&gt;");
    expect(doc).toContain("Continue to GitHub");
    const csp = page.headers.get("content-security-policy") ?? "";
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("form-action https://github.com;");
    expect(csp).not.toContain("script-src");
  });

  test("each page opens once, within ten minutes, and only in the browser that started its flow", async () => {
    const now = { at: NOW };
    const { pages, start, get } = open(now);
    const mine = start();
    const other = start();
    const form = pages.issue({ flow: mine.digest, target: FORM, manifest: "{}" });
    const go = pages.issue({ flow: mine.digest, target: "https://github.com/apps/x?state=abc" });
    for (const path of [form, go]) {
      // Another browser is refused, is told no address, and does not use the page up.
      for (const flow of [undefined, other, { digest: mine.digest, browser: other.browser }]) {
        const refused = get(path, flow);
        expect(refused?.status).toBe(400);
        expect(refused?.headers.get("location")).toBeNull();
        expect(await refused?.text()).not.toContain("state=abc");
      }
    }
    const page = get(form, mine);
    expect(page?.status).toBe(200);
    expect(page?.headers.get("cache-control")).toBe("no-store");
    const sent = get(go, mine);
    expect(sent?.status).toBe(302);
    expect(sent?.headers.get("location")).toBe("https://github.com/apps/x?state=abc");
    expect(sent?.headers.get("cache-control")).toBe("no-store");
    expect(sent?.headers.get("referrer-policy")).toBe("no-referrer");
    expect(get(form, mine)?.status).toBe(400);
    expect(get(go, mine)?.status).toBe(400);
    const late = pages.issue({ flow: mine.digest, target: FORM });
    now.at += 11 * 60_000;
    expect(get(late, mine)?.status).toBe(400);
  });

  test("every refusal is the same small page: what to do next, and a link back to Home", async () => {
    const { serving } = await homeWithApp();
    const { get } = open();
    const nowhere = "a".repeat(43);
    const back = (path: string, method = "GET") =>
      githubCallback(
        new Request(`http://127.0.0.1:7777/oauth/github/${path}`, { method }),
        serving,
      );
    const refusals: [Response | undefined, number][] = [
      [get(`/oauth/github/go/${"0a".repeat(24)}`), 400],
      [get("/oauth/github/form/x"), 400],
      [get(`/oauth/github/form/${"0a".repeat(24)}`, undefined, "POST"), 405],
      [await back(`manifest?state=${nowhere}&code=c`), 400],
      [await back("setup"), 400],
      [await back(`user?state=${nowhere}`), 400],
      [await back("user", "POST"), 405],
    ];
    for (const [answer, status] of refusals) {
      expect(answer?.status).toBe(status);
      const doc = (await answer?.text()) ?? "";
      expect(doc).toContain('<meta name="viewport" content="width=device-width, initial-scale=1">');
      expect(doc).toContain("<h1>This link cannot be used</h1>");
      expect(doc).toContain("Open Home and start again.");
      expect(doc).toContain('<a href="/">Back to Home</a>');
      // The browser may still hold the cookie of a flow that is open.
      expect(answer?.headers.get("set-cookie")).toBeNull();
    }
    expect(await back("other")).toBeUndefined();
  });
});

describe("what Home runs for GitHub", () => {
  test("its sweeps and receiver are checked with every other area's", async () => {
    const { serving } = await homeWithApp();
    const area = githubArea(serving);
    expect(homeCompositionProblems([...HOME_AREAS, area])).toEqual([]);
    const twice = homeCompositionProblems([...HOME_AREAS, area, githubArea(serving)]).join("\n");
    expect(twice).toContain("github");
    const [receiver] = area.receivers ?? [];
    if (receiver === undefined) throw new Error("no receiver");
    const misplaced = { ...area, receivers: [{ ...receiver, origin: "nowhere" as never }] };
    expect(homeCompositionProblems([...HOME_AREAS, misplaced])).not.toEqual([]);
  });
});
