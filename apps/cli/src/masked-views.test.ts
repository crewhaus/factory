/**
 * One table of values through every view that shows a person what a harness recorded: Home,
 * `crewhaus runs inspect`, and what `crewhaus approvals` and `crewhaus inbox` show of a request.
 * They share one walker, so what one of them hides the others hide too.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEnvScrubber } from "@crewhaus/harness-supervisor";
import { REDACTED_VALUE } from "@crewhaus/spec-patch";
import { maskDeep, readyForMask } from "../../../packages/hangar-server/src/mask";
import { masked } from "./approvals-cmd";
import { maskedView } from "./runs-inspect";

// Made-up values. The first is a variable of the harness and has no shape; the others are known
// by their shape, or by nothing but the name in front of them.
const OWN = ["plain", "Zq7wK", "4mB2x"].join("-");
const TOKEN = ["sk", "Zq7wK4mB2xT9"].join("-");
const OTHER_TOKEN = ["sk", "Rr5tY8uI1oP3"].join("-");
const NAMED = ["kv", "7q"].join("-");
const WORD = ["correct", "horse", "battery"].join("");
const ZERO_WIDTH = "\u200b";
const splitAt = (value: string, at: number): string =>
  value.slice(0, at) + ZERO_WIDTH + value.slice(at);

const dir = mkdtempSync(join(tmpdir(), "masked-views-"));
// One of several lines, with a quote and a backslash in it.
const FILE = `one-Zq7w\n"two\\Rt5y"\nthree`;
writeFileSync(
  join(dir, ".env"),
  `CRM_PASSPHRASE=${OWN}\nDB_NAME=database\nSERVICE_PASSWORD=${WORD}\nSIGNING_FILE=${JSON.stringify(FILE)}\n`,
);
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const scrub = createEnvScrubber({
  CRM_PASSPHRASE: OWN,
  DB_NAME: "database",
  SERVICE_PASSWORD: WORD,
  SIGNING_FILE: FILE,
});
/** Each view, and whether it knows the values of the harness's own variables. */
const VIEWS: ReadonlyArray<readonly [string, boolean, (value: unknown) => unknown]> = [
  ["Home", true, (value) => maskDeep(readyForMask(value, scrub), scrub)],
  ["runs inspect", true, (value) => maskedView(value, dir)],
  ["approvals and inbox", false, (value) => masked(value)],
];

