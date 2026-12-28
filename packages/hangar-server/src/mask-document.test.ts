/**
 * A harness's file shown as text hides what the tree of the same file hides, wherever the file's
 * structure names it, and the rest of the text stays as it came.
 */
import { describe, expect, test } from "bun:test";
import { charactersRead } from "../../spec-patch/src/__test__/read-count";
import { readYaml } from "../../spec-patch/src/__test__/read-yaml";
import { seeded } from "../../spec-patch/src/__test__/written-json";
import { damagedTexts } from "./__test__/damaged-text";
import { type Tree, madeUpTree, writtenYaml } from "./__test__/written-yaml";
import { maskDeep, maskKeyedText, maskProse, maskText } from "./mask";

// Made-up values: plain words, so nothing but the structure around one says what it is.
const VALUE = ["plain", "Zq7w"].join("-");
const OTHER = ["other", "Rt5y"].join("-");
const R = '"[redacted]"';
/** What is hidden first in a file that can't be read, which says so there. */
const FIRST = `${R} # This file can't be read as YAML or JSON, so more than usual is hidden.`;

/** A file, and what is shown of it. */
const SHAPES: ReadonlyArray<readonly [string, string, string]> = [
  [
    "a value on the line of its name",
    `m:\n  apiKey: ${VALUE}\n  n: x\n`,
    `m:\n  apiKey: ${R}\n  n: x\n`,
  ],
  [
    "with a comment behind it",
    `apiKey: ${VALUE} # was ${OTHER}\nn: x # kept\n`,
    `apiKey: ${R}\nn: x # kept\n`,
  ],
  [
    "a number, true and an empty text",
    'token: 123456\nsecret: true\npassword: ""\n',
    `token: ${R}\nsecret: ${R}\npassword: ${R}\n`,
  ],
  [
    "a block of text",
    `m:\n  apiKey: |\n    ${VALUE}\n    ${OTHER}\n\n  n: x\n`,
    `m:\n  apiKey: ${R}\n\n  n: x\n`,
  ],
  [
    "a folded block",
    `m:\n  apiKey: >-\n    ${VALUE}\n    ${OTHER}\n  n: x\n`,
    `m:\n  apiKey: ${R}\n  n: x\n`,
  ],
  [
    "a value on the next line",
    `m:\n  apiKey:\n    ${VALUE}\n  n: x\n`,
    `m:\n  apiKey:\n    ${R}\n  n: x\n`,
  ],
  [
    "quotes over two lines",
    `m:\n  apiKey: "${VALUE}\n    ${OTHER}"\n  n: x\n`,
    `m:\n  apiKey: ${R}\n  n: x\n`,
  ],
  [
    "a list",
    `apiKey:\n  - ${VALUE}\n  - $NAME\n  - [${OTHER}]\nn: x\n`,
    `apiKey:\n  - ${R}\n  - $NAME\n  - [${R}]\nn: x\n`,
  ],
  [
    "a list at the column of its name",
    `env:\n- A=${VALUE}\n- B: ${OTHER}\nn: x\n`,
    `env:\n- ${R}\n- B: ${R}\nn: x\n`,
  ],
  [
    "a map",
    `headers:\n  X-Thing: ${VALUE}\n  Y:\n    Z: ${OTHER}\nn: x\n`,
    `headers:\n  X-Thing: ${R}\n  Y:\n    Z: ${R}\nn: x\n`,
  ],
  ["braces", `m: { apiKey: ${VALUE}, n: x }\n`, `m: { apiKey: ${R}, n: x }\n`],
  ["braces and quotes", `m: {"apiKey": "${VALUE}", "n": "x"}\n`, `m: {"apiKey": ${R}, "n": "x"}\n`],
  [
    "braces over several lines",
    `{\n  "env": {\n    "A": "${VALUE}",\n    "B": ["${OTHER}"]\n  },\n  "n": "x"\n}\n`,
    `{\n  "env": {\n    "A": ${R},\n    "B": [${R}]\n  },\n  "n": "x"\n}\n`,
  ],
  [
    "an explicit key",
    `m:\n  ? apiKey\n  : ${VALUE}\n  n: x\n`,
    `m:\n  ? apiKey\n  : ${R}\n  n: x\n`,
  ],
  [
    "Windows line ends",
    `m:\r\n  apiKey: ${VALUE} # ${OTHER}\r\n  n: x\r\n`,
    `m:\r\n  apiKey: ${R}\r\n  n: x\r\n`,
  ],
  [
    "the item after a flag",
    `args:\n  - --api-key\n  - ${VALUE}\n  - x\n`,
    `args:\n  - --api-key\n  - ${R}\n  - x\n`,
  ],
  [
    "the item after a flag, in brackets",
    `args: [-y, --api-key, ${VALUE}, x]\n`,
    `args: [-y, --api-key, ${R}, x]\n`,
  ],
  [
    "the item after a flag, as JSON",
    `{"args": [\n  "--api-key",\n  "${VALUE}",\n  "x"\n]}\n`,
    `{"args": [\n  "--api-key",\n  ${R},\n  "x"\n]}\n`,
  ],
  [
    "the item after two flags",
    `args: [--api-key, --secret, ${VALUE}, x]\n`,
    `args: [--api-key, ${R}, ${R}, x]\n`,
  ],
];

