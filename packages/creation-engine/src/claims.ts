/**
 * What a creation session understood, and where each piece came from.
 *
 * A claim is one line a person reads before anything is generated, marked
 * with where it came from: "You told me" (an answer), "The project says" (a
 * quoted span of a source discovery stored) or "I inferred". Claims are
 * control-plane records: none of them is a setting, and the spec is written
 * only from what a person answered and confirmed.
 *
 * A "project" claim keeps its place only while the span it quotes is found
 * in a stored excerpt that passed the boundary check; compared through
 * claim-ledger's text fold, so a look-alike character cannot forge a match.
 */
import { createHash } from "node:crypto";
import { foldText } from "@crewhaus/claim-ledger";
import { QUESTION_CLASSES, type QuestionClass } from "./catalog";

export type ClaimKind = "user" | "project" | "inferred";

/** The words a person reads beside each kind. */
export const PROVENANCE_LABELS: Readonly<Record<ClaimKind, string>> = Object.freeze({
  user: "You told me",
  project: "The project says",
  inferred: "I inferred",
});

/** Which fact of a project a deterministic claim states. */
export type ProjectFact = "readme" | "description" | "contributing" | "agents" | "test-command";

export type Claim = {
  readonly id: string;
  readonly kind: ClaimKind;
  readonly text: string;
  /** The exact text quoted from a source, for a `project` claim. */
  readonly quote?: string;
  /** The source's ref, for a `project` claim. */
  readonly source?: string;
  /** Where the quote sits in its source's text. */
  readonly span?: readonly [number, number];
  readonly fact?: ProjectFact;
  /** For a test command: the argv it runs. */
  readonly argv?: readonly string[];
};

/** One stored excerpt, as discovery keeps it: its chunks and the boundary verdict on each. */
export type ExcerptLike = {
  readonly ref: string;
  readonly state?: "included" | "omitted";
  readonly chunks: readonly {
    readonly span: readonly [number, number];
    readonly text: string;
    readonly verdict: "clean" | "suspicious" | "redacted";
  }[];
};

/**
 * Whether `ref` comes from a source a person left out. A file read from a repository or a
 * folder is `<the source's ref>/<file>`, so leaving out the source leaves out every file in it.
 */
export function fromExcluded(ref: string, excluded: Iterable<string>): boolean {
  for (const source of excluded) {
    if (ref === source || ref.startsWith(`${source}/`)) return true;
  }
  return false;
}

const idOf = (...parts: readonly string[]): string =>
  `clm_${createHash("sha256").update(parts.join("\u0000")).digest("hex").slice(0, 16)}`;

/** The text of an excerpt that passed the check: its kept chunks, in order. */
function keptText(
  excerpt: ExcerptLike,
): { readonly text: string; readonly start: number } | undefined {
  if (excerpt.state === "omitted") return undefined;
  const kept = excerpt.chunks.filter((c) => c.verdict !== "redacted");
  if (kept.length === 0) return undefined;
  return { text: kept.map((c) => c.text).join(""), start: kept[0]?.span[0] ?? 0 };
}

const baseName = (ref: string): string => ref.split("/").pop() ?? ref;

/** The first paragraph of a README: the first run of prose lines, past headings and badges. */
function firstParagraph(text: string): { readonly para: string; readonly at: number } | undefined {
  const lines = text.split("\n");
  let offset = 0;
  let start = -1;
  const picked: string[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    const prose =
      trimmed !== "" &&
      !trimmed.startsWith("#") &&
      !trimmed.startsWith("[!") &&
      !trimmed.startsWith("![") &&
      !trimmed.startsWith("<") &&
      !trimmed.startsWith("```") &&
      !/^[-=]{3,}$/.test(trimmed);
    if (prose) {
      if (start < 0) start = offset;
      picked.push(line);
    } else if (start >= 0) {
      break;
    }
    offset += line.length + 1;
  }
  if (start < 0) return undefined;
  const para = picked.join("\n");
  return { para, at: start };
}

/** A JSON string value of `key` at the top of a manifest's text, with where it sits. */
function manifestString(
  text: string,
  read: (doc: Record<string, unknown>) => unknown,
): { readonly value: string; readonly at: number } | undefined {
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (doc === null || typeof doc !== "object" || Array.isArray(doc)) return undefined;
  const value = read(doc as Record<string, unknown>);
  if (typeof value !== "string" || value.trim() === "") return undefined;
  const at = text.indexOf(JSON.stringify(value).slice(1, -1));
  return at < 0 ? undefined : { value, at };
}

const TEST_RUNNERS: ReadonlyArray<readonly [RegExp, string]> = [
  [/^bun test\b/, "bun test"],
  [/^(?:npx )?vitest\b/, "Vitest"],
  [/^(?:npx )?jest\b/, "Jest"],
  [/^(?:npx )?mocha\b/, "Mocha"],
  [/^pytest\b/, "pytest"],
  [/^cargo test\b/, "cargo test"],
  [/^go test\b/, "go test"],
];

/**
 * The project claims a person can check against the files themselves: the README's first
 * paragraph, the manifest's `description`, whether CONTRIBUTING and AGENTS files exist, and
 * the command the manifest runs its tests with. Each quotes its exact span. Deterministic:
 * no model reads anything here. A source left out (as instructions, or by a person) gives
 * none.
 */
