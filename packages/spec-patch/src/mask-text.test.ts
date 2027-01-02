/**
 * `maskText`: the credentials in a URL, behind a name in camel or snake case and behind a
 * command-line flag, in plain text and in a text that JSON wrote, whatever stands beside them; and
 * that a run of what begins one of them is read a bounded number of times.
 */
import { describe, expect, test } from "bun:test";
import {
  HIDDEN,
  TEXT_READINGS,
  TOKEN_READINGS,
  URL_READINGS,
  inTurn,
} from "./__test__/by-expression";
import { charactersRead } from "./__test__/read-count";
import { scanWork } from "./__test__/scan-work";
import {
  ALNUM,
  BASE64,
  IN_FRONT,
  UPPER,
  URL_SAFE,
  WRITERS,
  leftOf,
  readBack,
  seeded,
  writtenBy,
} from "./__test__/written-json";
import { maskCredentialTokens } from "./index";
import { credentialStretches, maskText, maskTokens, queryPairs } from "./mask-text";

describe("maskText", () => {
  const { chars } = seeded(7);
  const opaque = chars(40, ALNUM);

  test("a flag behind bearer is shown and its value is not", () => {
    for (const flag of ["--api-key", "--password", "--secret", "--api-token"]) {
      for (const between of [" ", "=", "   "]) {
        expect(maskText(`run --auth-type bearer ${flag}${between}plainvalue1 -v`)).toBe(
          `run --auth-type bearer ${flag}${between}*** -v`,
        );
      }
    }
  });

  test("a value behind a name in camel or snake case, plural or not, is hidden", () => {
    for (const name of [
      "signingSecret",
      "botTokens",
      "SLACK_SIGNING_SECRET",
      "bot-token",
      "MY_KEYS",
      "v2Key",
      "secreToken",
    ]) {
      expect(maskText(`${name}: "${opaque}"`)).toBe(`${name}: "***"`);
      expect(maskText(`${name}=${opaque}`)).toBe(`${name}=***`);
    }
    for (const text of [`monkey: ${opaque}`, `donkeys=${opaque}`, `botToken: ${opaque.slice(9)}`]) {
      expect(maskText(text)).toBe(text);
    }
  });

  test("a URL's password, its opaque path segment and its named or opaque query values are hidden", () => {
    for (const [url, wanted] of [
      ["https://user:hunter2@x.test/a", "https://user:***@x.test/a"],
      [`https://${opaque}@x.test/a`, "https://***@x.test/a"],
      ["ssh://git@x.test/o/r", "ssh://git@x.test/o/r"],
      [`https://x.test/v2/${opaque}/mcp`, "https://x.test/v2/***/mcp"],
      ["https://x.test/a?b=c&api_key=short&d=e#f", "https://x.test/a?b=c&api_key=***&d=e#f"],
      [`https://x.test/a?b=${opaque};c=d`, "https://x.test/a?b=***;c=d"],
      ["https://x.test/a?token=", "https://x.test/a?token=***"],
      ["https://x.test/a?api_key=short#top", "https://x.test/a?api_key=***#top"],
      ["https://sixteen-letters1@x.test/a", "https://***@x.test/a"],
      ["https://fifteen-letters@x.test/a", "https://fifteen-letters@x.test/a"],
      ["postgres://u:p@ssword1@h/db", "postgres://u:***@h/db"],
      ["postgres://u@name:hunter2@h/db", "postgres://u@name:***@h/db"],
      ["postgres://u:pa(ss),[w]{o}rd1@h/db", "postgres://u:***@h/db"],
      ["http://localhost:3000](mailto:bob@x.test)", "http://localhost:3000](mailto:bob@x.test)"],
      ["postgres://u:pa(ss)${x}w@h/db", "postgres://u:***@h/db"],
      ["postgres://u:$hunter2@h/db", "postgres://u:***@h/db"],
      [`https://x.test/v2/${opaque}&next=1/a`, "https://x.test/v2/***/a"],
      [`1://x.test/v2/${opaque}`, `1://x.test/v2/${opaque}`],
    ] as const) {
      expect(maskText(`see ${url} now`)).toBe(`see ${wanted} now`);
    }
  });

  test("a variable's name in a URL is shown, and so is a digest that is a file's name", () => {
    const digest = "a1".repeat(20);
    for (const text of [
      "git clone https://x-access-token:${GH_TOKEN}@x.test/acme/app.git",
      "git clone https://${GH_TOKEN}@x.test/acme/app.git",
      "`https://bot:${process.env.GH_TOKEN}@x.test/`",
      `https://x.test/a/${digest}.tar.gz`,
      `https://x.test/a?file=${digest}.tar.gz&n=1`,
    ]) {
      for (let depth = 0; depth <= 3; depth += 1) {
        const written = writtenBy(JSON.stringify, text, depth);
        expect(maskText(written)).toBe(written);
      }
    }
  });

  test("a URL whose user or password is a variable's name is read to its end", () => {
    for (const user of [
      "bot:${GH_TOKEN}",
      "${GH_TOKEN}",
      "${THE_LONGER_USER_NAME}",
      "${THE_LONGER_USER_NAME}:${GH_TOKEN}",
    ]) {
      for (const [rest, wanted] of [
        [`x.test/v2/${opaque}/mcp`, "x.test/v2/***/mcp"],
        ["x.test/a?b=c&api_key=short&d=e", "x.test/a?b=c&api_key=***&d=e"],
        [`x.test/a?b=${opaque}`, "x.test/a?b=***"],
        ["x.test/?next=https://u:hunter2@y.test/", "x.test/?next=https://u:***@y.test/"],
      ] as const) {
        expect(maskText(`see https://${user}@${rest} now`)).toBe(
          `see https://${user}@${wanted} now`,
        );
      }
    }
    expect(maskText("https://${USER}:hunter2@x.test/a")).toBe("https://${USER}:***@x.test/a");
  });

  test("the end of a token is no flag, unless a value is assigned to it", () => {
    const token = ["s", "k-proj-example-token"].join("");
    const slack = ["xo", "xb-0123456789-secret"].join("");
    for (const [text, wanted] of [
      [`OPENAI=${token}\nSHARED_ONLY=yes`, "OPENAI=***\nSHARED_ONLY=yes"],
      [
        `  A: "${slack}",\n  SLACK_CHANNEL: "general-talk"`,
        '  A: "***",\n  SLACK_CHANNEL: "general-talk"',
      ],
      [`${token} plainvalue1`, "*** plainvalue1"],
      [`${token} ${slack} --api-key plainvalue1`, "*** *** --api-key ***"],
      [
        "Authorization: Bearer your-api-token\nContent-Type: x",
        "Authorization: Bearer ***\nContent-Type: x",
      ],
      ["bearer\n--basic-auth plainvalue1", "bearer *** ***"],
      ["Bearer \u001b[1m--basic-auth plainvalue1", "Bearer *** ***"],
      // Any of these may be a name with its value.
      [`${token}: plainvalue1`, "***: ***"],
      [`${token}=plainvalue1`, "***=***"],
      [`--${token} plainvalue1`, "--*** ***"],
    ] as const) {
      for (let depth = 0; depth <= 3; depth += 1) {
        const shown = maskText(writtenBy(JSON.stringify, text, depth));
        expect(readBack(shown, depth)).toBe(wanted);
      }
    }
  });

  test("a value behind a name and a colour code is hidden", () => {
    for (const colour of ["\u001b[1m", "\u001b[32m", "\u001b[38;2;248;248;242;48;2;39;40;34m"]) {
      for (const [text, wanted] of [
        [`API key: ${colour}${opaque}\u001b[0m`, `API key: ${colour}***\u001b[0m`],
        [`token=${colour}${opaque}`, `token=${colour}***`],
        [`botToken: ${colour}${opaque}`, `botToken: ${colour}***`],
      ] as const) {
        for (let depth = 0; depth <= 3; depth += 1) {
          const shown = maskText(writtenBy(JSON.stringify, text, depth));
          expect(readBack(shown, depth)).toBe(wanted);
        }
      }
    }
  });

  test("a URL inside another one is read as a URL of its own", () => {
    for (const [url, wanted] of [
      ["https://user:hunter2@y.test/", "https://user:***@y.test/"],
      [`https://y.test/v2/${opaque}/mcp`, "https://y.test/v2/***/mcp"],
      ["https://y.test/b?api_key=short&c=d", "https://y.test/b?api_key=***&c=d"],
      [`https://y.test/b?c=${opaque}`, "https://y.test/b?c=***"],
      [
        "https://y.test/?u=https://user:hunter2@z.test/",
        "https://y.test/?u=https://user:***@z.test/",
      ],
      ["https://y.test/#https://z.test/?token=short", "https://y.test/#https://z.test/?token=***"],
      ["https://y.test/?token=https://z.test/hook1", "https://y.test/?token=***"],
    ] as const) {
      for (const outer of [
        "https://x.test/login?a=1&next=",
        "https://x.test/login?next=",
        "https://x.test/?a=b#c&next=",
        "https://x.test/web/2020/",
        "curl https://x.test/x&",
      ]) {
        const said = { url: `${outer}${url}`, n: 1 };
        const hidden = { url: `${outer}${wanted}`, n: 1 };
        expect(maskText(said.url)).toBe(hidden.url);
        for (const [, write] of WRITERS) {
          expect(JSON.parse(maskText(write(said)))).toEqual(hidden);
        }
      }
    }
    // The value of a credential's name is hidden whole, a URL or not.
    expect(maskText("https://x.test/?token=https://y.test/a&b=c")).toBe(
      "https://x.test/?token=***&b=c",
    );
  });

  test("a flag's value is found behind up to four separators and a quote", () => {
    const list = (shown: string): string => `[\n "--api-key",\n  "${shown}"\n]`;
    expect(maskText(list("plainvalue1"))).toBe(list("***"));
    expect(maskText("run --api-key $'plainvalue1' -v")).toBe("run --api-key $'***' -v");
    expect(maskText("run --password=$'plainvalue1'")).toBe("run --password=$'***'");
    expect(maskText("run --api-key $PLAIN_VALUE")).toBe("run --api-key $PLAIN_VALUE");
    expect(maskText(JSON.stringify(list("plainvalue1")))).toBe(JSON.stringify(list("***")));
  });

  test("a name on the line behind bearer keeps its value hidden", () => {
    for (const say of [
      (shown: string) => `auth:\n  type: bearer\n  access-token: ${shown}`,
      (shown: string) => `auth:\n  type: bearer\n  password: "${shown}"`,
      (shown: string) => `token_type: bearer\n  access_token: ${shown}`,
      (shown: string) => `AUTH_TYPE=bearer\nMY_API_KEY=${shown}`,
      (shown: string) => `\nbearer access_token=${shown}`,
      (shown: string) => `\tbearer X-Api-Key:${shown}`,
      (shown: string) => `{"token_type":"bearer","access_token":"${shown}"}`,
    ]) {
      for (const [, write] of WRITERS) {
        for (let depth = 0; depth <= 3; depth += 1) {
          expect(readBack(maskText(writtenBy(write, say(opaque), depth)), depth)).toBe(say("***"));
        }
      }
    }
    // A word that is a name and a token too: both are hidden.
    for (const text of [
      `AUTH=bearer\nMY_SECRETS=${opaque}`,
      `bearer\napi-token ${opaque}`,
      `bearer\nconfig.api_key=${opaque}`,
      "bearer\n--basic-auth plainvalue1",
      "bearer\npostgresql://user:plainvalue1@h/db",
    ]) {
      for (let depth = 0; depth <= 3; depth += 1) {
        const shown = maskText(writtenBy(JSON.stringify, text, depth));
        expect([text, leftOf(opaque, shown), shown.includes("plainvalue1")]).toEqual([
          text,
          undefined,
          false,
        ]);
      }
    }
  });

  test("in a URL that JSON wrote, only the credentials change", () => {
    for (const [written, wanted] of [
      [`https:\\/\\/x.test\\/v2\\/${opaque}\\/mcp`, "https:\\/\\/x.test\\/v2\\/***\\/mcp"],
      [
        "https://x.test/a?b=c\\u0026api_key\\u003dshort\\u0026d=e",
        "https://x.test/a?b=c\\u0026api_key\\u003d***\\u0026d=e",
      ],
      ["https:\\/\\/user:hun\\u002Bter\\/@x.test", "https:\\/\\/user:hun\\u002Bter\\/@x.test"],
      ["https:\\/\\/user:hun\\u002Bter@x.test\\/a", "https:\\/\\/user:***@x.test\\/a"],
    ] as const) {
      expect(maskText(`{"url":"${written}","n":1}`)).toBe(`{"url":"${wanted}","n":1}`);
    }
  });

  test("it hides what it hides in the text the JSON holds, and the text still parses", () => {
    const seed = 98;
    const { chars: made } = seeded(seed);
    const kinds: ReadonlyArray<readonly [string, () => string]> = [
      ["camel", () => `signingSecret: ${made(40, BASE64)}+/`],
      ["snake", () => `MY_TOKENS="${made(40, BASE64)}+/"`],
      ["kebab field", () => `"bot-token": "${made(40, BASE64)}+/"`],
      ["flag", () => `run --api-key ${made(8, BASE64)}+/`],
      ["flag assigned", () => `run --password='${made(8, BASE64)}+/'`],
      ["flag in a list", () => `["--api-key", "${made(8, BASE64)}+/"]`],
      ["flag in a list of lines", () => `["--secret",\n "${made(8, BASE64)}+/"]`],
      ["flag behind bearer", () => `--auth-type bearer --api-key ${made(8, BASE64)}+/`],
      ["URL password", () => `https://user:${made(9, ALNUM)}+@x.test/a`],
      ["URL password outside ASCII", () => `https://user:p\u00e4${made(9, ALNUM)}@x.test/a`],
      ["URL path", () => `https://x.test/v2/${made(40, URL_SAFE)}/mcp`],
      ["URL query", () => `https://x.test/a?b=c&api_key=${made(9, ALNUM)}+&d=e`],
      ["URL query outside ASCII", () => `https://x.test/a?password=p\u00e4${made(9, ALNUM)}&d=e`],
    ];
    const wrong: unknown[] = [];
    let hidden = 0;
    for (let round = 0; round < 6; round += 1) {
      for (const [kind, make] of kinds) {
        for (const before of IN_FRONT) {
          const text = `said:${before}${make()} and more`;
          const wanted = maskText(text);
          if (wanted.includes("***")) hidden += 1;
          for (const [writer, write] of WRITERS) {
            let written = text;
            for (let depth = 1; depth <= 3; depth += 1) {
              written = write({ log: written });
              const got = readBack(maskText(written), depth);
              if (got !== wanted) wrong.push({ seed, kind, writer, depth, before, got, wanted });
            }
          }
        }
      }
    }
    expect(wrong.slice(0, 3)).toEqual([]);
    expect(hidden).toBe(6 * kinds.length * IN_FRONT.length);
  }, 30_000);

  test("no eight characters of a value are left, whatever stands beside it", () => {
    const seed = 2_098;
    const { chars: made } = seeded(seed);
    const kinds: ReadonlyArray<readonly [string, () => string, (value: string) => string]> = [
      ["sk", () => made(30, URL_SAFE), (v) => `${["s", "k-"].join("")}${v}`],
      ["whsec", () => made(43, BASE64), (v) => `${["wh", "sec_"].join("")}${v}=`],
      ["bot", () => made(35, URL_SAFE), (v) => `123456789:${v}`],
      ["bearer", () => made(24, BASE64), (v) => `Bearer ${v}==`],
      ["context", () => made(40, BASE64), (v) => `token: ${v}`],
      ["assigned", () => made(40, BASE64), (v) => `MY_API_KEY=${v}`],
      ["camel", () => made(40, URL_SAFE), (v) => `"botToken": "${v}"`],
      ["flag", () => made(12, ALNUM), (v) => `--api-key ${v}`],
      ["flag assigned", () => made(12, ALNUM), (v) => `--password='${v}'`],
      ["URL password", () => made(12, ALNUM), (v) => `https://user:${v}@y.test/a`],
      ["URL path", () => made(40, URL_SAFE), (v) => `https://y.test/v2/${v}`],
      ["URL query", () => made(12, ALNUM), (v) => `https://y.test/a?api_key=${v}`],
    ];
    const before = [
      "",
      "bearer\n",
      "AUTH_TYPE=bearer\n",
      "type: bearer\n  ",
      "https://x.test/a?next=",
      "https://x.test/a&",
      "https://x.test/#",
      "https://user:other@x.test/ ",
      "\u001b[1m",
      "\u001b[01;31m\u001b[K",
    ];
    const after = [
      "",
      " and more",
      "\u001b[0m",
      "&next=https://z.test/",
      "\npassword: x",
      " bearer\n",
      ", --no-auth",
    ];
    const wrong: unknown[] = [];
    for (const [kind, make, say] of kinds) {
      for (const front of before) {
        for (const behind of after) {
          const value = make();
          const text = `${front}${say(value)}${behind}`;
          for (const [writer, write] of WRITERS) {
            for (let depth = 0; depth <= 3; depth += 1) {
              const got = readBack(maskText(writtenBy(write, text, depth)), depth);
              const left = leftOf(value, got);
              if (left !== undefined || got.startsWith("does not parse")) {
                wrong.push({ seed, kind, writer, depth, front, behind, got, left });
              }
            }
          }
        }
      }
    }
    expect(wrong.slice(0, 3)).toEqual([]);
  }, 60_000);

  test("it hides what its readings hide as one expression each, and in plain text nothing else", () => {
    const seed = 98_098;
    const { below, chars: made } = seeded(seed);
    const pick = <T>(from: readonly T[]): T => from[below(from.length)] as T;
    const words =
      "key token secret password credential auth KEY Keys TOKENS api api_ API- monkey Token bearer Bearer botToken signingSecret SLACK_SIGNING_SECRET MY_SECRETS bot-token access_token --api-key --password --basic-auth --no-auth -v x s next a user".split(
        " ",
      );
    const marks = [
      ...[" ", " ", "  ", "\n", "\t", ":", ": ", "=", "= ", "'", '"', "-", "_", ".", "/", "+", "&"],
      ...["?", "#", ";", ",", "@", "***", "\u00e9", "(", ")", "{", "\u001b[1m", "\u001b[0m"],
    ];
    const starts = [
      ...["bearer\n", "AUTH_TYPE=bearer\n", "type: bearer\n  ", "1234567:", "https://", "a://"],
      ...["http://user:", "https://x.test/v2/", "https://x.test/a?b=c&api_key=", "?token=", "://"],
      ...["https://x.test/a?next=https://", "&next=http://"],
      ...[
        ["s", "k-"],
        ["gh", "p_"],
        ["xo", "xb-"],
        ["AK", "IA"],
        ["ch", "p_"],
        ["wh", "sec_"],
      ].map((parts) => parts.join("")),
    ];
    const lengths = [3, 7, 8, 9, 12, 15, 16, 17, 31, 32, 33, 35, 40, 43, 44];
    const alphabets = [UPPER, ALNUM, URL_SAFE, BASE64];
    /**
     * Is the value that the reference hides at `at` one of a flag whose name is the end of a token
     * that is hidden, with no `:` or `=` between? The reference knows no colour code, so it may not
     * have seen that token.
     */
    const behindToken = (
      text: string,
      reference: string,
      hidden: Uint8Array,
      at: number,
    ): boolean => {
      if (inTurn(text, TEXT_READINGS.slice(0, -1))[at] === HIDDEN) return false;
      let from = at;
      while (reference[from - 1] === HIDDEN) from -= 1;
      const gap = /(?:[\s,"']|\\+(?:[nrt"']|u002[27])?)+$/.exec(text.slice(0, from))?.[0] ?? "";
      return gap !== "" && hidden[from - gap.length - 1] === 1;
    };
    /** Where `reference` hides a character and `stretches` do not, or -1. */
    const shownAt = (text: string, reference: string): number => {
      const hidden = new Uint8Array(text.length);
      for (const [start, end] of credentialStretches(text)) hidden.fill(1, start, end);
      // A dash or an `s` between a name and its value goes to a value that is too short without.
      let name = true;
      for (let at = 0; at < text.length; at += 1) {
        if (reference[at] !== HIDDEN) name = true;
        else if (hidden[at] === 1) name = false;
        else if (name && /[-sS]/.test(text.charAt(at))) continue;
        else if (!behindToken(text, reference, hidden, at)) return at;
      }
      return -1;
    };
    const readings = [...TEXT_READINGS, ...TOKEN_READINGS, ...URL_READINGS];
    /** Whether a reading hides it, begun at the text's start or at a word inside another's match. */
    const isHidden = (text: string, at: number): boolean => {
      for (let from = 0; from <= at; from += 1) {
        if (/\w/.test(text.charAt(from - 1))) continue;
        const rest = text.slice(from);
        if (readings.some((reading) => reading(rest)[at - from] === HIDDEN)) return true;
      }
      return false;
    };
    /** Where the stretches hide a character that no reading hides, or -1. */
    const hiddenAt = (text: string): number => {
      const whole = readings.map((reading) => reading(text));
      for (const [start, end] of credentialStretches(text)) {
        for (let at = start; at < end; at += 1) {
          // The gap behind `bearer` goes with its token.
          if (/\s/.test(text.charAt(at)) || whole.some((read) => read[at] === HIDDEN)) continue;
          if (!isHidden(text, at)) return at;
        }
      }
      return -1;
    };
    const wrong: unknown[] = [];
    let masked = 0;
    let both = 0;
    for (let i = 0; i < 60_000; i += 1) {
      let text = "";
      for (let k = 1 + below(6); k > 0; k -= 1) {
        text += pick([words, marks, starts][below(3)] as readonly string[]);
        if (below(2) === 0) text += made(pick(lengths), pick(alphabets));
        text += pick(marks);
      }
      // A `/` in a password ends the host, unless another reading hid it first.
      if (/:\/\/[^@\s"]*\/[^@\s"]*@/.test(text)) continue;
      const depth = below(4);
      const written = writtenBy(pick(WRITERS)[1], text, depth);
      const reference = inTurn(written, TEXT_READINGS);
      if (reference !== written) masked += 1;
      const at = shownAt(written, reference);
      if (at !== -1) wrong.push({ seed, written, reference, at });
      // The expressions read no escape and no colour code, so the other direction needs neither.
      if (depth > 0 || text.includes("\u001b")) continue;
      if (reference !== written) both += 1;
      const more = hiddenAt(text);
      if (more !== -1) wrong.push({ seed, text, hidden: more });
    }
    expect(wrong.slice(0, 3)).toEqual([]);
    expect(masked).toBeGreaterThan(10_000);
    expect(both).toBeGreaterThan(2_000);
  }, 120_000);

  test("a value of any length is masked whole, however its characters are written", () => {
    // Past some hundred thousand repeats of a group the engine answers "not found".
    for (const unit of ["a", "\\/", "aB3\\u002B"]) {
      const run = unit.repeat(1_000_000);
      expect(maskText(`botToken:${run}`)).toBe("botToken:***");
      expect(maskText(`--api-key ${run}`)).toBe("--api-key ***");
    }
    const path = "a\\/".repeat(1_000_000);
    expect(maskText(`https:\\/\\/x.test\\/${path}${opaque}`)).toBe(
      `https:\\/\\/x.test\\/${path}***`,
    );
  }, 60_000);
});

describe("maskText reads a run a bounded number of times", () => {
  // Counted, not timed. A run read again from every place in it stops at the bound at once.
  const N = 20_000;
  for (const unit of [
    "a://",
    "://",
    "a://?",
    "a://?x=",
    "a://?token=",
    "a://#",
    "a://b@",
    "a://b:(",
    "?token=a://b&",
    "-key=",
    "-key-",
    "aKey",
    "aKey-",
    "_key",
    "--auth ",
    "\\",
    "\\/",
    "\\u0026",
    "\\n",
    "[1m",
    "bearer a_key:",
  ]) {
    test(JSON.stringify(unit), () => {
      // The `=` ends the name that a query left open at each `?`.
      const run = (length: number): string => `${unit.repeat(Math.ceil(length / unit.length))}=x`;
      const once = charactersRead(run(N), maskText);
      const twice = charactersRead(run(2 * N), maskText);
      expect(once).toBeGreaterThanOrEqual(N);
      expect(twice / once).toBeLessThan(2.05);
    });
  }

  test("a search for a run of backslashes takes the run, whatever stands behind it", () => {
    // A count sees what a pattern passes over, and not one that starts over inside a single search
    // because what it wants behind the run is not there. So no pattern may want anything.
    const patterns = new Map<string, RegExp>();
    const real = RegExp.prototype.exec;
    RegExp.prototype.exec = function (this: RegExp, input: string) {
      patterns.set(String(this), this);
      return real.call(this, input);
    };
    try {
      maskText(`token: "${"\\".repeat(9)}" https://x.test/ --api-key bearer x`);
    } finally {
      RegExp.prototype.exec = real;
    }
    const run = "\\".repeat(100);
    const searches = [...patterns.values()].filter(
      ({ source, sticky }) => !sticky && /^(?:\((?:\?:)?)*\\\\(?:[+*]|\{\d+,\})/.test(source),
    );
    expect(searches.length).toBeGreaterThan(0);
    for (const { source, flags } of searches) {
      for (const behind of ["", "u00", " u0026", '"', "x"]) {
        const [taken] = new RegExp(source, flags.replace("g", "")).exec(run + behind) ?? [""];
        expect([source, behind, taken.startsWith(run)]).toEqual([source, behind, true]);
      }
    }
  });

  test("a long run of backslashes stays as it is, whatever ends it", () => {
    const run = "\\".repeat(200_000);
    for (const text of [run, `${run}u00`, `${run} u0026`, `x${run}"`]) {
      expect(maskText(text)).toBe(text);
    }
    // A run that ends in a slash is that slash, and a value may begin with one.
    expect(maskText(`botToken:${run}/${"a1".repeat(20)}`)).toBe("botToken:***");
  }, 20_000);
});

describe("queryPairs", () => {
  const QUERY_PAIR = /[?&;]([^=&;]*)=([^&;]*)/g;
  const read = (text: string): string[][] =>
    [...queryPairs(text)].map(({ name, value }) => [text.slice(...name), text.slice(...value)]);

  test("finds the pairs its expression finds", () => {
    const pieces = ["?", "&", ";", "=", "a", "b"];
    const differ: string[] = [];
    let checked = 0;
    const visit = (text: string, depth: number): void => {
      checked += 1;
      const wanted = [...text.matchAll(QUERY_PAIR)].map((m) => [m[1], m[2]]);
      if (JSON.stringify(read(text)) !== JSON.stringify(wanted)) differ.push(text);
      if (depth < 6) for (const piece of pieces) visit(text + piece, depth + 1);
    };
    visit("", 0);
    for (const text of ["?apikey=abc&x=1", "?a=1;b=2#f", "??a=b", "?a&b=c", "?a=b=c&&d="]) {
      visit(text, 6);
    }
    expect(differ).toEqual([]);
    expect(checked).toBe((6 ** 7 - 1) / 5 + 5);
  }, 20_000);

  test("reads each character a bounded number of times", () => {
    for (const unit of ["?", "?a", "?a=b&"]) {
      const text = unit.repeat(20_000 / unit.length);
      const most = 8 * text.length;
      const { work } = scanWork(most, () => [...queryPairs(text)].length);
      expect([unit, work <= most, work >= text.length]).toEqual([unit, true, true]);
    }
  });
});

describe("a credential with a character in it that nobody sees", () => {
  const secret = ["sk", "ant", "api03", "qwertzuiop1234567890ASDF"].join("-");

  test("is masked whole, wherever it is cut, and the rest of the text stays as it came", () => {
    for (const unseen of ["\u200B", "\u00AD\u2060", String.fromCodePoint(0xe0041)]) {
      for (let at = 1; at < secret.length; at += 1) {
        const split = `${secret.slice(0, at)}${unseen}${secret.slice(at)}`;
        const text = `\u200Ea${unseen}b ${split}${unseen} c\u200D`;
        expect([at, maskText(text)]).toEqual([at, `\u200Ea${unseen}b ***${unseen} c\u200D`]);
        expect([at, maskTokens(text)]).toEqual([at, maskText(text)]);
      }
    }
  });

  test("is masked whole when a JSON or YAML writer wrote that character as an escape", () => {
    const spellings = ["\\u200B", "\\u200b\\u2060", "\\uDB40\\uDC41", "\\ud800", "\\ufe0f"];
    spellings.push("\\U0000200B", "\\U000E0041", "\\x1b", "\\x07", "\\\\u200b", "\\\\\\\\x1B");
    spellings.push(...[..."0abefrvNLP"].map((letter) => `\\${letter}`), "\u200B\\e\u200B");
    for (const written of spellings) {
      for (let at = 1; at < secret.length; at += 1) {
        const text = `a: "${secret.slice(0, at)}${written}${secret.slice(at)}${written}" # b`;
        const shown = `a: "***${written}" # b`;
        expect([written, at, maskText(text)]).toEqual([written, at, shown]);
        expect([written, at, maskCredentialTokens(text)]).toEqual([written, at, shown]);
      }
    }
    // A password in a URL, and a value behind a flag and a name.
    const opaque = "Qw3rTz8uIoP4aSdF6gHjK1yXcV5bNm7qWe";
    for (const text of [
      'u: "https://ada:hun\\eter\\u200B2@x.test/a"',
      `f: "--api\\x1b-key ${opaque.slice(0, 9)}\\u200B${opaque.slice(9)}"`,
      `n: "botTo\\eken: ${opaque.slice(0, 9)}\\e${opaque.slice(9)}"`,
    ]) {
      expect(maskText(text)).not.toMatch(/hun|ter|2@|Qw3|aSdF/);
    }
  });

  test("a text with escapes and no credential comes back as it came", () => {
    for (const text of [
      'a: "caf\\u00e9 \\U0001F600 \\x41"',
      "C:\\bin\\app\\x86\\New",
      "one\\r\\ntwo \\e[1mbold\\e[0m",
      "\\".repeat(99),
      "\\UFFFFFFFF \\uD83D \\u{1}",
    ]) {
      expect(maskText(text)).toBe(text);
    }
  });

  test("is found behind a name and a flag that are split too", () => {
    const opaque = "Qw3rTz8uIoP4aSdF6gHjK1yXcV5bNm7qWe";
    for (const text of [`botTo\u200Bken: ${opaque}`, `--api\u2060-key ${opaque}`]) {
      expect(maskText(text)).not.toContain(opaque);
    }
  });

  test("what is found only while the character is there is masked as well", () => {
    // Without the mark between them the two words are one, and no token begins in a word.
    const text = `x\u200B${secret} and ${secret.slice(0, 9)}\u200B${secret.slice(9)}`;
    expect(maskText(text)).toBe("x\u200B*** and ***");
  });

  test("a text with such characters and no credential comes back as it came", () => {
    for (const text of ["a\u200Bb", "\u{1F468}\u200D\u{1F469}", "\uD800x\uDC00", "\u200B"]) {
      expect(maskText(text)).toBe(text);
    }
  });
});
