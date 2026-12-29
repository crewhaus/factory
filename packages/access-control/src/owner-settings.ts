/**
 * The owner's blocks of the Hangar settings file (`<hangarRoot>/settings.json`):
 * `access` (a trusted reverse proxy, extra host names), `links` (the address Home is
 * reached at), `ingress` (Home's public address for webhooks) and `model` (the model Home
 * itself may ask). Only the owner writes them, by hand or with `crewhaus access proxy`,
 * `crewhaus hangar expose` and `crewhaus create model`; Home never writes them, and its own
 * settings writes carry them through untouched.
 */
import { constants, type Stats, accessSync, lstatSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { writeFileSafe } from "@crewhaus/tool-safety/fs";
import { isLoopbackAddress, parseCidr } from "./addresses";
import type { TrustedProxy } from "./authenticate";

/**
 * The Hangar settings file's name under the Hangar root.
 *
 * First consumers: Home's settings store, which shares it, and `crewhaus access proxy`.
 */
export const SETTINGS_FILENAME = "settings.json";

/**
 * The blocks of the settings file that are the owner's.
 *
 * First consumer: Home's settings store, which carries them through its writes.
 */
export const OWNER_BLOCKS = ["access", "links", "ingress", "model"] as const;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** Home's public address for webhooks, and where its own listener for them is. */
export type IngressSettings = {
  /** The https origin the outside world reaches. */
  readonly publicUrl: string;
  /** The loopback port Home's ingress listener binds. */
  readonly port: number;
  /** The Cloudflare tunnel that serves it, when `crewhaus hangar expose` set the address. */
  readonly tunnel?: string;
};

export type IngressSettingsRead =
  | { readonly state: "absent" }
  | { readonly state: "set"; readonly ingress: IngressSettings }
  | { readonly state: "invalid"; readonly reason: string };

export type OwnerSettings = {
  readonly trustedProxy?: TrustedProxy;
  readonly allowedHosts: readonly string[];
  /** `links.baseUrl`: https, or http on a loopback host. */
  readonly baseUrl?: string;
  /** `ingress`: Home's public address for webhooks ({@link readIngressSettings}). */
  readonly ingress?: IngressSettings;
};

export type OwnerSettingsRead =
  | { readonly ok: true; readonly settings: OwnerSettings; readonly warnings: readonly string[] }
  | { readonly ok: false; readonly reason: string };

const HOST_LABEL = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
const HOST_NAME_RE = new RegExp(`^(?=.{1,253}$)${HOST_LABEL}(?:\\.${HOST_LABEL})*$`);
const HEADER_NAME_RE = /^[A-Za-z0-9-]{1,64}$/;
const HEX64_RE = /^[0-9a-f]{64}$/;
/** Headers a proxy must not name as its identity header. */
const RESERVED_HEADERS = new Set([
  "authorization",
  "host",
  "cookie",
  "forwarded",
  "x-real-ip",
  "crewhaus-proxy-secret",
]);

/** A host name or address a browser sends in `Host`, lower-cased; `undefined` when it is not one. */
function hostNameValue(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const lower = value.trim().toLowerCase();
  const bare = lower.startsWith("[") && lower.endsWith("]") ? lower.slice(1, -1) : lower;
  if (HOST_NAME_RE.test(bare)) return bare;
  if (bare.includes(":") && parseCidr(bare) !== undefined && !bare.includes("/")) return bare;
  return undefined;
}

function isLoopbackHostName(host: string): boolean {
  const bare = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  return bare === "localhost" || isLoopbackAddress(bare);
}

/**
 * An address Home takes as its own (`links.baseUrl`), as its origin: https, or http on this
 * computer; `undefined` for anything else.
 *
 * First consumers: {@link readOwnerSettings}, and Home's GitHub start operations, which say
 * what to set it to only when it would be taken.
 */
export function homeAddressOf(candidate: unknown): string | undefined {
  if (typeof candidate !== "string" || !URL.canParse(candidate)) return undefined;
  const url = new URL(candidate);
  if (url.username !== "" || url.password !== "") return undefined;
  return url.protocol === "https:" || (url.protocol === "http:" && isLoopbackHostName(url.hostname))
    ? url.origin
    : undefined;
}

/**
 * A tunnel's name as Home takes one: letters, digits, `.`, `_` and `-`, at most 63.
 *
 * First consumer: `crewhaus hangar expose`.
 */
export const TUNNEL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;

/** The `ingress` block as the owner's settings hold it, checked. */
function ingressOf(value: unknown): IngressSettingsRead {
  if (value === undefined) return { state: "absent" };
  const { publicUrl, port, tunnel } = isRecord(value) ? value : {};
  const url =
    typeof publicUrl === "string" && URL.canParse(publicUrl) ? new URL(publicUrl) : undefined;
  if (
    url === undefined ||
    url.protocol !== "https:" ||
    url.username !== "" ||
    url.password !== "" ||
    typeof port !== "number" ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535
  ) {
    return {
      state: "invalid",
      reason: "ingress must name an https publicUrl and a port from 1 to 65535",
    };
  }
  return {
    state: "set",
    ingress: {
      publicUrl: url.origin,
      port,
      ...(typeof tunnel === "string" && TUNNEL_NAME_RE.test(tunnel) ? { tunnel } : {}),
    },
  };
}

/**
 * Home's public address for webhooks as the owner's settings hold it now, whatever the
 * other blocks say. A file that cannot be read as settings is `invalid`; a missing one is
 * `absent`.
 *
 * First consumers: Home's ingress listener and its check of the address, and
 * `crewhaus hangar expose`.
 */
export function readIngressSettings(hangarRoot: string): IngressSettingsRead {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(join(hangarRoot, SETTINGS_FILENAME), "utf8"));
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT"
      ? { state: "absent" }
      : { state: "invalid", reason: `${SETTINGS_FILENAME} cannot be read as JSON` };
  }
  return isRecord(raw)
    ? ingressOf(raw["ingress"])
    : { state: "invalid", reason: `${SETTINGS_FILENAME} is not a JSON object` };
}

