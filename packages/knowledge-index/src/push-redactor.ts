/**
 * The redactor `knowledge sync --push` writes shared facts through, in one place: the sync
 * verb, retire's push, and the erasures that must find what a push wrote, from the CLI and
 * from Home, all use it.
 */
import { type Redactor, buildKnowledgeRedactor } from "@crewhaus/harness-lifecycle/knowledge-sync";

/**
 * Build the production knowledge redactor. Wires `@crewhaus/pii-redactor`'s default PII
 * detectors as the PII pass, then delegates to `buildKnowledgeRedactor` in harness-lifecycle,
 * which masks every credential-shaped token (AWS id + secret key, Stripe, `sk-`, GitHub,
 * Slack, JWT, PEM blocks, Bearer) and applies a STRICT "looks like a secret" fallback so
 * anything suspicious surviving redaction is DROPPED, not shared.
 */
export async function buildProductionKnowledgeRedactor(): Promise<Redactor> {
  const { createPiiRedactor } = await import("@crewhaus/pii-redactor");
  const { DEFAULT_PII_DETECTORS } = await import("@crewhaus/grader-safety-classifiers");
  const redactor = createPiiRedactor({ regexDetectors: [...DEFAULT_PII_DETECTORS] });
  return buildKnowledgeRedactor(async (text) => (await redactor.redact(text)).text);
}