describe("Home, runs inspect, and approvals and inbox hide the same", () => {
  const rows: ReadonlyArray<readonly [string, unknown, unknown]> = [
    ["a value under a credential's name", { password: NAMED }, { password: REDACTED_VALUE }],
    [
      "the element after a credential's flag, at any depth in it",
      { args: ["-y", "--api-key", { deep: [NAMED] }, "--port", "80"] },
      { args: ["-y", "--api-key", { deep: [REDACTED_VALUE] }, "--port", "80"] },
    ],
    [
      "a list after a credential's flag",
      { args: ["--api-key", [NAMED, NAMED], "x"] },
      { args: ["--api-key", [REDACTED_VALUE, REDACTED_VALUE], "x"] },
    ],
    [
      "a token that is a key, and each later one with a number",
      { counts: { [TOKEN]: 1, [OTHER_TOKEN]: 2, total: 3 } },
      { counts: { "***": 1, "*** 2": 2, total: 3 } },
    ],
    [
      "a key whose masked name the object has already",
      { [TOKEN]: 1, "***": 2, "*** 2": 3 },
      { "*** 3": 1, "***": 2, "*** 2": 3 },
    ],
    [
      "a key that is a token and a credential's name",
      { [`${TOKEN}-key`]: NAMED },
      { "***": REDACTED_VALUE },
    ],
    [
      "a JSON text that is a key",
      { [JSON.stringify({ password: NAMED, page: 1 })]: "cached" },
      { [JSON.stringify({ password: REDACTED_VALUE, page: 1 })]: "cached" },
    ],
    [
      "a file as a list of its lines, a flag's value on a line of its own",
      { lines: ['  "args": [', '    "--api-key",', `    "${NAMED}"`, "  ]"] },
      { lines: ['  "args": [', '    "--api-key",', `    "${REDACTED_VALUE}"`, "  ]"] },
    ],
    ["a field named like an object's own", JSON.parse('{"__proto__":{"a":1}}'), null],
  ];
  for (const [what, value, wanted] of rows) {
    test(what, () => {
      for (const [view, , show] of VIEWS) {
        expect([view, JSON.stringify(show(value))]).toEqual([
          view,
          JSON.stringify(wanted ?? value),
        ]);
      }
    });
  }

  test("a secret split by a character nobody sees, as a key, a flag's value or a text", () => {
    const view = {
      [splitAt(TOKEN, 6)]: 1,
      args: [splitAt("--api-key", 4), NAMED],
      note: `use ${splitAt(TOKEN, 9)} here`,
    };
    for (const [name, , show] of VIEWS) {
      const shown = JSON.stringify(show(view));
      expect([name, shown.includes("Zq7wK"), shown.includes(NAMED)]).toEqual([name, false, false]);
      expect(Object.values(show(view) as object)[0]).toBe(1);
    }
  });

  test("a variable's value is its name in a view that knows the harness, as a key too", () => {
    const view = { seen: { [OWN]: 4, [splitAt(OWN, 7)]: 5 }, note: `it was ${OWN}` };
    for (const [name, knows, show] of VIEWS) {
      if (!knows) continue;
      expect([name, show(view)]).toEqual([
        name,
        {
          seen: { "«CRM_PASSPHRASE»": 4, "«CRM_PASSPHRASE» 2": 5 },
          note: "it was «CRM_PASSPHRASE»",
        },
      ]);
    }
  });

  test("a variable's value that JSON wrote with escapes is its name too, and the JSON still parses", () => {
    for (const [name, knows, show] of VIEWS) {
      if (!knows) continue;
      let text = `it was ${FILE}.`;
      for (let depth = 0; depth <= 3; depth += 1) {
        const shown = show({ log: text, [`k ${text}`]: 1 }) as Record<string, string>;
        let read = shown["log"] as string;
        for (let left = depth; left > 0; left -= 1) read = JSON.parse(read).log;
        expect([name, depth, read]).toEqual([name, depth, "it was «SIGNING_FILE»."]);
        expect([name, depth, /Zq7w|Rt5y/.test(JSON.stringify(shown))]).toEqual([
          name,
          depth,
          false,
        ]);
        text = JSON.stringify({ log: text });
      }
    }
  });

  test("a word that is a token, or the value of a secret's variable, is hidden as a key too", () => {
    const token = `ghp_${"a".repeat(36)}`;
    for (const [name, knows, show] of VIEWS) {
      const view = { [token]: 1, [WORD]: 2, note: WORD };
      const said = knows ? "\u00abSERVICE_PASSWORD\u00bb" : WORD;
      expect([name, show(view)]).toEqual([name, { "***": 1, [said]: 2, note: said }]);
    }
  });

  test("a field keeps its name when a variable that is no secret has it as its value", () => {
    const view = { database: { database: "database" }, created_at: 1, "item-1": "kept" };
    for (const [name, knows, show] of VIEWS) {
      const value = knows ? "«DB_NAME»" : "database";
      expect([name, show(view)]).toEqual([
        name,
        { database: { database: value }, created_at: 1, "item-1": "kept" },
      ]);
    }
  });

  test("a number under a credential's name: Home's pages have such fields, a record does not", () => {
    const view = { token: 5, secret: true, password: null };
    for (const [name, , show] of VIEWS) {
      const wanted =
        name === "Home" ? view : { token: REDACTED_VALUE, secret: REDACTED_VALUE, password: null };
      expect([name, show(view)]).toEqual([name, wanted]);
    }
  });

  test("a request with nothing to hide is shown as it came", () => {
    const view = { a: "x\r\ny", "k 1": [1, null, true], [`emoji ${"\u2764\ufe0f"}`]: "\u202eabc" };
    for (const [name, , show] of VIEWS) {
      if (name === "runs inspect") continue;
      expect([name, show(view)]).toEqual([name, view]);
    }
  });
});
