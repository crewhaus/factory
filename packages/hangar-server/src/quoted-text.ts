/**
 * The words a conversation leaves in a harness's other files: what a person wrote beside a
 * rating, and the cases mined from a session. They go with the conversation they are from, on
 * the route that lists them and in the raw file alike (`people-marks.ts` {@link quotedTextOf}).
 */
import { type ReviewOrigin, quotedConversationOf } from "@crewhaus/feedback-distill";
import { currentRequestAccess } from "./access";
import { MAX_JSONL_BYTES } from "./constants";
import { HttpError } from "./http";
import { readTextCapped } from "./jsonl";
import { type M3Context, requirePermission } from "./m3";
import { type TextHidden, quotedTextOf } from "./people-marks";

/** The folders those files are in, under the harness, and which conversation a record is of. */
const QUOTING_FOLDERS: ReadonlyArray<{
  readonly segments: readonly string[];
  readonly sessionOf: (record: Readonly<Record<string, unknown>>) => unknown;
}> = [
  {
    segments: [".crewhaus", "feedback"],
    // A rating by itself, or in the event a session's log would hold it in.
    sessionOf: ({ kind, payload, sessionId }) =>
      kind === "user_feedback"
        ? (payload as { readonly sessionId?: unknown } | null | undefined)?.sessionId
        : sessionId,
  },
  {
    segments: [".crewhaus", "datasets", "_quarantine"],
    sessionOf: (record) => minedFrom(record["metadata"]),
  },
];

/** What a list that quotes conversations asks of its rows, for this request's caller. */
export type QuotedTextIn = {
  /** Why the text of a row that quotes `session` is left out ({@link quotedTextOf}). */
  hidden(session: unknown): TextHidden | undefined;
  /**
   * The answer's note, and whether a row that was left out may have used no private profile
   * notes, which the note says then. Asked once every row was.
   */
  said(note: string | null): { readonly note: string | null; readonly unsure: boolean };
};

/** Whether a row's text reaches this request's caller, and why not ({@link quotedTextOf}). */
export function quotedTextIn(ctx: M3Context): QuotedTextIn {
  const { entry, harnessDir } = ctx;
  if (entry === null || harnessDir === null) {
    return { hidden: () => ["people"], said: (note) => ({ note, unsure: false }) };
  }
  const quoted = quotedTextOf(
    { hangarRoot: ctx.hangarRoot ?? "", now: ctx.now },
    currentRequestAccess(),
    { id: entry.id, dir: harnessDir },
    ctx.authorize("h.read.content").allow,
  );
  return {
    hidden: (session) => quoted.hidden(typeof session === "string" ? session : undefined),
    said(note) {
      const unsure = quoted.unsure();
      if (unsure === null) return { note, unsure: false };
      return { note: note === null ? unsure : `${note}. ${unsure}`, unsure: true };
    },
  };
}

/** The conversation a mined case was taken from, by what its metadata says. */
export function minedFrom(metadata: unknown): string | undefined {
  const origin = metadata as ReviewOrigin | undefined;
  return quotedConversationOf({
    kind: "quarantine",
    sourceRef: {},
    ...(origin !== undefined ? { origin } : {}),
  })?.session;
}

/** Whether a path is a `.jsonl` file directly in `folder`, in any case. */
function isFileIn(folder: readonly string[], path: readonly string[]): boolean {
  const lower = path.map((segment) => segment.toLowerCase());
  return (
    lower.length === folder.length + 1 &&
    folder.every((segment, i) => segment === lower[i]) &&
    (lower[folder.length] as string).endsWith(".jsonl")
  );
}

/**
 * Refuse a raw file of ratings or of mined cases, as asked for or as it really is once every
 * link is followed, unless this caller gets the text of every record in it: 403 without
 * `h.read.content`, and `people_withheld` when one of them is of a conversation kept from them.
 * A line that does not parse, and a file too large to read whole, may be of any. No line is
 * judged where nothing is kept from this caller.
 *
 * `read` is what was read of the file at `path`, and what is answered: it is judged itself.
 * Where it is only the beginning of the file, the rest is read too, and that read has to begin
 * with it; one that does not, or finds nothing, is of another file than the one answered.
 */
export function refuseQuotedText(
  ctx: M3Context,
  paths: readonly (readonly string[])[],
  path: string,
  read: { readonly text: string; readonly truncated: boolean },
): void {
  const folder = QUOTING_FOLDERS.find(({ segments }) =>
    paths.some((each) => isFileIn(segments, each)),
  );
  if (folder === undefined) return;
  requirePermission(ctx, "h.read.content");
  const { hidden } = quotedTextIn(ctx);
  if (hidden(undefined) === undefined) return;
  const kept = (line: string): boolean => {
    if (line.trim() === "") return false;
    try {
      const record = JSON.parse(line) as Readonly<Record<string, unknown>> | null;
      return record === null || hidden(folder.sessionOf(record)) !== undefined;
    } catch {
      return true;
    }
  };
  const shows = (text: string): boolean => !text.split("\n").some(kept);
  if (!read.truncated) {
    if (shows(read.text)) return;
  } else {
    const file = readTextCapped(path, MAX_JSONL_BYTES);
    // A character cut in two at the end of the first read is another one in the second.
    const begins = file.text.startsWith(read.text.replace(/\uFFFD+$/, ""));
    if (!file.truncated && file.text !== "" && begins && shows(file.text)) return;
  }
  throw new HttpError(
    403,
    "This file quotes a conversation that is kept from you, so it isn't shown here.",
    { code: "forbidden", reason: "people_withheld", hidden: ["people"] },
  );
}
