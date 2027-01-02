/**
 * Credential hygiene for everything the server serializes. Composes the two
 * `@crewhaus/spec-patch` layers — key-based redaction (`isCredentialKey`)
 * and value-shape masking (`maskText`) — into helpers for JSON
 * trees and raw YAML text, and adds the third layer neither of them can be:
 * the harness's own env SCRUBBER.
 *
 * ---------------------------------------------------------------------------
 * THREE LAYERS, AND WHY NONE OF THEM IS ENOUGH ALONE
 * ---------------------------------------------------------------------------
 *   KEY NAME    — `isCredentialKey`: a value under `botToken` / `headers` /
 *                 `env` is redacted whatever it looks like. Blind to prose and
 *                 to a credential parked under an innocent key (`body`,
 *                 `note`, `patch`, an `args[]` element).
 *   VALUE SHAPE — `maskText`, the function the terminal's views use too:
 *                 catches `sk-…`, `ghp_…`, `Bearer …`, long opaque tokens NEXT
 *                 TO a key-ish word, and the credentials in a URL or after a
 *                 flag. Blind to a credential with no shape and no neighbouring
 *                 context word.
 *   ENV VALUE   — {@link TextScrubber}: the value this manager demonstrably
 *                 holds, because it read the harness `.env` chain under its
 *                 own environment. Replaces it with its NAME (`«BOT_TOKEN»`)
 *                 whatever it looks like and wherever it sits.
 *
 * The scrubber is the one that closes the opaque-credential hole, and it only
 * closes it where it is APPLIED — so it is threaded through `maskDeep` and
 * applied ONCE at the M3 dispatch site (plus the M1/M2 payload seams), rather
 * than remembered per handler. A handler that forgets it inherits it anyway.
 */
import { yamlFaultWords } from "@crewhaus/errors";
import { type MaskTreeOptions, beforeMask, maskTree } from "@crewhaus/run-inspect";
import { REDACTED_VALUE, isCredentialKey, maskText } from "@crewhaus/spec-patch";
import { maskKeyedText, maskProse } from "./mask-document";

/**
 * Mask one free-text document (a transcript chunk, a memory fact, a wiki body, a continuity
 * note). Key-based redaction does not apply to prose, so this is value-shape masking only: the
 * same pass `maskDeep` gives every string it walks.
 */
export { maskText };

/**
 * Rewrites one string on its way out — the harness env scrubber
 * (`createEnvScrubber`), or any equivalent value→name substitution.
 *
 * Structurally identical to `@crewhaus/harness-supervisor`'s `Scrubber`;
 * declared here so this module keeps its single dependency and so a caller
 * can pass a composed or identity scrubber without importing the supervisor.
 */
export type TextScrubber = (text: string) => string;

/**
 * What value-shape masking leaves behind (`MASKED_TOKEN` in
 * `@crewhaus/spec-patch`, which does not re-export it).
 *
 * It matters on the WRITE side: every text this server serves has been
 * through `maskText`, so text that came from a console editor may carry a
 * mark where a real span used to be. Persisting it replaces what it hid.
 */
export const MASK_MARK = "***";

/**
 * Mask a JSON tree: values under credential-naming keys are replaced
 * wholesale; every other string, a key too, is scrubbed (when a scrubber is
 * supplied) and then token-shape masked. Arrays/objects are walked; non-string
 * scalars pass through. In an array, every string in the element after a
 * credential flag (`--api-key`) is replaced as well. A key or a flag is read
 * without its invisible characters, so a split one is the same name. This is
 * run-inspect's `maskTree`, the walker the terminal's views use too, with this
 * server's names and marker.
 *
 * **Naming hazard — read before adding a response field.** Redaction is by
 * KEY NAME: `isCredentialKey` matches an exact `key` and any camel-case
 * `…Key` / `…Token` / `…Secret` / `…Password`. It cannot tell a secret from
 * a field that merely rhymes with one, and it is applied to EVERY payload
 * this server serves — so a perfectly innocent field name silently becomes
 * `"[redacted]"` with no error and no warning.
 *
 * Six independent M3 areas each lost time to this: `sessionKey` (a routing
 * mode), `filterKey`, `idempotencyKey`, and a bare `key` on a table cell all
 * vanished from their payloads. The convention that works is to NAME AROUND
 * it — `sessionKeyMode`, `filterParam`, `idempotency`, `name` — rather than
 * to widen the matcher, because every exemption is a place a real credential
 * could later hide. If a field must keep a credential-shaped name, prove it
 * carries no secret and add it to a scoped allowlist next to its own reader,
 * never to a global one.
 */
export function maskDeep(value: unknown, scrub?: TextScrubber): unknown {
  return maskTree(value, maskerWith(scrub));
}

