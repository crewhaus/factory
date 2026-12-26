import { RuntimeError } from "@crewhaus/errors";

export class GraderError extends RuntimeError {
  constructor(message: string, cause?: unknown) {
    super(`eval-grader: ${message}`, cause);
  }
}

/**
 * A graders config or an edit of one that breaks a rule. Its words name graders, criteria
 * and the edit, as a list of the criteria names them, and quote no other value of the file.
 */
export class GradersRuleError extends GraderError {}
