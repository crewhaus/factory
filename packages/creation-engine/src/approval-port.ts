/**
 * Writing what an owner approved of a creator's settings: the port both heads lend the
 * control service. The edits come from the rows frozen when the owner was asked, and the
 * commit is refused when the spec is not the one they were chosen for.
 */
import { join } from "node:path";
import type { SpecEdit } from "@crewhaus/spec-patch";
import { type WriterId, commitSpec } from "@crewhaus/spec-patch/commit";
import { approvalEditsFor } from "./approval";
import type { GenerateIssue } from "./generation";

const SPEC_FILE = "crewhaus.yaml";

/** The part of a decision this reads: what was asked, and who decided it. */
export type ApprovalDecision = {
  readonly subject: {
    readonly crs: string;
    readonly specRev: string;
    readonly rowsDigest: string;
  };
  readonly decidedByPrincipal?: string;
};

type Stale = { readonly state: "stale"; readonly reason: string };
type Refused = { readonly state: "refused"; readonly reason: string };
/** The folder or the frozen settings cannot be read or written now. Nothing was decided by it. */
type Unwritable = { readonly state: "unwritable"; readonly reason: string };
type Done = { readonly state: "applied" } | Stale | Refused | Unwritable;

export type AgreementCommitPort = {
  readonly read: (
    harnessDir: string,
    row: ApprovalDecision,
  ) => Promise<{ readonly state: "ready" } | Done>;
  readonly commit: (harnessDir: string, row: ApprovalDecision) => Promise<Done>;
};

/**
 * The port over `<hangarRoot>/creation`. `check` is Home's placeholder check, run over the
 * text a grant would write, so a hidden value's placeholder is never committed.
 */
export function agreementCommitPort(opts: {
  readonly hangarRoot: string;
  readonly writer: WriterId;
  readonly check: (before: string, after: string) => readonly GenerateIssue[];
}): AgreementCommitPort {
  const root = join(opts.hangarRoot, "creation");
  const look = (harnessDir: string, row: ApprovalDecision) => {
    const { yaml: _, ...read } = approvalEditsFor(root, row.subject, harnessDir);
    return read;
  };
  const write = async (
    harnessDir: string,
    row: ApprovalDecision,
    edits: readonly SpecEdit[],
  ): Promise<Done> => {
    const wrote = await commitSpec(
      { specPath: join(harnessDir, SPEC_FILE) },
      { kind: "edits", edits },
      {
        expectedRev: row.subject.specRev,
        writer: opts.writer,
        actor: {
          kind: "person",
          ...(row.decidedByPrincipal !== undefined ? { by: row.decidedByPrincipal } : {}),
        },
        validate: async (after, { before }) => {
          const [first] = opts.check(before ?? "", after);
          return first === undefined
            ? { ok: true }
            : { ok: false, reason: first.message, paths: [first.path.join(".")] };
        },
      },
    ).catch((err: unknown) => ({
      // A lock that is held, or a file that cannot be opened: the next try may do it.
      ok: false as const,
      code: "unwritable" as const,
      reason: err instanceof Error ? err.message : String(err),
    }));
    if (wrote.ok) return { state: "applied" };
    // A conflict may be this same approval, written by a process that died before it said so.
    const now = look(harnessDir, row);
    if (now.state !== "ready") return now;
    // Still the spec it was chosen for, so another try may write it: another writer held the
    // file for a moment, or it could not be written. Anything else is the spec's own refusal.
    const later = wrote.code === "unwritable" || wrote.code === "conflict";
    return { state: later ? "unwritable" : "refused", reason: wrote.reason };
  };
  return {
    read: async (harnessDir, row) => {
      const found = look(harnessDir, row);
      return found.state === "ready" ? { state: "ready" } : found;
    },
    commit: async (harnessDir, row) => {
      const found = look(harnessDir, row);
      return found.state === "ready" ? write(harnessDir, row, found.edits) : found;
    },
  };
}
