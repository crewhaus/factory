/**
 * Home's secret store and GitHub, for a command that mints or ends a token Home issued. The
 * store is opened only when the command asks for it. A module of its own, because the daemon
 * verbs and the verbs that build on them both need it.
 *
 * Which Home that is comes from the shell. A `.env` file in the folder a command starts in
 * is that folder's own word, and the harness there can write it ({@link dotenvRootRefusal}).
 * So such a file never decides whose list of harnesses is asked, or whose secret store is
 * opened: each command here refuses first, and the store refuses by itself too.
 */
import { ownerHomeUrl } from "@crewhaus/access-control";
import type { GithubAccessPorts } from "@crewhaus/control-service";
import { type HomeSecrets, type KeychainPort, createHomeSecrets } from "@crewhaus/secrets-manager";
import { dotenvRootRefusal } from "./hangar-env";

/** The command as it is typed after `crewhaus`, and the folder it was started in. */
export type HomeAsked = { readonly command: string; readonly cwd?: string | undefined };

/** Why Home's folders are not taken from this environment, or `undefined`. */
export const homeRefusal = ({ command, cwd }: HomeAsked): string | undefined =>
  dotenvRootRefusal({ cwd: cwd ?? process.cwd(), command: `crewhaus ${command}` });

/**
 * Home's own address, for what a command posts to a code host: the owner's `links.baseUrl`, in
 * the Home the shell names. Nothing while a file in the folder the command starts in says which
 * Home that is, so the text then carries no link.
 */
export function homeAddress(hangarRoot: string, cwd?: string): { readonly homeUrl?: string } {
  if (homeRefusal({ command: "work", cwd }) !== undefined) return {};
  const homeUrl = ownerHomeUrl(hangarRoot);
  return homeUrl !== undefined ? { homeUrl } : {};
}

export function githubAccess(
  hangarRoot: string,
  asked: HomeAsked,
  keychain?: KeychainPort,
  ports: GithubAccessPorts["ports"] = {},
): GithubAccessPorts & { readonly secrets: () => Promise<HomeSecrets> } {
  return {
    secrets: async () => {
      const refusal = homeRefusal(asked);
      if (refusal !== undefined) throw new Error(refusal);
      return createHomeSecrets(hangarRoot, keychain !== undefined ? { keychain } : {});
    },
    ports,
  };
}
