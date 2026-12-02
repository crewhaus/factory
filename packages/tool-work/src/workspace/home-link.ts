/**
 * Whether Home's address may appear in text a code host publishes (a pull request's body, a
 * revert's, a comment): only a public `https:` origin. A name that only a local network
 * resolves (`localhost`, `*.localhost`, `*.local`, `*.internal`) and an address literal that
 * is private, loopback, link-local, shared (100.64/10) or unspecified are left out, so the
 * text names the work item alone.
 */
import { isPrivateIp } from "@crewhaus/tool-codehost";

const LOCAL_SUFFIXES = [".localhost", ".local", ".internal"] as const;

/** `homeUrl`'s origin when it is a public `https:` one, else `undefined`. */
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
  if (host === "" || host === "localhost" || LOCAL_SUFFIXES.some((s) => host.endsWith(s))) {
    return undefined;
  }
  const literal = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  if (/^[0-9.]+$/.test(literal) || literal.includes(":")) {
    if (isPrivateIp(literal)) return undefined;
  }
  // A dotless name resolves only on a local network.
  if (!literal.includes(".") && !literal.includes(":")) return undefined;
  return url.origin;
}

/** Home's page for a work item, when Home's address is public; else `undefined`. */
export function publicHomeLink(
  homeUrl: string | undefined,
  harnessId: string,
  wi: string,
): string | undefined {
  const origin = publicHomeOrigin(homeUrl);
  return origin === undefined ? undefined : `${origin}/#/h/${harnessId}/work/items/${wi}`;
}
