import { docxPlainText, readDocx } from "./lib/docx";
/**
 * `@crewhaus/tool-docs/readers`: PDF, DOCX and calendar text, bytes in and text out. Pure:
 * no filesystem, no network and no subprocess, here or in any module these reach, so a
 * caller decides where the bytes come from and how much of them it reads.
 *
 * An encrypted PDF is refused with {@link PdfEncryptedError}; a caller tells it apart by
 * the class. Every other unreadable document throws the reader's own error.
 */
import { parseComponents, readEvents } from "./lib/ical";
import { DEFAULT_PDF_LIMITS, PdfEncryptedError, type PdfLimits, parsePdf } from "./lib/pdf";
import { extractDocumentText } from "./lib/pdf-text";
import { ZipArchive } from "./lib/zip";

export { PdfEncryptedError, PdfError, PdfFilterError } from "./lib/pdf";
export { CalendarError } from "./lib/ical";
export { ZipError } from "./lib/zip";

/** What a reader answers: the text, cut at `maxChars` when it says so. */
export type ReaderText = { readonly text: string; readonly truncated: boolean };

function cut(text: string, maxChars: number): ReaderText {
  return text.length > maxChars
    ? { text: text.slice(0, Math.max(0, maxChars)), truncated: true }
    : { text, truncated: false };
}

/** A PDF's text layer, page by page, one blank line between pages. */
export function pdfText(
  bytes: Uint8Array,
  opts: { readonly maxChars: number; readonly limits?: PdfLimits },
): ReaderText {
  const doc = parsePdf(bytes, opts.limits ?? DEFAULT_PDF_LIMITS);
  if (doc.encrypted) {
    throw new PdfEncryptedError(
      "this pdf is encrypted; text extraction is refused rather than guessed",
    );
  }
  const numbers = doc.pages().map((_, i) => i + 1);
  const read = extractDocumentText(doc, numbers, opts.maxChars);
  const text = read.pages
    .map((p) => p.text)
    .filter((t) => t.trim() !== "")
    .join("\n\n");
  const out = cut(text, opts.maxChars);
  return { text: out.text, truncated: out.truncated || read.truncated };
}

/** A DOCX's paragraphs, one per line, tables as tab-separated rows. */
export function docxText(bytes: Uint8Array, opts: { readonly maxChars: number }): ReaderText {
  return cut(docxPlainText(readDocx(ZipArchive.open(bytes))), opts.maxChars);
}

const ICS_MAX_DEPTH = 8;
const ICS_MAX_LINES = 200_000;

/** A calendar's events: each one's summary, when, where and description. */
export function icsText(text: string, opts: { readonly maxChars: number }): ReaderText {
  const { events, calendarNames } = readEvents(parseComponents(text, ICS_MAX_DEPTH, ICS_MAX_LINES));
  const lines: string[] = calendarNames.map((name) => `Calendar: ${name}`);
  for (const event of events) {
    const when = [event.start?.iso ?? event.start?.raw, event.end?.iso ?? event.end?.raw]
      .filter((v) => v !== undefined)
      .join(" to ");
    lines.push(
      [
        event.summary ?? "(no summary)",
        ...(when !== "" ? [`When: ${when}`] : []),
        ...(event.location !== undefined ? [`Where: ${event.location}`] : []),
        ...(event.description !== undefined ? [event.description] : []),
      ].join("\n"),
    );
  }
  return cut(lines.join("\n\n"), opts.maxChars);
}
