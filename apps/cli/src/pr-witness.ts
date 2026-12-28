/**
 * The PR witness for `--check-pr` (`spec pin`, `deploy promote`, `deploy rollback`):
 * the CI rollup of the open, approved proposal PR for the exact spec, version and spec
 * revision.
 *
 * `crewhaus propose` opens its PR from a `propose/…` branch of the repository with the
 * title `propose: <specName> <version> (<source>)` and a body that carries one
 * `Spec revision: sha256:<hex>` line, the proposed spec's `specRevision`. A PR witnesses a
 * candidate only when all of these hold: its head is a `propose/` branch of this
 * repository (`isCrossRepository` is `false`), its title begins with exactly
 * `propose: <specName> <version> (`, its body holds exactly one line that begins with
 * `Spec revision:` and that line names the candidate's revision (`sameRevision`), the
 * spec file at the PR's head commit (`headRefOid`, read with `gh api …/contents`) has
 * exactly that revision, and its review decision is `APPROVED`. When more than one open
 * PR matches, every one of them is weighed and the least favourable answer stands, so
 * no PR can turn another's red or pending check green. Every `gh` call carries a
 * `maxBuffer` that holds a full answer.
 */
import { sameRevision, specRevision } from "@crewhaus/ir/policy";
import { runToEnd } from "@crewhaus/tool-safety/run-to-end";
import { type PrCheckReader, type PrCheckState, rollupConclusion } from "./approval-gate";

/** The most open proposal PRs read. */
export const PR_WITNESS_LIMIT = 100;

/**
 * The most a `gh pr list` answer may hold: every listed PR with a 64 KiB body, each
 * byte escaped as JSON may escape it, and room for the other fields.
 */
export const PR_LIST_MAX_BUFFER = PR_WITNESS_LIMIT * 64 * 1024 * 6 + 1024 * 1024;

/** The most a `gh api …/contents` answer may hold: a spec file, base64-encoded. */
export const PR_CONTENT_MAX_BUFFER = 16 * 1024 * 1024;

/** How this reader runs `gh` and `git`; tests inject one. */
export type GhSpawn = (
  command: string,
  args: readonly string[],
  options: {
    readonly encoding: "utf-8";
    readonly maxBuffer?: number;
    readonly env?: NodeJS.ProcessEnv;
  },
) => { readonly status: number | null; readonly stdout: unknown };

/** The real one. An answer longer than `maxBuffer` is no answer. */
const runGh: GhSpawn = (command, args, options) => {
  const ran = runToEnd({
    cmd: [command, ...args],
    ...(options.env === undefined ? {} : { env: options.env }),
    timeoutMs: Number.POSITIVE_INFINITY,
    maxOutputBytes: options.maxBuffer ?? 1024 * 1024,
  });
  return { status: ran.truncated ? null : ran.exitCode, stdout: ran.stdout };
};

/** A git commit id: what a PR's head is read at. */
const OID_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

/** One segment of a path a contents read may name: plain characters, nothing a URL reads. */
const SEGMENT_RE = /^[A-Za-z0-9._@+ -]+$/;

/** A repo-relative path a contents read may name: segments, no `..`, no leading slash. */
function contentsPathOf(specPath: string): string | undefined {
  const segments = specPath.split("/");
  if (
    specPath === "" ||
    specPath.startsWith("/") ||
    segments.some((s) => s === "." || s === ".." || !SEGMENT_RE.test(s))
  ) {
    return undefined;
  }
  return segments.map((s) => encodeURIComponent(s)).join("/");
}

/** The spec revision at a PR's head commit, or `undefined` when it cannot be read. */
function headRevisionOf(spawn: GhSpawn, specPath: string, oid: unknown): string | undefined {
  if (typeof oid !== "string" || !OID_RE.test(oid)) return undefined;
  const path = contentsPathOf(specPath);
  if (path === undefined) return undefined;
  const read = spawn(
    "gh",
    ["api", `repos/{owner}/{repo}/contents/${path}?ref=${oid}`, "--jq", ".content"],
    { encoding: "utf-8", maxBuffer: PR_CONTENT_MAX_BUFFER, env: process.env },
  );
  if (read.status !== 0 || typeof read.stdout !== "string") return undefined;
  const encoded = read.stdout.replace(/\s+/g, "");
  if (encoded === "" || !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded)) return undefined;
  return specRevision(Buffer.from(encoded, "base64").toString("utf8"));
}

type ListedPr = {
  readonly number: number;
  readonly url: string;
  readonly headRefName?: string;
  readonly headRefOid?: string;
  readonly title?: string;
  readonly body?: string;
  readonly isCrossRepository?: boolean;
  readonly reviewDecision?: string | null;
  readonly statusCheckRollup?: Array<{ conclusion?: string; state?: string }>;
};

/** The line prefix `crewhaus propose` writes the proposed spec's revision under. */
export const SPEC_REVISION_LINE = "Spec revision:";

/** The revision a PR body names: the value of its one `Spec revision:` line, or
 *  `undefined` when the body has no such line or more than one. */
