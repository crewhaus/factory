/**
 * What a person does about a failed check that another check alone would not fix, for Home and
 * the CLI alike. Each step leads all the way to a check that passes: a command it names works
 * when the ones before it have run.
 */
import type { ProjectNextStep, ProjectUsageRead } from "@crewhaus/control-contract";
import type { ConnectionBinding } from "@crewhaus/control-records";
import { readBindings } from "@crewhaus/tool-work/workspace";
import { WHY } from "./rules";

const REFUSED =
  /refused the credential|cannot see this repository|authentication failed|access denied/i;

/** The variable the build's own token is in, which a connection with no credential uses. */
function buildVariable(harnessDir: string): string | undefined {
  try {
    return readBindings(harnessDir)?.tokenEnv;
  } catch {
    return undefined;
  }
}

/**
 * The next step for the binding `name` when its last check failed, or `undefined` when
 * checking again is all there is to do, or its reason says what is. `onHarness` ends each
 * command that is about the harness: ` --harness <h>`, or nothing.
 *
 * First consumers: Home's list of sources and `crewhaus project sources`.
 */
export function bindingNextStep(
  harnessDir: string,
  name: string,
  binding: Pick<ConnectionBinding, "sync" | "why" | "credentialRef">,
  onHarness: string,
): ProjectNextStep | undefined {
  const { sync, why } = binding;
  if (sync !== "failed" || why === undefined) return undefined;
  if (why === WHY.otherFolder) {
    return {
      text: `Put the folder back and read the project again. Or connect the new folder, then point ${name} at it:`,
      commands: [
        "crewhaus repo add <folder>",
        `crewhaus repo unbind ${name}${onHarness}`,
        `crewhaus repo bind ${name} <connection>${onHarness}`,
      ],
    };
  }
  if (why === WHY.closedFolder) {
    return {
      text: "Let the account that runs Home open the folder, then read the project again.",
      commands: [],
    };
  }
  if (!REFUSED.test(why)) return undefined;
  if (binding.credentialRef?.kind === "installation") {
    return {
      text: "See whether the GitHub App still has access to the repository, then check again.",
      commands: ["crewhaus github status"],
    };
  }
  const variable = binding.credentialRef?.name ?? buildVariable(harnessDir);
  return {
    text:
      variable === undefined
        ? "Give the harness a token that can read the repository, then check again."
        : `Set ${variable}, in the harness's environment, to a token that can read the repository, then check again.`,
    commands: [],
  };
}

/**
 * The next step for a usage file whose last read failed, as {@link bindingNextStep} says it.
 *
 * First consumers: Home's page of sources and `crewhaus project usage`.
 */
export function usageNextStep(
  read: Pick<ProjectUsageRead, "state" | "why"> | undefined,
  onHarness: string,
): ProjectNextStep | undefined {
  if (read?.state !== "failed") return undefined;
  if (read.why === WHY.otherFile) {
    return {
      text: "Put the file back and read the project again, or connect another:",
      commands: [`crewhaus project usage connect <file>${onHarness}`],
    };
  }
  if (read.why === WHY.closedFile) {
    return {
      text: "Let the account that runs Home open the file, then read the project again.",
      commands: [],
    };
  }
  return undefined;
}