describe("a value the file's structure names is hidden, and the file keeps its shape", () => {
  for (const [what, text, shown] of SHAPES) {
    test(what, () => {
      expect(maskKeyedText(text)).toBe(shown);
      // What stands there parses to what `maskDeep` makes of the tree, but for numbers and names.
      expect(readYaml(maskKeyedText(text))).toEqual(readYaml(shown));
    });

    test(`${what}, in a file that does not parse`, () => {
      for (const broken of [`${text}say: "\n`, `a: b: c\n${text}`, `${text}\t- x\n]\n`]) {
        const got = maskKeyedText(broken);
        expect([broken, got.includes(VALUE), got.includes(OTHER)]).toEqual([broken, false, false]);
      }
    });
  }

  test("an alias hides the value it stands for, where that is written", () => {
    for (const [text, shown] of [
      [`x: &k ${VALUE}\nm:\n  apiKey: *k\n`, `x: &k ${R}\nm:\n  apiKey: *k\n`],
      [`x: &k {a: ${VALUE}, b: [${OTHER}]}\nenv: *k\n`, `x: &k {a: ${R}, b: [${R}]}\nenv: *k\n`],
      [`x: &k ${VALUE}\nargs: [--api-key, *k ]\n`, `x: &k ${R}\nargs: [--api-key, *k ]\n`],
      [`f: &f --api-key\nargs: [*f , ${VALUE}]\n`, `f: &f --api-key\nargs: [*f , ${R}]\n`],
      [`a: &a ${VALUE}\nb: &b [*a ]\nenv: *b\n`, `a: &a ${R}\nb: &b [*a ]\nenv: *b\n`],
    ] as const) {
      expect(maskKeyedText(text)).toBe(shown);
    }
  });

  test("a tag that would make a number of the mark goes with the value, an anchor stays", () => {
    expect(maskKeyedText("apiKey: !!int 123456\n")).toBe(`apiKey: ${R}\n`);
    // An anchor that some alias uses.
    const use = "b: *k\n";
    expect(maskKeyedText(`apiKey: &k !!str ${VALUE}\n${use}`)).toBe(`apiKey: &k ${R}\n${use}`);
    expect(maskKeyedText(`apiKey: !!int &k 123456\n${use}`)).toBe(`apiKey:  &k ${R}\n${use}`);
  });

  test("the name of a variable and a routing mode are shown", () => {
    for (const text of [
      "botToken: $BOT_TOKEN\napiKey: ${API_KEY}\nport: 1 # from .env\n",
      'env:\n  A: "$A"\n  B: |\n    ${B}\n',
      "args: [--api-key, $API_KEY]\n",
      "routing: { sessionKey: thread }\nsessionKey: thread\n",
      'botToken: process.env["BOT_TOKEN"] ?? ""\n',
      "apiKey: process.env.API_KEY || ''\n",
      '{ a: { apiKey: "${API_KEY}", n: x } }\n',
      "url: https://${HOST}\nm: {apiKey: $API_KEY}\n",
    ]) {
      expect(maskKeyedText(text)).toBe(text);
    }
  });

  test("a value is shown only when all of it is the name of a variable", () => {
    for (const text of [
      `password: 'process.env.X || "${VALUE}"'\n`,
      `env: "process.env is not read here, it is ${VALUE}"\n`,
      `env:\n  CFG: |\n    process.env.FOO\n    it is ${VALUE}\n`,
      `apiKey: process.env.KEY ?? "${VALUE}"\n`,
      `apiKey: \${KEY} ${VALUE}\n`,
      `apiKey: \${KEY:-${VALUE}}\n`,
    ]) {
      for (const whole of [text, `it's: '\n${text}`]) {
        expect([whole, maskKeyedText(whole).includes(VALUE)]).toEqual([whole, false]);
      }
    }
    // Between quotes it is a text, whatever it looks like.
    const said = ["process", "env", "plainZq7w"].join(".");
    expect(maskKeyedText(`password: '${said}'\n`)).toBe(`password: ${R}\n`);
  });

  test("what YAML takes for something else than a value is hidden on a credential's line", () => {
    for (const [text, shown] of [
      // No value has the name of this alias, so the text can't be read.
      [`apiKey: *${VALUE}!x%9\n`, `apiKey: ${FIRST}\n`],
      [`apiKey: &${VALUE}!x%9\n`, `apiKey: ${R}\n`],
      [`apiKey: !${VALUE}\n`, `apiKey: ${R}\n`],
      [`apiKey: !${VALUE} &${OTHER}\n`, `apiKey: ${R}\n`],
      [`apiKey: !${VALUE} $KEY\n`, "apiKey:  $KEY\n"],
      [`apiKey: $KEY # ${VALUE}\n`, "apiKey: $KEY # [redacted]\n"],
      [`env: # ${VALUE}\n  A: $A\n`, "env: # [redacted]\n  A: $A\n"],
      [
        `env: { # ${VALUE}\n  A: $A\n} # ${OTHER}\n`,
        "env: { # [redacted]\n  A: $A\n} # [redacted]\n",
      ],
      [`- --api-key # ${VALUE}\n- $KEY\n`, "- --api-key # [redacted]\n- $KEY\n"],
      [`env: {A:${VALUE}}\n`, `env: {${R}}\n`],
      [`password: {${VALUE}}\n`, `password: {${R}}\n`],
      [`password: {${VALUE}: }\n`, `password: {${R}: }\n`],
      [`env:\n  ? ${VALUE}\n`, `env:\n  ? ${R}\n`],
      [`env: &${VALUE}\n  A: $A\n`, "env: \n  A: $A\n"],
      [`env: !${VALUE} [$A]\n`, "env:  [$A]\n"],
      [`headers:{A: ${VALUE}}\n`, `headers:${FIRST}\n`],
      [`apiKey:: ${VALUE}\n`, `apiKey:${R}\n`],
      // The names of a map stay, also those that nothing stands under yet.
      ["env:\n  A:\n  B: $B\n", "env:\n  A:\n  B: $B\n"],
    ] as const) {
      expect(maskKeyedText(text)).toBe(shown);
      for (const broken of [`a: b: c\n${text}`, `it's: '\n${text}`, `${text}say: "\n`]) {
        const got = maskKeyedText(broken);
        expect([broken, got.includes(VALUE), got.includes(OTHER)]).toEqual([broken, false, false]);
      }
    }
  });

  test("a comment with a line to itself is read like the lines around it", () => {
    for (const [text, shown] of [
      [`# apiKey: ${VALUE}\nn: x\n`, `# apiKey: ${R}\nn: x\n`],
      [`m:\n  ## "password" : ${VALUE}\n  n: x\n`, `m:\n  ## "password" : ${R}\n  n: x\n`],
      [`env:\n  # A: ${VALUE}\n  B: $B\n`, "env:\n  # [redacted]\n  B: $B\n"],
      [`env:\n  B: $B\n  # A: ${VALUE}\nn: x\n`, "env:\n  B: $B\n  # [redacted]\nn: x\n"],
      [`env:\n  B: $B\n# A: ${VALUE}\n  C: $C\n`, "env:\n  B: $B\n# [redacted]\n  C: $C\n"],
      [`env:\n  # ${VALUE}\nn: x\n`, "env:\n  # [redacted]\nn: x\n"],
      [`- --api-key\n# - ${VALUE}\n- $KEY\n`, "- --api-key\n# [redacted]\n- $KEY\n"],
      [`- --api-key\n  # - ${VALUE}\n`, "- --api-key\n  # [redacted]\n"],
      [
        `# env:\n#   A: ${VALUE}\n#   B: ${OTHER}\nn: x\n`,
        "# env:\n# [redacted]\n# [redacted]\nn: x\n",
      ],
      [`# - --api-key\n# - ${VALUE}\nn: x\n`, "# - --api-key\n# [redacted]\nn: x\n"],
      // The value of an anchor may stand under a credential's name further down.
      [`# a: &k ${VALUE}\n# apiKey: *k\nn: x\n`, `# a: ${R}\n# [redacted]\nn: x\n`],
      // Whatever its column is, and with blank lines between.
      [`#env:\n# A: ${VALUE}\nn: x\n`, "#env:\n# [redacted]\nn: x\n"],
      [`# ? env\n# : ${VALUE}\nn: x\n`, "# ? env\n# [redacted]\nn: x\n"],
      [`#env:\n\n#A: ${VALUE}\n`, "#env:\n\n# [redacted]\n"],
      [
        `m:\n  env:\n    A: $A\n#   B: ${VALUE}\nn: x\n`,
        "m:\n  env:\n    A: $A\n# [redacted]\nn: x\n",
      ],
      [`m:\n  env:\n    A: $A\n\n#   B: ${VALUE}\n`, "m:\n  env:\n    A: $A\n\n# [redacted]\n"],
      [`apiKey: |\n  $A\n  x\n# ${VALUE}\nn: x\n`, `apiKey: ${R}\n# [redacted]\nn: x\n`],
      [
        `m: {env: {A: $A}, l: [--api-key, $B]}\n# ${VALUE}\n`,
        "m: {env: {A: $A}, l: [--api-key, $B]}\n# [redacted]\n",
      ],
      [
        `x: &e\n  # A: ${VALUE}\n  B: $B\n  # C: ${OTHER}\nenv: *e\n`,
        "x: &e\n  # [redacted]\n  B: $B\n  # [redacted]\nenv: *e\n",
      ],
      // Behind a value that is shown.
      [`n: x # apiKey: ${VALUE}\n`, `n: x # apiKey: ${R}\n`],
      [
        `n: x # was "password" = ${VALUE}\n# ${OTHER}\n`,
        `n: x # was "password" = ${R}\n# [redacted]\n`,
      ],
      [`n: x # --api-key ${VALUE}\n`, `n: x # --api-key ${R}\n`],
      [`# a note\n# apiKey:${VALUE}\nn: x\n`, `# a note\n# apiKey:${R}\nn: x\n`],
      [`\ufeff# apiKey: ${VALUE}\nn: x\n`, `\ufeff# apiKey: ${R}\nn: x\n`],
      [`env: {\n  # A: ${VALUE},\n  B: $B\n}\n`, "env: {\n  # [redacted]\n  B: $B\n}\n"],
    ] as const) {
      expect(maskKeyedText(text)).toBe(shown);
      for (const broken of [`a: b: c\n${text}`, `it's: '\n${text}`, `${text}say: "\n`]) {
        const got = maskKeyedText(broken);
        expect([broken, got.includes(VALUE), got.includes(OTHER)]).toEqual([broken, false, false]);
      }
    }
    const program = maskKeyedText(`x = {\n  // apiKey: "${VALUE}",\n  n: 1,\n};\n`);
    expect([program, program.includes(VALUE)]).toEqual([program, false]);
  });

  test("a comment that names no credential stays, where none is hidden in front of it", () => {
    const text = `# The model\nmodel: x # ours\n\n# Where it runs: here\nbotToken: $TOKEN\n# The rest\n# of it, with $API_KEY\nn: x\n# apiKey is not set\nargs:\n  - --api-key\n  - ${VALUE}\n  - y\n  # one more\n  - z # last\nroutes:\n  # The key in the store\n  a: 1\n`;
    expect(maskKeyedText(text)).toBe(text.replaceAll(VALUE, R));
    // A name at the end of what a line says is none of a value on the next one.
    const said = "# Ask the owner for the token\n# or go on without\nn: x\n";
    expect(maskKeyedText(said)).toBe(said);
  });

  test("a text that YAML reads as something its writer did not mean", () => {
    for (const text of [
      `{\n  // the crm hook\n  "apiKey": "${VALUE}",\n  "n": {}\n}`,
      `{\n  "n": 1, // one\n  "apiKey": "${VALUE}"\n}`,
      `{\n  /* one */\n  "apiKey": "${VALUE}"\n}`,
      `{/* one */ "apiKey": "${VALUE}"}`,
      `{\n  // pw\n  password: "${VALUE}"\n}`,
      `x: {\n  a: 1,\n  name\n  password: ${VALUE}, b: 2\n}`,
      `{\n  // login\n  "env": {"LOGIN": "${VALUE}"}\n}`,
      `{\n  // login\n  "env": {\n    "LOGIN": "${VALUE}"\n  }\n}`,
      `[\n  // key next\n  "--api-key",\n  "${VALUE}"\n]`,
      `args: x\n  - --api-key\n  - ${VALUE}\n`,
      `x: --api-key, "${VALUE}"]\n`,
      `? ''apiKey'\n: ${VALUE}\n`,
      `z:} {env: ${VALUE}}\n`,
      `x: password, ${VALUE}]\n`,
      `x: env, A, ${VALUE}}\n`,
      `x: y {env:${VALUE}}\n`,
      // A name of several lines between two quotes that were not meant for each other.
      `{"a": {\n'\n  "env": {\n    "A": "${VALUE}"\n  }\n'\n}, "b": 1}\n`,
      // A colon on the line after its name, which is the first of its map or a later one.
      `apiKey\n: ${VALUE}\n`,
      `m:\n  apiKey\n  : ${VALUE}\n`,
      `- apiKey\n  : ${VALUE}\n`,
      `m:\n  n: x\n  apiKey\n  : ${VALUE}\n`,
    ]) {
      const got = maskKeyedText(text);
      expect([text, got.includes(VALUE)]).toEqual([text, false]);
    }
  });

  test("a value or a name with signs in it that names no credential leaves a file readable", () => {
    for (const line of [
      "url: https://api.example.com/users/{id}",
      "glob: src/**/*.{ts,tsx}",
      "url: https://api.example.com/auth/{id}",
      "glob: config/env/*.{json,yaml}",
      "/token/{id}: x",
      "pattern: ^\\d{4}",
      "instructions: Answer as {name}",
      "note: a [draft]",
      "cdn: //cdn.example.com/x",
      "/users/{id}: x",
      "it's: x",
      "note: a\n  - b\n  ? c\n  'd'",
      'note: a\n  "b" and\n  - c',
    ]) {
      const text = `name: x\n${line}\nservers:\n  crm:\n    env:\n      A: ${VALUE}\n  two:\n    url: z\n`;
      expect(maskKeyedText(text)).toBe(text.replace(VALUE, R));
    }
  });

  test("nor does a value that names a credential between closed brackets", () => {
    for (const line of [
      "rubric: Does it keep {{api_key}}",
      "from: ${{ secrets.NPM_TOKEN }}",
      "pattern: (api_key|token)\\s*[:=]",
      "pattern: token=[^}]",
      "url: https://api.example.com/token/{a:b}",
    ]) {
      const text = `name: x\n${line}\nservers:\n  crm:\n    env:\n      A: ${VALUE}\n  two:\n    url: z\n`;
      const shown = maskKeyedText(text);
      expect([line, shown.includes(VALUE), shown.split("\n").slice(2)]).toEqual([
        line,
        false,
        text.replace(VALUE, R).split("\n").slice(2),
      ]);
    }
    // An entry between them is none of theirs, whatever stands around it.
    for (const entry of [
      "{env:V}",
      "[apiKey:V]",
      "{{apiKey:V}}",
      "{apiKey: V}",
      "[x, password=V]",
    ]) {
      const text = `name: x\nnote: foo ${entry.replace("V", VALUE)}\nn: x\n`;
      expect([entry, maskKeyedText(text).includes(VALUE)]).toEqual([entry, false]);
    }
  });

  test("a name is read whatever characters it is written with", () => {
    for (const name of [
      "acme/api_key",
      "@acme/api_key",
      "cl\u00e9_token",
      "my app_key",
      "api\u200bKey",
      '"acme/api_key"',
      "'acme/api_key'",
      '"api\\u004bey"',
      "&a apiKey",
      "!!str apiKey",
    ]) {
      const line = `${name}: ${VALUE}\n`;
      const shown = maskKeyedText(line);
      // `@` begins no name in YAML.
      expect(shown).toBe(`${name}: ${name.startsWith("@") ? FIRST : R}\n`);
      for (const text of [
        `say: "\n${line}`,
        `${"[".repeat(300)}\n${line}`,
        `\ufeff${line}say: "\n`,
        `{ n: 1, ${name}: ${VALUE} }}\n`,
        `${line}${`# ${"long ".repeat(1_000)}\n`.repeat(220)}`,
      ]) {
        expect([name, text.slice(0, 40), maskKeyedText(text).includes(VALUE)]).toEqual([
          name,
          text.slice(0, 40),
          false,
        ]);
      }
    }
    // One of the texts is over a million characters long, for each of ten names.
  }, 120_000);

  test("a line of a text that reads like one of a file is hidden there too", () => {
    expect(maskKeyedText(`note: |\n  Say hi.\n  password: ${VALUE}\n  bye\n`)).toBe(
      `note: |\n  Say hi.\n  password: ${R}\n  bye\n`,
    );
    const quoted = maskKeyedText(`note: "a\n  password: ${VALUE}\n  b"\nn: x\n`);
    expect(quoted).toBe('note: "a\n  password: [redacted]\n  b"\nn: x\n');
    expect(readYaml(quoted)).toEqual({ note: "a password: [redacted] b", n: "x" });
  });

  test("a flag that ends its list hides nothing below it", () => {
    for (const text of [
      "args:\n  - --api-key\nname: crm\n",
      '{"args": ["--api-key"], "name": "crm"}',
    ]) {
      expect(maskKeyedText(text)).toBe(text);
    }
  });
});

