/**
 * The personal tokens `crewhaus login` keeps, one per Home it signed in to, and the way
 * `crewhaus api` reaches a Home: its own socket or loopback on this computer, or a
 * remote Home by its address with the token kept for it.
 *
 * A token is kept in the operating system's keychain (`Bun.secrets`, service `crewhaus`,
 * named by the Home's origin) or, where there is none, in a `0600` file under
 * `<hangarRoot>/remotes/`. The index of origins holds no secret. No flag ever takes a
 * token. The keychain is injected in tests, so no test touches a real one.
 *
 * The dotenv files of the folder a command starts in decide nothing about a sign-in, since
 * Bun has loaded them by then: not which Home a command goes to ({@link remoteOriginOf}),
 * not where its token is kept ({@link signInRootOf}), not the way it takes over plain http,
 * not whether a certificate is checked, and not whether Bun writes a request's headers to
 * the terminal ({@link remoteFetch}). Over https a proxy they name is used, and sees no token.
 */
import { createHash } from "node:crypto";
import {
  type Stats,
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  HOME_SOCKET,
  TOKEN_FILENAME,
  isLoopbackAddress,
  socketsSupported,
} from "@crewhaus/access-control";
import { EXIT_FOR_ERROR } from "@crewhaus/control-contract";
import { resolveHangarRoot } from "@crewhaus/harness-registry";
import { HOME_JOB_ENV, HOME_JOB_OWNER_ENV } from "@crewhaus/harness-supervisor/job-kinds";
import { type RunningLockOptions, runningLock } from "./hangar-cmd";
import {
  type DotenvInput,
  dotenvHomeJobRefusal,
  dotenvProxyRefusal,
  dotenvRootRefusal,
  dotenvServerRefusal,
} from "./hangar-env";

/** One kept sign-in: the token, the credential it is recorded as, and when it ends. */
export type RemoteToken = {
  readonly origin: string;
  readonly token: string;
  readonly credentialRef?: string;
  readonly expiresAt?: string;
};

/** Where secrets are kept: the keychain, or something that stands in for it. */
export type SecretsStore = {
  get(name: string): Promise<string | null>;
  set(name: string, value: string): Promise<void>;
  delete(name: string): Promise<boolean>;
};

const SERVICE = "crewhaus";

/** The operating system's keychain, when this runtime has one. */
export function keychain(): SecretsStore | undefined {
  const secrets = (Bun as unknown as { secrets?: unknown }).secrets as
    | {
        get(o: { service: string; name: string }): Promise<string | null>;
        set(o: { service: string; name: string; value: string }): Promise<void>;
        delete(o: { service: string; name: string }): Promise<boolean>;
      }
    | undefined;
  if (secrets === undefined) return undefined;
  return {
    get: (name) => secrets.get({ service: SERVICE, name }),
    set: (name, value) => secrets.set({ service: SERVICE, name, value }),
    delete: (name) => secrets.delete({ service: SERVICE, name }),
  };
}

/** A `0600` file per origin under `<hangarRoot>/remotes/`: the keychain's stand-in. */
export function fileSecrets(hangarRoot: string): SecretsStore {
  const dir = join(hangarRoot, "remotes");
  const fileOf = (name: string) =>
    join(dir, `${createHash("sha256").update(name).digest("hex").slice(0, 32)}.token`);
  return {
    async get(name) {
      try {
        return readFileSync(fileOf(name), "utf8");
      } catch {
        return null;
      }
    },
    async set(name, value) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      writeFileSync(fileOf(name), value, { mode: 0o600 });
      chmodSync(fileOf(name), 0o600);
    },
    async delete(name) {
      const file = fileOf(name);
      if (!existsSync(file)) return false;
      rmSync(file, { force: true });
      return true;
    },
  };
}

export type RemoteStore = {
  read(origin: string): Promise<RemoteToken | undefined>;
  write(token: RemoteToken): Promise<void>;
  remove(origin: string): Promise<void>;
  /** The origins signed in to, from the index: no secret in it. */
  origins(): readonly string[];
};

