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
import { beforeMask, isSecretFlag, withoutUnseen } from "@crewhaus/run-inspect";
import { REDACTED_VALUE, isCredentialKey, maskText } from "@crewhaus/spec-patch";
import { hasLineBreak } from "./linear-mask";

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

/** How many mask marks a document carries. Comparing the incoming count with
 *  the stored one is what separates "the operator wrote three asterisks" from
 *  "the masked view is being written back". */
export function countMaskMarks(text: string): number {
  return text.split(MASK_MARK).length - 1;
}

/**
 * Mask a JSON tree: values under credential-naming keys are replaced
 * wholesale; every other string is scrubbed (when a scrubber is supplied) and
 * then token-shape masked. Arrays/objects are walked; non-string scalars pass
 * through. In an array, every string in the element after a credential flag
 * (`--api-key`) is replaced as well. A key or a flag is read without its
 * invisible characters, so a split one is the same name.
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
  return maskTree(value, false, scrub);
}

function maskTree(value: unknown, underCredentialKey: boolean, scrub?: TextScrubber): unknown {
  if (typeof value === "string") {
    if (underCredentialKey) return REDACTED_VALUE;
    return maskText(scrub === undefined ? value : scrub(value));
  }
  if (Array.isArray(value)) {
    // ARGV PAIRS. `["--api-key", "kZ8b…"]` splits the context word from the
    // value across two elements, so no value-shape rule can ever see them
    // adjacent — the flag has to be carried forward explicitly. That is the
    // shape an MCP stdio connector's `args` takes. The flag, like a key
    // below, is read without its invisible characters and served as written.
    return value.map((v, i) =>
      maskTree(v, underCredentialKey || isSecretFlag(value[i - 1], isCredentialKey), scrub),
    );
  }
  if (typeof value === "object" && value !== null) {
    // Each key is the output's own property: a key named `__proto__` stays a field.
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => [
        k,
        maskTree(v, underCredentialKey || isCredentialKey(withoutUnseen(k)), scrub),
      ]),
    );
  }
  return value;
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
  return beforeMask(value, {
    isSecretName: isCredentialKey,
    redacted: REDACTED_VALUE,
    mask: (text) => maskText(scrub === undefined ? text : scrub(text)),
    keepsUnseen: true,
  });
}

// ---------------------------------------------------------------------------
// Key-aware masking of a document served as TEXT
// ---------------------------------------------------------------------------

/** A `$UPPER_SNAKE` env REFERENCE — a name, not a value; safe to show. */
const ENV_REF_VALUE_RE = /^\$\{?[A-Za-z_][A-Za-z0-9_]*\}?$/;

/** The same reference as a compiled bundle renders it — still a name, not a
 *  value. Built from parts so this file carries no literal member access. */
const RUNTIME_ENV_VALUE_RE = new RegExp(`^${["process", "env"].join("\\.")}\\b`);

/** `key: value` at the head of a line — optionally quoted (JSON), optionally
 *  a sequence item (YAML). */
const KEYED_SCALAR_LINE_RE = /^([ \t]*(?:- )?)(["']?)([A-Za-z0-9_.-]+)\2:([ \t]*)(.*)$/;

/**
 * Spec keys that LOOK credential-shaped to `isCredentialKey` (which matches a
 * trailing `Key`/`Token`/`Secret`/`Password`) but carry no secret.
 *
 * `sessionKey` is the one that bit: it selects a channel's session-routing
 * MODE — `thread` | `channel` | `user` — so redacting it hid a routing
 * decision from every channel harness's spec view while protecting nothing.
 *
 * Keep this list tiny and evidence-driven. A wrong entry here leaks a
 * credential, which is far worse than the over-redaction it cures.
 */
const NON_CREDENTIAL_SPEC_KEYS: ReadonlySet<string> = new Set(["sessionKey"]);

/**
 * Redaction placeholder, YAML-QUOTED.
 *
 * `[redacted]` unquoted is a flow SEQUENCE — a bare `botToken: [redacted]`
 * re-parses as a one-item list, so the masked document no longer has the
 * shape the original did. Quoting keeps a redacted scalar a scalar.
 */
const REDACTED_YAML_SCALAR = `"${REDACTED_VALUE}"`;

/**
 * Mask any document served as TEXT, line by line, WITHOUT parsing it.
 *
 * KEY-BASED REDACTION FOR TEXT. `maskDeep` redacts by key name, but only for
 * a document that was parsed into a tree — and a document served as text is
 * exactly the case that never was. So this reads the key off the line itself:
 * a scalar under a credential-naming key is redacted unless it is an env
 * REFERENCE (a name the operator needs to see) or a known non-secret key;
 * every other line still passes the value-shape masker, so a credential
 * pasted into prose or parked under an innocent key never survives either.
 *
 * That equivalence is the point. Before it, `GET /spec` answered
 * `signingSecret: "[redacted]"` while the raw browser handed the same bytes
 * over verbatim — and the compiled bundle, where the compiler bakes an inline
 * spec credential in as a literal, was covered by no per-extension special
 * case at all. One line-level rule covers YAML, the compiled bundle,
 * `.ini`/`.properties`, and a truncated JSON document served as text.
 */
export function maskKeyedText(text: string): string {
  const lines = text.split("\n").map((line) => {
    // A line holding a `\r` (a CRLF document) cannot match: `(.*)$` stops
    // at it. The pattern finds that out only after giving back the run
    // before the value one character at a time, quadratic in the run.
    const m = hasLineBreak(line) ? null : line.match(KEYED_SCALAR_LINE_RE);
    if (m !== null) {
      const [, indent = "", quote = "", key = "", gap = "", rest = ""] = m;
      const value = rest.trim();
      if (
        value !== "" &&
        !value.startsWith("#") &&
        isCredentialKey(key) &&
        !NON_CREDENTIAL_SPEC_KEYS.has(key) &&
        !ENV_REF_VALUE_RE.test(stripQuotes(value)) &&
        !RUNTIME_ENV_VALUE_RE.test(value)
      ) {
        return `${indent}${quote}${key}${quote}:${gap === "" ? " " : gap}${REDACTED_YAML_SCALAR}`;
      }
    }
    return maskText(line);
  });
  return lines.join("\n");
}

/**
 * Mask a YAML spec text (the spec may not parse — masking must still hold).
 * This is {@link maskKeyedText}, the line-level rule, under the name the spec
 * call sites read by.
 */
export function maskSpecYaml(yamlText: string): string {
  return maskKeyedText(yamlText);
}

function stripQuotes(s: string): string {
  if (
    s.length >= 2 &&
    ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")))
  ) {
    return s.slice(1, -1);
  }
  return s;
}
