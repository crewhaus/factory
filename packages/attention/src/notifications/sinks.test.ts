/**
 * The shipped senders end to end: a tick posts Home's webhook through the gated POST, the
 * receiver checks the signature with its own HMAC, and the body keeps every key receivers
 * have read; email goes to one address only; this computer's notifier is an argv vector.
 * Names resolve through the injected resolver: no test reaches real DNS.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { Buffer } from "node:buffer";
import { createHmac } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { __setPrivateHostsAllowedForTest, _setDnsLookup } from "@crewhaus/tool-notify/webhook";
import { fakeSmtp } from "service-fakes";
import { MIN, NOW, harnessDir, tempRoot } from "../__test__/fleet";
import {
  PRN,
  foldAll,
  harnessesOf,
  home,
  parkRequest,
  person,
  record,
  ruleOn,
  tickInput,
  unchanged,
} from "../__test__/notify";
import { type OutgoingNotice, defaultSenders, osArgvFor } from "./sinks";
import { createTickState, runNotificationsTick } from "./task";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c();
  _setDnsLookup(undefined);
  __setPrivateHostsAllowedForTest(false);
});

/** A Standard Webhooks secret for the fixture, built from parts. */
const signingSecret = (): string =>
  ["whsec", Buffer.from("fixture-signing-bytes-not-real!!").toString("base64")].join("_");

describe("Home's webhook", () => {
  test("is signed so a receiver's own HMAC verifies it, and keeps the keys receivers read", async () => {
    const t = tempRoot();
    cleanups.push(t.cleanup);
    const dir = harnessDir(t.root, "a");
    const hangar = join(t.root, "hangar");
    mkdirSync(hangar);
    await parkRequest(dir);
    const received: Array<{ headers: Headers; body: string }> = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async (req) => {
        received.push({ headers: req.headers, body: await req.text() });
        return new Response(null, { status: 204 });
      },
    });
    cleanups.push(() => server.stop(true));
    __setPrivateHostsAllowedForTest(true);
    _setDnsLookup(async () => ({ address: "127.0.0.1", family: 4 }));
    const url = `http://hooks.example.test:${server.port}/home`;
    const secret = signingSecret();
    const report = await runNotificationsTick(
      {
        hangarRoot: hangar,
        senders: defaultSenders({ platform: "linux", spawnArgv: async () => ({ ok: true }) }),
        refresh: unchanged,
        gather: async (now) =>
          tickInput({
            home: home({
              rules: ruleOn("approval-parked", ["in-app", "webhook"]),
              webhookUrl: url,
            }),
            recipients: [person(PRN.owner, "owner")],
            attention: foldAll([dir], now),
            harnesses: harnessesOf(1),
            webhook: { url, signing: secret },
          }),
      },
      createTickState(),
      NOW,
    );
    expect(report).toMatchObject({ sent: 2, failed: 0 });
    expect(received).toHaveLength(1);
    const [request] = received;
    if (request === undefined) throw new Error("nothing received");
    const id = request.headers.get("webhook-id");
    const timestamp = request.headers.get("webhook-timestamp");
    expect(id).toMatch(/^[0-9a-f]{32}$/);
    expect(timestamp).toBe(String(Math.floor(NOW / 1000)));
    const key = Buffer.from(secret.slice("whsec_".length), "base64");
    const mac = createHmac("sha256", key)
      .update(`${id}.${timestamp}.${request.body}`)
      .digest("base64");
    expect(request.headers.get("webhook-signature")).toBe(`v1,${mac}`);
    const body = JSON.parse(request.body) as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(
      [
        "at",
        "harnessId",
        "kind",
        "label",
        "link",
        "reason",
        "ref",
        "source",
        "specName",
        "type",
      ].sort(),
    );
    expect(body).toMatchObject({
      type: "hangar.notification",
      reason: "decision",
      // A waiting decision keeps the rule's own word, which receivers already filter on.
      kind: "approval-parked",
      harnessId: "hrn_00000000000000a1",
      specName: "harness-a",
      label: "harness-a: a decision is waiting",
    });
  });

  test("goes unsigned while no secret is set", async () => {
    const t = tempRoot();
    cleanups.push(t.cleanup);
    const dir = harnessDir(t.root, "a");
    const hangar = join(t.root, "hangar");
    mkdirSync(hangar);
    await parkRequest(dir, { at: NOW - 5 * MIN });
    const received: Headers[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (req) => {
        received.push(req.headers);
        return new Response(null, { status: 200 });
      },
    });
    cleanups.push(() => server.stop(true));
    __setPrivateHostsAllowedForTest(true);
    _setDnsLookup(async () => ({ address: "127.0.0.1", family: 4 }));
    const url = `http://hooks.example.test:${server.port}/home`;
    await runNotificationsTick(
      {
        hangarRoot: hangar,
        senders: defaultSenders({ platform: "linux", spawnArgv: async () => ({ ok: true }) }),
        refresh: unchanged,
        gather: async (now) =>
          tickInput({
            home: home({ rules: ruleOn("approval-parked", ["webhook"]), webhookUrl: url }),
            recipients: [],
            attention: foldAll([dir], now),
            harnesses: harnessesOf(1),
            webhook: { url },
          }),
      },
      createTickState(),
      NOW,
    );
    expect(received).toHaveLength(1);
    expect(received[0]?.get("webhook-id")).toMatch(/^[0-9a-f]{32}$/);
    expect(received[0]?.has("webhook-signature")).toBe(false);
  });
});

