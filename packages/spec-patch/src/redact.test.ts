import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { HIDDEN, TOKEN_READINGS, inTurn } from "./__test__/by-expression";
import { charactersRead } from "./__test__/read-count";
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
import {
  CREDENTIAL_FORM_WORDS,
  type CredentialForm,
  carriesCredential,
  credentialFormIn,
  isCredentialKey,
  maskCredentialTokens,
  tokenStretches,
} from "./redact";

// Built at run time from random parts: no credential-shaped literal sits in the source.
const short = (): string => randomBytes(6).toString("hex");
/** A webhook signing secret: its base64 holds a `+` and a `/`. */
const whsec = (bytes = 32): string =>
  ["wh", "sec_"].join("") + Buffer.alloc(bytes, 0xfb).toString("base64");
/** A Telegram bot token: digits, a colon, 35 characters. */
const botToken = (): string =>
  ["123456789", randomBytes(30).toString("base64url").slice(0, 35)].join(":");

describe("isCredentialKey (adversarial review F1)", () => {
  test("matches the credential-key set and close variants, case-insensitively", () => {
    for (const key of [
      "key",
      "apiKey",
      "api_key",
      "API_KEY",
      "token",
      "secret",
      "password",
      "authorization",
      "headers",
      "env",
      "keyRef",
      "privateKey",
      // spec-schema / compiler credential carriers (lowerCredential call sites)
      "botToken",
      "signingSecret",
      "appToken",
      "secretToken",
      "accessToken",
      "GITHUB_TOKEN",
      "slack-token",
    ]) {
      expect(isCredentialKey(key)).toBe(true);
    }
  });

  test("does NOT match ordinary spec keys (suffixes need a word boundary)", () => {
    for (const key of [
      "instructions",
      "model",
      "name",
      "target",
      "chunkSize",
      "max_tokens",
      "monkey",
      "tokens",
      "keynote",
    ]) {
      expect(isCredentialKey(key)).toBe(false);
    }
  });
});

describe("maskCredentialTokens (adversarial review F1)", () => {
  test("masks the well-known token shapes", () => {
    const cases: Array<[string, string]> = [
      ["use sk-live-DEADBEEFDEADBEEF here", "use *** here"],
      ["pat is ghp_abcdefghij0123456789", "pat is ***"],
      ["oauth gho_abcdefghij0123456789", "oauth ***"],
      ["slack xoxb-123456789012-abcdef", "slack ***"],
      ["aws AKIAIOSFODNN7EXAMPLE", "aws ***"],
      ["send Authorization: Bearer abc.def-ghi_jkl", "send Authorization: Bearer ***"],
    ];
    for (const [input, expected] of cases) {
      expect(maskCredentialTokens(input)).toBe(expected);
    }
  });

  test("masks a 32+-char opaque token ONLY behind a key-ish context word", () => {
    const opaque = "A".repeat(16) + "b1_c-d2".repeat(4);
    expect(maskCredentialTokens(`api key: ${opaque}`)).toBe("api key: ***");
    expect(maskCredentialTokens(`token=${opaque}`)).toBe("token=***");
    expect(maskCredentialTokens(`the secret "${opaque}"`)).toBe('the secret "***"');
    // Same token with NO context word: left alone (a hash, a request id, …).
    expect(maskCredentialTokens(`see commit ${opaque} upstream`)).toBe(
      `see commit ${opaque} upstream`,
    );
  });

  test("leaves normal prose untouched (no-hit cases)", () => {
    for (const text of [
      "Think step by step before answering.",
      "Use the password manager to store keys.",
      "The task-completion rate improved.",
      "sk-live", // too short for the sk- shape
      "Bearer hug", // too short for a bearer token
    ]) {
      expect(maskCredentialTokens(text)).toBe(text);
    }
  });
});