function fieldFault(path: string, field: string, problem: string): OwnerSettingsRead {
  return { ok: false, reason: `${path}: ${field} ${problem}` };
}

function hostList(path: string, field: string, value: unknown): string[] | OwnerSettingsRead {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return fieldFault(path, field, "must be a list of host names");
  const out: string[] = [];
  for (const [i, entry] of value.entries()) {
    const host = hostNameValue(entry);
    if (host === undefined) return fieldFault(path, `${field}[${i}]`, "is not a host name");
    out.push(host);
  }
  return out;
}

function onlyKeys(
  path: string,
  field: string,
  value: Record<string, unknown>,
  allowed: readonly string[],
): OwnerSettingsRead | undefined {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key))
      return fieldFault(path, `${field}.${key}`, "is not a setting Home knows");
  }
  return undefined;
}

/**
 * Read and check the owner's `access`, `links` and `ingress` blocks. An `access` block that
 * is not right refuses boot with one line naming the file and the field; a `links.baseUrl` or
 * an `ingress` that is not right is warned about and ignored. A file that is missing or not JSON holds no
 * owner settings (the settings store already says so).
 *
 * First consumer: Home's boot (`startHangarServer`).
 */
export function readOwnerSettings(hangarRoot: string): OwnerSettingsRead {
  const path = join(hangarRoot, SETTINGS_FILENAME);
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return { ok: true, settings: { allowedHosts: [] }, warnings: [] };
  }
  if (!isRecord(raw)) return { ok: true, settings: { allowedHosts: [] }, warnings: [] };
  const warnings: string[] = [];
  let trustedProxy: TrustedProxy | undefined;
  let allowed: string[] = [];
  const access = raw["access"];
  if (access !== undefined) {
    if (!isRecord(access)) return fieldFault(path, "access", "must be an object");
    const extra = onlyKeys(path, "access", access, ["trustedProxy", "allowedHosts"]);
    if (extra !== undefined) return extra;
    const hosts = hostList(path, "access.allowedHosts", access["allowedHosts"]);
    if (!Array.isArray(hosts)) return hosts;
    allowed = hosts;
    const proxy = access["trustedProxy"];
    if (proxy !== undefined) {
      const field = "access.trustedProxy";
      if (!isRecord(proxy)) return fieldFault(path, field, "must be an object");
      const extraProxy = onlyKeys(path, field, proxy, [
        "header",
        "peers",
        "hosts",
        "secretDigest",
        "socket",
      ]);
      if (extraProxy !== undefined) return extraProxy;
      const header = proxy["header"];
      if (typeof header !== "string" || !HEADER_NAME_RE.test(header)) {
        return fieldFault(path, `${field}.header`, "must be a header name (letters, digits and -)");
      }
      const lower = header.toLowerCase();
      if (RESERVED_HEADERS.has(lower) || lower.startsWith("x-forwarded-")) {
        return fieldFault(path, `${field}.header`, "names a header Home reserves");
      }
      const peers = proxy["peers"];
      if (!Array.isArray(peers))
        return fieldFault(path, `${field}.peers`, "must be a list of CIDR blocks");
      for (const [i, peer] of peers.entries()) {
        if (typeof peer !== "string" || parseCidr(peer) === undefined) {
          return fieldFault(path, `${field}.peers[${i}]`, "is not a CIDR block");
        }
      }
      const proxyHosts = hostList(path, `${field}.hosts`, proxy["hosts"]);
      if (!Array.isArray(proxyHosts)) return proxyHosts;
      const digest = proxy["secretDigest"];
      if (digest !== undefined && (typeof digest !== "string" || !HEX64_RE.test(digest))) {
        return fieldFault(path, `${field}.secretDigest`, "must be 64 lowercase hex characters");
      }
      const socket = proxy["socket"];
      if (socket !== undefined && socket !== true) {
        return fieldFault(path, `${field}.socket`, "must be true or left out");
      }
      if (digest === undefined && socket !== true) {
        return fieldFault(
          path,
          field,
          "needs a proof that a request came from the proxy: secretDigest or socket (`crewhaus access proxy` sets one)",
        );
      }
      trustedProxy = {
        header: lower,
        peers: peers as string[],
        hosts: proxyHosts,
        ...(digest !== undefined ? { secretDigest: digest as string } : {}),
        ...(socket === true ? { socket: true as const } : {}),
      };
    }
  }
  let baseUrl: string | undefined;
  const links = raw["links"];
  if (links !== undefined) {
    if (!isRecord(links)) {
      warnings.push(`${path}: links must be an object; it is ignored`);
    } else if (links["baseUrl"] !== undefined) {
      const address = homeAddressOf(links["baseUrl"]);
      if (address !== undefined) baseUrl = address;
      else {
        warnings.push(
          `${path}: links.baseUrl must be an https address, or http on this computer; it is ignored`,
        );
      }
    }
  }
  const ingress = ingressOf(raw["ingress"]);
  if (ingress.state === "invalid") warnings.push(`${path}: ${ingress.reason}; it is ignored`);
  return {
    ok: true,
    settings: {
      ...(trustedProxy !== undefined ? { trustedProxy } : {}),
      allowedHosts: allowed,
      ...(baseUrl !== undefined ? { baseUrl } : {}),
      ...(ingress.state === "set" ? { ingress: ingress.ingress } : {}),
    },
    warnings,
  };
}

