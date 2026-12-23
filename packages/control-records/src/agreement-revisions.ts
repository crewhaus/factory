/**
 * A harness's agreement revisions: one row each time a commit changes what the agreement
 * reads (its permissions, repositories, budget, schedule, tools or intent). A row holds ids,
 * revisions and row names only: never a setting's value or any spec text.
 *
 * `.crewhaus/run/control/agreement-revisions.jsonl`, on no machine.
 */
import { join } from "node:path";
import { isStoredActor } from "@crewhaus/control-contract";
import { type AppendAnswer, append } from "./ledger";
import { type Ledger, controlPaths, harnessLedger } from "./paths";

const AGREEMENT_REVISIONS_VERSION = 1;

/** One agreement revision, as a writer hands it in; the version is stamped on write. */
export type AgreementRevisionRow = {
  readonly at: string;
  /** This row's place in the harness's list, from 1. */
  readonly rev: number;
  /** The spec revision the commit wrote. */
  readonly specRev: string;
  /** The agreement rows the commit changed. */
  readonly rows: readonly string[];
  /** The policy revision of the committed spec, or `null` when it does not lower. */
  readonly policyRevision: string | null;
  /** Who committed it, as a stored actor, or `null` for a process. */
  readonly actor: string | null;
  /** The receipt it was committed under, when there is one. */
  readonly cmd: string | null;
};

/**
 * The ledger's file, relative to the harness.
 *
 * First consumers: the creation engine's agreement-revisions hook, which counts rows.
 */
export function agreementRevisionsFileOf(harnessDir: string): string {
  return join(controlPaths(harnessDir).controlDir, "agreement-revisions.jsonl");
}

/** The agreement revisions of a harness. */
function agreementRevisionsLedger(harnessDir: string): Ledger {
  return harnessLedger(harnessDir, { file: agreementRevisionsFileOf(harnessDir) });
}

const ROW_ID_RE = /^[a-z][a-z0-9:._-]{0,120}$/;
const REV_RE = /^[A-Za-z0-9:_.-]{1,200}$/;
const RECEIPT_RE = /^[a-z]{3}_[0-9a-hjkmnp-tv-z]{26}$/;

/** Why a row may not be written, or `undefined` when it may. */
function agreementRevisionProblem(row: AgreementRevisionRow): string | undefined {
  if (!Number.isInteger(row.rev) || row.rev < 1) return "a revision counts from 1";
  if (!REV_RE.test(row.specRev)) return "the spec revision is not one";
  if (
    !Array.isArray(row.rows) ||
    row.rows.length === 0 ||
    !row.rows.every((r) => ROW_ID_RE.test(r))
  ) {
    return "a revision names the rows it changed";
  }
  if (row.policyRevision !== null && !REV_RE.test(row.policyRevision))
    return "the policy revision is not one";
  if (row.actor !== null && !isStoredActor(row.actor)) return "the actor is not a stored actor";
  if (row.cmd !== null && !RECEIPT_RE.test(row.cmd)) return "the receipt is not one";
  return undefined;
}

/**
 * Append one revision. A row with a problem is refused and nothing is written.
 *
 * First consumers: the creation engine's agreement-revisions hook, registered by Home and
 * the CLI.
 */
export function appendAgreementRevision(
  harnessDir: string,
  row: AgreementRevisionRow,
): AppendAnswer {
  const problem = agreementRevisionProblem(row);
  if (problem !== undefined) throw new Error(`control-records: ${problem}`);
  return append(agreementRevisionsLedger(harnessDir), { v: AGREEMENT_REVISIONS_VERSION, ...row });
}