describe("maskCredentialTokens: CrewHaus issued secrets", () => {
  // Built from parts at runtime, so no secret-shaped literal sits in the repo.
  const body = (seed: string): string => `${seed}Ab9_-`.repeat(9).slice(0, 43);
  const secret = (kind: "a" | "p" | "s" | "i", seed = "Q"): string =>
    ["ch", kind, "_"].join("") + body(seed);
  const scoped = (): string => `${["ch", "x_"].join("")}eyJyZWZzIjpbXX0.${body("M")}`;

  test("each issued shape is masked in prose with no context word", () => {
    for (const value of [secret("a"), secret("p"), secret("s"), secret("i"), scoped()]) {
      expect(maskCredentialTokens(`see ${value} upstream`)).toBe("see *** upstream");
      expect(maskCredentialTokens(`(${value})`)).toBe("(***)");
      expect(maskCredentialTokens(`x-${value}`)).toBe("x-***");
    }
  });

  test("a secret longer than 43 characters is masked whole", () => {
    expect(maskCredentialTokens(`${secret("s")}EXTRA tail`)).toBe("*** tail");
  });

  test("ids, digests, hints and short look-alikes are left alone", () => {
    for (const text of [
      "prn_01jbcdefghjkmnpqrstvwxyz01",
      "grt_01jbcdefghjkmnpqrstvwxyz01",
      "ab".repeat(32),
      `${["ch", "s_"].join("")}Ab9_`,
      ["ch", "s_"].join(""),
      `${["ch", "x_"].join("")}a.b`,
      `${["ch", "x_"].join("")}payload-without-a-mac`,
      `${["ch", "s_"].join("")}${body("Q").slice(0, 42)}`,
      `${["ch", "z_"].join("")}${body("Q")}`,
      `rich${["ch", "s_"].join("")}${body("Q")}`,
    ]) {
      expect(maskCredentialTokens(text)).toBe(text);
    }
  });

  test("a run of scoped-token prefixes with no mac is left whole, and a real one after it is masked", () => {
    const prefix = ["ch", "x_"].join("");
    const run = `${prefix}-`.repeat(200);
    expect(maskCredentialTokens(run)).toBe(run);
    expect(maskCredentialTokens(`${run} then ${scoped()}`)).toBe(`${run} then ***`);
  });

  test("a token inside another's run, or right behind another token, is masked", () => {
    const own = [["ch", "p_"].join(""), "a1B2_".repeat(9)].join("");
    const secret = ["sk", "abcdefgh12345678"].join("-");
    const keyId = [["AK", "IA"].join(""), "A1B2".repeat(4)].join("");
    const slack = [["xox", "b"].join(""), "1234567890"].join("-");
    expect(maskCredentialTokens(`${["ch", "x_"].join("")}abc-${secret} x`)).toBe(
      `${["ch", "x_"].join("")}abc-*** x`,
    );
    expect(maskCredentialTokens(`${keyId}${own} x`)).toBe("****** x");
    expect(maskCredentialTokens(`${slack}-${own} x`)).not.toContain("a1B2");
  });
});

describe("maskCredentialTokens: PEM private keys", () => {
  // Built from parts at run time: no key-shaped literal sits in the source.
  const head = (kind: string) => ["-----BEGIN ", kind, "PRIVATE KEY-----"].join("");
  const tail = (kind: string) => ["-----END ", kind, "PRIVATE KEY-----"].join("");
  const body = ["MIIEowIBAAKCAQEA", "x".repeat(64), "\n", "y".repeat(64), "=="].join("");

  test("a whole block of each kind is masked, with the text around it kept", () => {
    for (const kind of ["RSA ", "", "EC ", "OPENSSH ", "ENCRYPTED "]) {
      const block = `${head(kind)}\n${body}\n${tail(kind)}`;
      expect(maskCredentialTokens(`before ${block} after`)).toBe("before *** after");
    }
  });

  test("a block with no END line is masked through the end of its base64 run", () => {
    const truncated = `${head("RSA ")}\n${"A".repeat(40)}\n${"B".repeat(40)}`;
    expect(maskCredentialTokens(`key: ${truncated}`)).toBe("key: ***");
    expect(maskCredentialTokens(`${truncated}, then more`)).toBe("***, then more");
  });

  test("a block inside JSON, its newlines escaped, is masked whole", () => {
    const pem = `${head("RSA ")}\n${"C".repeat(64)}\n${tail("RSA ")}\n`;
    const text = JSON.stringify({ pem, id: 7 });
    expect(text).toContain("\\n");
    const masked = maskCredentialTokens(text);
    expect(masked).not.toContain("CCCC");
    expect(masked).toContain('"id":7');
  });

  test("a public key, a certificate and a header alone are left alone", () => {
    for (const text of [
      ["-----BEGIN ", "PUBLIC KEY-----\nMIIBIjAN\n-----END ", "PUBLIC KEY-----"].join(""),
      ["-----BEGIN ", "CERTIFICATE-----\nMIIC\n-----END ", "CERTIFICATE-----"].join(""),
      "a line that says BEGIN PRIVATE KEY in prose",
    ]) {
      expect(maskCredentialTokens(text)).toBe(text);
    }
  });

  test("a long run of headers with no key is read correctly", () => {
    const run = ["-----BEGIN ", "RSA ".repeat(15)].join("").repeat(500);
    expect(maskCredentialTokens(run)).toBe(run);
  });
});

describe("redact.ts keep-in-sync duplication", () => {
  test("packages/ir/src/redact.ts and packages/spec-patch/src/redact.ts are byte-identical", () => {
    // The module is duplicated because @crewhaus/ir keeps zero package
    // dependencies and spec-patch must not depend on the IR layer. This
    // test is the sync guard the header comments promise.
    const here = join(import.meta.dir, "redact.ts");
    const mirror = join(import.meta.dir, "..", "..", "ir", "src", "redact.ts");
    expect(readFileSync(here, "utf-8")).toBe(readFileSync(mirror, "utf-8"));
  });
});

