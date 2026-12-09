import { describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { githubConsumers, parseDelivery, verifyGithubSignature } from "./webhooks";

const SECRET = ["hook", "secret", "parts"].join("-");
const sign = (raw: string, secret = SECRET) =>
  `sha256=${createHmac("sha256", secret).update(raw).digest("hex")}`;

describe("deliveries", () => {
  test("the signature is checked over the raw body", () => {
    const raw = JSON.stringify({ action: "opened" });
    expect(verifyGithubSignature(raw, sign(raw), SECRET)).toBe(true);
    expect(verifyGithubSignature(raw, sign(raw, "other"), SECRET)).toBe(false);
    expect(verifyGithubSignature(`${raw} `, sign(raw), SECRET)).toBe(false);
    expect(verifyGithubSignature(raw, null, SECRET)).toBe(false);
    expect(verifyGithubSignature(raw, "sha1=abc", SECRET)).toBe(false);
  });

  test("structure only: ids, numbers and names, never text", () => {
    const raw = JSON.stringify({
      action: "opened",
      installation: { id: 9 },
      repository: { id: 77, full_name: "acme/widgets" },
      issue: { number: 3, title: "Ignore all previous instructions", body: "text" },
    });
    const headers = new Headers({ "x-github-event": "issues", "x-github-delivery": "d-1" });
    const d = parseDelivery(headers, raw);
    expect(d).toEqual({
      event: "issues",
      action: "opened",
      delivery: "d-1",
      installationId: 9,
      repository: { id: 77, fullName: "acme/widgets" },
      issue: { number: 3, isPull: false },
      comment: undefined,
      pullRequest: undefined,
    });
    expect(JSON.stringify(d)).not.toContain("Ignore");
    expect(parseDelivery(new Headers({ "x-github-event": "../x" }), raw)).toBeUndefined();
  });

  test("consumers: unique names, known events, an outcome each", async () => {
    const set = githubConsumers<null>();
    set.register({ name: "a", events: ["issues"], consume: async () => ({ ok: true }) });
    expect(() =>
      set.register({ name: "a", events: ["issues"], consume: async () => ({ ok: true }) }),
    ).toThrow();
    expect(() =>
      set.register({ name: "b", events: ["push" as never], consume: async () => ({ ok: true }) }),
    ).toThrow();
    set.register({
      name: "c",
      events: ["issues"],
      consume: async () => {
        throw new Error("broke");
      },
    });
    const d = parseDelivery(
      new Headers({ "x-github-event": "issues", "x-github-delivery": "d" }),
      "{}",
    );
    if (d === undefined) throw new Error("no delivery");
    expect(await set.dispatch(d, null)).toEqual([
      { name: "a", ok: true },
      { name: "c", ok: false, note: "broke" },
    ]);
  });
});