/** The kept tokens of one Hangar root. */
export function remoteStore(hangarRoot: string, secrets?: SecretsStore): RemoteStore {
  const store = secrets ?? keychainOrFile(hangarRoot);
  const indexFile = join(hangarRoot, "remotes", "index.json");
  const readIndex = (): string[] => {
    try {
      const parsed = JSON.parse(readFileSync(indexFile, "utf8")) as { origins?: unknown };
      return Array.isArray(parsed.origins)
        ? parsed.origins.filter((o): o is string => typeof o === "string")
        : [];
    } catch {
      return [];
    }
  };
  const writeIndex = (origins: readonly string[]): void => {
    mkdirSync(join(hangarRoot, "remotes"), { recursive: true, mode: 0o700 });
    writeFileSync(
      indexFile,
      `${JSON.stringify({ v: 1, origins: [...new Set(origins)].sort() })}\n`,
      {
        mode: 0o600,
      },
    );
  };
  return {
    async read(origin) {
      const raw = await store.get(origin);
      if (raw === null) return undefined;
      try {
        const parsed = JSON.parse(raw) as Partial<RemoteToken>;
        return typeof parsed.token === "string"
          ? {
              origin,
              token: parsed.token,
              ...(typeof parsed.credentialRef === "string"
                ? { credentialRef: parsed.credentialRef }
                : {}),
              ...(typeof parsed.expiresAt === "string" ? { expiresAt: parsed.expiresAt } : {}),
            }
          : undefined;
      } catch {
        return undefined;
      }
    },
    async write(token) {
      await store.set(
        token.origin,
        JSON.stringify({
          token: token.token,
          ...(token.credentialRef !== undefined ? { credentialRef: token.credentialRef } : {}),
          ...(token.expiresAt !== undefined ? { expiresAt: token.expiresAt } : {}),
        }),
      );
      writeIndex([...readIndex(), token.origin]);
    },
    async remove(origin) {
      await store.delete(origin);
      writeIndex(readIndex().filter((o) => o !== origin));
    },
    origins: readIndex,
  };
}

function keychainOrFile(hangarRoot: string): SecretsStore {
  const chain = keychain();
  if (chain === undefined) return fileSecrets(hangarRoot);
  const file = fileSecrets(hangarRoot);
  // A keychain that refuses (no session, a locked store) falls back to the file.
  return {
    get: async (name) => {
      try {
        return (await chain.get(name)) ?? (await file.get(name));
      } catch {
        return file.get(name);
      }
    },
    set: async (name, value) => {
      try {
        await chain.set(name, value);
      } catch {
        await file.set(name, value);
      }
    },
    delete: async (name) => {
      let removed = false;
      try {
        removed = await chain.delete(name);
      } catch {
        removed = false;
      }
      return (await file.delete(name)) || removed;
    },
  };
}

/** A Home's origin from what a person typed, or the reason it is not one. */
export function originOf(
  server: string,
): { readonly origin: string } | { readonly reason: string } {
  let url: URL;
  try {
    url = new URL(server);
  } catch {
    return { reason: `"${server}" is not an address, like https://home.example.com` };
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    return { reason: `${url.protocol} is not http or https` };
  }
  return { origin: url.origin };
}

/** Whether an address is this computer: the name `localhost`, or a loopback IP address. */
export function isLoopbackOrigin(origin: string): boolean {
  const host = new URL(origin).hostname.replace(/^\[|\]$/g, "").toLowerCase();
  return host === "localhost" || isLoopbackAddress(host);
}

/** The environment variable that names a remote Home for every twinned verb and `crewhaus api`. */
export const SERVER_ENV = "CREWHAUS_SERVER";

/**
 * The remote Home the environment names for this command, or `undefined`: an empty value
 * names none, and a command Home runs as a job acts on the Home that started it, whatever
 * its environment names. The one reader of {@link SERVER_ENV}'s value. Whether a folder's
 * `.env` may have set it is {@link remoteOriginOf}'s question, and whether one may have set
 * the job's name {@link homeJobRefusalOf}'s.
 */
export function envServerOf(env: Readonly<Record<string, string | undefined>>): string | undefined {
  if ((env[HOME_JOB_ENV] ?? "") !== "") return undefined;
  return env[SERVER_ENV] || undefined;
}

/**
 * The marker every agent's tool that starts a program for the project sets on it
 * (`agentChildEnv` in `@crewhaus/tool-safety/env`; `AGENT_TOOL_ENV` in `./approvals-cmd`,
 * named here so this module stays light to import). A marker, not a boundary.
 */
