/**
 * Which federated calls are taken: a question for this deployment, from an allowlisted peer
 * that its verified client certificate names. The gate by itself, and over HTTP with the
 * headers a TLS terminator sets.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  FEDERATION_VERSION,
  type FederationEnvelope,
  encodeFederationEnvelope,
} from "@crewhaus/federation-protocol";
import { certCommonName, federationPeerGate, verifiedPeerSubject } from "./federation-peer";
import { createGatewayServer } from "./index";

const PROXY = ["terminator", "shared", "fixture"].join("-");

type Call = {
  readonly from?: string;
  readonly to?: string;
  readonly kind?: FederationEnvelope["kind"];
};

const envelopeOf = ({ from = "peer-a", to = "fleet-a", kind = "question" }: Call = {}) =>
  ({
    version: FEDERATION_VERSION,
    traceparent: "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01",
    federation: {
      from: { deployment: from, role: "client" },
      to: { deployment: to, role: "server" },
      mtls: { client_cert_subject: `CN=${from}` },
    },
    kind,
    payload: "Which regions grew?",
  }) satisfies FederationEnvelope;

const gate = federationPeerGate({
  deploymentId: "fleet-a",
  endpoint: "https://fleet.example:8443/base",
  allowedPeers: ["peer-a", "peer-b"],
});

describe("certCommonName reads the one common name a subject has", () => {
  test.each([
    ["CN=peer-a", "peer-a"],
    ["CN=peer-a,OU=Ops,O=Example", "peer-a"],
    ["O=Example, CN=peer-a", "peer-a"],
    ["cn = peer-a ,O=Example", "peer-a"],
    ["2.5.4.3=peer-a,O=Example", "peer-a"],
    ["OU=Ops+CN=peer-a,O=Example", "peer-a"],
    ["O=Example\nCN=peer-a", "peer-a"],
    ["O=Caf\\C3\\A9,CN=peer-a", "peer-a"],
    // The separator is escaped, so the second name is part of the organisation's.
    ["O=Example\\,CN=peer-b,CN=peer-a", "peer-a"],
  ])("%j names %j", (subject, name) => {
    expect(certCommonName(subject)).toBe(name);
  });

  test.each([
    "",
    "peer-a",
    "CN=",
    "O=Example",
    "O=CN=peer-a",
    "O=Example\\,CN=peer-a",
    "CN=peer-a,CN=peer-b",
    "CN=peer-a,CN=peer-a",
    "CN=peer\\-a",
    'CN="peer-a"',
    'O="Example,CN=peer-a"',
    "/O=Example/CN=peer-a",
  ])("%j names nobody", (subject) => {
    expect(certCommonName(subject)).toBeUndefined();
  });
});

describe("verifiedPeerSubject takes a subject only beside the shared secret", () => {
  const headers = (secret?: string, subject?: string): Headers =>
    new Headers({
      ...(secret !== undefined ? { "x-crewhaus-proxy-secret": secret } : {}),
      ...(subject !== undefined ? { "x-crewhaus-peer-subject": subject } : {}),
    });

  test("the secret and a subject", () => {
    expect(verifiedPeerSubject(headers(PROXY, "CN=peer-a"), PROXY)).toBe("CN=peer-a");
  });

  test("anything less has none", () => {
    for (const [given, configured] of [
      [headers(PROXY, "CN=peer-a"), undefined],
      [headers(undefined, "CN=peer-a"), PROXY],
      [headers("", "CN=peer-a"), PROXY],
      [headers(PROXY.slice(0, -1), "CN=peer-a"), PROXY],
      [headers(`${PROXY}x`, "CN=peer-a"), PROXY],
      [headers(PROXY), PROXY],
      [headers(PROXY, ""), PROXY],
    ] as const) {
      expect(verifiedPeerSubject(given, configured)).toBeUndefined();
    }
  });
});

describe("federationPeerGate", () => {
  test("takes an allowlisted peer that its certificate names, addressed by id or by host name", () => {
    for (const to of ["fleet-a", "fleet.example"]) {
      expect(gate({ envelope: envelopeOf({ to }), peerCertSubject: "CN=peer-a,O=X" })).toEqual({
        ok: true,
      });
    }
  });

  test.each([
    ["no certificate", {}, undefined, "no verified client certificate"],
    ["another peer's certificate", {}, "CN=peer-b", 'does not name the deployment "peer-a"'],
    ["a certificate that names nobody", {}, "O=Example", 'does not name the deployment "peer-a"'],
    ["a peer not on the list", { from: "peer-x" }, "CN=peer-x", '"peer-x" is not on the allowlist'],
    ["another addressee", { to: "fleet-b" }, "CN=peer-a", 'addressed to "fleet-b"'],
    ["a notification", { kind: "notify" }, "CN=peer-a", "kind notify"],
    ["an answer", { kind: "answer" }, "CN=peer-a", "kind answer"],
  ] as ReadonlyArray<[string, Call, string | undefined, string]>)(
    "refuses %s",
    (_what, call, subject, reason) => {
      const answer = gate({
        envelope: envelopeOf(call),
        ...(subject !== undefined ? { peerCertSubject: subject } : {}),
      });
      expect(answer).toEqual({ ok: false, reason: expect.stringContaining(reason) });
    },
  );

  test("an empty allowlist takes nobody", () => {
    const none = federationPeerGate({ deploymentId: "fleet-a", endpoint: "-", allowedPeers: [] });
    expect(none({ envelope: envelopeOf(), peerCertSubject: "CN=peer-a" }).ok).toBe(false);
  });
});

describe("POST /federation behind a TLS terminator", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "gateway-federation-peer-"));
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const serverWith = (proxySecret: string | undefined, dispatched: string[]) =>
    createGatewayServer({
      jwtSecret: ["federation", "peer", "fixture"].join("-"),
      tenantsRoot: root,
      handler: async () => ({ ok: true }),
      federation: {
        identity: {
          name: "fleet-a",
          description: "a peer",
          endpoint: "https://fleet.example",
          publicKeyFingerprint: "a".repeat(64),
        },
        proxySecret,
        authorize: gate,
        dispatch: async (ctx) => {
          dispatched.push(ctx.peerCertSubject ?? "none");
          return { reply: "Two." };
        },
      },
    });

  test("the subject reaches `authorize` and `dispatch` with the secret, and not without it", async () => {
    const stderr = spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      for (const [configured, sent, status] of [
        [PROXY, PROXY, 200],
        [PROXY, `${PROXY}x`, 403],
        [PROXY, undefined, 403],
        [undefined, PROXY, 403],
      ] as const) {
        const dispatched: string[] = [];
        const handle = await serverWith(configured, dispatched).listen(0);
        try {
          const res = await fetch(`http://127.0.0.1:${handle.port}/federation`, {
            method: "POST",
            headers: {
              "x-crewhaus-peer-subject": "CN=peer-a,O=Example",
              ...(sent !== undefined ? { "x-crewhaus-proxy-secret": sent } : {}),
            },
            body: encodeFederationEnvelope(envelopeOf()),
          });
          const { reply, error } = (await res.json()) as { reply?: string; error?: string };
          expect([res.status, reply ?? error]).toEqual([
            status,
            status === 200 ? "Two." : "federation denied",
          ]);
          expect(dispatched).toEqual(status === 200 ? ["CN=peer-a,O=Example"] : []);
        } finally {
          await handle.close();
        }
      }
    } finally {
      stderr.mockRestore();
    }
  });

  test("a secret of fewer than 16 characters is refused when the server is created", () => {
    expect(() => serverWith("s".repeat(15), [])).toThrow(
      "federation.proxySecret must have at least 16 characters",
    );
    expect(() => serverWith("s".repeat(16), [])).not.toThrow();
  });
});