describe("a file that YAML can't read", () => {
  // No text with this line in front is YAML, and the line names nothing.
  const BAD = "a: b: c\n";
  const shownOf = (text: string): string => {
    const shown = maskKeyedText(BAD + text);
    expect(shown.startsWith(BAD)).toBe(true);
    return shown.slice(BAD.length);
  };

  test("is shown up to the first line that names a credential, and from the next top-level entry on", () => {
    for (const [text, shown] of [
      [
        `m: x\nl:\n  - apiKey: ${VALUE}\n  - ${OTHER}\n\n# ${VALUE}\nn: x\nm:\n  b: c\n`,
        `m: x\nl:\n  - apiKey: ${FIRST}\n  ${R}\n\n${R}\nn: x\nm:\n  b: c\n`,
      ],
      // An entry that has its value on the lines below ends it as well, and the next name begins it again.
      [
        `env:\n  A: ${VALUE}\nm:\n  b: c\npassword: ${OTHER}\nn: x\n`,
        `env:\n  ${FIRST}\nm:\n  b: c\npassword: ${R}\nn: x\n`,
      ],
      [`args: [-y, --api-key, ${VALUE}]\nn: x\n`, `args: [-y, --api-key, ${FIRST}\nn: x\n`],
      // Also with a comment behind it.
      [
        `env:\n  A: ${VALUE}\nb: c\n\n# a note\nn: x\n`,
        `env:\n  ${FIRST}\nb: c\n\n# a note\nn: x\n`,
      ],
      // At the end of a text, and with Windows line ends.
      [`env:\r\n  A: ${VALUE}\r\nn: x`, `env:\r\n  ${FIRST}\r\nn: x`],
    ] as const) {
      expect(shownOf(text)).toBe(shown);
    }
    expect(maskKeyedText(`\ufeff- --api-key\n- ${VALUE}\nx: "\n`)).toBe(
      `\ufeff- --api-key\n${FIRST}\n${R}\n`,
    );
  });

  test("one that holds several documents is such a file, since Home reads only the first", () => {
    for (const mark of ["---", "...", "--- # x", "...\n---", "---\n---"]) {
      for (const [before, after] of [
        ["apiKey:\n", `${VALUE}\n`],
        ["m:\n  apiKey:\n", `- ${VALUE}\n`],
        ["args:\n  - --api-key\n", `- ${VALUE}\n`],
        ["apiKey: |\n", `${VALUE}\n`],
        ["# env:\n", `# A: ${VALUE}\n`],
      ] as const) {
        const text = `n: x\n${before}${mark}\n${after}`;
        const shown = maskKeyedText(text);
        expect([text, shown.includes(VALUE), shown.startsWith("n: x\n")]).toEqual([
          text,
          false,
          true,
        ]);
        // Also when it holds nothing else.
        expect([text, maskKeyedText(`${before}${mark}\n${after}`).includes(VALUE)]).toEqual([
          text,
          false,
        ]);
      }
    }
    // The mark in front of the only one begins it.
    const text = `---\nname: x\nenv:\n  A: ${VALUE}\nn: x\n`;
    expect(maskKeyedText(text)).toBe(text.replace(VALUE, R));
  });

  test("a name counts wherever it stands on its line, and however it is written", () => {
    for (const named of [
      `apiKey ${VALUE}`,
      `apiKey\n: ${VALUE}`,
      `x apiKey = ${VALUE}`,
      `# old: "apiKey": ${VALUE}`,
      `// apiKey: ${VALUE}`,
      `<a password='${VALUE}'>`,
      `f(--api-key ${VALUE})`,
      `x --env=${VALUE}`,
      `{\\"apiKey\\":\\"${VALUE}\\"}`,
      `\\napiKey: ${VALUE}`,
      `\\nenv: ${VALUE}`,
      `"api\\u004bey": ${VALUE}`,
      `api\u200bKey: ${VALUE}`,
      `clé_token: ${VALUE}`,
      `config.env.A: ${VALUE}`,
      `api\u00a0key\u00a0${VALUE}`,
    ]) {
      const shown = shownOf(`${named}\n  ${OTHER}\nn: x\n`);
      expect([named, shown.includes(VALUE), shown.includes(OTHER)]).toEqual([named, false, false]);
      expect([named, shown.includes("[redacted]")]).toEqual([named, true]);
    }
    // The name of a variable is none of a credential's value, and a routing mode is no secret.
    for (const text of ["m: $API_KEY\nn: ${API_KEY}\n", "sessionKey: thread\n", "monkey: x\n"]) {
      expect(shownOf(text)).toBe(text);
    }
  });

  test("a line that only looks like the next entry ends nothing", () => {
    const hides = (text: string): void => {
      const shown = shownOf(text);
      expect([text, shown.includes(VALUE), shown.includes(OTHER)]).toEqual([text, false, false]);
    };
    for (const between of [
      // It has a value, and what is behind it is indented, an item or quoted, also behind a comment.
      "b: c\n",
      "b: c\n\n",
      "b: c\n# a note\n",
      "b: |\n",
      "b: c\nstray\n",
      // It is no plain name with a colon at the margin.
      "stray\n",
      "b:c\n",
      '"b": c\n',
      " b:\n",
      "- b:\n",
      "---\n",
      "# b:\n",
      "{% if x %}\n",
      // It names a credential itself.
      "b: # and its key\n",
    ]) {
      hides(`env:\n  A: ${VALUE}\n${between}  B: ${OTHER}\nn: x\n`);
    }
    hides(`env:\n- ${VALUE}\nb: c\n- ${OTHER}\nn: x\n`);
    hides(`{\n"env": {\n"A": "${VALUE}",\nb: c\n"B": "${OTHER}"\n}\n}\n`);
  });

  test("nothing ends it behind an open quote, bracket or comment, a tab in front or the mark of a merge", () => {
    for (const text of [
      `apiKey: "abc\nb: ${VALUE}"\nn: x\n`,
      `apiKey: 'abc\nb: ${VALUE}'\nn: x\n`,
      `apiKey: \`abc\nb: ${VALUE}\`\nn: x\n`,
      `apiKey: a"\nb: ${VALUE}\nn: x\n`,
      `don't: 'env\nb: ${VALUE}\nc: d'\nn: x\n`,
      `env:\n  A: "a\nb: ${VALUE}"\nn: x\n`,
      `env: {\nA: ${VALUE},\nB: ${OTHER}\n}\nn: x\n`,
      `env: { # the login }\nA: ${VALUE},\nB: ${OTHER}\n}\nn: x\n`,
      `env: {A: "}",\nB: ${OTHER}\n}\nn: x\n`,
      `}, env: [\nA: ${VALUE},\n]\nn: x\n`,
      `env: f(\nA: ${VALUE},\n)\nn: x\n`,
      `env: /* the\nlogin: */ ${VALUE}\nn: x\n`,
      `env:\n\tA: a\nB: ${VALUE}\nn: x\n`,
      `\tenv:\nB: ${VALUE}\nn: x\n`,
      `args:\n  - --api-key\n<<<<<<< HEAD\nB: ${VALUE}\n=======\nC: ${OTHER}\n>>>>>>> x\nn: x\n`,
      `env:\n<<<<<<< HEAD\n  A: a\n=======\nC: ${OTHER}\n>>>>>>> x\nn: x\n`,
      `env: a\rB: b\nC: ${VALUE}\n`,
    ]) {
      const shown = shownOf(text);
      expect([text, shown.includes(VALUE), shown.includes(OTHER)]).toEqual([text, false, false]);
      expect([text, shown.includes("n: x")]).toEqual([text, false]);
    }
    // Also on the first line, behind a byte order mark.
    expect(maskKeyedText(`\ufeff\tenv:\nB: ${VALUE}\nn: x\n`)).not.toMatch(/Zq7w|n: x/);
    // What is closed on its line leaves nothing open.
    const text = `env: {A: "it's", B: [${VALUE}]} # it is\nn: x\n`;
    expect(shownOf(text)).toBe(`env: ${FIRST}\nn: x\n`);
  });

  test("is said once, and each line stays a line", () => {
    const text = `env:\n  A: ${VALUE}\n  B: ${VALUE}\nn: x\napiKey: ${VALUE}\n`;
    const shown = shownOf(text);
    expect(shown.split("can't be read as YAML or JSON").length).toBe(2);
    expect(shown.split("\n").length).toBe(text.split("\n").length);
    expect(maskKeyedText(`${BAD}m: x\n`)).toBe(`${BAD}m: x\n`);
    expect(maskKeyedText(text)).not.toContain("can't be read");
  });

  test("a value that has an anchor may stand under any name, so it is hidden", () => {
    for (const [text, shown] of [
      [`x: &k ${VALUE}\nn: x\nm:\n  apiKey: *k\n`, `x: ${FIRST}\nn: x\nm:\n  apiKey: ${R}\n`],
      [
        `x: &k\n  - ${VALUE}\n# - ${OTHER}\nn: x\nenv: *k\n`,
        `x: ${FIRST}\n  ${R}\n${R}\nn: x\nenv: ${R}\n`,
      ],
      [`l: [&a.b ${VALUE}]\nenv: {A: *a.b }\n`, `l: [${FIRST}\n${R}\n`],
      // The use of it may be what is damaged.
      [`# x: &k ${VALUE}\nn: x\nenv: *k\n`, `# x: ${FIRST}\nn: x\nenv: ${R}\n`],
      [`x: "&k ${VALUE}\nenv: *k`, `x: "${FIRST}\n${R}`],
    ] as const) {
      expect(shownOf(text)).toBe(shown);
      expect(maskKeyedText(`it's: '\n${text}`)).not.toMatch(/Zq7w|Rt5y/);
    }
    // An alias that nothing answers to leaves a text without values, also when the rest is YAML.
    expect(maskKeyedText(`# - &k ${VALUE}\nenv: *k\n`)).toBe(`# - ${FIRST}\n${R}\n`);
    // Other signs of a program name nothing.
    const text = "n: a && b, AT&T 2>&1 ?x=&y\n";
    expect(shownOf(text)).toBe(text);
  });

  test("a program or settings that YAML takes for one long word are no YAML either", () => {
    for (const [text, shown] of [
      [
        `export default {signingSecret:"${VALUE}",\n  n:1}`,
        `export default {signingSecret:${FIRST}\n  ${R}`,
      ],
      [`region = x\napi_key = ${VALUE}\n`, `region = x\napi_key = ${FIRST}\n`],
    ] as const) {
      expect(maskKeyedText(text)).toBe(shown);
    }
    // Prose is shown, whatever it speaks of.
    const page = "The API key is in the store.\nAsk for a token, then go on.\n";
    expect(maskKeyedText(page)).toBe(page);
  });
});

