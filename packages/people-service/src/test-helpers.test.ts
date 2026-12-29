/** What a test makes goes when that test ends, so no hook is left with a whole file's folders. */
import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { dirname } from "node:path";
import { fixture } from "./test-helpers";

const made: string[] = [];

test("a fixture's folders are there while its test runs", async () => {
  for (let i = 0; i < 2; i++) made.push(dirname((await fixture()).hangarRoot));
  expect(made.map((dir) => existsSync(dir))).toEqual([true, true]);
});

test("and are gone when the next one starts", () => {
  expect(made.map((dir) => existsSync(dir))).toEqual([false, false]);
});