/** What this server's maskers know a secret by, and what they make of a text and of a value. */
function maskerWith(scrub?: TextScrubber): MaskTreeOptions {
  return {
    isSecretName: isCredentialKey,
    redacted: REDACTED_VALUE,
    mask: (text) => maskText(scrub === undefined ? text : scrub(text)),
    keepsScalars: true,
  };
}

/**
 * A payload made ready for {@link maskDeep}: run-inspect's `beforeMask`, with this masker's
 * own credential names and marker. Every string and key is read with its invisible
 * characters taken out, so a value split by one is matched whole: a value under a
 * credential's name or after a credential flag inside a string that holds JSON, or after a
 * quoted credential name or a quoted credential flag in any text, is replaced, and a string
 * that `maskDeep` (with `scrub`, the scrubber it is given) would change, with them or without,
 * is served without them. In a string that holds JSON, what `maskText` finds without the layout,
 * or in one of its strings as that reads, is replaced where it stands; the rest of it stays as
 * it came. Any other string is served as it came, line endings, joined emoji and direction
 * marks included, and no two keys become one. A payload with nothing to replace or mask comes
 * back equal, unless one of its strings takes more reading than `beforeMask` gives it.
 *
 * First consumers: the dispatch sites, the v1 router's exits and the legacy transcript
 * exits, each once, before `maskDeep` with the same scrubber.
 */
export function readyForMask(value: unknown, scrub?: TextScrubber): unknown {
  return beforeMask(value, { ...maskerWith(scrub), keepsUnseen: true });
}

// ---------------------------------------------------------------------------
// Key-aware masking of a document served as TEXT
// ---------------------------------------------------------------------------

export { maskKeyedText, maskProse };

/**
 * Mask a YAML spec text (the spec may not parse — masking must still hold).
 * This is {@link maskKeyedText} under the name the spec call sites read by.
 */
export function maskSpecYaml(yamlText: string): string {
  return maskKeyedText(yamlText);
}

// ---------------------------------------------------------------------------
// What Home answers with
// ---------------------------------------------------------------------------

/** A payload as a versioned route or stream sends it. */
export function versionedAnswer(value: unknown, scrub?: TextScrubber): unknown {
  return maskDeep(readyForMask(value, scrub), scrub);
}

/** A payload as an older route sends it. */
export function olderAnswer(value: unknown, scrub?: TextScrubber): unknown {
  return maskDeep(value, scrub);
}

/** Every way Home sends a payload. */
const ANSWERS = [versionedAnswer, olderAnswer] as const;

/**
 * What Home shows of one text that is no document: an article's, a fact's, one value of a record.
 * The older routes mask such a text before they send it, so that is one way more.
 *
 * First consumer: `./masked-values`, which asks it what a person may be sending back.
 */
export function servedText(text: string, scrub?: TextScrubber): readonly string[] {
  return [
    ...ANSWERS.map((answer) => String(answer(text, scrub))),
    String(olderAnswer(maskText(text), scrub)),
  ];
}

/** A YAML file as Home shows it: the text of the file, and its settings as parsed. */
export type ServedDocument = {
  readonly texts: readonly string[];
  readonly trees: readonly unknown[];
};

/**
 * What Home shows of a YAML file, by every way it answers: the exits the routes themselves
 * send through, over the masked text of the file ({@link maskSpecYaml}) and over its tree.
 *
 * First consumer: `./masked-values`, which asks it what a person may be sending back.
 */
export function servedDocument(text: string, tree: unknown, scrub?: TextScrubber): ServedDocument {
  const masked = maskSpecYaml(text);
  return {
    texts: ANSWERS.map((answer) => String(answer(masked, scrub))),
    trees: ANSWERS.map((answer) => answer(tree, scrub)),
  };
}

/** Whether a file is meant to be YAML or JSON, by its name. */
export const isYamlFile = (name: string): boolean => /\.(?:ya?ml|json)$/i.test(name);

/**
 * Mask a file of a harness that is shown whole, by its name: YAML and JSON as {@link maskKeyedText}
 * masks it, and prose by the shape of what it holds.
 */
export function maskFileText(name: string, text: string): string {
  return isYamlFile(name) ? maskKeyedText(text) : maskText(text);
}

/** What an error says to a person who may not see all of a harness's file, masked by its shape. */
export function maskDiagnostic(said: unknown): string {
  // Whoever parses YAML answers in fixed words. What the parser itself said gets them here: by its
  // error's name, or, of an alias or a tag, by its words, which quote the text under any name.
  const words = said instanceof Error ? said.message : String(said);
  const own = words.search(/Unresolved (?:alias|tag)|Excessive alias count/);
  if (own !== -1) return `invalid YAML: ${yamlFaultWords(new Error(words.slice(own)))}`;
  if (said instanceof Error && /^(?:YAML|ReferenceError$)/.test(said.name)) {
    return `invalid YAML: ${yamlFaultWords(said)}`;
  }
  return maskText(words);
}