describe("a text that was never meant to be YAML", () => {
  test("hides what stands behind a credential's name or flag on its line, and nothing else", () => {
    for (const [text, shown] of [
      [
        `# Notes\n\nUse the key: it's in the store.\n- apiKey: ${VALUE}, then {go} on\n\nThe rest: "here\n`,
        `# Notes\n\nUse the key: ${R}\n- apiKey: ${R}\n\nThe rest: "here\n`,
      ],
      [
        `12:00 start: x: y\n12:01 crm --api-key ${VALUE} -y\n12:02 done: ok: yes\n`,
        `12:00 start: x: y\n12:01 crm --api-key ${R}\n12:02 done: ok: yes\n`,
      ],
      [`a: b: c\r\nPASSWORD=${VALUE}\r\nd\r\n`, `a: b: c\r\nPASSWORD=${R}\r\nd\r\n`],
      [`{"env":{"A":"${VALUE}"}}\n{"n":1\n{"n":2}\n`, `{"env":${R}\n{"n":1\n{"n":2}\n`],
    ] as const) {
      expect(maskProse(text)).toBe(shown);
      expect(maskKeyedText(text)).not.toContain(VALUE);
    }
  });

  test("a name counts with the signs that close it, as Markdown and a JSON text write it", () => {
    for (const [before, after] of [
      ["**Password**: ", ""],
      ["- **API key**: ", " (old)"],
      ["1. _the_ `token` = ", ""],
      ["The one in brackets (password): ", ""],
      ['12:00 sent {\\"n\\":1,\\"password\\":', '\\"}'],
    ] as const) {
      const shown = maskProse(`a: b: c\n${before}${VALUE}${after}\nthe rest\n`);
      expect(shown).toBe(`a: b: c\n${before}${R}\nthe rest\n`);
    }
  });

  test("the settings in front of a note are read as YAML, and the rest is a note", () => {
    for (const [settings, shown] of [
      [`env:\n  A: ${VALUE}\nn: x`, `env:\n  A: ${R}\nn: x`],
      [`mcp:\n  headers:\n    X-Thing: ${VALUE}`, `mcp:\n  headers:\n    X-Thing: ${R}`],
      [`apiKey:\n  ${VALUE}\nn: x`, `apiKey:\n  ${R}\nn: x`],
      [`args:\n  - --api-key\n  - ${VALUE}`, `args:\n  - --api-key\n  - ${R}`],
      [`apiKey: |\n  ${VALUE}\nn: x`, `apiKey: ${R}\nn: x`],
    ] as const) {
      for (const [open, end] of [
        ["---\n", "\n---\n"],
        ["\ufeff--- \n", "\n...\n"],
        ["---\n", "\n---"],
      ] as const) {
        const rest = end.endsWith("\n") ? "# A token\n\n## Then\n\n- it's: one\n" : "";
        expect(maskProse(`${open}name: x\n${settings}${end}${rest}`)).toBe(
          `${open}name: x\n${shown}${end}${rest}`,
        );
      }
    }
    // Settings that can't be read hide more, and only there.
    const said = maskProse(
      `---\nname: a: b\nenv:\n  A: ${VALUE}\n---\nUse a token: here\nand go on\n`,
    );
    expect(said).toBe(`---\nname: a: b\nenv:\n  ${FIRST}\n---\nUse a token: ${R}\nand go on\n`);
    // A rule on the first line of a note begins none.
    const note = "---\n\nSet: a: b\nthe token here\nand then: go\n\n---\n\nThe end.\n";
    expect(maskProse(note)).toBe(note);
  });

  test("its headings are no comments, whatever YAML makes of it", () => {
    for (const text of [
      "# Token\n\n## Usage\n\nAsk the owner.\n",
      "# env\n\n# Keys\n",
      "---\nname: x\n---\n# Auth\n\n## Then\n\nGo on.\n",
    ]) {
      expect(maskProse(text)).toBe(text);
    }
  });

  test("comes back as it came when it holds no credential, whatever it speaks of", () => {
    const text =
      '---\nname: a: b\n---\n# The API key\n\nSet a key, a token or the env, e.g. `auth`.\n\n```sh\nexport GH_TOKEN=$GH_TOKEN\nexport KEY="${KEY}"\n```\n\n* an env & a &ref, don\'t {x\n\tthe headers\n';
    expect(maskProse(text)).toBe(text);
    expect(maskKeyedText(text)).toContain("can't be read as YAML or JSON");
  });

  test("is masked by its structure when YAML can read it, and by the shape of what it holds", () => {
    for (const [, text, shown] of SHAPES) expect(maskProse(text)).toBe(shown);
    const token = ["ghp", "aB3d".repeat(9)].join("_");
    const said = `a: b: c\nuse ${token} here\n`;
    expect(maskProse(said)).toBe(maskText(said));
    expect(maskProse(said)).not.toContain(token);
  });
});

