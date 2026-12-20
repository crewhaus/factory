/**
 * Writing what an owner approved of a creator's settings: the port both heads lend the
 * control service. The edits come from the rows frozen when the owner was asked, and the
 * commit is refused when the spec is not the one they were chosen for.
 *
 * The spec stays the session's own file through it: the commit runs under the session's lease,
 * and the bytes it writes are recorded before and after, as a generate records its own.
 */
import { realpathSync } from "node:fs";
import { join } from "node:path";
import type { SpecEdit } from "@crewhaus/spec-patch";
import { type WriterId, commitSpec } from "@crewhaus/spec-patch/commit";
import { approvalEditsFor } from "./approval";
import type { GenerateIssue } from "./generation";
import { fileDigest } from "./session/harness-folder";
import {
  SessionError,
  digestOf,
  isHeld,
  ownsBytes,
  readResources,
  recordResource,
  sessionExists,
  underLease,
} from "./session/store";

const SPEC_FILE = "crewhaus.yaml";

/** The spec in a harness folder, by the real path a session records it under. */
function specIn(harnessDir: string): string {
  try {
    return join(realpathSync(harnessDir), SPEC_FILE);
  } catch {
    return join(harnessDir, SPEC_FILE);
  }
}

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
  /** A test seam: runs once the new bytes are recorded, before they are written. */
  readonly afterRecord?: () => void;
  /** A test seam: runs once they are written, before they are recorded finished. */
  readonly afterCommit?: () => void;
}): AgreementCommitPort {
  const root = join(opts.hangarRoot, "creation");
  const look = (harnessDir: string, row: ApprovalDecision) => {
    const { yaml: _, ...read } = approvalEditsFor(root, row.subject, harnessDir);
    return read;
  };
  /**
   * The session's row for this spec, while the file holds bytes the session recorded. One in a
   * folder a cleanup let go is the person's: a grant writes it and the session stays as it is.
   */
  const ownSpec = (crs: string, path: string) => {
    const row = sessionExists(root, crs)
      ? readResources(root, crs).find((r) => r.kind === "spec-file" && r.path === path && isHeld(r))
      : undefined;
    return ownsBytes(row, fileDigest(path)) ? row : undefined;
  };
  /** Record that the spec holds what the session last set out to write there. */
  const settle = (crs: string, path: string): void => {
    const row = ownSpec(crs, path);
    const sha256 = fileDigest(path);
    if (row === undefined || sha256 === undefined) return;
    if (row.state === "finished" && row.sha256 === sha256) return;
    recordResource(root, crs, { kind: "spec-file", path, sha256, state: "finished" });
  };
  const write = async (
    harnessDir: string,
    row: ApprovalDecision,
    edits: readonly SpecEdit[],
  ): Promise<Done> => {
    const { crs } = row.subject;
    const specPath = specIn(harnessDir);
    const own = ownSpec(crs, specPath) !== undefined;
    const wrote = await commitSpec(
      { specPath },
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
          if (first !== undefined) {
            return { ok: false, reason: first.message, paths: [first.path.join(".")] };
          }
          if (own) {
            recordResource(root, crs, {
              kind: "spec-file",
              path: specPath,
              sha256: digestOf(after),
              replaces: digestOf(before ?? ""),
              state: "created",
            });
            opts.afterRecord?.();
          }
          return { ok: true };
        },
      },
    ).catch((err: unknown) => ({
      // A lock that is held, or a file that cannot be opened: the next try may do it.
      ok: false as const,
      code: "unwritable" as const,
      reason: err instanceof Error ? err.message : String(err),
    }));
    if (wrote.ok) {
      opts.afterCommit?.();
      settle(crs, specPath);
      return { state: "applied" };
    }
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
      const { crs } = row.subject;
      const once = async (): Promise<Done> => {
        const found = look(harnessDir, row);
        if (found.state === "ready") return write(harnessDir, row, found.edits);
        // Written by a process that died before it recorded so.
        if (found.state === "applied") settle(crs, specIn(harnessDir));
        return found;
      };
      // A setup whose records are gone has no file left to keep count of.
      if (!sessionExists(root, crs)) return once();
      try {
        const what = "writing what the owner approved";
        return await underLease(root, crs, { what, state: "any" }, once);
      } catch (err) {
        if (!(err instanceof SessionError)) throw err;
        return { state: "unwritable", reason: err.message };
      }
    },
  };
}
