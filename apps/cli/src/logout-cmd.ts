/**
 * `crewhaus logout [--server <url>]`: end this computer's sign-in to a Home elsewhere.
 * The token is revoked in Home, as its own (a token may always end itself), then deleted
 * here. It is said to be revoked only when Home answered so (`./home-answer`); offline, or
 * when something else answers, it is deleted here and stays valid until it is revoked in
 * Home or ends.
 * The dotenv files of the folder it starts in choose neither which kept sign-ins it reads
 * nor the way a token takes: it stops with what to change, and nothing is sent or deleted.
 */
import {
  type CommandReceipt,
  EXIT_FOR_ERROR,
  OPERATIONS,
  type OperationRow,
} from "@crewhaus/control-contract";
import { type CallAnswer, createClient } from "@crewhaus/control-contract/http";
import { parseFamilyArgs as parseArgs } from "./family-args";
import { namesHome, notHomesAnswer } from "./home-answer";
import {
  type CommandFolder,
  type SecretsStore,
  originOf,
  plainHttpRefusalOf,
  remoteFetch,
  remoteStore,
  signInRootOf,
} from "./remote-homes";
import type { CliFamily } from "./verbs";

export const CLI_FAMILY = {
  verb: "logout",
  since: "0.9.0",
  bare: "revoke",
  sub: { revoke: { flags: { server: "value" } } },
} as const satisfies CliFamily;

export type LogoutDeps = CommandFolder & {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly fetch?: typeof fetch;
  readonly secrets?: SecretsStore;
};

const USAGE = [
  "usage: crewhaus logout [--server <url>]",
  "  Ends this computer's sign-in to a Home elsewhere: the token is revoked there and deleted here.",
];

const REVOKE = "access.tokens.revoke";

/** Whether Home itself says the token no longer works: it revoked it, or takes it no more. */
function endedByHome(answer: CallAnswer, origin: string): boolean {
  if (!answer.ok) {
    return (
      answer.error.code === "unauthenticated" &&
      answer.headers !== undefined &&
      namesHome(answer.headers)
    );
  }
  const row = OPERATIONS.find((op) => op.id === REVOKE) as OperationRow;
  if (notHomesAnswer(row, answer, { origin }) !== undefined) return false;
  return (answer.body as { readonly receipt: CommandReceipt }).receipt.state === "succeeded";
}

export async function runLogoutCommand(
  argv: readonly string[],
  deps: LogoutDeps = {},
): Promise<{ readonly lines: readonly string[]; readonly exitCode: number }> {
  const words = argv[0] === CLI_FAMILY.bare ? argv.slice(1) : argv;
  if (words.includes("--help") || words.includes("-h")) return { lines: USAGE, exitCode: 0 };
  if (words[0] !== undefined && !words[0].startsWith("-")) {
    throw new Error(
      `unknown logout verb "${words[0]}" (expected: ${Object.keys(CLI_FAMILY.sub).join(" | ")})`,
    );
  }
  const args = parseArgs("logout", words, CLI_FAMILY.sub.revoke.flags);
  const server = args.values.get("server")?.[0];
  const folder: CommandFolder = {
    ...(deps.cwd !== undefined ? { cwd: deps.cwd } : {}),
    ...(deps.readFile !== undefined ? { readFile: deps.readFile } : {}),
  };
  const root = signInRootOf({
    env: deps.env ?? process.env,
    command: "crewhaus logout",
    ...folder,
  });
  if ("line" in root) return { lines: [root.line], exitCode: root.exitCode };
  const store = remoteStore(root.hangarRoot, deps.secrets);
  let origin: string;
  if (server !== undefined) {
    const parsed = originOf(server);
    if ("reason" in parsed)
      return { lines: [`logout: ${parsed.reason}`], exitCode: EXIT_FOR_ERROR.invalid };
    origin = parsed.origin;
  } else {
    const origins = store.origins();
    if (origins.length === 0)
      return { lines: ["Not signed in to any Home elsewhere."], exitCode: 0 };
    if (origins.length > 1) {
      return {
        lines: [
          `logout: signed in to ${origins.length} Homes; say which with --server: ${origins.join(", ")}`,
        ],
        exitCode: EXIT_FOR_ERROR.invalid,
      };
    }
    origin = origins[0] as string;
  }
  const kept = await store.read(origin);
  if (kept === undefined) {
    await store.remove(origin);
    return { lines: [`Not signed in to ${origin}.`], exitCode: 0 };
  }
  let revoked = false;
  let offline = false;
  if (kept.credentialRef !== undefined) {
    const proxied = plainHttpRefusalOf(origin, folder);
    if (proxied !== undefined) {
      return { lines: [`logout: ${proxied.line}`], exitCode: proxied.exitCode };
    }
    const client = createClient({
      baseUrl: origin,
      token: kept.token,
      fetch: remoteFetch(deps.fetch),
      operations: OPERATIONS,
    });
    const answer = await client.call(REVOKE, {
      params: { crd: kept.credentialRef },
      body: {},
    });
    revoked = endedByHome(answer, origin);
    offline = !answer.ok && answer.status === 0;
  }
  await store.remove(origin);
  return {
    lines: [
      revoked
        ? `Signed out of ${origin}: the token is revoked and deleted from this computer.`
        : `Deleted the token for ${origin} from this computer. ${
            offline ? "Home could not be reached, so it" : "It"
          } stays valid until it is revoked in Home or it expires.`,
    ],
    exitCode: 0,
  };
}