export function specRevisionOfBody(body: unknown): string | undefined {
  if (typeof body !== "string") return undefined;
  const lines = body.split(/\r?\n/).filter((l) => l.startsWith(SPEC_REVISION_LINE));
  if (lines.length !== 1) return undefined;
  return (lines[0] as string).slice(SPEC_REVISION_LINE.length).trim();
}

/** Whether `pr` is a proposal PR for exactly this spec, version and spec revision, from
 *  a branch of this repository: a `propose/` head, a title that begins with
 *  `propose: <specName> <version> (`, and a body whose one `Spec revision:` line names
 *  `specHash`. An absent `isCrossRepository` is not taken as `false`, and a malformed
 *  or empty `specHash` matches no PR. */
export function isProposalPrFor(
  pr: {
    readonly headRefName?: unknown;
    readonly title?: unknown;
    readonly body?: unknown;
    readonly isCrossRepository?: unknown;
  },
  specName: string,
  version: string,
  specHash: string,
): boolean {
  return (
    pr.isCrossRepository === false &&
    typeof pr.headRefName === "string" &&
    pr.headRefName.startsWith("propose/") &&
    typeof pr.title === "string" &&
    pr.title.startsWith(`propose: ${specName} ${version} (`) &&
    sameRevision(specRevisionOfBody(pr.body), specHash)
  );
}

type Conclusion = PrCheckState["conclusion"];

/** Least favourable first: the order in which several matching PRs are weighed. */
const RANK: Readonly<Record<Conclusion, number>> = {
  failure: 0,
  pending: 1,
  none: 2,
  success: 3,
};

/** One matching PR's answer: its rollup when it is approved, otherwise no witness. */
function conclusionOf(pr: ListedPr): Conclusion {
  if (pr.reviewDecision !== "APPROVED") return "none";
  // Fail-closed rollup: only an all-SUCCESS (>=1 check) rollup is a witness.
  return rollupConclusion(Array.isArray(pr.statusCheckRollup) ? pr.statusCheckRollup : []);
}

/**
 * Read a proposal PR's rollup check state via `gh` (argv array, no shell). Any gh
 * failure or absence resolves to `conclusion: "none"` (no witness), never a throw:
 * a missing gh withholds the PR witness without failing the command.
 * `GITHUB_TOKEN`/`GH_TOKEN` in the environment authenticates gh.
 */
export function readPrCheckViaGh(
  query: {
    readonly specName: string;
    readonly env: string;
    readonly version: string;
    readonly specHash: string;
    /** The spec file's path in the repository, as a proposal writes it. Absent: no witness. */
    readonly specPath?: string | undefined;
  },
  spawn: GhSpawn = runGh,
): Awaited<ReturnType<PrCheckReader>> {
  const specPath = query.specPath;
  if (specPath === undefined) return { conclusion: "none" };
  try {
    const list = spawn(
      "gh",
      [
        "pr",
        "list",
        "--state",
        "open",
        "--search",
        "head:propose/",
        "--json",
        "number,url,headRefName,headRefOid,title,body,isCrossRepository,reviewDecision,statusCheckRollup",
        "--limit",
        String(PR_WITNESS_LIMIT),
      ],
      { env: process.env, encoding: "utf-8", maxBuffer: PR_LIST_MAX_BUFFER },
    );
    if (list.status !== 0 || typeof list.stdout !== "string") return { conclusion: "none" };
    const parsed = JSON.parse(list.stdout) as unknown;
    if (!Array.isArray(parsed)) return { conclusion: "none" };
    // Title and body bind the witness to the exact spec, version and revision, and the
    // spec at the PR's head commit must be that revision; every match is weighed.
    const matches = (parsed as ListedPr[]).filter(
      (p) =>
        p !== null &&
        typeof p === "object" &&
        isProposalPrFor(p, query.specName, query.version, query.specHash) &&
        sameRevision(headRevisionOf(spawn, specPath, p.headRefOid), query.specHash),
    );
    let worst: { pr: ListedPr; conclusion: Conclusion } | undefined;
    for (const pr of matches) {
      const conclusion = conclusionOf(pr);
      if (worst === undefined || RANK[conclusion] < RANK[worst.conclusion]) {
        worst = { pr, conclusion };
      }
    }
    if (worst === undefined) return { conclusion: "none" };
    return { conclusion: worst.conclusion, prNumber: worst.pr.number, url: worst.pr.url };
  } catch {
    return { conclusion: "none" };
  }
}

/**
 * The spec file's path in its repository, as `crewhaus propose` writes it: the harness
 * folder's prefix in the repository (`git rev-parse --show-prefix`) and the spec's file
 * name. `undefined` when git cannot say.
 */
export function repoSpecPath(
  harnessDir: string,
  specFile = "crewhaus.yaml",
  spawn: GhSpawn = runGh,
): string | undefined {
  try {
    const read = spawn("git", ["-C", harnessDir, "rev-parse", "--show-prefix"], {
      encoding: "utf-8",
      env: process.env,
    });
    if (read.status !== 0 || typeof read.stdout !== "string") return undefined;
    const prefix = read.stdout.trim();
    return `${prefix}${specFile}`;
  } catch {
    return undefined;
  }
}
