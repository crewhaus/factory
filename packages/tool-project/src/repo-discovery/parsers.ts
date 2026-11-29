/**
 * The document readers discovery reads uploads with: PDF, DOCX and `.ics` text through
 * tool-docs' pure readers, registered with tool-document-ingest's `registerDocumentParser`.
 *
 * Registering is idempotent and never replaces a parser already registered for an
 * extension, so an operator's own parser wins. In a process that registers them,
 * `IngestDocument` reads these formats too.
 */
import { readFileSync } from "node:fs";
import { docxText, icsText, pdfText } from "@crewhaus/tool-docs/readers";
import {
  type DocumentParser,
  hasDocumentParser,
  registerDocumentParser,
} from "@crewhaus/tool-document-ingest";

const PARSERS: Readonly<Record<string, DocumentParser>> = {
  ".pdf": (path, { maxBytes }) => ({
    content: pdfText(new Uint8Array(readFileSync(path)), { maxChars: maxBytes }).text,
  }),
  ".docx": (path, { maxBytes }) => ({
    content: docxText(new Uint8Array(readFileSync(path)), { maxChars: maxBytes }).text,
  }),
  ".ics": (path, { maxBytes }) => ({
    content: icsText(readFileSync(path, "utf8"), { maxChars: maxBytes }).text,
  }),
};

/** Register the PDF, DOCX and calendar readers where no parser is registered yet. */
export function registerProjectReaders(): void {
  for (const [ext, parser] of Object.entries(PARSERS)) {
    if (!hasDocumentParser(ext)) registerDocumentParser(ext, parser);
  }
}
