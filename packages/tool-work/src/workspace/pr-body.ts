/**
 * A pull request's text, rendered from records: what the agent wrote about its change, then
 * the item it delivers, its checks and their results, the acceptance verdict as a word, and
 * the agent's open concerns. It never carries the judge's reasons, the declared intent, a
 * decision's note, a model's thinking or a profile, and no link in it holds a token.
 */
import type { WorkPublishVerdict } from "@crewhaus/control-contract";
import { withoutSkipWords } from "@crewhaus/tool-codehost/pulls";
import type { CheckResult } from "./checks";

export const TITLE_MAX = 120;
export const SUMMARY_MAX = 4096;
export const CONCERNS_MAX = 10;
export const CONCERN_MAX = 300;

/** What the agent says about its change: kept beside the check logs, so a retry says the same. */
export type PublishText = {
  readonly title: string;
  readonly summary: string;
  readonly concerns?: readonly string[];
};

export type PullBodyInput = {
  readonly text: PublishText;
  readonly wi: string;
  /** Home's page for the item, when the harness knows where Home is. Never a token in it. */
  readonly homeLink?: string;
  readonly parent?: string;
  /** Plan steps or goals the item came from, by id. */
  readonly plan?: readonly string[];
  /** The runs that worked on it, by id. */
  readonly runs?: readonly string[];
  /** The decisions behind it, by id. */
  readonly decisions?: readonly string[];
  readonly checks?: readonly Pick<CheckResult, "name" | "exit">[];
  readonly verdict: WorkPublishVerdict;
  /** The base commit the change was rebased onto and checked again on. */
  readonly rebasedOnto?: string;
};

const ACCEPTANCE_WORDS: Readonly<Record<WorkPublishVerdict["acceptance"], string>> = {
  pass: "passed",
  fail: "did not pass",
  "not-required": "not required",
  "not-run": "did not run",
};

/**
 * A mention notifies a person: an unseen space after the `@` keeps the words and tells nobody.
 * Half a character or a control character is replaced first, so nothing on either side of it is
 * joined.
 */
function withoutMentions(text: string): string {
  return text
    .toWellFormed()
    .replace(/[^\P{Cc}\t\n\r]/gu, " ")
    .replace(/@(?=[A-Za-z0-9])/g, `@${String.fromCodePoint(0x200b)}`);
}

/** One line of text. */
function plain(text: string): string {
  return withoutMentions(text).replace(/\s+/g, " ").trim();
}

/** A title as it is published: one line, bounded, and cut between two characters. */
export function pullTitle(title: string): string {
  return plain(title)
    .slice(0, TITLE_MAX)
    .replace(/\p{Surrogate}$/u, "");
}

export function pullBody(input: PullBodyInput): string {
  const out: string[] = [withoutMentions(input.text.summary.trim()), "", "---", ""];
  out.push(
    input.homeLink !== undefined
      ? `Work item: [${input.wi}](${input.homeLink})`
      : `Work item: \`${input.wi}\``,
  );
  const ids = (label: string, list: readonly string[] | undefined): void => {
    if (list !== undefined && list.length > 0) {
      out.push(`${label}: ${list.map((id) => `\`${id}\``).join(", ")}`);
    }
  };
  ids("Part of", input.parent !== undefined ? [input.parent] : undefined);
  ids("Plan", input.plan);
  ids("Runs", input.runs);
  ids("Decisions", input.decisions);
  if (input.rebasedOnto !== undefined) {
    out.push(`Rebased onto \`${input.rebasedOnto}\` and checked again.`);
  }
  out.push("");
  const checks = input.checks ?? [];
  if (checks.length === 0) {
    out.push(
      input.verdict.checks === "skipped" ? "Checks: none required." : "Checks: none recorded.",
    );
  } else {
    out.push("Checks:", "");
    for (const c of checks) {
      const name = c.name.replace(/`/g, "'");
      out.push(`- \`${name}\`: ${c.exit === 0 ? "passed" : `failed (exit ${c.exit})`}`);
    }
  }
  out.push("", `Acceptance check: ${ACCEPTANCE_WORDS[input.verdict.acceptance]}.`);
  const concerns = input.text.concerns ?? [];
  if (concerns.length > 0) {
    out.push("", "Open concerns:", "");
    for (const c of concerns) out.push(`- ${plain(c)}`);
  }
  return `${out.join("\n")}\n`;
}

/** What a revert pull request says: the pull request it reverts and who asked, by id and name. */
export type RevertBodyInput = {
  readonly wi: string;
  readonly pr: number;
  readonly mergeSha: string;
  /** Whose revert it is: a rule's rollback, after the base's checks failed, or a person's. */
  readonly by: "rule" | "person";
  /** The names of the base's checks that failed on the merge commit, for a rule's rollback. */
  readonly failing: readonly string[];
  /** Home's page for the item, only when Home's address is public. */
  readonly homeLink?: string;
};

/** A check's name as a revert names it: plain words, bounded; anything else is left out. */
const CHECK_NAME_RE = /^[A-Za-z0-9 ._:/()-]{1,60}$/;

/** A revert pull request's title. */
export function revertTitle(pr: number): string {
  return `Revert #${pr}`;
}

/** A revert pull request's body: closed text, ids and, for a rule's, the failing checks' names. */
export function revertBody(input: RevertBodyInput): string {
  const names = input.failing.filter((n) => CHECK_NAME_RE.test(n)).slice(0, 10);
  const reverts = `Reverts #${input.pr} (\`${input.mergeSha.slice(0, 12)}\`)`;
  const out = [
    input.by === "person"
      ? `${reverts}, from CrewHaus Home.`
      : `${reverts}: the base's checks failed on the merge commit${names.length > 0 ? ` (${names.map((n) => `\`${n}\``).join(", ")})` : ""}.`,
    "",
    "---",
    "",
    input.homeLink !== undefined
      ? `Work item: [${input.wi}](${input.homeLink})`
      : `Work item: \`${input.wi}\``,
  ];
  return `${out.join("\n")}\n`;
}

/** The one comment a merged pull request gets, from a closed template. */
export function mergeComment(input: {
  readonly by: "rule" | "person";
  readonly homeLink?: string;
}): string {
  const said =
    input.by === "rule"
      ? "Merged under a delegation rule set in CrewHaus Home."
      : "Merged from CrewHaus Home.";
  return input.homeLink !== undefined ? `${said} ${input.homeLink}\n` : `${said}\n`;
}

/**
 * The commit a merge or a squash makes on the base, in Home's words: the pull request's title as
 * plain text that notifies nobody and no code host reads as "skip the checks", whose merge it is,
 * and the work item. The harness's commit messages and the pull request's body are never in it.
 */
export function mergeCommitText(input: {
  readonly method: "merge" | "squash";
  readonly pr: number;
  readonly title?: string;
  readonly by: "rule" | "person";
  readonly wi: string;
}): { readonly title: string; readonly message: string } {
  // Mentions last, on the text as it is sent: what the filter takes out can make one.
  const named = pullTitle(withoutSkipWords(input.title ?? ""));
  const merge = `Merge pull request #${input.pr}`;
  const isSquash = input.method === "squash";
  return {
    title: isSquash && named !== "" ? `${named} (#${input.pr})` : merge,
    message: [
      ...(!isSquash && named !== "" ? [named] : []),
      mergeComment({ by: input.by }).trim(),
      `Work item: ${input.wi}`,
    ].join("\n\n"),
  };
}