describe("a name and its value with no space between, which is one word to YAML", () => {
  test("is hidden at the margin, under a name and in a list, whether or not the file parses", () => {
    for (const say of [
      (shown: string) => `apiKey:${shown}\n`,
      (shown: string) => `m:\n  apiKey:${shown}\n`,
      (shown: string) => `m:\n  - apiKey:${shown}\n  - x\n`,
    ]) {
      expect(maskKeyedText(say(VALUE))).toBe(say(R));
      expect(maskKeyedText(say("$NAME"))).toBe(say("$NAME"));
      expect(maskKeyedText(`a: b: c\n${say(VALUE)}`)).not.toContain(VALUE);
    }
  });

  test("is hidden between brackets too", () => {
    for (const say of [
      (shown: string) => `crm: {apiKey:${shown}}\n`,
      (shown: string) => `crm: {n: x, apiKey:${shown}, m: y}\n`,
      (shown: string) => `crm: [x, 'y', password:${shown}]\n`,
      (shown: string) => `crm: {a: {apiKey:${shown}}}\n`,
      (shown: string) => `crm: {x.apiKey:${shown}}\n`,
    ]) {
      expect(maskKeyedText(say(VALUE))).toBe(say(R));
      expect(maskKeyedText(say("$NAME"))).toBe(say("$NAME"));
    }
    const text = `crm: {n: x,\n  apiKey:${VALUE} # ${OTHER}\n  , m: y}\n`;
    expect(maskKeyedText(text)).toBe(`crm: {n: x,\n  apiKey:${R}\n  , m: y}\n`);
  });

  test("a routing mode under a longer name is shown", () => {
    for (const text of [
      "note: |\n  routing.sessionKey: thread\n",
      "routing.sessionKey: thread\n",
      '"routing.sessionKey": thread\n',
    ]) {
      expect(maskKeyedText(text)).toBe(text);
    }
    expect(maskKeyedText(`sessionKey.apiKey: ${VALUE}\n`)).toBe(`sessionKey.apiKey: ${R}\n`);
  });
});

