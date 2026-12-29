/**
 * Whether Home's address may appear in text a code host publishes (a pull request's body, a
 * revert's, a comment). It goes by how the address is written, and asks no name server. Left out,
 * so the text names the work item alone, are:
 *
 * - an address that isn't `https:`, or that holds a user name or a password;
 * - a name with no dot, `localhost`, and each name of {@link LOCAL_NAMES} with what is under it;
 * - an address literal that is private, loopback, link-local, shared (100.64/10) or unspecified;
 * - a name that spells such an IPv4 address in decimal (`10.0.0.5.nip.io`,
 *   `home-192-168-1-2.sslip.io`).
 */
import { isPrivateIp } from "@crewhaus/tool-codehost";

/** Names kept for local networks, or that no public name server answers for. */
const LOCAL_NAMES = [
  "localhost",
  "local",
  "localdomain",
  "internal",
  "home.arpa",
  "home",
  "lan",
  "corp",
  "intranet",
  "private",
  "test",
  "invalid",
  "example",
  "onion",
] as const;

/** A decimal number of an address: 0 to 255, however many zeros lead it. */
const OCTET_RE = /^0*(?:\d|[1-9]\d|1\d\d|2[0-4]\d|25[0-5])$/;

/**
 * Whether a name spells a private IPv4 address: four numbers of 0 to 255 in a row, all joined by
 * dots or all by dashes, with a label's edge or a dash on either side. Every four are asked,
 * overlapping ones too.
 */
function namesPrivateAddress(host: string): boolean {
  // Numbers and words at the even places, what joins them at the odd ones.
  const parts = host.split(/([.-])/);
  for (let i = 0; i + 6 < parts.length; i += 2) {
    const joins = [parts[i + 1], parts[i + 3], parts[i + 5]];
    if (joins.some((j) => j !== joins[0])) continue;
    const four = [parts[i], parts[i + 2], parts[i + 4], parts[i + 6]] as string[];
    if (!four.every((n) => OCTET_RE.test(n))) continue;
    if (isPrivateIp(four.map(Number).join("."))) return true;
  }
  return false;
}

/** `homeUrl`'s origin when nothing above leaves it out, else `undefined`. */
export function publicHomeOrigin(homeUrl: string | undefined): string | undefined {
  if (homeUrl === undefined || homeUrl === "") return undefined;
  let url: URL;
  try {
    url = new URL(homeUrl);
  } catch {
    return undefined;
  }
  if (url.protocol !== "https:" || url.username !== "" || url.password !== "") return undefined;
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (host === "" || LOCAL_NAMES.some((name) => host === name || host.endsWith(`.${name}`))) {
    return undefined;
  }
  const literal = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  if (/^[0-9.]+$/.test(literal) || literal.includes(":")) {
    if (isPrivateIp(literal)) return undefined;
  }
  if (namesPrivateAddress(host)) return undefined;
  // A dotless name resolves only on a local network.
  if (!literal.includes(".") && !literal.includes(":")) return undefined;
  return url.origin;
}

/** Home's page for a work item, when {@link publicHomeOrigin} answers Home's; else `undefined`. */
export function publicHomeLink(
  homeUrl: string | undefined,
  harnessId: string,
  wi: string,
): string | undefined {
  const origin = publicHomeOrigin(homeUrl);
  return origin === undefined ? undefined : `${origin}/#/h/${harnessId}/work/items/${wi}`;
}
