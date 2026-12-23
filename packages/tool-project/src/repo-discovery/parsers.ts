/**
 * The document readers discovery reads uploads with: PDF, DOCX and `.ics` text through
 * tool-docs' pure readers, as a table discovery hands to `readDocument`.
 *
 * The table is discovery's own: it is passed with each read and never registered, so
 * discovery never changes which formats a harness's `IngestDocument` can read.
 *
 * Each reader opens its file contained in the folder, without following a link at the
 * leaf, and reads at most one byte past its cap: a file that grew past the cap after it
 * was measured is refused as too large, never read whole.
 */
import { docxText, icsText, pdfText } from "@crewhaus/tool-docs/readers";
import { type DocumentParser, DocumentTooLargeError } from "@crewhaus/tool-document-ingest";
import { openForReadSync } from "@crewhaus/tool-safety/fs";

let observeBytes: ((count: number) => void) | undefined;

/** Test seam: told how many bytes each table reader received. */
export function _observeProjectReaderBytesForTest(
  next: ((count: number) => void) | undefined,
): void {
  observeBytes = next;
}

/** The file's bytes, read contained and bounded: at most `maxBytes + 1`. */
function boundedBytes(
  path: string,
  options: { readonly maxBytes: number; readonly root?: string },
): Uint8Array {
  if (options.root === undefined) {
    throw new Error("the reader was not told which folder the file is in");
  }
  const read = openForReadSync(options.root, path, {
    maxBytes: options.maxBytes + 1,
    followLeafSymlink: false,
  });
  if (!read.ok) throw new Error(read.reason);
  observeBytes?.(read.bytes.length);
  if (read.bytes.length > options.maxBytes) throw new DocumentTooLargeError(options.maxBytes);
  return new Uint8Array(read.bytes);
}

/** The PDF, DOCX and calendar readers, by extension. */
export const PROJECT_PARSERS: ReadonlyMap<string, DocumentParser> = new Map<string, DocumentParser>(
  [
    [
      ".pdf",
      (path, options) => ({
        content: pdfText(boundedBytes(path, options), { maxChars: options.maxBytes }).text,
      }),
    ],
    [
      ".docx",
      (path, options) => ({
        content: docxText(boundedBytes(path, options), { maxChars: options.maxBytes }).text,
      }),
    ],
    [
      ".ics",
      (path, options) => ({
        content: icsText(new TextDecoder().decode(boundedBytes(path, options)), {
          maxChars: options.maxBytes,
        }).text,
      }),
    ],
  ],
);