describe("carriesCredential", () => {
  // Built from parts at run time: no credential-shaped literal sits in the source.
  const token = ["sk", "ant", "api03", "x".repeat(24)].join("-");
  const bearer = ["tok", "en", "0123456789abcdef0123456789abcdef"].join("");

  test("a value that carries a credential is screened", () => {
    for (const value of [
      `curl -H "x-api-key: ${token}" https://api.example.com`,
      'curl -H "Authorization: Basic abc" https://api.example.com',
      "API_TOKEN=abc123 ./deploy.sh",
      "https://api.example.com/items?access_token=abc123",
      `curl -H "Authorization: Bearer ${bearer}" https://x.test`,
      "https://user:hunter2@example.com/items",
    ]) {
      expect({ value, carries: carriesCredential(value) }).toEqual({ value, carries: true });
    }
  });

  test("a value with no credential passes", () => {
    for (const value of [
      "curl -H 'Accept: text/plain' https://example.com?page=2",
      'curl -H "Accept: text/plain" https://x.test',
      "https://example.com/items?monkey=1",
      "MAX_TOKENS=5 ./run.sh",
      "Write(notes/a.md)",
      "git status && git log",
    ]) {
      expect({ value, carries: carriesCredential(value) }).toEqual({ value, carries: false });
    }
  });

  test("a URL is found wherever its scheme starts, inside a run of other characters too", () => {
    // A boundary: each URL is the one a scan from every start position finds,
    // so these hold for any correct URL scan, and fail if a scheme is missed.
    for (const value of [
      "1ab://u:pw@x",
      "x12+a.b-c://u:pw@h?q=1",
      "a:// b://u:pw@c",
      "git+ssh://h/x https://u:pw@y",
      "-https://u:pw@x",
      "..a://u:pw@b",
      `echo ${"a".repeat(50_000)} https://u:pw@x`,
      `${"1".repeat(50_000)}https://u:pw@x`,
    ]) {
      expect({ value: value.slice(0, 40), carries: carriesCredential(value) }).toEqual({
        value: value.slice(0, 40),
        carries: true,
      });
    }
    expect(carriesCredential(`echo ${"a".repeat(50_000)}`)).toBe(false);
  });
});

