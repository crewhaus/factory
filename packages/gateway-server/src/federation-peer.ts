/**
 * Which federated calls a deployment takes, and what it answers when it takes none.
 *
 * The caller of `POST /federation` is a deployment, known by its client certificate. The TLS
 * terminator in front of the daemon verifies that certificate and says whose it is in
 * {@link FEDERATION_PEER_SUBJECT_HEADER}. It proves that the header is its own with a secret
 * it shares with the daemon, in {@link FEDERATION_PROXY_SECRET_HEADER}. Both headers replace
 * whatever the caller sent under their names.
 *
 * {@link federationPeerGate} then takes a call only from an allowlisted deployment that its
 * certificate names. The other deployment reads one of a few fixed sentences; the reason goes
 * to this daemon's own log.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import type { FederationEnvelope } from "@crewhaus/federation-protocol";

/** Carries the secret the TLS terminator shares with the daemon. */
export const FEDERATION_PROXY_SECRET_HEADER = "x-crewhaus-proxy-secret";

/** Carries the subject of the client certificate the TLS terminator verified. */
export const FEDERATION_PEER_SUBJECT_HEADER = "x-crewhaus-peer-subject";

/** Fewest characters a proxy secret may have, as for the gateway's token secret. */
export const FEDERATION_PROXY_SECRET_MIN = 16;

const digestOf = (value: string): Uint8Array =>
  new Uint8Array(createHash("sha256").update(value).digest());

/**
 * The certificate subject the TLS terminator verified for a request, or `undefined` when no
 * secret is configured, the request does not carry it, or it names no subject.
 */
export function verifiedPeerSubject(
  headers: Headers,
  proxySecret: string | undefined,
): string | undefined {
  if (proxySecret === undefined) return undefined;
  const given = headers.get(FEDERATION_PROXY_SECRET_HEADER);
  if (given === null || !timingSafeEqual(digestOf(given), digestOf(proxySecret))) return undefined;
  const subject = headers.get(FEDERATION_PEER_SUBJECT_HEADER);
  return subject === null || subject === "" ? undefined : subject;
}

/**
 * The common name of a certificate subject, written as TLS terminators write it (RFC 4514,
 * `CN=peer-a,O=Example`) or one attribute per line. `undefined` unless there is exactly one,
 * spelled without an escape or a quote.
 */
export function certCommonName(subject: string): string | undefined {
  const names: string[] = [];
  let part = "";
  const close = (): void => {
    const at = part.indexOf("=");
    if (at > 0 && /^(?:cn|2\.5\.4\.3)$/i.test(part.slice(0, at).trim())) {
      names.push(part.slice(at + 1).trim());
    }
    part = "";
  };
  for (let i = 0; i < subject.length; i++) {
    const char = subject.charAt(i);
    if (char === '"') return undefined;
    if (char === "\\") {
      // An escaped separator belongs to the value it stands in.
      part += subject.slice(i, i + 2);
      i++;
    } else if (char === "," || char === "+" || char === ";" || char === "\n") close();
    else part += char;
  }
  close();
  const [name] = names;
  if (names.length !== 1 || name === undefined || name === "" || name.includes("\\")) {
    return undefined;
  }
  return name;
}

export type FederationPeerGateOptions = {
  /** This deployment's id. */
  readonly deploymentId: string;
  /** This deployment's public base URL: a caller may address it by that host name. */
  readonly endpoint: string;
  /** The deployments whose calls are taken. Empty takes none. */
  readonly allowedPeers: readonly string[];
};

/** What the gate reads of a call: a `FederationInboundContext`. */
type PeerCall = { readonly envelope: FederationEnvelope; readonly peerCertSubject?: string };

/**
 * An `authorize` for {@link GatewayFederationConfig} that takes a question addressed to this
 * deployment from a peer that is on the allowlist and that its verified certificate names (its
 * common name is the deployment id). Every other call is refused, a call with no verified
 * certificate too.
 */
export function federationPeerGate(
  opts: FederationPeerGateOptions,
): (call: PeerCall) => { readonly ok: true } | { readonly ok: false; readonly reason: string } {
  const allowed = new Set(opts.allowedPeers);
  const own = new Set([opts.deploymentId]);
  if (URL.canParse(opts.endpoint)) own.add(new URL(opts.endpoint).hostname);
  return ({ envelope, peerCertSubject }) => {
    const { from, to } = envelope.federation;
    const refuse = (reason: string) => ({ ok: false as const, reason });
    if (peerCertSubject === undefined) {
      return refuse(
        `the call carries no verified client certificate: the TLS terminator sends its subject in ${FEDERATION_PEER_SUBJECT_HEADER} and the shared secret in ${FEDERATION_PROXY_SECRET_HEADER}`,
      );
    }
    if (certCommonName(peerCertSubject) !== from.deployment) {
      return refuse(
        `the client certificate does not name the deployment ${quoted(from.deployment)}`,
      );
    }
    if (!allowed.has(from.deployment)) {
      return refuse(`the deployment ${quoted(from.deployment)} is not on the allowlist`);
    }
    if (!own.has(to.deployment)) {
      return refuse(`the call is addressed to ${quoted(to.deployment)}, not to this deployment`);
    }
    if (envelope.kind !== "question") return refuse(`a call of kind ${envelope.kind} asks nothing`);
    return { ok: true };
  };
}

/** A name from a call, short enough for one log line. */
const quoted = (name: string): string => JSON.stringify(name.slice(0, 80));

/** What another deployment reads when its call is refused. The reason is in the log. */
export const FEDERATION_DENIED = "federation denied";

/** The sentences another deployment can read about a call that was taken and did not end well. */
const FAILED = "the run failed";
const WAITING = "the run is waiting for an approval";
const CANCELLED = "the run was cancelled";
const NOT_TAKING = "this deployment is not taking calls now";

/**
 * How a federated call failed, as the other deployment may read it: one of four fixed
 * sentences, chosen by the kind of failure. The error's own words are for this daemon's log.
 * Read by shape: a bundle can carry two copies of a package.
 */
export function federationFailureText(err: unknown): string {
  const { name, message, report } = (err ?? {}) as Partial<
    Record<"name" | "message" | "report", unknown>
  >;
  if (name === "RunCancelledError") return CANCELLED;
  switch ((report as { readonly class?: unknown } | null | undefined)?.class) {
    case "approval_pending":
      return WAITING;
    case "paused":
    case "disabled":
    case "crewhaus_budget":
      return NOT_TAKING;
  }
  return typeof message === "string" && message.startsWith("budget exceeded") ? NOT_TAKING : FAILED;
}
