/**
 * Home's public address for webhooks, through a Cloudflare tunnel in its owner's own
 * account (`crewhaus hangar expose`).
 *
 * Two rules, ahead of every other: the hostname's `/hooks/` goes to Home's ingress listener
 * on this computer, and everything else on the hostname is answered 404 by the connector.
 * cloudflared takes the first rule that matches, so neither a wildcard nor the tunnel's own
 * catch-all ever answers for this hostname.
 *
 * What the account already has is kept. {@link planHomeIngress} only reads, and refuses
 * before anything is written when the hostname already serves something else, when its DNS
 * name is taken, when it leads to another Home, or when the tunnel holds rules a write could
 * not keep as they are.
 */
import {
  type CloudflareAuth,
  type CloudflareDeps,
  type IngressRule,
  type TunnelConfiguration,
  type TunnelSummary,
  canonicalHost,
  dnsRecordsOf,
  ensureTunnel,
  findTunnelByName,
  findZone,
  getTunnelConfiguration,
  localOrigin,
  locallyManaged,
  mergeIngress,
  needsConnector,
  putTunnelConfiguration,
  tunnelTarget,
  upsertDnsCname,
  verifyToken,
} from "./cloudflare";
import { type AppliedChange, ServiceSetupError } from "./types";

/** The one path that reaches Home, as cloudflared matches it (an anchored regular expression). */
export const HOOKS_PATH_RULE = "^/hooks/";
const NOT_FOUND_SERVICE = "http_status:404";
const LOOPBACK_ORIGIN_RE = /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):(\d{1,5})$/;

export type HomeIngressInput = {
  /** The public host name, in lower case. */
  readonly hostname: string;
  /** The Cloudflare zone it is in. */
  readonly zone: string;
  /** The tunnel's name; it is made when the account has none by that name. */
  readonly tunnel: string;
  /** The loopback port Home's ingress listener binds. */
  readonly port: number;
  /**
   * This Home's own settings already name the host name in this tunnel, so the rule there is
   * this Home's to move to another port.
   */
  readonly ours?: boolean;
};

/** What a write would do, decided by reads alone. */
export type HomeIngressPlan = HomeIngressInput & {
  readonly zoneId: string;
  readonly accountId: string;
  /** The tunnel, when the account has it already. */
  readonly existing?: TunnelSummary;
  /** The whole rule list to write. */
  readonly rules: readonly IngressRule[];
  /** Whether the tunnel holds exactly these rules already. */
  readonly unchanged: boolean;
  /** The configuration the rules were made from. */
  readonly raw: TunnelConfiguration["raw"];
};

export type HomeIngressResult = {
  readonly tunnelId: string;
  readonly tunnelName: string;
  /** No connector is attached to the tunnel, so nothing reaches Home yet. */
  readonly needsConnector: boolean;
  readonly changes: readonly AppliedChange[];
};

/** Which of Home's two rules this is, for the hostname; `undefined` when it is another's. */
function homeRule(rule: IngressRule): "hooks" | "rest" | undefined {
  if (rule.path === HOOKS_PATH_RULE && LOOPBACK_ORIGIN_RE.test(rule.service)) return "hooks";
  if (rule.path === undefined && rule.service === NOT_FOUND_SERVICE) return "rest";
  return undefined;
}

/** A rule with no hostname, or every hostname, matches any request its path matches. */
const anyHost = (rule: IngressRule): boolean =>
  rule.hostname === undefined || (rule.hostname === "*" && rule.path === undefined);

/**
 * PURE. The tunnel's rules with Home's two first. Every other rule keeps its place, its
 * fields and its catch-all; Home's own rules are replaced and keep what the owner added to
 * them (`extra`: a Cloudflare Access setting, say).
 *
 * An accepted list equals `mergeIngress(list, [])`, so what is written is this list.
 */
export function homeIngressRules(
  existing: readonly IngressRule[],
  home: { readonly hostname: string; readonly port: number },
):
  | {
      readonly ok: true;
      readonly rules: readonly IngressRule[];
      readonly unchanged: boolean;
      /** The other port the host name's `/hooks/` goes to now. */
      readonly otherPort?: number;
    }
  | { readonly ok: false; readonly reason: string } {
  const wanted = canonicalHost(home.hostname) ?? home.hostname;
  const kept: IngressRule[] = [];
  let otherPort: number | undefined;
  let hooks: IngressRule["extra"];
  let rest: IngressRule["extra"];
  for (const [i, rule] of existing.entries()) {
    const host = rule.hostname === undefined ? undefined : canonicalHost(rule.hostname);
    if (rule.hostname !== undefined && host === undefined) {
      return { ok: false, reason: `it has a rule for "${rule.hostname}", which is no host name` };
    }
    if (host === wanted) {
      const which = homeRule(rule);
      if (which === undefined) {
        return {
          ok: false,
          reason: `${home.hostname} already has a rule that is not Home's (it goes to ${rule.service})`,
        };
      }
      if (which === "hooks") {
        hooks ??= rule.extra;
        const port = Number(LOOPBACK_ORIGIN_RE.exec(rule.service)?.[1]);
        if (port !== home.port) otherPort ??= port;
      } else rest ??= rule.extra;
      continue;
    }
    const last = i === existing.length - 1;
    if (anyHost(rule) && !(last && rule.hostname === undefined && rule.path === undefined)) {
      return {
        ok: false,
        reason: "it has a rule for every hostname that is not a plain last rule",
      };
    }
    kept.push(rule);
  }
  const rules = mergeIngress(
    [
      {
        hostname: wanted,
        path: HOOKS_PATH_RULE,
        service: localOrigin(home.port, "127.0.0.1"),
        ...(hooks !== undefined ? { extra: hooks } : {}),
      },
      {
        hostname: wanted,
        service: NOT_FOUND_SERVICE,
        ...(rest !== undefined ? { extra: rest } : {}),
      },
      ...kept,
    ],
    [],
  );
  return {
    ok: true,
    rules,
    unchanged: Bun.deepEquals(rules, existing, true),
    ...(otherPort !== undefined ? { otherPort } : {}),
  };
}