describe("a credential known by its shape, in a value that spans several lines", () => {
  const opaque = "aB3d".repeat(10);
  const block = `-----BEGIN ${["PRIVATE", "KEY"].join(" ")}-----`;

  test("is found as the value reads", () => {
    for (const [text, shown] of [
      // A name on one line and its value on the next, both far from the margin.
      [
        `note: |\n          use the token:\n          ${opaque}\n          now\n`,
        "note: |\n          use the token:\n          ***\n          now\n",
      ],
      [
        `note: "use the token:\r\n          ${opaque} now"\r\n`,
        'note: "use the token:\r\n          *** now"\r\n',
      ],
      // A long word that a writer broke with a `\`.
      [
        `note: "key: ${opaque.slice(0, 20)}\\\n    ${opaque.slice(20)} now"\n`,
        'note: "key: *** now"\n',
      ],
      [
        `note: |\n  ${block}\n  ${opaque}\n  ${opaque}\n  ${block.replace("BEGIN", "END")}\n  bye\n`,
        "note: |\n  ***\n  bye\n",
      ],
    ] as const) {
      expect(maskKeyedText(text)).toBe(shown);
    }
    // In a file that can't be read, also under a word that is no credential's name.
    expect(maskKeyedText(`a: b: c\ntokens:\n  ${opaque}\nn: x\n`)).toBe(
      "a: b: c\ntokens:\n  ***\nn: x\n",
    );
  });
});