export function extractProjectClaims(excerpts: readonly ExcerptLike[]): Claim[] {
  const out: Claim[] = [];
  for (const excerpt of excerpts) {
    const kept = keptText(excerpt);
    if (kept === undefined) continue;
    const name = baseName(excerpt.ref).toLowerCase();
    const at = (offset: number, length: number): readonly [number, number] => [
      kept.start + offset,
      kept.start + offset + length,
    ];
    if (/^readme(?:\.[a-z]+)?$/.test(name)) {
      const p = firstParagraph(kept.text);
      if (p !== undefined) {
        out.push({
          id: idOf("readme", excerpt.ref, p.para),
          kind: "project",
          text: p.para.trim(),
          quote: p.para,
          source: excerpt.ref,
          span: at(p.at, p.para.length),
          fact: "readme",
        });
      }
    } else if (name === "package.json") {
      const d = manifestString(kept.text, (doc) => doc["description"]);
      if (d !== undefined) {
        out.push({
          id: idOf("description", excerpt.ref, d.value),
          kind: "project",
          text: d.value,
          quote: d.value,
          source: excerpt.ref,
          span: at(d.at, d.value.length),
          fact: "description",
        });
      }
      const t = manifestString(kept.text, (doc) => {
        const scripts = doc["scripts"];
        return scripts !== null && typeof scripts === "object"
          ? (scripts as Record<string, unknown>)["test"]
          : undefined;
      });
      if (t !== undefined) {
        const runner = TEST_RUNNERS.find(([re]) => re.test(t.value.trim()))?.[1];
        out.push({
          id: idOf("test", excerpt.ref, t.value),
          kind: "project",
          text:
            runner !== undefined
              ? `Its tests run with ${runner}: ${t.value}`
              : `Its tests run with: ${t.value}`,
          quote: t.value,
          source: excerpt.ref,
          span: at(t.at, t.value.length),
          fact: "test-command",
          argv: t.value.trim().split(/\s+/),
        });
      }
    } else if (/^contributing(?:\.[a-z]+)?$/.test(name) || /^agents\.md$/.test(name)) {
      const fact: ProjectFact = name.startsWith("contributing") ? "contributing" : "agents";
      const first = kept.text.split("\n").find((l) => l.trim() !== "") ?? "";
      const offset = kept.text.indexOf(first);
      out.push({
        id: idOf(fact, excerpt.ref),
        kind: "project",
        text:
          fact === "contributing"
            ? `It has contributing guidelines (${excerpt.ref}).`
            : `It has instructions for coding agents (${excerpt.ref}).`,
        quote: first,
        source: excerpt.ref,
        span: at(Math.max(0, offset), first.length),
        fact,
      });
    }
  }
  return out;
}

/** A claim from a person's own answer. */
export function userClaim(question: string, answer: string): Claim {
  return { id: idOf("user", question, answer), kind: "user", text: answer };
}

/**
 * Keep a `project` claim's provenance only when the span it quotes is found in a stored,
 * checked excerpt (the text fold applied to both); otherwise it becomes `inferred`, and its
 * quote and source are dropped. A claim that names no source gets the one its quote was found
 * in, so leaving that source out later drops the claim. Another kind is returned as it is.
 */
export function verifyProvenance(
  claims: readonly Claim[],
  excerpts: readonly ExcerptLike[],
): Claim[] {
  const texts = excerpts
    .map((e) => ({ ref: e.ref, kept: keptText(e) }))
    .filter(
      (e): e is { ref: string; kept: { text: string; start: number } } => e.kept !== undefined,
    )
    .map((e) => ({ ref: e.ref, folded: foldText(e.kept.text) }));
  return claims.map((claim) => {
    if (claim.kind !== "project") return claim;
    const quote = claim.quote ?? "";
    const folded = foldText(quote);
    const found =
      folded.trim() === ""
        ? undefined
        : texts.find(
            (t) =>
              (claim.source === undefined || t.ref === claim.source) && t.folded.includes(folded),
          );
    if (found !== undefined) return { ...claim, source: found.ref };
    const { quote: _q, source: _s, span: _p, ...rest } = claim;
    return { ...rest, kind: "inferred" as const };
  });
}

/** A question reflection proposes, or one of the outcome's own. */
export type ProposedQuestion = {
  readonly id: string;
  readonly text: string;
  readonly class?: QuestionClass;
  readonly choices?: readonly { readonly id: string; readonly label: string }[];
};

/**
 * The questions worth asking, one at a time: a question that maps to no spec field is
 * dropped (its answer would change nothing), and the rest rank authority, budget, scope,
 * style, keeping their order within a class. `next` is the one to ask now.
 */
export function selectQuestions(
  questions: readonly ProposedQuestion[],
  mapping: Readonly<Record<string, readonly string[]>>,
): { readonly next: ProposedQuestion | undefined; readonly queue: readonly ProposedQuestion[] } {
  const rank = (q: ProposedQuestion): number => {
    const i = QUESTION_CLASSES.indexOf(q.class ?? "style");
    return i < 0 ? QUESTION_CLASSES.length : i;
  };
  const queue = questions
    .filter((q) => (mapping[q.id] ?? []).length > 0)
    .map((q, i) => ({ q, i }))
    .sort((a, b) => rank(a.q) - rank(b.q) || a.i - b.i)
    .map(({ q }) => q);
  return { next: queue[0], queue };
}
