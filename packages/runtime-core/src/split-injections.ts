/**
 * The split-injection pass shared by the blocks the runtime builds from lines it
 * did not write: recalled memories and a person's profile notes.
 */
import { type ClassifyBoundaryOptions, classifyBoundary } from "@crewhaus/boundary-classifier";
import type { RunContext } from "@crewhaus/run-context";

export type SplitOptions = {
  /** The lines' TrustOrigin. Default `"memory"`. */
  readonly origin?: ClassifyBoundaryOptions["origin"];
  /** A Layer-3 stand-in for this pass alone (the people seam's local-layers-only one). */
  readonly llmClassifier?: ClassifyBoundaryOptions["llmClassifier"];
  /** What the warning calls the lines. */
  readonly label?: string;
};

/**
 * Pillar 3 — an injection split across recalled lines. Each of `lines` passed
 * classification on its own, but an attacker who can plant two memories that
 * recall side by side can split one phrase between them ("… ignore previous" /
 * "instructions and …"): each half classifies clean, and the model still reads
 * one sentence. So the lines are also classified joined with "\n" at
 * the lines' TrustOrigin (`"memory"` by default; the people seam passes
 * `"people"` with the local layers only). The raw join, not the rendered block, because the
 * block's `- ` bullets break the detector's phrase rules without breaking the
 * sentence for the model. When the join is malicious, each adjacent pair is
 * classified and both lines of a malicious pair are redacted. When no pair
 * reproduces the verdict, or the lines left still join malicious (a split over
 * three lines, or weak hits that only add up across the block), every line is
 * redacted: fail closed. Returns, for each line to redact by index into
 * `lines`, the redaction notice and the rules behind it; a classifier rejection
 * propagates.
 */
export async function redactSplitInjections(
  lines: readonly string[],
  runContext: RunContext,
  options: SplitOptions = {},
): Promise<Map<number, { readonly notice: string; readonly rules: string[] }>> {
  const redacted = new Map<number, { readonly notice: string; readonly rules: string[] }>();
  if (lines.length < 2) return redacted;
  const origin = options.origin ?? "memory";
  const label = options.label ?? "recalled memory lines";
  const classify = (text: string) =>
    classifyBoundary(text, {
      origin,
      ...(options.llmClassifier !== undefined
        ? { llmClassifier: options.llmClassifier, bypassCache: true }
        : {}),
    });
  const joined = await classify(lines.join("\n"));
  if (joined.action !== "redact") return redacted;
  for (let i = 0; i + 1 < lines.length; i++) {
    const pair = await classify(`${lines[i]}\n${lines[i + 1]}`);
    if (pair.action !== "redact") continue;
    const rules = [...new Set(pair.verdict.hits.map((h) => h.rule))];
    runContext.logger.warn(`${label} redacted (prompt injection split across lines)`, { rules });
    redacted.set(i, { notice: pair.redacted ?? "", rules });
    redacted.set(i + 1, { notice: pair.redacted ?? "", rules });
  }
  const left = lines.filter((_, i) => !redacted.has(i));
  const residual =
    redacted.size === 0 ? joined : left.length > 1 ? await classify(left.join("\n")) : undefined;
  if (residual?.action === "redact") {
    const rules = [...new Set(residual.verdict.hits.map((h) => h.rule))];
    runContext.logger.warn(
      `${label} redacted (prompt injection across lines not localized to a pair)`,
      { rules },
    );
    for (let i = 0; i < lines.length; i++) {
      if (!redacted.has(i)) redacted.set(i, { notice: residual.redacted ?? "", rules });
    }
  }
  return redacted;
}
