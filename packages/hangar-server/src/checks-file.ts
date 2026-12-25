/**
 * Home's one reader of a harness's checks as they are now (`eval/graders.yaml`), for the
 * Quality section and for a case's page, so the two never disagree about what the file
 * says. The file is contained to the harness, read only when it is a regular file, without
 * waiting, and whole or not at all.
 */
import { statSync } from "node:fs";
import { type GradersConfig, parseGradersConfig } from "@crewhaus/eval-grader";
import { MAX_TEXT_BYTES } from "./constants";
import { readTextCapped } from "./jsonl";
import { resolveInside } from "./safety";
import type { QualityReader } from "./v1/quality";

/** The checks file, by its path in a harness. */
export const GRADERS = ["eval", "graders.yaml"] as const;

export type Read<T> =
  | { readonly state: "present"; readonly value: T; readonly truncated: boolean }
  | { readonly state: "absent" }
  | { readonly state: "unreadable"; readonly reason: string };

export function isRegular(path: string): boolean | undefined {
  try {
    return statSync(path).isFile();
  } catch {
    return undefined;
  }
}

/** The graders file's text, whole, or why there is none. */
export function readGradersText(
  dir: string,
  files: Pick<QualityReader, "text"> = { text: readTextCapped },
): Read<string> {
  const path = resolveInside(dir, [...GRADERS]);
  if (path === undefined)
    return { state: "unreadable", reason: "eval/graders.yaml is outside the harness" };
  const regular = isRegular(path);
  if (regular === undefined) return { state: "absent" };
  if (!regular) return { state: "unreadable", reason: "eval/graders.yaml is not a regular file" };
  const { text, truncated } = files.text(path, MAX_TEXT_BYTES);
  if (truncated) {
    return {
      state: "unreadable",
      reason: `eval/graders.yaml is larger than Home reads (${MAX_TEXT_BYTES} bytes)`,
    };
  }
  return { state: "present", value: text, truncated: false };
}

/** What a graders file that is no graders config is told by, in a read and in a refusal. */
export const GRADERS_NOT_PARSED = "Couldn't read the checks: eval/graders.yaml does not parse.";

export function parseGraders(text: string): GradersConfig | undefined {
  try {
    return parseGradersConfig(text).config;
  } catch {
    return undefined;
  }
}
