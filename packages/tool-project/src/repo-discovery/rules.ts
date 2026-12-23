/**
 * What discovery reads, how much, and the words for what it leaves out. Closed lists: a file
 * the rules do not name is counted for the map and never read.
 */
import type { ProjectOmissionReason } from "@crewhaus/control-contract";

/** The upload caps: what one collection of documents may read. */
export const DOCUMENT_CAPS = Object.freeze({
  fileBytes: 10 * 1024 * 1024,
  totalBytes: 50 * 1024 * 1024,
  files: 200,
});

/** What one collection of a repository may read. */
export const REPOSITORY_CAPS = Object.freeze({
  treeEntries: 20_000,
  files: 300,
  fileBytes: 256 * 1024,
  totalBytes: 4 * 1024 * 1024,
  commits: 50,
  issues: 20,
  issueBytes: 64 * 1024,
  chunkChars: 8_000,
});

/**
 * The longest one discovery runs, every repository and issue together. It is longer than one
 * local and one network git step together, so a first clone of a large repository can finish.
 */
export const DISCOVER_DEADLINE_MS = 10 * 60_000;

/** What one read of a usage file takes, and keeps. */
export const USAGE_CAPS = Object.freeze({
  fileBytes: 1024 * 1024,
  rows: 20_000,
  /** Event names one harness keeps. */
  events: 100,
  versionsPerEvent: 20,
  /** Names of left-out fields one read lists; the rest are counted together. */
  fieldNames: 50,
});

export type UsageCaps = { readonly [K in keyof typeof USAGE_CAPS]: number };

export type DocumentCaps = { readonly [K in keyof typeof DOCUMENT_CAPS]: number };
export type RepositoryCaps = { readonly [K in keyof typeof REPOSITORY_CAPS]: number };

/** Each cap the policy names, never above the default: a policy lowers a cap, never raises it. */
export function lowered<T extends Readonly<Record<string, number>>>(
  defaults: T,
  given: Partial<Record<keyof T, number>> | undefined,
): { readonly [K in keyof T]: number } {
  const out: Record<string, number> = { ...defaults };
  for (const [key, value] of Object.entries(given ?? {})) {
    const base = defaults[key as keyof T];
    if (base === undefined || typeof value !== "number" || !Number.isFinite(value)) continue;
    out[key] = Math.max(0, Math.min(base, Math.trunc(value)));
  }
  return out as { readonly [K in keyof T]: number };
}

/** Why a source was left out, in words a person reads. */
export const OMISSION_WORDS: Readonly<Record<ProjectOmissionReason, string>> = Object.freeze({
  "secret-shaped": "looked like it holds a secret",
  binary: "is not text",
  "too-large": "is larger than Home reads",
  encrypted: "is encrypted",
  unsupported: "is a kind of file Home does not read",
  "outside-root": "is outside the repository",
  link: "is a link",
  submodule: "is another repository (a submodule)",
  "cap-reached": "was past the most Home reads at once",
  excluded: "was excluded by a person",
  instructions: "looked like instructions to an AI",
  unreadable: "could not be read",
  "timed-out": "was not reached before the read ran out of time",
  "private-field": "is not an event name, count, date or version, so it was not kept",
});

/** What a person does about a failed check that another check alone would not fix. */
export type FailureStep = {
  readonly text: string;
  /** The command that does it, when one does. */
  readonly verb?: string;
};

const FAILURE_STEPS: readonly (FailureStep & { readonly when: RegExp })[] = Object.freeze([
  {
    when: /refused the credential|cannot see this repository|authentication failed|access denied/i,
    text: "Reconnect GitHub, then check again.",
  },
  {
    when: /the folder is not the one that was added/i,
    text: "Put the folder back and read the project again, or connect the new one.",
    verb: "crewhaus repo add <folder>",
  },
]);

/**
 * The next step for a check that failed with `why`, or `undefined` when checking again is all
 * there is to do, or `why` says it already. Home's page gives the same.
 *
 * First consumer: `crewhaus project sources`.
 */
export function failureStep(why: string | undefined): FailureStep | undefined {
  const known = FAILURE_STEPS.find((step) => why !== undefined && step.when.test(why));
  if (known === undefined) return undefined;
  return { text: known.text, ...(known.verb !== undefined ? { verb: known.verb } : {}) };
}

/** The package manifests discovery reads, by file name. */
const MANIFESTS: ReadonlySet<string> = new Set([
  "package.json",
  "pyproject.toml",
  "cargo.toml",
  "go.mod",
  "gemfile",
  "composer.json",
  "pom.xml",
]);

const ROOT_DOC_RE = /^(?:readme|contributing|code_of_conduct|security)(?:\.[a-z0-9]+)?$/i;
const DOCS_RE = /^docs\/(?:[^/]+\/)*[^/]+\.(?:md|mdx|txt)$/i;
const TEST_NAME_RE =
  /(?:^|\/)(?:tests?|__tests__|spec)\/|(?:\.|_)(?:test|spec)\.[a-z0-9]+$|(?:^|\/)test_[^/]+\.py$/i;
/** Key and keystore file names: a private key's own name, wherever it sits. */
const KEY_FILE_RE =
  /^(?:id_(?:rsa|dsa|ecdsa|ed25519)(?:_sk)?|.+\.(?:pem|key|p12|pfx|jks|keystore)|\.netrc|\.pgpass|credentials(?:\.json)?)$/i;

/** Why a file is read: its kind of source, and the order it is read in (lower first). */
export type Inclusion = { readonly rule: string; readonly order: number };

/**
 * The inclusion rules, in the order files are read: the repository's front-door documents,
 * its agent instructions, its manifests, then its docs. Every other path is counted only.
 */
export const INCLUSION_RULES: readonly {
  readonly rule: string;
  readonly test: (path: string) => boolean;
}[] = Object.freeze([
  {
    rule: "front-door document",
    test: (path: string) => {
      const parts = path.split("/");
      const name = parts.at(-1) ?? "";
      const where = parts.slice(0, -1).join("/");
      return ROOT_DOC_RE.test(name) && (where === "" || where === ".github" || where === "docs");
    },
  },
  { rule: "agent instructions", test: (path: string) => path === "AGENTS.md" },
  {
    rule: "package manifest",
    test: (path: string) => {
      const parts = path.split("/");
      const name = (parts.at(-1) ?? "").toLowerCase();
      return (
        parts.length <= 3 &&
        !parts.includes("node_modules") &&
        !parts.includes("vendor") &&
        (MANIFESTS.has(name) || /^build\.gradle(?:\.kts)?$/.test(name))
      );
    },
  },
  { rule: "documentation", test: (path: string) => DOCS_RE.test(path) },
]);

/** The rule that reads `path`, or `undefined` when it is counted only. */
export function inclusionOf(path: string): Inclusion | undefined {
  const at = INCLUSION_RULES.findIndex((r) => r.test(path));
  return at < 0 ? undefined : { rule: (INCLUSION_RULES[at] as { rule: string }).rule, order: at };
}

/** Whether a path names a test file: its name is recorded, its content never read. */
export function isTestFile(path: string): boolean {
  return TEST_NAME_RE.test(path);
}

/** Whether a file's own name says it holds a credential or a private key. */
export function isSecretFileName(
  name: string,
  isCredentialFileName: (n: string) => boolean,
): boolean {
  return isCredentialFileName(name) || KEY_FILE_RE.test(name);
}

/** A file with a NUL byte in its first 8 KiB is not read as text. */
export function looksBinary(text: string): boolean {
  return text.slice(0, 8192).includes("\0");
}