describe("text and tree, for made-up files", () => {
  const isMade = (value: string): boolean => /^q\d/.test(value);
  const textsOf = (tree: Tree, out: string[] = []): string[] => {
    if (typeof tree === "string") out.push(tree);
    else if (tree !== null && typeof tree === "object")
      for (const v of Object.values(tree)) textsOf(v, out);
    return out;
  };
  /** The tree view, with a number under a credential's name hidden and a variable's name shown. */
  const treeView = (tree: Tree, masked: Tree, under = false): Tree => {
    if (tree === null || typeof tree !== "object") {
      if (typeof tree === "string" && tree.startsWith("$")) return tree;
      return under ? "[redacted]" : masked;
    }
    // Whether `maskDeep` hides a text under this name, or behind this element.
    const hides = (view: unknown): boolean => JSON.stringify(maskDeep(view)).includes("[redacted]");
    const at = masked as Record<string, Tree>;
    const entries = Object.entries(tree).map(([key, value], i) => {
      const before = Array.isArray(tree) ? tree[i - 1] : undefined;
      const secret = Array.isArray(tree)
        ? typeof before === "string" && hides([before, "v"])
        : hides({ [key]: "v" });
      return [key, treeView(value, at[key] as Tree, under || secret)] as const;
    });
    return Array.isArray(tree) ? entries.map(([, value]) => value) : Object.fromEntries(entries);
  };

  // Where YAML still reads the damaged file, as another one, its own tree view says what is hidden.
  const shownByTree = (text: string): Set<string> => {
    try {
      const tree = maskDeep(readYaml(text, { logLevel: "silent" })) as Tree;
      return new Set(JSON.stringify(tree).match(/[qw]\d\w{4}/g));
    } catch {
      return new Set();
    }
  };

  test("the text reads as the tree view", () => {
    const wrong: unknown[] = [];
    let hiddenValues = 0;
    let shownValues = 0;
    for (const seed of [106, 2_106]) {
      const choices = seeded(seed);
      for (let i = 0; i < 400; i += 1) {
        const tree = madeUpTree(choices);
        const text = writtenYaml(tree, choices);
        expect([seed, i, readYaml(text)]).toEqual([seed, i, tree]);
        const masked = maskDeep(tree) as { [key: string]: Tree };
        const kept = new Set(textsOf(masked));
        const made = textsOf(tree).filter(isMade);
        hiddenValues += made.filter((value) => !kept.has(value)).length;
        shownValues += made.filter((value) => kept.has(value)).length;
        const shown = maskKeyedText(text);
        const wanted = treeView(tree, masked);
        if (JSON.stringify(readYaml(shown)) !== JSON.stringify(wanted)) {
          wrong.push({ seed, i, text, shown });
        }
      }
    }
    expect(wrong.slice(0, 2)).toEqual([]);
    expect(hiddenValues).toBeGreaterThan(1_000);
    expect(shownValues).toBeGreaterThan(1_000);
  }, 60_000);

  test("a damaged file shows nothing that the tree view of the whole one hides", () => {
    const wrong: unknown[] = [];
    const done = new Map<string, number>();
    for (const seed of [106, 7_106]) {
      const choices = seeded(seed);
      for (let i = 0; i < 120; i += 1) {
        const tree = madeUpTree(choices);
        const kept = new Set(textsOf(maskDeep(tree) as Tree));
        const words = textsOf(tree)
          .filter((value) => isMade(value) && !kept.has(value))
          .flatMap((value) => value.split(" and "))
          .map((word) => word.slice(0, 6));
        if (words.length === 0) continue;
        const some = textsOf(tree).filter((value) => isMade(value) && i % 3 === 0);
        const shared = new Map(some.slice(0, 3).map((value, n) => [value, `s${n}`]));
        for (const [how, text] of damagedTexts(writtenYaml(tree, choices, { shared }), choices)) {
          done.set(how, (done.get(how) ?? 0) + 1);
          const got = maskKeyedText(text);
          // The first characters of a value that is cut are its own already.
          const left = words.filter((word) => text.includes(word) && got.includes(word));
          if (left.length === 0) continue;
          const itsOwn = shownByTree(text);
          if (left.some((word) => !itsOwn.has(word))) wrong.push({ seed, i, how, text, got, left });
        }
      }
    }
    expect(wrong.slice(0, 2)).toEqual([]);
    expect(done.size).toBe(36);
    expect(Math.min(...done.values())).toBeGreaterThan(80);
    // Some seven thousand files are read, most of them line by line too.
  }, 120_000);

  test("lines that are commented out show nothing that the tree view hid", () => {
    const wrong: unknown[] = [];
    let done = 0;
    const choices = seeded(8_106);
    for (let i = 0; i < 400; i += 1) {
      const tree = madeUpTree(choices);
      const kept = new Set(textsOf(maskDeep(tree) as Tree));
      const words = textsOf(tree)
        .filter((value) => isMade(value) && !kept.has(value))
        .flatMap((value) => value.split(" and "))
        .map((word) => word.slice(0, 6));
      const some = i % 2 === 0 ? textsOf(tree).filter(isMade).slice(0, 3) : [];
      const shared = new Map(some.map((value, n) => [value, `s${n}`]));
      const lines = writtenYaml(tree, choices, { indented: true, shared }).split("\n");
      const from = choices.below(lines.length);
      const to = from + 1 + choices.below(4);
      for (const comment of [
        (line: string) => `# ${line}`,
        (line: string) => (line.startsWith(" ") ? `#${line.slice(1)}` : line),
        (line: string) => line.replace(/^ */, (indent) => `${indent}# `),
      ]) {
        const text = lines
          .map((line, n) => (n >= from && n < to && line.trim() !== "" ? comment(line) : line))
          .join("\n");
        const got = maskKeyedText(text);
        const left = words.filter((word) => text.includes(word) && got.includes(word));
        done += words.length > 0 ? 1 : 0;
        if (left.some((word) => !shownByTree(text).has(word))) wrong.push({ i, text, got, left });
      }
    }
    expect(wrong.slice(0, 2)).toEqual([]);
    expect(done).toBeGreaterThan(500);
  }, 60_000);

  test("whatever stands behind a credential's name on its line is hidden, however YAML reads it", () => {
    const { below, chars } = seeded(5_106);
    const pick = <T>(from: readonly T[]): T => from[below(from.length)] as T;
    const SIGNS = [
      "*",
      "&",
      "!",
      "%",
      "@",
      "{",
      "[",
      "#",
      "|",
      ">",
      "`",
      "'",
      '"',
      "-",
      "?",
      ":",
      "$",
    ];
    const seen = new Set<string>();
    for (let i = 0; i < 4_000; i += 1) {
      const words: string[] = [];
      const word = (): string => {
        words.push(`q${i}${chars(5, "abcdefgh")}z`);
        return words.at(-1) as string;
      };
      let value = below(4) === 0 ? "" : pick(SIGNS);
      for (let left = below(3); left >= 0; left -= 1) {
        value +=
          word() + pick([...SIGNS, "", ", ", "}", "]", ": ", ":", " ", " #", "; ", "!!", "=="]);
      }
      const comment = below(3) === 0 ? ` # ${word()}` : "";
      const name = pick(["apiKey", '"password"', "'env'", "headers", "BOT_TOKEN"]);
      const before = pick(["", "m:\n  ", "- ", "l:\n  - ", "m: {n: 1}\n", "{\n  ", 'say: "\n']);
      const text = `${before}${name}:${pick([" ", " ", "  ", ""])}${value}${comment}\nn: x\n`;
      const got = maskKeyedText(text);
      seen.add(value.charAt(0));
      // The names of a map stay: a word in braces with something behind its colon.
      const isName = (one: string): boolean =>
        new RegExp(`[{,?] *["']?${one}["']?: +[^\\s}]`).test(value + comment);
      const isVariable = (one: string): boolean =>
        new RegExp(`^\\$\\w*${one}\\w*[;,} ]*(?:$| #)`).test(value);
      const left = words.filter((one) => got.includes(one) && !isName(one) && !isVariable(one));
      expect([text, got, left]).toEqual([text, got, []]);
    }
    expect(seen.size).toBeGreaterThan(SIGNS.length - 1);
  }, 60_000);

  test("values written once and used through an alias are hidden where one use is", () => {
    const choices = seeded(3_106);
    let both = 0;
    for (let i = 0; i < 200; i += 1) {
      const tree = madeUpTree(choices);
      const texts = textsOf(tree).filter(isMade);
      const shared = new Map(
        texts.filter(() => choices.below(3) === 0).map((v, n) => [v, `s${n}`]),
      );
      if (shared.size === 0) continue;
      const kept = new Set(textsOf(maskDeep(tree) as Tree));
      const shown = maskKeyedText(writtenYaml(tree, choices, { shared }));
      for (const value of shared.keys()) {
        both += kept.has(value) ? 0 : 1;
        expect([i, value, shown.includes(value)]).toEqual([i, value, kept.has(value)]);
      }
    }
    expect(both).toBeGreaterThan(50);
  }, 30_000);

  test("a file with no credential comes back as it came", () => {
    const choices = seeded(4_106);
    const plain = (tree: Tree): Tree => {
      if (Array.isArray(tree))
        return tree.map((v) => (typeof v === "string" && v.startsWith("-") ? "x" : plain(v)));
      if (tree === null || typeof tree !== "object") return tree;
      return Object.fromEntries(Object.entries(tree).map(([, v], i) => [`n${i}`, plain(v)]));
    };
    for (let i = 0; i < 300; i += 1) {
      const text = writtenYaml(plain(madeUpTree(choices)) as { [key: string]: Tree }, choices);
      for (const whole of [text, `${text}\nx: "`]) expect(maskKeyedText(whole)).toBe(whole);
    }
    for (const text of [
      "# The model\r\n\r\nname: crm   # ours\r\n\tx\r\n\r\n",
      "",
      "\n",
      "\r",
      "---\na: 1\n...\n",
      "a:   1\n\n\n# b: 2\n",
      "Some prose. It has a word: this one, and (a: b).\n\n- one\n- two\n",
      'x = {a: 1, "b": [2, 3]}; // c\n',
    ]) {
      expect(maskKeyedText(text)).toBe(text);
    }
  }, 30_000);
});