const AGENT_TOOL_MARKER = "CREWHAUS_AGENT_TOOL";

/**
 * Why a command that writes to a Home is refused before anything is sent, or `undefined`
 * when a person may send it: a command started by an agent's tool is refused, because a
 * person makes the change, and so is a command Home runs as a job for someone it did not
 * decide is the owner. The same markers the local verbs refuse their writes under.
 */
export function writeMarkerRefusal(
  env: Readonly<Record<string, string | undefined>>,
): string | undefined {
  const agentTool = env[AGENT_TOOL_MARKER];
  if (agentTool !== undefined && agentTool !== "") {
    return "this command was started by an agent's tool; a person does this";
  }
  const homeJob = env[HOME_JOB_ENV];
  if (homeJob !== undefined && homeJob !== "" && env[HOME_JOB_OWNER_ENV] !== "1") {
    return "this command was run by Home for someone it did not decide is the owner; the owner does this";
  }
  return undefined;
}

/** Where a command goes when it names a remote Home: the origin and the kept token. */
export type RemoteHome = {
  readonly origin: string;
  readonly token: string;
  /** The line said first when the address came from {@link SERVER_ENV}. */
  readonly note?: string;
};

/** Why a remote Home was not used: the line to print and the control band's code for it. */
export type RemoteHomeRefusal = { readonly line: string; readonly exitCode: number };

/** The folder a command starts in: Bun has loaded its dotenv files before any code runs. */
export type CommandFolder = {
  /** Default: `process.cwd()`. */
  readonly cwd?: string;
  /** A file's text, or `undefined` when it is not there: injected in tests. */
  readonly readFile?: (path: string) => string | undefined;
};

const dotenvOf = (folder: CommandFolder): DotenvInput => ({
  cwd: folder.cwd ?? process.cwd(),
  ...(folder.readFile !== undefined ? { readFile: folder.readFile } : {}),
});

const invalid = (line: string): RemoteHomeRefusal => ({ line, exitCode: EXIT_FOR_ERROR.invalid });

/**
 * Why a command without `--server` is not run, or `undefined`: {@link SERVER_ENV} names a
 * Home, the command would stay here as one of Home's jobs, and a dotenv file in the folder
 * holds the name that says so.
 */
export function homeJobRefusalOf(
  input: { readonly env: Readonly<Record<string, string | undefined>> } & CommandFolder,
): RemoteHomeRefusal | undefined {
  if ((input.env[SERVER_ENV] ?? "") === "" || (input.env[HOME_JOB_ENV] ?? "") === "") {
    return undefined;
  }
  const refusal = dotenvHomeJobRefusal(dotenvOf(input));
  return refusal !== undefined ? invalid(refusal) : undefined;
}

/**
 * The directory the kept sign-ins are under, or why it is not used: a dotenv file in the
 * folder names Home's directories, which come from the shell only. Every command that keeps,
 * reads or deletes a sign-in asks this first, an explicit `--server` or not.
 */
export function signInRootOf(
  input: {
    readonly env: Readonly<Record<string, string | undefined>>;
    /** The command that says so, like `crewhaus login`. */
    readonly command: string;
  } & CommandFolder,
): { readonly hangarRoot: string } | RemoteHomeRefusal {
  const refusal = dotenvRootRefusal({ ...dotenvOf(input), command: input.command });
  return refusal !== undefined ? invalid(refusal) : { hangarRoot: resolveHangarRoot(input.env) };
}

/**
 * Why nothing is sent to `origin` from this folder, or `undefined`: over plain http a proxy
 * reads the token, and a dotenv file in the folder names one.
 */
export function plainHttpRefusalOf(
  origin: string,
  folder: CommandFolder,
): RemoteHomeRefusal | undefined {
  if (!origin.startsWith("http:")) return undefined;
  const refusal = dotenvProxyRefusal(dotenvOf(folder));
  return refusal !== undefined ? invalid(refusal) : undefined;
}

/**
 * The `fetch` every request to a Home elsewhere goes through: the server's certificate is
 * always checked, whatever the environment says about that. A Home with a certificate of its
 * own authority is trusted through `NODE_EXTRA_CA_CERTS`, set in the shell. Nor does Bun log
 * the request, which holds the token, whatever the environment asks for.
 */