describe("maskCredentialTokens: webhook signing secrets and bot tokens", () => {
  test("a signing secret is masked whole, with no, one or two = at its end", () => {
    for (const [bytes, padding] of [
      [33, ""],
      [32, "="],
      [31, "=="],
    ] as const) {
      const secret = whsec(bytes);
      expect(secret.replace(/^[^=]*/, "")).toBe(padding);
      expect(secret).toMatch(/\+.*\//);
      expect(maskCredentialTokens(`use ${secret} here`)).toBe("use *** here");
      expect(maskCredentialTokens(`secret: "${secret}"`)).toBe('secret: "***"');
      expect(maskCredentialTokens(`HOOK=${secret}`)).toBe("HOOK=***");
    }
  });

  test("a signing secret in the URL-safe alphabet is masked whole", () => {
    const secret = whsec(33).replaceAll("+", "-").replaceAll("/", "_");
    expect(secret).toMatch(/_.*-.*_/);
    expect(maskCredentialTokens(`use ${secret} here`)).toBe("use *** here");
  });

  test("a bot token is masked whole, alone and in both API URLs", () => {
    const token = botToken();
    expect(maskCredentialTokens(`use ${token.slice(3)} here`)).toBe("use *** here");
    expect(maskCredentialTokens(`use ${token} here`)).toBe("use *** here");
    expect(maskCredentialTokens(`TELEGRAM_BOT_TOKEN=${token}`)).toBe("TELEGRAM_BOT_TOKEN=***");
    expect(maskCredentialTokens(`Bearer ${token}`)).toBe("Bearer ***");
    const api = "https://api.telegram.org";
    expect(maskCredentialTokens(`${api}/bot${token}/sendMessage`)).toBe(
      `${api}/bot***/sendMessage`,
    );
    expect(maskCredentialTokens(`${api}/file/bot${token}/a.jpg`)).toBe(`${api}/file/bot***/a.jpg`);
  });

  test("an identifier, a digest and a time are left as written", () => {
    const prefix = ["wh", "sec_"].join("");
    for (const text of [
      `${prefix}test`,
      `${prefix}${"A".repeat(15)}`,
      `sha256:${"a1".repeat(32)}`,
      `1756723200:${"a1".repeat(20)}`,
      "123456:123e4567-e89b-12d3-a456-426614174000",
      `123456789:${"a".repeat(34)}`,
      `123456789:${"a".repeat(36)}`,
      `12345:${"a".repeat(35)}`,
      "at 12:30:45",
    ]) {
      expect(maskCredentialTokens(text)).toBe(text);
    }
  });
});

describe("maskCredentialTokens: a flag behind bearer", () => {
  test("a flag or a name of a credential stays, and any other word is masked", () => {
    for (const text of [
      "--auth-type bearer --api-key plainvalue1",
      "--auth-type bearer --password=plainvalue1",
      "bearer --secret plainvalue1",
      "Bearer   --api-token plainvalue1",
      "bearer --api-key\\u003dplainvalue1",
      "type: bearer\n  password: hunter2",
      "AUTH_TYPE=bearer\nMY_API_KEY=hunter2",
      'bearer "access_token" : "x"',
      "a bearer*** that was here before",
    ]) {
      expect(maskCredentialTokens(text)).toBe(text);
    }
    for (const [text, wanted] of [
      ["bearer --verbose-output", "bearer ***"],
      ["Bearer -abcDEFghiJKLmno", "Bearer ***"],
      ["Bearer my_api_key and more", "Bearer *** and more"],
      ["Bearer my_api_key==", "Bearer ***"],
      [`Bearer ${"aB3_".repeat(8)}_key: x`, "Bearer ***: x"],
      ["Bearer  \n abcdefgh12345==", "Bearer ***"],
      ["bearer*** and Bearer abcdefgh12345", "bearer*** and Bearer ***"],
    ] as const) {
      expect(maskCredentialTokens(text)).toBe(wanted);
    }
  });
});

describe("maskCredentialTokens in a text that JSON wrote", () => {
  test("it hides what it hides in the text the JSON holds, and the text still parses", () => {
    const kinds: ReadonlyArray<readonly [string, () => string]> = [
      ["sk", () => `${["sk", ""].join("-")}${chars(30, URL_SAFE)}`],
      ["gh", () => `${["gh", "p_"].join("")}${chars(36, ALNUM)}`],
      ["xox", () => `${["xox", "b-"].join("")}${chars(24, ALNUM)}`],
      ["akia", () => `${["AK", "IA"].join("")}${chars(16, UPPER)}`],
      ["chp", () => `${["ch", "p_"].join("")}${chars(43, URL_SAFE)}`],
      ["chx", () => `${["ch", "x_"].join("")}${chars(20, URL_SAFE)}.${chars(43, URL_SAFE)}`],
      ["whsec", () => whsec(31 + below(3))],
      ["bot", () => `123456789:${chars(35, URL_SAFE)}`],
      ["bearer", () => `Bearer ${chars(24, BASE64)}+/==`],
      ["bearer on the next line", () => `Bearer\n${chars(24, BASE64)}+/==`],
      ["context", () => `token: ${chars(40, BASE64)}+/`],
      ["context on the next line", () => `password:\n\t${chars(40, BASE64)}+/`],
      ["assigned", () => `SECRETS='${chars(40, BASE64)}+/'`],
      ["a field", () => `"apiKey":"${chars(40, URL_SAFE)}"`],
      ["a laid out field", () => `{\n  "api_key": "${chars(40, BASE64)}+/"\n}`],
    ];
    const seed = 98;
    const { below, chars } = seeded(seed);
    const wrong: unknown[] = [];
    let hidden = 0;
    for (let round = 0; round < 6; round += 1) {
      for (const [kind, make] of kinds) {
        for (const before of IN_FRONT) {
          const text = `said:${before}${make()} and more`;
          const wanted = maskCredentialTokens(text);
          if (wanted.includes("***") && wanted.length < text.length) hidden += 1;
          for (const [writer, write] of WRITERS) {
            let written = text;
            for (let depth = 1; depth <= 3; depth += 1) {
              written = write({ log: written });
              const got = readBack(maskCredentialTokens(written), depth);
              if (got !== wanted) wrong.push({ seed, kind, writer, depth, before, got, wanted });
            }
          }
        }
      }
    }
    expect(wrong.slice(0, 3)).toEqual([]);
    // Every kind is hidden, whatever character stands in front of it.
    expect(hidden).toBe(6 * kinds.length * IN_FRONT.length);
  }, 30_000);

  test("a text that only looks like one is left as written", () => {
    for (const text of [
      "a \\task-runner-of-the-week",
      "C:\\temp\\ask-me-anything",
      "C:\\new\\table\\bin\\run",
      "\\u0031\\u0032 plain",
      "monkey: business as usual here",
      "see https://x.test/a/b/c?d=e",
    ]) {
      expect(maskCredentialTokens(text)).toBe(text);
    }
  });

  test("the digits of an escaped character in front of a bot token stay", () => {
    const token = botToken();
    for (const escaped of ["\\u2028", "\\u00e9", "\\u000a", "\\u0009", "\\\\\\u2028"]) {
      expect(maskCredentialTokens(`x${escaped}${token}"`)).toBe(`x${escaped}***"`);
    }
  });
});

describe("maskCredentialTokens beside names, URLs and colour codes", () => {
  const { chars } = seeded(41);
  const value = chars(40, ALNUM);

  test("a token right behind a colour code is masked, in plain text and up to three JSON texts deep", () => {
    const signing = `${["wh", "sec_"].join("")}${value}`;
    for (const colour of [
      "\u001b[1m",
      "\u001b[32m",
      "\u001b[38;2;255;128;0m",
      "\u001b[01;31m\u001b[K",
      "+\u001b[m\u001b[32m",
      "\u001b[38;2;248;248;242;48;2;39;40;34m",
      "\u001b[01;04;38;2;255;255;255;48;2;255;255;255m\u001b[K",
      "[1m",
      "[01;31m[K",
      "[01;04;38;2;255;255;255;48;2;255;255;255m",
    ]) {
      for (const [say, wanted] of [
        [`${colour}${signing}\u001b[0m`, `${colour}***\u001b[0m`],
        [`${colour}Bearer ${value}\u001b[0m`, `${colour}Bearer ***\u001b[0m`],
        [`${colour}secret: ${value}\u001b[0m`, `${colour}secret: ***\u001b[0m`],
        [
          `"token"\u001b[0m\u001b[1;39m: ${colour}"${value}"`,
          `"token"\u001b[0m\u001b[1;39m: ${colour}"***"`,
        ],
        [`Bearer ${colour}${value}`, "Bearer ***"],
      ] as const) {
        // The sign a changed line begins with stands before a name, not behind it.
        if (colour.startsWith("+") && !say.startsWith(colour)) continue;
        for (const [, write] of WRITERS) {
          for (let depth = 0; depth <= 3; depth += 1) {
            const got = readBack(maskCredentialTokens(writtenBy(write, say, depth)), depth);
            expect(got).toBe(wanted);
          }
        }
      }
    }
  });

  test("a name inside or right behind a token's run still names the value after it", () => {
    for (const text of [
      `${["wh", "sec_"].join("")}prod_signing_secret/key: ${value}`,
      `token: ${chars(33, ALNUM)}/api-key: ${value}`,
      `Bearer ${chars(33, ALNUM)}/bearer ${value}`,
    ]) {
      for (const [, write] of WRITERS) {
        for (let depth = 0; depth <= 3; depth += 1) {
          expect(leftOf(value, maskCredentialTokens(writtenBy(write, text, depth)))).toBe(
            undefined,
          );
        }
      }
    }
  });

  test("a signing secret inside another token's run is masked whole", () => {
    const slack = `${["xox", "b-"].join("")}1234567890`;
    const signing = `${["wh", "sec_"].join("")}${value}`;
    expect(maskCredentialTokens(`${slack}-${signing} x`)).toBe("*** x");
  });
});

describe("maskCredentialTokens on plain text", () => {
  // Each shape as one expression, one after the other, hides no character that the function shows,
  // and the function hides none that they show, in turn or each alone in the text as it came.
  test("200,000 made-up texts read as their expressions read them", () => {
    const seed = 2_026;
    const { below, chars } = seeded(seed);
    const words =
      "key token secret password credential KEY Keys TOKENS api api_ API- monkey Token bearer x s".split(
        " ",
      );
    const marks = [" ", "  ", "\n", ":", "=", "'", '"', "-", "---", "_", ".", "/", "+", "***", "é"];
    const starts = [
      ["s", "k-"],
      ["gh", "p_"],
      ["xo", "xb-"],
      ["AK", "IA"],
      ["ch", "p_"],
      ["ch", "x_"],
      ["wh", "sec_"],
      ["Bear", "er "],
      ["bearer", "\n"],
      ["--api", "-key"],
      ["1234567", ":"],
    ].map((parts) => parts.join(""));
    const lengths = [3, 7, 8, 9, 10, 12, 15, 16, 17, 31, 32, 33, 35, 42, 43, 44];
    const alphabets = [UPPER, ALNUM, URL_SAFE, BASE64];
    const pick = <T>(from: readonly T[]): T => from[below(from.length)] as T;
    /** A dash or an `s` between a name and its value. */
    const beforeValue = (text: string, inOrder: string, at: number): boolean => {
      let from = at;
      while (inOrder[from - 1] === HIDDEN) from -= 1;
      return /^[-sS]+$/.test(text.slice(from, at + 1));
    };
    /** Whether a reading hides it, begun at the text's start or at a word inside another's match. */
    const isHidden = (text: string, at: number): boolean => {
      for (let from = 0; from <= at; from += 1) {
        if (/\w/.test(text.charAt(from - 1))) continue;
        const rest = text.slice(from);
        if (TOKEN_READINGS.some((reading) => reading(rest)[at - from] === HIDDEN)) return true;
      }
      return false;
    };
    const differ: unknown[] = [];
    let masked = 0;
    for (let i = 0; i < 200_000; i += 1) {
      let text = "";
      for (let k = 1 + below(5); k > 0; k -= 1) {
        text += pick([words, marks, starts][below(3)] as readonly string[]);
        if (below(2) === 0) text += chars(pick(lengths), pick(alphabets));
        text += pick(marks);
      }
      const inOrder = inTurn(text, TOKEN_READINGS);
      if (inOrder !== text) masked += 1;
      const hidden = new Uint8Array(text.length);
      for (const [start, end] of tokenStretches(text)) hidden.fill(1, start, end);
      const at = [...hidden].findIndex((is, place) => {
        if (inOrder[place] === HIDDEN) return is === 0 && !beforeValue(text, inOrder, place);
        // The gap behind `bearer` goes with its token.
        return is === 1 && !/\s/.test(text.charAt(place)) && !isHidden(text, place);
      });
      if (at !== -1) differ.push({ seed, text, inOrder, at });
    }
    expect(differ.slice(0, 3)).toEqual([]);
    expect(masked).toBeGreaterThan(40_000);
  }, 120_000);
});

describe("maskCredentialTokens reads a long run a bounded number of times", () => {
  // Counted, not timed: what the function reads by hand, and what its patterns match. A run read
  // again from every place in it stops at the bound at once.
  const N = 20_000;
  const runs: ReadonlyArray<readonly [string, string]> = [
    ["xsk-", "xsk-"],
    ["key", "key"],
    ["key-", "key-"],
    ["digits", "1"],
    ["digits and colons", "1234567:"],
    ["bearer", "bearer "],
    ["backslashes", "\\"],
    ["chx_-", ["ch", "x_-"].join("")],
    ["signing-secret starts", ["wh", "sec_"].join("")],
    ["escaped slashes", "\\/"],
    ["token and an escaped quote", 'token\\"'],
    ["names and dashes", "token-token "],
    ["colour codes", "\u001b[1m"],
    ["colour codes behind a name", "key\u001b[1m"],
  ];
  for (const [label, unit] of runs) {
    test(label, () => {
      const run = (length: number): string => unit.repeat(Math.ceil(length / unit.length));
      const once = charactersRead(`token: ${run(N)}`, maskCredentialTokens);
      const twice = charactersRead(`token: ${run(2 * N)}`, maskCredentialTokens);
      expect(once).toBeGreaterThanOrEqual(N);
      expect(twice / once).toBeLessThan(2.05);
    });
  }

  test("a token of any length is masked whole, however its characters are written", () => {
    // Past some hundred thousand repeats of a group the engine answers "not found".
    const long = 1_000_000;
    for (const unit of ["a", "\\/", "\\u002B", "aB3\\/"]) {
      const run = unit.repeat(long);
      expect(maskCredentialTokens(`token:${run}`)).toBe("token:***");
      expect(maskCredentialTokens(`bearer ${run}`)).toBe("bearer ***");
      expect(maskCredentialTokens(`${["wh", "sec_"].join("")}${run}`)).toBe("***");
    }
  }, 60_000);
});

describe("credentialFormIn names the form a credential takes", () => {
  const long = (): string => randomBytes(20).toString("hex");
  const token = ["sk", "ant", "api03", "x".repeat(24)].join("-");
  const bearer = ["tok", "en", "0123456789abcdef0123456789abcdef"].join("");

  const positives: ReadonlyArray<readonly [CredentialForm, string]> = [
    ["flag", `deploy --token ${short()}`],
    ["flag", `deploy --token=${short()}`],
    ["flag", `psql --password=${short()}`],
    ["flag", `cli --api-key ${short()}`],
    ["flag", `cli --secret '${short()}'`],
    ["flag", `curl --cookie "sid=${short()}" https://x.test`],
    ["flag", `cli -token ${short()}`],
    ["user-password", `curl -u admin:${short()} https://x.test`],
    ["user-password", `curl --user=admin:${short()} https://x.test`],
    ["user-password", `curl -uadmin:${short()} https://x.test`],
    ["user-password", `sudo /usr/bin/curl -U proxy:${short()} https://x.test`],
    ["user-password", `git status && curl --proxy-user "p:${short()}" https://x.test`],
    ["attached-password", `mysql -uroot -p${short()} app`],
    ["attached-password", `DB=1 mysqldump -p${short()} app`],
    ["attached-password", `echo hi; mariadb -p'${short()}' app`],
    ["header", `curl -H "Cookie: sid=${short()}" https://x.test`],
    ["header", `curl -H "Set-Cookie: sid=${short()}" https://x.test`],
    ["header", `curl -H "Proxy-Authorization: Basic ${short()}" https://x.test`],
    ["header", `curl -H "X-Auth-User: admin" https://x.test`],
    ["url-fragment", `https://x.test/cb#access_token=${short()}`],
    ["url-fragment", `https://x.test/cb#state=1&sig=${short()}`],
    ["url-token-user", `https://${long()}@x.test/o/r`],
    ["signed-url", `https://bucket.x.test/o?X-Amz-Signature=${short()}`],
    ["signed-url", `https://store.x.test/c?sv=1&sig=${short()}`],
    ["signed-url", `https://x.test/o?X-Goog-Signature=${short()}`],
    ["webhook-url", `https://hooks.slack.com/services/T0/B0/${short()}`],
    ["webhook-url", `https://hooks.slack.com/workflows/${short()}`],
    ["webhook-url", `https://hooks.slack.com/triggers/${short()}`],
    ["webhook-url", `https://discord.com/api/webhooks/1/${short()}`],
    ["webhook-url", `https://canary.discord.com/api/webhooks/1/${short()}`],
    ["webhook-url", `https://api.telegram.org/bot1:${short()}/sendMessage`],
    ["webhook-url", `https://discord.com/api/v10/webhooks/1/${short()}`],
    ["webhook-url", `https://hooks.slack.com./services/T0/B0/${short()}`],
    ["url-fragment", `https://app.x.test/#/reset?token=${short()}`],
    ["user-password", `curl "https://api.x.test/v1?a=1&b=2" -u admin:${short()}`],
    ["user-password", `curl 'https://x.test/(a)' -u admin:${short()}`],
    ["attached-password", `mysql -e "select 1; select 2" -p${short()} app`],
    ["user-password", `curl -sSu admin:${short()} https://x.test`],
    ["user-password", `curl -su admin:${short()} https://x.test/a`],
    ["user-password", `curl -sSLu admin:${short()} https://x.test/a`],
    ["user-password", `FOO="a b" curl -u admin:${short()} https://x.test`],
    ["user-password", `sudo -E curl -u admin:${short()} https://x.test`],
    ["user-password", `sudo -u ops curl -u admin:${short()} https://x.test`],
    ["attached-password", `sudo -E mysql -p${short()} app`],
    ["attached-password", `sudo -u mysql mysql -p${short()}`],
    ["user-password", `env -i curl -u admin:${short()} https://x.test`],
    ["user-password", `time curl -u admin:${short()} https://x.test`],
    ["user-password", `timeout 30 curl -u admin:${short()} https://x.test`],
    ["user-password", `command curl -u admin:${short()} https://x.test`],
    ["user-password", `xargs curl -u admin:${short()}`],
    ["user-password", `bash -c "curl -u admin:${short()} https://x.test"`],
    ["user-password", `"curl" -u admin:${short()} https://x.test`],
    ["user-password", `CURL -u admin:${short()} https://x.test`],
    ["user-password", `curl.exe -u admin:${short()} https://x.test`],
    ["user-password", `C:\\Windows\\System32\\curl.exe -u admin:${short()} https://x.test`],
    ["attached-password", `docker exec -i db mysql -uroot -p${short()} -e "select 1"`],
    ["attached-password", `kubectl exec db -- mysql -p${short()}`],
    ["header", `wget --header=X-Auth-Token:${short()} https://x.test`],
    ["header", `wget --header=Cookie:sid=${short()} https://x.test`],
    ["flag", `cli '--password' '${short()}'`],
    ["flag", `cli "--token" "${short()}"`],
    ["flag", `cli "--token"=${short()}`],
    ["flag", `cli --password '$${short()}'`],
    ["flag", `cli --password='$${short()}'`],
    ["flag", `cli '--password' '$${short()}'`],
    ["flag", `cli --auth-type bearer --api-key ${short()}`],
    ["header", `curl -HCookie:sid=${short()} https://x.test`],
    ["header", `curl -sSHCookie:sid=${short()} https://x.test`],
    ["header", `curl -HX-Api-Key:${short()} https://x.test`],
    ["header", `curl -HAUTHORIZATION:${short()} https://x.test`],
    ["header", `curl -HX-Api-Key:"${short()}" https://x.test`],
    ["header", `curl -HX-Api-Key:'$${short()}' https://x.test`],
    ["header", `curl -HCookie:"sid=${short()}" https://x.test`],
    ["header", `curl -HX-Api-Key:/${short()} https://x.test`],
    ["header", `curl -H"X-Api-Key":${short()} https://x.test`],
    ["header", `curl -HX-Api-Key:$'${short()}' https://x.test`],
    ["header", `curl -HAuthorization:$'Basic ${short()}' https://x.test`],
    ["flag", `cli --auth-type bearer --api-key -${short()}`],
    ["flag", `cli --auth-type bearer --api-key $'${short()}'`],
    ["flag", `cli --auth-type bearer --api-key=-${short()}`],
    ["flag", `cli --auth-type bearer --key ${short()}`],
    ["flag", `cli --auth-type bearer --private-key '${short()}'`],
    ["assignment", `docker run --env AUTH_TYPE=bearer --env API_KEY=${short()} img`],
    ["header", `say "bearer token: '${short()}' "`],
    ["header", `say "bearer access_token: '${short()}'"`],
    ["header", `say "bearer access_token: /${short()}"`],
    ["assignment", `env MODE=bearer access_token='${short()}'`],
    ["webhook-url", `https://api.telegram.org/file/bot1:${short()}/a.jpg`],
    ["token", `hooks verify ${whsec()}`],
    ["token", `https://api.telegram.org/bot${botToken()}/sendMessage`],
    ["token", `https://api.telegram.org/file/bot${botToken()}/a.jpg`],
  ];

  const negatives: ReadonlyArray<string> = [
    "cli --verbose",
    "cli --token-file ./t",
    "llm --max-tokens 5",
    "docker login --password-stdin",
    "pg --no-password db",
    "gh --token $GH_TOKEN",
    'gh --token "${GH_TOKEN}"',
    "cli --token --verbose",
    "curl -u admin https://x.test",
    "docker run -u 1000:1000 img",
    "mysql -p db",
    "ssh -p2222 h",
    "ssh -p 22 h",
    "docker run -p 8080:80 img",
    "nc -p 8080",
    "curl -H 'Accept: text/plain' https://x.test",
    "curl -H 'X-Request-Id: 1' https://x.test",
    "https://x.test/#section-2",
    "ssh://git@github.com/o/r",
    "https://user@host.test/",
    "https://x.test/?page=2",
    "https://x.test/?signed=1",
    "https://hooks.slack.com/",
    "https://hooks.slack.com/services/",
    "https://discord.com/channels/1",
    "https://api.telegram.org/",
    "wrangler deploy --env production",
    "docker run --env NODE_ENV=production img",
    "curl --headers x",
    "curl --key client.pem https://x.test",
    "ansible-playbook --private-key ~/.ssh/deploy site.yml",
    "docker run -p 8080:80 mysql",
    "curl -o out:put https://x.test",
    "curl -H 'X-Request-Id: 1' -u admin https://x.test",
    "wget --header=Accept:text/plain https://x.test",
    "docker run --label=env:prod img",
    'gh "--token" "$GH_TOKEN"',
    "gh '--token' $GH_TOKEN",
    'rg "use --token" src',
    'grep "--verbose" src',
    "cli '--password' '-x'",
    'curl "--key" client.pem https://x.test',
    "curl -HAccept:text/plain https://x.test",
    "curl -sHX-Request-Id:1 https://x.test",
    'curl -HX-Api-Key:"$KEY" https://x.test',
    "curl -HX-Api-Key:$KEY https://x.test",
    'curl -HAccept:"text/plain" https://x.test',
    "cli --auth-type bearer --api-key $KEY",
    'cli --auth-type bearer --api-key "${KEY}" -v',
    "cli --auth-type bearer --api-key",
    "cli --auth-type bearer --key client.pem https://x.test",
    'cli --auth-type bearer --key "./tls/k.pem"',
    "cli --auth-type bearer --credentials ~/.config/c https://x.test",
    "cli --auth-type bearer --no-password yes",
    "docker run --env AUTH_TYPE=bearer --env PORT=8080 img",
    'grep -r "bearer token: " src',
    "grep -r 'bearer secret = '",
    'rg (-e "bearer token: ")',
    "https://api.telegram.org/file/",
    "https://api.telegram.org/files/bot1:x",
  ];

  test("each form is found and named", () => {
    for (const [form, value] of positives) {
      expect({ value, form: credentialFormIn(value), carries: carriesCredential(value) }).toEqual({
        value,
        form,
        carries: true,
      });
    }
  });

  test("an ordinary flag, header or URL passes", () => {
    for (const value of negatives) {
      expect({ value, form: credentialFormIn(value), carries: carriesCredential(value) }).toEqual({
        value,
        form: undefined,
        carries: false,
      });
    }
  });

  const firstForms: ReadonlyArray<readonly [CredentialForm, string]> = [
    ["token", `curl -H "x-api-key: ${token}" https://api.example.com`],
    ["header", 'curl -H "Authorization: Basic abc" https://api.example.com'],
    ["assignment", "API_TOKEN=abc123 ./deploy.sh"],
    ["url-query", "https://api.example.com/items?access_token=abc123"],
    ["token", `curl -H "Authorization: Bearer ${bearer}" https://x.test`],
    ["url-password", "https://user:hunter2@example.com/items"],
  ];

  test("each value the first checks flag keeps its form", () => {
    for (const [form, value] of firstForms) {
      expect({ value, form: credentialFormIn(value) }).toEqual({ value, form });
    }
  });

  test("every form has words, and every form has a row here", () => {
    const named = new Set([...positives, ...firstForms].map(([form]) => form));
    expect([...named].sort()).toEqual(Object.keys(CREDENTIAL_FORM_WORDS).sort());
    for (const words of Object.values(CREDENTIAL_FORM_WORDS))
      expect(words.length).toBeGreaterThan(0);
  });

  test("a long run of each form's lead characters is read correctly", () => {
    // Correctness only: each answer is the one the grammar gives at any length.
    const rows: ReadonlyArray<readonly [string, CredentialForm | undefined]> = [
      ["--a".repeat(16_667), undefined],
      [`${"--a".repeat(16_667)} --token abc`, "flag"],
      [`${"--a ".repeat(12_500)}x`, undefined],
      ["-p".repeat(25_000), undefined],
      [`mysql ${"-p".repeat(25_000)}`, "attached-password"],
      [`curl ${"-u ".repeat(16_667)}`, undefined],
      ["|".repeat(50_000), undefined],
      [`${"|".repeat(50_000)}curl -u a:b x`, "user-password"],
      [`https://x.test/${"#".repeat(50_000)}`, undefined],
      [`https://${"a".repeat(50_000)}@x.test/`, "url-token-user"],
      [`${"x-auth ".repeat(7_143)}`, undefined],
      [`${"x-auth-".repeat(7_143)}x: v`, "header"],
      [`https://hooks.slack.com/services/${"/".repeat(50_000)}`, undefined],
      ['"'.repeat(50_000), undefined],
      [`${"'a b' ".repeat(8_334)}curl -u a:b x`, "user-password"],
      ["\\".repeat(50_000), undefined],
      [`curl ${"-sS".repeat(16_667)}`, undefined],
      [`${"--header=".repeat(5_556)}`, undefined],
      [`${"bash -c ".repeat(6_250)}"curl -u a:b x"`, "user-password"],
      ["1".repeat(50_000), undefined],
      [`${"1".repeat(50_000)}:x`, undefined],
      [`${["wh", "sec_"].join("")} `.repeat(8_000), undefined],
      [["wh", "sec_"].join("").repeat(8_000), "token"],
      ["bearer ".repeat(8_000), undefined],
      [`bearer ${"a".repeat(50_000)}_key: x`, "token"],
      [`-${"a".repeat(50_000)}`, undefined],
      [`-${"H".repeat(50_000)}`, undefined],
      ['"--a" '.repeat(8_000), undefined],
      [`-${"a".repeat(50_000)} -HCookie:sid=x`, "header"],
    ];
    for (const [value, form] of rows) {
      expect({ value: value.slice(0, 40), form: credentialFormIn(value) }).toEqual({
        value: value.slice(0, 40),
        form,
      });
    }
  });
});