describe("the work is in proportion to the text", () => {
  /**
   * The characters that are read, counted, not timed, those that the YAML library reads among them. At
   * each value the library asks for the rest of its line with `substring`, which copies nothing, so the
   * length of that is taken off.
   */
  const readIn = (text: string, mask = maskKeyedText): number => {
    const real = String.prototype.substring;
    let shared = 0;
    String.prototype.substring = function (this: string, ...args: Parameters<typeof real>) {
      const out = real.apply(this, args);
      shared += out.length;
      return out;
    };
    try {
      const read = charactersRead(text, mask, 20_000);
      return read - shared;
    } finally {
      String.prototype.substring = real;
    }
  };
  const units: ReadonlyArray<readonly [string, string, string?, string?]> = [
    ["names on lines", `apiKey: ${VALUE}\n`],
    ["names whose values are below", `apiKey:\n  a: ${VALUE}\n`],
    ["names in braces on one line", `{apiKey: "${VALUE}"}, `],
    ["flags on one line", `[--api-key, ${VALUE}], `],
    ["flags after flags", "--api-key, "],
    ["flags on lines", "- --api-key\n"],
    ["open braces", "{apiKey: "],
    ["open brackets", "["],
    ["open quotes", '{apiKey: "'],
    ["blocks", `apiKey: |\n  ${VALUE}\n`],
    ["lines of a text", "  a word: b\n"],
    ["spaces", " "],
    ["blank lines", " \r\n"],
    ["comments under a name", "env:\n# A: b\n  # c\n"],
    ["comments in brackets", "# a\n", "env: [\n", "]\n"],
    ["blank lines in a plain value", "\n", "a: b\n", "  c\n"],
    ["commas", ","],
    ["backslashes", "\\"],
    ["breaks taken out", "a\\\n"],
    ["anchors and aliases", "- &a [*a ]\n"],
    ["marks of merges", "<<<<<<< a\nenv:\n=======\n  A: b\n>>>>>>> b\n"],
    ["dashes and signs in front", "- ? &a !b /* c */ "],
    ["colons in a name", "a:b"],
    ["quotes behind a name", "apiKey: ''"],
    ["weak ends", "}{apiKey: a\n"],
    ["comments behind a list", "# a: b\n", "env:\n  A: b\n"],
    ["names in comments", "# n: b # apiKey\n", "n: x\n"],
    ["names and values in one word", "apiKey:a, ", "[", "]\n"],
    ["lines that may end what is hidden", "b: c\n# n\n\n", "a: b: c\nenv:\n"],
    ["anchors on one line", "&a *a ", "a: b: c\n"],
    ["signs of anchors", "&", "*a\na: b: c\n"],
    ["escapes in a word", "\\u004b", "a: b: c\n"],
    ["names of variables", "${key", "a: b: c\n"],
    ["open comments", "/*", "a: b: c\nenv\n"],
    ["open comments and one end", "/* ", "a: b: c\nenv\n", "*/\n"],
    // Inside a hidden list or value of a file that does not parse, and one that YAML can't read.
    ["brackets in a hidden list", "}", "apiKey: [\n  a", 'b\n]\nx: "\n'],
    ["names in a file that closes too many", '"apiKey": "a", ', "}{", "\n"],
    ["lines of an open list", "  a, b\n", "it's: '\nenv: [\n", ""],
    ["lines of an open string", "  a, b\n", "it's: '\nenv: \"\n", ""],
  ];
  for (const [what, unit, head = "", tail = ""] of units) {
    test(what, () => {
      const read = (length: number): number => {
        return readIn(head + unit.repeat(Math.ceil(length / unit.length)) + tail);
      };
      const once = read(4_000);
      expect(once).toBeGreaterThanOrEqual(4_000);
      expect([what, read(8_000) / once < 2.3]).toEqual([what, true]);
    });
  }

  test("names behind a long run of signs", () => {
    for (const mask of [maskKeyedText, maskProse]) {
      for (const sign of ["#", "# ", '"', "- "]) {
        // The `x` says something, so no name behind it is all the line says.
        const read = (n: number): number =>
          readIn(`# ${sign.repeat(n / sign.length)} x${" env #".repeat(n / 8)}\n`, mask);
        expect([sign, read(16_000) / read(8_000) < 2.3]).toEqual([sign, true]);
      }
    }
  });

  test("names on the lines of a text that was never meant to be YAML", () => {
    for (const unit of ["apiKey: a\n", "env ", "--api-key ", "/*", "key: "]) {
      const read = (length: number): number =>
        readIn(`a: b: c\n${unit.repeat(length / unit.length)}`, maskProse);
      expect([unit, read(8_000) / read(4_000) < 2.3]).toEqual([unit, true]);
    }
  });

  test("a value with a name of its own is read once, however many aliases and anchors have that name", () => {
    // What is counted is how often a value is looked at.
    const looks = (n: number): number => {
      const text = `x:\n${"- &a 1\n".repeat(n)}env:\n${"- *a\n".repeat(n)}`;
      const has = Set.prototype.has;
      let count = 0;
      Set.prototype.has = function (this: Set<unknown>, value: unknown) {
        count += 1;
        return has.call(this, value);
      };
      try {
        expect(maskKeyedText(text)).toBe(text.replaceAll("&a 1", `&a ${R}`));
      } finally {
        Set.prototype.has = has;
      }
      return count;
    };
    const once = looks(200);
    expect(once).toBeGreaterThan(400);
    expect(looks(400) / once).toBeLessThan(2.3);
  });

  test("a long name that many aliases stand for is read once", () => {
    const read = (n: number): number => {
      const text = `- &a ${"b ".repeat(n)}\n${"- *a\n".repeat(n)}`;
      return charactersRead(text, maskKeyedText, 20_000);
    };
    const once = read(500);
    expect(read(1_000) / once).toBeLessThan(2.3);
  });

  test("a text with very many values is masked", () => {
    const line = `apiKey: ${VALUE}\n`;
    const text = `it's: '\n${line.repeat(300_000)}`;
    const shown = maskKeyedText(text).split("\n");
    expect([shown.length, shown[1], shown[300_000]]).toEqual([300_002, `apiKey: ${FIRST}`, R]);
    // Five million characters, for a few seconds, and many more on a busy machine.
  }, 180_000);

  test("a text too deep for the parser is one that can't be read", () => {
    const deep = `${"[".repeat(5_000)}${"]".repeat(5_000)}\n`;
    expect(maskKeyedText(`${deep}apiKey: ${VALUE}\n`)).toBe(`${deep}apiKey: ${FIRST}\n`);
    const nested = `${"  ".repeat(300)}apiKey: ${VALUE}`;
    const blocks = Array.from({ length: 300 }, (_, i) => `${"  ".repeat(i)}a:`).join("\n");
    expect(maskKeyedText(`${blocks}\n${nested}\n`)).not.toContain(VALUE);
  });
});
