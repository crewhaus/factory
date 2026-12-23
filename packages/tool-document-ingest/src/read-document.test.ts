import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DocumentTooLargeError,
  clearDocumentParsers,
  hasDocumentParser,
  readDocument,
  registerDocumentParser,
} from "./index";

const dirs: string[] = [];
afterEach(() => {
  clearDocumentParsers();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function folder(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "read-document-")));
  dirs.push(dir);
  return dir;
}

describe("readDocument", () => {
  test("reads an inline text format under its own root, not the process's directory", async () => {
    const root = folder();
    writeFileSync(join(root, "notes.md"), "# Notes\nShip on Friday.\n");
    expect(await readDocument(root, "notes.md", { maxBytes: 1000 })).toEqual({
      ok: true,
      content: "# Notes\nShip on Friday.\n",
      truncated: false,
    });
  });

  test("a registered parser wins over the inline formats, and is handed the contained path", async () => {
    const root = folder();
    writeFileSync(join(root, "notes.md"), "plain");
    const paths: string[] = [];
    registerDocumentParser(".md", (path) => {
      paths.push(path);
      return { content: "from the parser" };
    });
    expect(hasDocumentParser(".MD")).toBe(true);
    expect(await readDocument(root, "notes.md", { maxBytes: 1000 })).toMatchObject({
      ok: true,
      content: "from the parser",
    });
    expect(paths).toEqual([join(root, "notes.md")]);
  });

  test("a path outside the root, lexically or through an in-root link, is outside_root", async () => {
    const root = folder();
    const outside = folder();
    writeFileSync(join(outside, "secret.txt"), "nope");
    mkdirSync(join(root, "docs"));
    symlinkSync(join(outside, "secret.txt"), join(root, "docs", "link.txt"));
    expect(await readDocument(root, "../x.txt", { maxBytes: 100 })).toMatchObject({
      ok: false,
      code: "outside_root",
    });
    expect(await readDocument(root, join(outside, "secret.txt"), { maxBytes: 100 })).toMatchObject({
      ok: false,
      code: "outside_root",
    });
    expect(await readDocument(root, "docs/link.txt", { maxBytes: 100 })).toMatchObject({
      ok: false,
      code: "outside_root",
    });
  });

  test("a file past maxBytes is too_large, and the parser is never called", async () => {
    const root = folder();
    writeFileSync(join(root, "big.pdf"), "x".repeat(2048));
    let calls = 0;
    registerDocumentParser(".pdf", () => {
      calls += 1;
      return { content: "read" };
    });
    expect(await readDocument(root, "big.pdf", { maxBytes: 1024 })).toMatchObject({
      ok: false,
      code: "too_large",
    });
    expect(calls).toBe(0);
  });

  test("a format with no reader is unsupported, and a parser's throw is unreadable with its error", async () => {
    const root = folder();
    writeFileSync(join(root, "deck.pptx"), "x");
    writeFileSync(join(root, "a.pdf"), "x");
    expect(await readDocument(root, "deck.pptx", { maxBytes: 100 })).toMatchObject({
      ok: false,
      code: "unsupported",
    });
    class Locked extends Error {}
    registerDocumentParser(".pdf", () => {
      throw new Locked("locked");
    });
    const read = await readDocument(root, "a.pdf", { maxBytes: 100 });
    expect(read).toMatchObject({ ok: false, code: "unreadable" });
    expect(!read.ok && read.error).toBeInstanceOf(Locked);
  });

  test("a parser's output is cut to maxBytes and says so", async () => {
    const root = folder();
    writeFileSync(join(root, "a.pdf"), "x");
    registerDocumentParser(".pdf", () => ({ content: "abcdefghij" }));
    expect(await readDocument(root, "a.pdf", { maxBytes: 4 })).toMatchObject({
      ok: true,
      content: "abcd",
      truncated: true,
    });
  });
});

describe("a caller's parser table", () => {
  test("reads its formats for that call only, ahead of a registered parser", async () => {
    const root = folder();
    writeFileSync(join(root, "a.pdf"), "%PDF");
    registerDocumentParser(".pdf", () => ({ content: "registered" }));
    const parsers = new Map([[".pdf", () => ({ content: "the caller's" })]]);
    const got = await readDocument(root, "a.pdf", { maxBytes: 100, parsers });
    expect(got).toEqual(expect.objectContaining({ ok: true, content: "the caller's" }));
    const plain = await readDocument(root, "a.pdf", { maxBytes: 100 });
    expect(plain).toEqual(expect.objectContaining({ ok: true, content: "registered" }));
  });

  test("is told the real folder, and a file it finds over the cap is too large", async () => {
    const root = folder();
    writeFileSync(join(root, "a.pdf"), "%PDF");
    const roots: (string | undefined)[] = [];
    const parsers = new Map([
      [
        ".pdf",
        (_path: string, options: { readonly maxBytes: number; readonly root?: string }) => {
          roots.push(options.root);
          throw new DocumentTooLargeError(options.maxBytes);
        },
      ],
    ]);
    const got = await readDocument(root, "a.pdf", { maxBytes: 100, parsers });
    expect(got).toEqual(expect.objectContaining({ ok: false, code: "too_large" }));
    expect(roots).toEqual([root]);
  });
});