const taken = (message: string, fix: string): ServiceSetupError =>
  new ServiceSetupError("cloudflare", message, { code: "in_use", fix });

/** Decide what opening the address takes. Reads only; refuses with a {@link ServiceSetupError}. */
export async function planHomeIngress(
  auth: CloudflareAuth,
  input: HomeIngressInput,
  deps: CloudflareDeps = {},
): Promise<HomeIngressPlan> {
  const { hostname, zone, tunnel: name, port, ours } = input;
  await verifyToken(auth, deps);
  const { zoneId, accountId } = await findZone(auth, zone, deps);
  const existing = await findTunnelByName(auth, accountId, name, deps);
  if (existing !== undefined && existing.configSrc !== "cloudflare") throw locallyManaged(existing);
  const config =
    existing !== undefined
      ? await getTunnelConfiguration(auth, accountId, existing.id, deps)
      : { ingress: [], raw: {} };
  const rules = homeIngressRules(config.ingress, { hostname, port });
  if (!rules.ok) {
    throw taken(
      `the tunnel "${name}" cannot be used as it is: ${rules.reason}`,
      "Choose another tunnel with --tunnel <name>, or change that rule in Zero Trust → Networks → Tunnels.",
    );
  }
  // A connector is running, so somebody's Home may be answering there now.
  if (
    rules.otherPort !== undefined &&
    ours !== true &&
    existing !== undefined &&
    !needsConnector(existing)
  ) {
    throw taken(
      `${hostname} already leads to a Home, on port ${rules.otherPort} of the computer that runs the connector of the tunnel "${name}"`,
      "Choose another --hostname, or stop cloudflared on that computer first.",
    );
  }
  const target = existing !== undefined ? tunnelTarget(existing.id) : undefined;
  const other = (await dnsRecordsOf(auth, zoneId, hostname, deps)).find(
    (record) => record.type !== "CNAME" || record.content.toLowerCase() !== target,
  );
  if (other !== undefined) {
    throw taken(
      `${hostname} already has a DNS record that is not for the tunnel "${name}" (${other.type} ${other.content})`,
      `Choose another --hostname, name the tunnel it is for with --tunnel, or remove that record from ${zone} first.`,
    );
  }
  return {
    ...input,
    zoneId,
    accountId,
    ...(existing !== undefined ? { existing } : {}),
    rules: rules.rules,
    unchanged: rules.unchanged,
    raw: config.raw,
  };
}

/**
 * Do what the plan says: the tunnel, its rules, then the DNS record. Running it again with
 * nothing to change writes nothing. `onChange` hears each step as it is done, so a failure
 * half way can say what was. The answer never holds a credential.
 */
export async function applyHomeIngress(
  auth: CloudflareAuth,
  plan: HomeIngressPlan,
  deps: CloudflareDeps = {},
  onChange: (change: AppliedChange) => void = () => {},
): Promise<HomeIngressResult> {
  const changes: AppliedChange[] = [];
  const did = (summary: string, outcome: AppliedChange["outcome"]): void => {
    const change: AppliedChange = { service: "cloudflare", summary, outcome };
    changes.push(change);
    onChange(change);
  };
  const { hostname, accountId } = plan;
  const name = plan.tunnel;
  let tunnel = plan.existing;
  let created = false;
  if (tunnel === undefined) {
    const made = await ensureTunnel(auth, accountId, name, deps);
    // The plan read no rules of a tunnel by this name, so it cannot say what to keep.
    if (!made.created) {
      throw taken(`the tunnel "${name}" was made by someone else just now`, "Run this again.");
    }
    tunnel = made.tunnel;
    created = true;
  }
  did(`tunnel "${name}"`, created ? "created" : "unchanged");
  if (!plan.unchanged) {
    await putTunnelConfiguration(auth, accountId, tunnel.id, plan.rules, deps, plan.raw);
  }
  did(`rules for ${hostname}`, plan.unchanged ? "unchanged" : "updated");
  const dns = await upsertDnsCname(auth, plan.zoneId, hostname, tunnel.id, deps);
  did(`DNS record ${hostname}`, dns.action);
  return {
    tunnelId: tunnel.id,
    tunnelName: name,
    needsConnector: created || needsConnector(tunnel),
    changes,
  };
}