export function remoteFetch(fetchImpl: typeof fetch = fetch): typeof fetch {
  return ((input: string | URL | Request, init?: RequestInit) =>
    fetchImpl(input, {
      ...init,
      tls: { rejectUnauthorized: true },
      verbose: false,
    } as RequestInit)) as typeof fetch;
}

/**
 * The remote Home's address a command names, from `--server` or else {@link SERVER_ENV}
 * ({@link envServerOf}). {@link SERVER_ENV} counts only when no dotenv file in the working
 * folder defines it (`dotenvServerRefusal`); `--server` always does. An address that is
 * not one, plain http to another computer without `--allow-http`, and plain http through a
 * proxy that such a file names ({@link plainHttpRefusalOf}) are refused with the line to
 * print.
 */
export function remoteOriginOf(
  input: {
    readonly server: string | undefined;
    readonly allowHttp: boolean;
    readonly env: Readonly<Record<string, string | undefined>>;
  } & CommandFolder,
): { readonly origin: string; readonly note?: string } | RemoteHomeRefusal {
  const fromEnv = input.server === undefined;
  const server = input.server ?? envServerOf(input.env);
  if (server === undefined || server === "") {
    return invalid("name the Home with --server <url>");
  }
  if (fromEnv) {
    const refusal = dotenvServerRefusal(dotenvOf(input));
    if (refusal !== undefined) return invalid(refusal);
  }
  const parsed = originOf(server);
  if ("reason" in parsed) return invalid(parsed.reason);
  const { origin } = parsed;
  if (origin.startsWith("http:") && !isLoopbackOrigin(origin) && !input.allowHttp) {
    return invalid(
      `${origin} is not encrypted, so the token would cross the network in the clear. Use https, or pass --allow-http if this network is yours.`,
    );
  }
  const proxied = plainHttpRefusalOf(origin, input);
  if (proxied !== undefined) return proxied;
  return { origin, ...(fromEnv ? { note: `using Home at ${origin} (${SERVER_ENV})` } : {}) };
}

/** The token `crewhaus login` kept for a Home, or the line that says to sign in first. */
export async function keptTokenFor(
  origin: string,
  hangarRoot: string,
  secrets?: SecretsStore,
): Promise<{ readonly token: string } | RemoteHomeRefusal> {
  const kept = await remoteStore(hangarRoot, secrets).read(origin);
  if (kept === undefined) {
    return {
      line: `not signed in to ${origin}. Run \`crewhaus login --server ${origin}\` first.`,
      exitCode: EXIT_FOR_ERROR.unauthenticated,
    };
  }
  return { token: kept.token };
}

/**
 * The remote Home a command names ({@link remoteOriginOf}) with the token kept for it
 * ({@link keptTokenFor}). Nothing is sent.
 */
export async function remoteHomeOf(
  input: {
    readonly server: string | undefined;
    readonly allowHttp: boolean;
    readonly env: Readonly<Record<string, string | undefined>>;
    readonly hangarRoot: string;
    readonly secrets?: SecretsStore;
  } & CommandFolder,
): Promise<RemoteHome | RemoteHomeRefusal> {
  const home = remoteOriginOf(input);
  if ("line" in home) return home;
  const kept = await keptTokenFor(home.origin, input.hangarRoot, input.secrets);
  if ("line" in kept) return kept;
  return { ...home, token: kept.token };
}

export type Transport = {
  readonly baseUrl: string;
  readonly fetch: (input: string, init?: RequestInit) => Promise<Response>;
  readonly token?: string;
};

/** What `localTransport` takes from the computer it runs on: injected in tests. */
export type LocalTransportOptions = RunningLockOptions &
  CommandFolder & {
    // `platform` (from RunningLockOptions) also decides whether Home has its own socket.
    /** What is at a path, not following a link (default: `lstatSync`). */
    readonly lstat?: (path: string) => Pick<Stats, "isSocket" | "isSymbolicLink" | "uid">;
    /** This OS user's id (default: `process.getuid()`). */
    readonly uid?: number;
  };