/**
 * The providers Home's model connection takes, with the environment name each key is read from.
 *
 * First consumer: `crewhaus create model set`.
 */
export const MODEL_CONNECTION_PROVIDERS = Object.freeze({
  anthropic: "ANTHROPIC_API_KEY",
  openai: "OPENAI_API_KEY",
  gemini: "GEMINI_API_KEY",
  groq: "GROQ_API_KEY",
  mistral: "MISTRAL_API_KEY",
  openrouter: "OPENROUTER_API_KEY",
} as const);
export type ModelConnectionProvider = keyof typeof MODEL_CONNECTION_PROVIDERS;

/** The model Home itself asks. It names where the key is, never the key. */
export type ModelConnection = {
  readonly provider: ModelConnectionProvider;
  readonly model: string;
  /** The environment name Home's own process holds the key under. */
  readonly keyVariable: string;
};

export type ModelConnectionRead =
  | { readonly state: "absent" }
  | { readonly state: "set"; readonly connection: ModelConnection }
  | { readonly state: "invalid"; readonly reason: string };

const MODEL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,127}$/;
const KEY_VARIABLE_RE = /^[A-Z][A-Z0-9_]{1,127}$/;

/**
 * Check a model connection as an owner gives it.
 *
 * First consumer: `crewhaus create model set`.
 */
