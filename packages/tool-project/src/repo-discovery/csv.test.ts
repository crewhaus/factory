import { expect, test } from "bun:test";
import { csvRows } from "./csv";

test("RFC 4180 rows: quotes, doubled quotes, separators in a field, CRLF, a byte order mark", () => {
  expect(
    csvRows('\uFEFFevent,date\r\n"a, b",2026-11-01\r\n"say ""hi""","line\nbreak"\r\n'),
  ).toEqual([
    ["event", "date"],
    ["a, b", "2026-11-01"],
    ['say "hi"', "line\nbreak"],
  ]);
});

test("empty fields stay, blank lines are no rows, and the last line needs no end", () => {
  expect(csvRows('a,,c\n\n,\n""\nlast')).toEqual([["a", "", "c"], ["", ""], ["last"]]);
  expect(csvRows("")).toEqual([]);
});

test("a quote in the wrong place is a character, and one never closed ends with the text", () => {
  expect(csvRows('a"b,c\n')).toEqual([['a"b', "c"]]);
  expect(csvRows('"open,\nto the end')).toEqual([["open,\nto the end"]]);
});
