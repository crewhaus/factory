/**
 * Home's secret store and GitHub, for a command that mints or ends a token Home issued. The
 * store is opened only when the command asks for it. A module of its own, because the daemon
 * verbs and the verbs that build on them both need it.
 */
import type { GithubAccessPorts } from "@crewhaus/control-service";
import { type KeychainPort, createHomeSecrets } from "@crewhaus/secrets-manager";

export function githubAccess(
  hangarRoot: string,
  keychain?: KeychainPort,
  ports: GithubAccessPorts["ports"] = {},
): GithubAccessPorts {
  return {
    secrets: () => createHomeSecrets(hangarRoot, keychain !== undefined ? { keychain } : {}),
    ports,
  };
}
