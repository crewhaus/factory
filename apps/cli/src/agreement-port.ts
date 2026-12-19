/**
 * How a terminal writes what an owner approved of a new harness's settings: the creation
 * engine's port, loaded only when such a request is read or decided.
 */
import type { AgreementApprovalPort } from "@crewhaus/control-service";

export function cliAgreementPort(hangarRoot: string): AgreementApprovalPort {
  let port: Promise<AgreementApprovalPort> | undefined;
  const loaded = (): Promise<AgreementApprovalPort> => {
    port ??= (async () => {
      const { agreementCommitPort } = await import("@crewhaus/creation-engine");
      const { placeholderIssues } = await import("@crewhaus/hangar-server/spec-commit");
      return agreementCommitPort({ hangarRoot, writer: "cli.spec", check: placeholderIssues });
    })();
    return port;
  };
  return {
    read: async (harnessDir, row) => (await loaded()).read(harnessDir, row),
    commit: async (harnessDir, row) => (await loaded()).commit(harnessDir, row),
  };
}
