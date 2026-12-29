/**
 * Why a change to a record was not written, in words any answer or receipt may hold. A
 * receipt is read by everyone who may read the harness, so the words name no folder of the
 * computer it is on and no process; the raw text is kept beside them for the log of the
 * head that made the change.
 */
import { RecordsBusyError } from "./io";

/** `detail` is the raw text: for the head's own log, and for nothing else. */
export type WriteTrouble = { readonly reason: string; readonly detail?: string };

/** What a change was made to, in the words its trouble is told in. */
export type TroubleWords = {
  /** Another process holds the record's lock. */
  readonly held: string;
  /** The folder cannot be written; the system's own code follows it. */
  readonly folder: string;
  readonly other: string;
};

const HOME_WORDS: TroubleWords = {
  held: "Home's connections are in use. Try again.",
  folder: "Home's connections folder cannot be written",
  other: "Home's connections could not be changed.",
};

export const BINDINGS_WORDS: TroubleWords = {
  held: "The harness's bindings are in use. Try again.",
  folder: "The harness's bindings cannot be written",
  other: "The harness's bindings could not be changed.",
};

export const EVENTS_WORDS: TroubleWords = {
  held: "The harness's project log is in use, so this is not in it.",
  folder: "The harness's project log cannot be written",
  other: "The harness's project log could not be written.",
};

export const USAGE_WORDS: TroubleWords = {
  held: "The harness's usage file record is in use. Try again.",
  folder: "The harness's usage file record cannot be written",
  other: "The harness's usage file record could not be changed.",
};

/** First consumers: the operator record's writer here, and control-service's retire. */
export const OPERATOR_WORDS: TroubleWords = {
  held: "The harness's operator record is in use. Try again.",
  folder: "The harness's operator record cannot be written",
  other: "The harness's operator record could not be changed.",
};

/** The system's codes that say a place cannot be written, whatever the change is. */
const NOT_WRITABLE: ReadonlySet<unknown> = new Set(["EACCES", "EPERM", "EROFS", "ENOSPC"]);

/**
 * `err` is what was thrown, or the refusal of a folder or a file that was answered.
 *
 * First consumers: the writers here, and control-service's retire.
 */
export function troubleOf(err: unknown, words: TroubleWords): WriteTrouble & { detail: string } {
  const { code, reason, message } = Object(err) as Readonly<Record<string, unknown>>;
  const why = NOT_WRITABLE.has(code)
    ? String(code)
    : code === "permission-denied"
      ? "permission denied"
      : undefined;
  return {
    reason:
      err instanceof RecordsBusyError
        ? words.held
        : why !== undefined
          ? `${words.folder} (${why}).`
          : words.other,
    detail: String(reason ?? message ?? err),
  };
}

/**
 * Why Home's connections could not be changed: another process holds them, their folder
 * cannot be written, or anything else.
 *
 * First consumers: the connection writers here, and `@crewhaus/github-app`'s record of the
 * tokens Home issued.
 */
export const connectionsTrouble = (err: unknown): WriteTrouble => troubleOf(err, HOME_WORDS);

/**
 * Give the raw text of a write that was not made to the head's own log, when it has one.
 *
 * First consumers: control-service's connection commands, and `@crewhaus/github-app`.
 */
export function warnTrouble(wrote: object, onWarn?: (message: string) => void): void {
  const { reason, detail } = wrote as Partial<WriteTrouble>;
  if (detail !== undefined) onWarn?.(`${reason} ${detail}`);
}
