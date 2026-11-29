import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { samplePdf, textPageContent } from "./fixtures";
import { writeDocx } from "./lib/docx";
import { writeCalendar } from "./lib/ical";
import { PdfEncryptedError, PdfFilterError, docxText, icsText, pdfText } from "./readers";

describe("pdfText", () => {
  test("reads a page's text layer", () => {
    const bytes = samplePdf({
      pages: [{ content: textPageContent(["Release notes", "Fixed the dates"]) }],
    });
    const read = pdfText(bytes, { maxChars: 10_000 });
    expect(read.text).toContain("Release notes");
    expect(read.text).toContain("Fixed the dates");
    expect(read.truncated).toBe(false);
  });

  test("an encrypted document throws PdfEncryptedError, a PdfFilterError", () => {
    const bytes = samplePdf({ pages: [{ content: textPageContent(["x"]) }], encrypted: true });
    let thrown: unknown;
    try {
      pdfText(bytes, { maxChars: 100 });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(PdfEncryptedError);
    expect(thrown).toBeInstanceOf(PdfFilterError);
    expect((thrown as Error).message).toMatch(/encrypted/);
  });

  test("maxChars cuts the text and says so", () => {
    const bytes = samplePdf({
      pages: [{ content: textPageContent(["A long line of release notes"]) }],
    });
    const read = pdfText(bytes, { maxChars: 6 });
    expect(read.text.length).toBeLessThanOrEqual(6);
    expect(read.truncated).toBe(true);
  });
});

describe("docxText and icsText", () => {
  test("a DOCX's paragraphs, and its cut", () => {
    const bytes = writeDocx([
      { type: "heading", text: "Onboarding" },
      { type: "paragraph", text: "Ask for a laptop on day one." },
    ]);
    expect(docxText(bytes, { maxChars: 1000 })).toEqual({
      text: "Onboarding\nAsk for a laptop on day one.",
      truncated: false,
    });
    expect(docxText(bytes, { maxChars: 4 })).toEqual({ text: "Onbo", truncated: true });
  });

  test("a calendar's summaries and times", () => {
    const text = writeCalendar(
      [
        {
          uid: "a@example.invalid",
          summary: "Release review",
          start: "2026-12-01T15:00:00Z",
          end: "2026-12-01T16:00:00Z",
          location: "Room 2",
        },
      ],
      { stamp: "2026-11-28T00:00:00Z", calendarName: "Team" },
    );
    const read = icsText(text, { maxChars: 1000 });
    expect(read.text).toContain("Release review");
    expect(read.text).toContain("2026-12-01T15:00:00");
    expect(read.text).toContain("Where: Room 2");
    expect(icsText(text, { maxChars: 5 }).truncated).toBe(true);
  });
});

describe("the readers stay pure", () => {
  test("readers.ts and every module it reaches import no fs, child_process or net", () => {
    const seen = new Set<string>();
    const forbidden: string[] = [];
    const walk = (file: string): void => {
      if (seen.has(file)) return;
      seen.add(file);
      const text = readFileSync(file, "utf8");
      for (const m of text.matchAll(/(?:import|export)[^"']*?from\s+["']([^"']+)["']/g)) {
        const spec = m[1] as string;
        if (/^(?:node:)?(?:fs|child_process|net)(?:\/|$)/.test(spec))
          forbidden.push(`${file}: ${spec}`);
        if (spec.startsWith(".")) {
          const base = resolve(dirname(file), spec);
          walk(base.endsWith(".ts") ? base : `${base}.ts`);
        }
      }
    };
    walk(join(import.meta.dir, "readers.ts"));
    expect(forbidden).toEqual([]);
    // The walk reached the PDF, DOCX, zip and calendar modules.
    const names = [...seen].map((f) => f.split("/").at(-1));
    for (const name of ["pdf.ts", "pdf-text.ts", "docx.ts", "zip.ts", "ical.ts", "ooxml.ts"]) {
      expect(names).toContain(name);
    }
  });
});
