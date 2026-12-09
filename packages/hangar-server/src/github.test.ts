import { afterAll, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mintId } from "@crewhaus/control-contract";
import { appendConnection, connectionSubjectDigest } from "@crewhaus/control-records";
import { storeAppSecrets } from "@crewhaus/github-app";
import { type Secrets, createHomeSecrets } from "@crewhaus/secrets-manager";
import {
  type GithubServing,
  githubCallback,
  githubForms,
  githubReceiver,
  manifestDocument,
} from "./github";

const made: string[] = [];
afterAll(() => {
  for (const d of made) rmSync(d, { recursive: true, force: true });
});

async function homeWithApp(): Promise<{ serving: GithubServing; con: string; hook: string }> {
  const root = mkdtempSync(join(tmpdir(), "home-github-"));
  made.push(root);
  const secrets: Secrets = await createHomeSecrets(root);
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
    webhooks: true,
  };
  expect((await appendConnection(root, line)).ok).toBe(true);
  expect(
    (await appendConnection(root, { ...line, event: "state", state: "connected", appId: 42 })).ok,
  ).toBe(true);
  // Built at run time from parts: nothing secret-shaped is committed.
  const hook = ["hook", "secret", String(Date.now())].join("-");
  await storeAppSecrets(secrets, 42, { pem: "x", webhook: hook, clientId: "c", clientSecret: "s" });
  return {
    serving: { hangarRoot: root, secrets: async () => secrets, ports: {}, now: Date.now },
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
});

describe("GitHub's browser pages", () => {
  test("the manifest page escapes the manifest, carries no script, and posts only to GitHub", () => {
    const { doc, csp } = manifestDocument({
      target: "https://github.com/settings/apps/new?state=abc",
      manifest: JSON.stringify({ name: '"><script>alert(1)</script>' }),
    });
    expect(doc).not.toContain("<script>");
    expect(doc).toContain("&quot;&gt;&lt;script&gt;");
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("form-action https://github.com");
    expect(csp).not.toContain("script-src");
  });

  test("a manifest page is served once, then never again", async () => {
    let now = 1_000;
    const forms = githubForms(() => now);
    const path = forms.issue({ target: "https://github.com/settings/apps/new", manifest: "{}" });
    const nonce = path.slice("/oauth/github/form/".length);
    const first = forms.take(nonce);
    expect(first?.status).toBe(200);
    expect(first?.headers.get("cache-control")).toBe("no-store");
    expect(forms.take(nonce)).toBeUndefined();
    const late = forms.issue({ target: "https://github.com/settings/apps/new", manifest: "{}" });
    now += 11 * 60_000;
    expect(forms.take(late.slice("/oauth/github/form/".length))).toBeUndefined();
  });

  test("a callback with a state Home did not start is refused and changes nothing", async () => {
    const { serving } = await homeWithApp();
    for (const purpose of ["manifest", "setup", "user"]) {
      const answer = await githubCallback(
        new Request(`http://127.0.0.1:7777/oauth/github/${purpose}?state=${"a".repeat(43)}&code=c`),
        serving,
      );
      expect(answer?.status).toBe(400);
    }
    expect(
      await githubCallback(new Request("http://127.0.0.1:7777/oauth/github/other"), serving),
    ).toBeUndefined();
  });
});