describe("email", () => {
  test("goes through Home's mail server to the one address the person gave", async () => {
    const t = tempRoot();
    cleanups.push(t.cleanup);
    const dir = harnessDir(t.root, "a");
    const hangar = join(t.root, "hangar");
    mkdirSync(hangar);
    await parkRequest(dir);
    const smtp = fakeSmtp();
    cleanups.push(() => smtp.stop());
    const settings = {
      host: "127.0.0.1",
      port: smtp.port,
      from: "home@example.test",
      security: "none" as const,
    };
    const report = await runNotificationsTick(
      {
        hangarRoot: hangar,
        senders: defaultSenders({ platform: "linux", spawnArgv: async () => ({ ok: true }) }),
        refresh: unchanged,
        gather: async (now) =>
          tickInput({
            home: home({ smtp: settings }),
            recipients: [person(PRN.owner, "owner"), person(PRN.maintainer, "maintainer")],
            records: new Map([
              [PRN.owner, record({ sinks: { email: "owner@example.test" } })],
              [PRN.maintainer, record({ sinks: { email: "maint@example.test" } })],
            ]),
            attention: foldAll([dir], now),
            harnesses: harnessesOf(1),
            smtp: { settings },
          }),
      },
      createTickState(),
      NOW,
    );
    expect(report.failed).toBe(0);
    const messages = smtp.messages();
    expect(messages.map((m) => m.to).sort()).toEqual([
      ["maint@example.test"],
      ["owner@example.test"],
    ]);
    for (const m of messages) {
      // The body is quoted-printable: a soft line break is `=` at a line's end.
      const text = m.data.replace(/=\r\n/g, "");
      expect(m.from).toBe("home@example.test");
      expect(text).toContain("Subject: harness-a: a decision is waiting for you");
      expect(text).toContain("https://home.example.test/#/needs-you");
      const other = m.to[0] === "owner@example.test" ? "maint@example.test" : "owner@example.test";
      expect(text).not.toContain(other);
    }
  }, 20_000);
});

describe("this computer", () => {
  const notice: OutgoingNotice = {
    notice: "n1",
    reason: "decision",
    kind: "permission",
    member: PRN.owner,
    sink: "os",
    harness: "hrn_00000000000000a1",
    ref: "att_x",
    slug: "harness-a",
    label: 'harness-a: "quoted" $(not run)',
    at: new Date(NOW).toISOString(),
    link: "https://home.example.test/",
  };

  test("is raised with an argv vector, its words one argument and never a shell line", () => {
    const linux = osArgvFor(notice, "linux");
    expect(linux?.[0]).toBe("notify-send");
    expect(linux?.filter((a) => a.includes("$(not run)"))).toHaveLength(1);
    const mac = osArgvFor(notice, "darwin");
    expect(mac?.[0]).toBe("osascript");
    expect(mac?.some((a) => a === "sh" || a === "-c")).toBe(false);
  });

  test("a platform with no notifier has no sender", () => {
    expect(osArgvFor(notice, "aix")).toBeUndefined();
    expect(defaultSenders({ platform: "aix" }).os).toBeUndefined();
  });
});