export function modelConnectionOf(value: unknown): ModelConnectionRead {
  if (value === undefined) return { state: "absent" };
  const bad = (reason: string): ModelConnectionRead => ({ state: "invalid", reason });
  if (!isRecord(value)) return bad("model must be an object");
  const extra = Object.keys(value).find((k) => !["provider", "model", "keyVariable"].includes(k));
  if (extra !== undefined) return bad(`model.${extra} is not a setting Home knows`);
  const { provider, model, keyVariable } = value;
  if (typeof provider !== "string" || !Object.hasOwn(MODEL_CONNECTION_PROVIDERS, provider)) {
    return bad(
      `model.provider must be one of: ${Object.keys(MODEL_CONNECTION_PROVIDERS).join(", ")}`,
    );
  }
  if (typeof model !== "string" || !MODEL_NAME_RE.test(model)) {
    return bad("model.model must be a model's name");
  }
  if (
    keyVariable !== undefined &&
    (typeof keyVariable !== "string" || !KEY_VARIABLE_RE.test(keyVariable))
  ) {
    return bad("model.keyVariable must name an environment variable, never hold the key");
  }
  const known = provider as ModelConnectionProvider;
  return {
    state: "set",
    connection: {
      provider: known,
      model,
      keyVariable: keyVariable ?? MODEL_CONNECTION_PROVIDERS[known],
    },
  };
}

/**
 * The model connection the owner set for Home itself, read when it is needed.
 *
 * First consumers: a creation session's reflection, and Home's settings page.
 */
export function readModelConnection(hangarRoot: string): ModelConnectionRead {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(join(hangarRoot, SETTINGS_FILENAME), "utf8"));
  } catch {
    return { state: "absent" };
  }
  return modelConnectionOf(isRecord(raw) ? raw["model"] : undefined);
}

/** The settings file as a write starts from it: what it holds, or why it is not changed. */
function ownerFileForWrite(
  hangarRoot: string,
):
  | { readonly ok: true; readonly current: Readonly<Record<string, unknown>> }
  | { readonly ok: false; readonly reason: string } {
  const path = join(hangarRoot, SETTINGS_FILENAME);
  const bad = (reason: string) => ({ ok: false, reason: `${path} ${reason}` }) as const;
  const missing = (err: unknown) => (err as NodeJS.ErrnoException).code === "ENOENT";
  try {
    // The new text is made beside the file and moved into place.
    accessSync(hangarRoot, constants.W_OK);
  } catch (err) {
    if (!missing(err)) return bad("cannot be written: its folder is not writable");
  }
  let there: Stats;
  try {
    there = lstatSync(path);
  } catch (err) {
    return missing(err)
      ? { ok: true, current: {} }
      : bad("cannot be looked at; fix it by hand first");
  }
  if (there.isSymbolicLink()) {
    return bad("is a symbolic link, which is not written through; put the file itself there first");
  }
  if (!there.isFile()) return bad("is not a regular file; fix it by hand first");
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return bad("cannot be read as JSON; fix it by hand first");
  }
  return isRecord(raw)
    ? { ok: true, current: raw }
    : bad("is not a JSON object; fix it by hand first");
}

/**
 * Why {@link writeOwnerBlock} would refuse to change the settings file as it is now, or
 * `undefined`. For a caller that does something elsewhere before it writes the block.
 *
 * First consumer: `crewhaus hangar expose`.
 */
export function ownerSettingsProblem(hangarRoot: string): string | undefined {
  const file = ownerFileForWrite(hangarRoot);
  return file.ok ? undefined : file.reason;
}

/**
 * Set (or, with `undefined`, remove) one owner block, keeping every other key of the
 * file as it is. Written through a randomly named temp file in the Hangar root, then moved
 * into place; a link at the file's name is refused, never followed.
 *
 * First consumer: `crewhaus access proxy`.
 */
export function writeOwnerBlock(
  hangarRoot: string,
  key: (typeof OWNER_BLOCKS)[number],
  value: Readonly<Record<string, unknown>> | undefined,
): void {
  const path = join(hangarRoot, SETTINGS_FILENAME);
  const file = ownerFileForWrite(hangarRoot);
  if (!file.ok) throw new Error(file.reason);
  const { current } = file;
  const { [key]: _old, ...rest } = current;
  const next: Record<string, unknown> = value === undefined ? rest : { ...current, [key]: value };
  mkdirSync(hangarRoot, { recursive: true, mode: 0o700 });
  const written = writeFileSafe(
    hangarRoot,
    SETTINGS_FILENAME,
    `${JSON.stringify(next, null, 2)}\n`,
    {
      overwrite: true,
      mode: 0o600,
    },
  );
  if (!written.ok) throw new Error(`${path} could not be written: ${written.reason}`);
}