/** Why `localTransport` sent nothing, and the control band's code for it. */
export type LocalRefusal = {
  readonly reason: string;
  /** `unavailable`: no Home is set up or running here. `unauthenticated`: a Home runs
   *  here, at an address this computer's key is not sent to. `invalid`: this folder's
   *  dotenv files name a proxy the key would go through. */
  readonly code: "unavailable" | "unauthenticated" | "invalid";
  /** What to do about it, when there is something to say. */
  readonly hint?: string;
};

const NOT_RUNNING = "Home is not running on this computer. Start it with `crewhaus hangar`.";

/** The loopback IP literal (127.0.0.0/8 or ::1) and port in a lock's `http://host:port`
 *  address, as a base URL; `undefined` for any other host, `localhost` included. */
function loopbackLiteralBase(url: string): string | undefined {
  const match = /^http:\/\/(.+):(\d+)$/.exec(url);
  if (match === null) return undefined;
  const host = (match[1] as string).replace(/^\[(.*)\]$/, "$1");
  if (!isLoopbackAddress(host)) return undefined;
  return `http://${host.includes(":") ? `[${host}]` : host}:${match[2] as string}`;
}

/**
 * This computer's Home, or why nothing was sent. With no running Home (see
 * `runningLock`: no lock, its process gone, no address in it, or a process with its pid
 * that could not be confirmed as the Home that wrote it) nothing is sent. On macOS and
 * Linux, Home's own key travels only over Home's own socket (`0600`, inside Home's `0700`
 * directory), and only when what is at that path is a socket, not a link, owned by this
 * user; otherwise nothing is sent. On Windows, where Home has no socket, the key goes over
 * loopback only to a lock whose process start Windows reports as no later than the lock,
 * at an address that is a loopback IP: the address Home binds first, and holds for as long
 * as it runs. On either way Bun does not log the request.
 */
export function localTransport(
  hangarRoot: string,
  fetchImpl: typeof fetch = fetch,
  opts: LocalTransportOptions = {},
): Transport | LocalRefusal {
  const platform = opts.platform ?? process.platform;
  let token: string;
  try {
    token = readFileSync(join(hangarRoot, TOKEN_FILENAME), "utf8").trim();
  } catch {
    return {
      reason: "Home is not set up on this computer. Start it with `crewhaus hangar`.",
      code: "unavailable",
    };
  }
  const lock = runningLock(hangarRoot, opts);
  if (lock === undefined) return { reason: NOT_RUNNING, code: "unavailable" };
  // Where Home makes its own socket, its key is for that socket only.
  if (socketsSupported(platform)) {
    const sock = join(hangarRoot, HOME_SOCKET);
    let found: Pick<Stats, "isSocket" | "isSymbolicLink" | "uid"> | undefined;
    try {
      found = (opts.lstat ?? lstatSync)(sock);
    } catch {
      found = undefined;
    }
    if (found === undefined) {
      return {
        reason: "Home is running without its own socket, so this computer's key was not sent.",
        code: "unauthenticated",
        hint: "Home makes no socket when it is started with --no-auth, or when the path to its directory is too long for one; its start-up warnings say which.",
      };
    }
    const uid = opts.uid ?? process.getuid?.();
    if (found.isSymbolicLink() || !found.isSocket() || uid === undefined || found.uid !== uid) {
      return {
        reason: "Home's socket is not one this user owns, so this computer's key was not sent.",
        code: "unauthenticated",
      };
    }
    return {
      baseUrl: "http://localhost",
      token,
      fetch: (input, init) =>
        fetchImpl(input, { ...init, unix: sock, verbose: false } as RequestInit),
    };
  }
  const baseUrl = loopbackLiteralBase(lock.url);
  if (baseUrl === undefined) {
    return {
      reason: `Home is listening at ${lock.url}, which is not a loopback address, so this computer's key was not sent.`,
      code: "unauthenticated",
      hint: "Start Home without --host or --lan, or sign in with `crewhaus login --server <url>` and pass --server.",
    };
  }
  const proxied = plainHttpRefusalOf(baseUrl, opts);
  if (proxied !== undefined) return { reason: proxied.line, code: "invalid" };
  return {
    baseUrl,
    token,
    fetch: (input, init) => fetchImpl(input, { ...init, verbose: false } as RequestInit),
  };
}
