import { describe, expect, test } from "bun:test";
import { maskedKeys } from "./masked-keys";
import { createEnvScrubber, scrubDeep } from "./scrub";

const SECRET = ["plain", "Zq7wK", "4mB2x"].join("-");
const scrub = createEnvScrubber({ CRM_PASSPHRASE: SECRET, DB_NAME: "database" });

describe("the keys of a scrubbed value", () => {
  test("a value that is a key is replaced, at any depth, and keys keep their order", () => {
    const event = { b: 1, seen: [{ [SECRET]: { [`x ${SECRET}`]: SECRET }, "a-1": true }], a: 2 };
    expect(JSON.stringify(scrubDeep(event, scrub))).toBe(
      '{"b":1,"seen":[{"«CRM_PASSPHRASE»":{"x «CRM_PASSPHRASE»":"«CRM_PASSPHRASE»"},"a-1":true}],"a":2}',
    );
  });

  test("no two keys become one, and one that nothing changes keeps its name", () => {
    const split = `${SECRET.slice(0, 4)}\u200b${SECRET.slice(4)}`;
    const event = { [SECRET]: 1, [split]: 2, "«CRM_PASSPHRASE» 2": 3, last: 4 };
    expect(scrubDeep(event, scrub)).toEqual({
      "«CRM_PASSPHRASE»": 1,
      "«CRM_PASSPHRASE» 3": 2,
      "«CRM_PASSPHRASE» 2": 3,
      last: 4,
    });
  });

  test("a number that another key's name ends in is passed over", () => {
    const names = maskedKeys((key) => key.replace(/id-\w/, "***"));
    const from = { "id-a": 1, "id-b": 2, "id-c 2": 3, "id-d": 4 };
    const out: Record<string, number> = {};
    const nameOf = names(from, out);
    for (const [key, value] of Object.entries(from)) out[nameOf(key)] = value;
    expect(out).toEqual({ "***": 1, "*** 2": 2, "*** 2 2": 3, "*** 3": 4 });
  });

  test("a field keeps its name when a variable has that word as its value", () => {
    expect(scrubDeep({ database: "database", data_base: 1 }, scrub)).toEqual({
      database: "«DB_NAME»",
      data_base: 1,
    });
  });

  test("a word that is the value of a secret's variable is replaced as a key too", () => {
    const word = ["correct", "horse", "battery"].join("");
    const known = createEnvScrubber({
      SERVICE_PASSWORD: word,
      CRM_TOKEN: "tokenword",
      DB_NAME: "database",
    });
    expect(
      scrubDeep({ [word]: 1, [`my_${word}`]: 2, tokenword_database: 3, database: word }, known),
    ).toEqual({
      "\u00abSERVICE_PASSWORD\u00bb": 1,
      "my_\u00abSERVICE_PASSWORD\u00bb": 2,
      "\u00abCRM_TOKEN\u00bb_\u00abDB_NAME\u00bb": 3,
      database: "\u00abSERVICE_PASSWORD\u00bb",
    });
    // What is not a variable's name is what a masker of shapes leaves, so the key held a secret.
    for (const [key, masked, shown] of [
      ["aa_bb", "***", "***"],
      ["aa_bb", "aa\u00abDB_NAME\u00bb", "aa_bb"],
      ["aa_bb", "aa\u00abDB_NAME\u00bb***", "aa\u00abDB_NAME\u00bb***"],
      ["aa-bb", "aa\u00abDB_NAME\u00bb", "aa\u00abDB_NAME\u00bb"],
    ] as const) {
      expect(maskedKeys(() => masked)({ [key]: 1 }, {})(key)).toBe(shown);
    }
  });

  test("a word stays only when its variable says by its name that it holds a plain one", () => {
    const word = ["correct", "horse"].join("");
    const shownFor = (name: string): string[] =>
      Object.keys(
        scrubDeep({ [word]: 1, [`my_${word}`]: 2 }, createEnvScrubber({ [name]: word })) as object,
      );
    for (const name of [
      "DB_PASS",
      "CRM_PASSPHRASE",
      "PGPASSWORD",
      "SMTP_PASS",
      "GHTOKEN",
      "MYSQL_PWD",
      "GH_PAT",
      "SERVICE_LOGIN",
      "HOSTNAME_SALT",
      "crm_pass",
      "SIGNING_SEED",
      "CRM_AUTH",
      "DB_PW",
      "SESSION_COOKIE",
      "HOOK_SIG",
      "HOOK_SIGNATURE",
      "SENTRY_DSN",
      "WALLET_MNEMONIC",
      "githubPat",
      "PGPASS",
      "SSHKEY",
    ]) {
      expect(shownFor(name)).toEqual([`\u00ab${name}\u00bb`, `my_\u00ab${name}\u00bb`]);
    }
    for (const name of ["DB_NAME", "APP_ENV", "CRM_MODE", "AWS_REGION", "LOG_LEVEL", "db_name"]) {
      expect(shownFor(name)).toEqual([word, `my_${word}`]);
    }
    // However long the word is.
    const long = "abcdefgh".repeat(4);
    expect(scrubDeep({ [long]: 1 }, createEnvScrubber({ DB_NAME: long }))).toEqual({ [long]: 1 });
  });

  test("a short word stays whatever variable holds it too, so whoever reads that field finds it", () => {
    for (const [name, field] of [
      ["QUEUE", "sessions"],
      ["SLACK_ROOM", "channels"],
      ["SLACK_CHANNEL", "feedback"],
    ] as const) {
      const known = createEnvScrubber({ [name]: field });
      expect(scrubDeep({ [field]: [field], [`${field}Count`]: 1 }, known)).toEqual({
        [field]: [`\u00ab${name}\u00bb`],
        [`${field}Count`]: 1,
      });
      // A longer one may be a phrase, and only a variable's name tells.
      const long = `${field}_${field}_x`;
      expect(scrubDeep({ [long]: 1 }, createEnvScrubber({ [name]: long }))).toEqual({
        [`\u00ab${name}\u00bb`]: 1,
      });
    }
  });

  test("what stands under a credential's name goes with that name", () => {
    for (const [variable, name] of [
      ["AUTH_HEADER", "Authorization"],
      ["API_KEY_HEADER", "x-api-key"],
      ["LOGIN_FIELD", "password"],
    ] as const) {
      const known = createEnvScrubber({ [variable]: name });
      const event = {
        a: [{ [name]: "short", b: 1 }],
        c: { [name]: { d: ["short"] } },
        [name]: null,
      };
      expect(scrubDeep(event, known)).toEqual({
        a: [{ [`\u00ab${variable}\u00bb`]: "[redacted]", b: 1 }],
        c: { [`\u00ab${variable}\u00bb`]: "[redacted]" },
        [`\u00ab${variable}\u00bb`]: null,
      });
    }
    // Also when a character nobody sees splits the name.
    const known = createEnvScrubber({ LOGIN_FIELD: "password" });
    expect(scrubDeep({ "pass\u200bword": "short" }, known)).toEqual({
      "\u00abLOGIN_FIELD\u00bb": "[redacted]",
    });
    // One that keeps its name is hidden by whoever shows it, by that name.
    expect(scrubDeep({ password: "short" }, scrub)).toEqual({ password: "short" });
  });

  test("a key named __proto__ stays a field, and the object's own", () => {
    const out = scrubDeep(JSON.parse('{"__proto__":{"a":1}}'), scrub) as object;
    expect(Object.keys(out)).toEqual(["__proto__"]);
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
  });

  test("a key is asked about once however many objects have it, and a run of them is counted once", () => {
    let asked = 0;
    const names = maskedKeys((key) => {
      asked += 1;
      return key === "field" ? key : "***";
    });
    for (let i = 0; i < 50; i += 1) {
      const from = { "id-1": 1, field: 2 };
      const out = {};
      const nameOf = names(from, out);
      expect(["id-1", "field"].map(nameOf)).toEqual(["***", "field"]);
    }
    expect(asked).toBe(2);
    // Each of many that read the same takes the next number, without trying those before it.
    const from: Record<string, number> = {};
    for (let i = 0; i < 20_000; i += 1) from[`id-${i}`] = i;
    let looked = 0;
    const real = Object.hasOwn;
    Object.hasOwn = (of, key) => {
      looked += 1;
      if (looked > 3 * 20_000) throw new Error("the numbers before it are tried again");
      return real(of, key);
    };
    try {
      const out: Record<string, number> = {};
      const nameOf = names(from, out);
      for (const key of Object.keys(from)) out[nameOf(key)] = 1;
      expect(Object.keys(out).length).toBe(20_000);
    } finally {
      Object.hasOwn = real;
    }
    expect(looked).toBeLessThan(2 * 20_000 + 10);
  });
});
