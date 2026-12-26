/**
 * Two 0.7.0 validator defects, each tested through the library and the tools.
 *
 * Recursive schemas: a branch (anyOf, oneOf, not, if, contains,
 * propertyNames) was validated with its instance path restarted at "", while
 * the `$ref` cycle marker was `${ref}@${path}`. So a recursive schema that
 * recursed through a branch rebuilt, one level down, the marker its own outer
 * level had pushed, and reported a cycle that did not exist. Valid data was
 * rejected, and inside `not` or `oneOf` invalid data was accepted.
 *
 * Unbounded work: anyOf/oneOf/allOf over `$ref`s that share a target double
 * the work at each level, and every failing branch's full message was copied
 * into its parent's. A 1.3 KB schema produced an 85 MB result, and an allOf
 * chain on a valid value took seconds to say `valid: true`.
 */
import { describe, expect, spyOn, test } from "bun:test";
import { jsonSchemaValidate, validateRecords } from "./index";
import {
  DEFAULT_MAX_WORK,
  MAX_DEFAULT_WORK,
  MAX_MESSAGE_CHARS,
  MAX_NESTING,
  MAX_VALUE_DEPTH,
  type Schema,
  defaultWorkLimit,
  schemaFanout,
  validateValue,
} from "./lib/jsonschema";
import { validateRecords as validateRecordsFn } from "./lib/records";
import { runPatternSync, withRegexAnswers } from "./lib/regex-answers";
import { preview } from "./lib/value";

// biome-ignore lint/suspicious/noExplicitAny: the tools read no context.
const ctx = {} as any;

// biome-ignore lint/suspicious/noExplicitAny: assertions read the parsed JSON shape directly.
async function call(tool: typeof jsonSchemaValidate, input: unknown): Promise<any> {
  const out = await tool.execute(tool.inputSchema.parse(input), ctx);
  return JSON.parse(out as string);
}

/** d0 .. d(n-1) each `kw` over two $refs to the next; d(n) is `leaf`, a string by default. */
function chain(
  levels: number,
  kw: "anyOf" | "oneOf" | "allOf",
  leaf: Schema = { type: "string" },
): Schema {
  const defs: Record<string, unknown> = {};
  for (let i = 0; i < levels; i++) {
    defs[`d${i}`] = { [kw]: [{ $ref: `#/$defs/d${i + 1}` }, { $ref: `#/$defs/d${i + 1}` }] };
  }
  defs[`d${levels}`] = leaf;
  return { $defs: defs, $ref: "#/$defs/d0" };
}

describe("a recursive schema that recurses through a branch keyword", () => {
  const nested: Schema = { anyOf: [{ type: "string" }, { type: "array", items: { $ref: "#" } }] };

  test("nested lists through anyOf validate at every depth", () => {
    for (const value of ["a", ["a"], [["a"]], [[["a"]]], [[[["a", "b"]]], "c"]]) {
      const result = validateValue(value, nested);
      expect({ value, valid: result.valid, errors: result.errors }).toEqual({
        value,
        valid: true,
        errors: [],
      });
    }
    const bad = validateValue([[1]], nested);
    expect(bad.valid).toBe(false);
    expect(bad.errors.some((e) => /cycle/.test(e.message))).toBe(false);
  });

  test("a tree whose children are oneOf null or the tree", () => {
    const tree: Schema = {
      type: "object",
      properties: { kids: { type: "array", items: { oneOf: [{ type: "null" }, { $ref: "#" }] } } },
    };
    expect(validateValue({ kids: [{ kids: [{ kids: [null] }] }] }, tree).valid).toBe(true);
    expect(validateValue({ kids: [{ kids: [{ kids: [1] }] }] }, tree).valid).toBe(false);
  });

  test("contains that recurses", () => {
    const schema: Schema = {
      type: "array",
      contains: { anyOf: [{ const: 1 }, { type: "array", contains: { $ref: "#/contains" } }] },
    };
    expect(validateValue([[[1]]], schema).valid).toBe(true);
    expect(validateValue([[[2]]], schema).valid).toBe(false);
  });

  test("not: 'no string anywhere' rejects a nested string (0.7.0 accepted it)", () => {
    const noString: Schema = {
      not: { anyOf: [{ type: "string" }, { type: "array", contains: { $ref: "#/not" } }] },
    };
    expect(validateValue(["x"], noString).valid).toBe(false);
    expect(validateValue([["x"]], noString).valid).toBe(false);
    expect(validateValue([[["x"]]], noString).valid).toBe(false);
    expect(validateValue([1, [2]], noString).valid).toBe(true);
  });

  test("oneOf counts a recursive branch that passes (0.7.0 accepted [[1]] here)", () => {
    const schema: Schema = {
      $defs: {
        allInts: {
          anyOf: [{ type: "integer" }, { type: "array", items: { $ref: "#/$defs/allInts" } }],
        },
      },
      oneOf: [{ $ref: "#/$defs/allInts" }, { type: "array", maxItems: 1 }],
    };
    const result = validateValue([[1]], schema);
    expect(result.valid).toBe(false);
    expect(result.errors[0]?.keyword).toBe("oneOf");
    expect(result.errors[0]?.message).toMatch(/matched 2 alternatives/);
  });

  test("an if condition that recurses", () => {
    // Every item must be strings nested in lists: the condition decides it.
    const schema: Schema = {
      $defs: {
        allStr: {
          anyOf: [{ type: "string" }, { type: "array", items: { $ref: "#/$defs/allStr" } }],
        },
      },
      type: "array",
      items: { if: { $ref: "#/$defs/allStr" }, else: false },
    };
    expect(validateValue([[["a"]], "b"], schema).valid).toBe(true);
    expect(validateValue([[["a"]], [[1]]], schema).valid).toBe(false);
  });

  test("a real cycle is still reported as one", () => {
    const result = validateValue(1, { anyOf: [{ $ref: "#" }] });
    expect(result.valid).toBe(false);
    expect(result.errors[0]?.message).toMatch(/cycles/);
    const direct = validateValue(1, { $defs: { a: { $ref: "#/$defs/a" } }, $ref: "#/$defs/a" });
    expect(direct.errors[0]?.message).toMatch(/cycles/);
  });

  test("the tools give the same verdicts", async () => {
    expect((await call(jsonSchemaValidate, { value: [[["a"]]], schema: nested })).valid).toBe(true);
    const rows = await call(validateRecords as typeof jsonSchemaValidate, {
      records: ["a", [["a"]], [[1]]],
      schema: nested,
    });
    expect(rows).toMatchObject({ ok: false, total: 3, passed: 2, failed: 1 });
  });
});

describe("the validator's work is bounded, and running out is not a verdict", () => {
  test("the budget is exact: the visits a walk needs are allowed, one fewer is not", () => {
    const schema: Schema = { type: "object", properties: { a: { type: "string" } } };
    // One evaluation for the object, one for its property.
    expect(validateValue({ a: "x" }, schema, { maxWork: 2 })).toMatchObject({
      valid: true,
      undetermined: null,
    });
    const short = validateValue({ a: "x" }, schema, { maxWork: 1 });
    expect(short.valid).toBe(false);
    expect(short.undetermined).toMatch(/more than 1 subschema evaluations/);
  });

  test("an allOf chain on a valid value is undetermined, never valid, when it runs out", () => {
    const result = validateValue("x", chain(14, "allOf"), { maxWork: 10_000 });
    expect(result.valid).toBe(false);
    expect(result.undetermined).not.toBeNull();
    // Within budget, the same value is valid.
    expect(validateValue("x", chain(8, "allOf")).valid).toBe(true);
  });

  // Slow by construction (each 16-level union spends about 410,000 of its
  // 500,000 evaluations; 0.4 s here, up to 27.1 s on CI's loaded runner).
  test("anyOf and oneOf failures carry a bounded message", async () => {
    for (const kw of ["anyOf", "oneOf"] as const) {
      const out = await jsonSchemaValidate.execute(
        jsonSchemaValidate.inputSchema.parse({ value: 1, schema: chain(16, kw) }),
        ctx,
      );
      // 0.7.0: 5,308,503 characters for the anyOf case.
      expect(String(out).length).toBeLessThan(50_000);
      const parsed = JSON.parse(String(out));
      expect(parsed.valid).toBe(false);
      for (const error of parsed.errors) expect(error.message.length).toBeLessThanOrEqual(1_000);
    }
  }, 180_000);

  test("an ordinary anyOf failure still names each alternative", () => {
    const result = validateValue(true, { anyOf: [{ type: "string" }, { type: "number" }] });
    expect(result.errors[0]?.message).toMatch(/\[0\] expected string.*\[1\] expected number/);
  });

  // Slow by construction (it spends the default evaluation budget; 12.8 s on CI's loaded runner).
  test("JsonSchemaValidate reports the bomb as undetermined, with valid null", async () => {
    const out = await call(jsonSchemaValidate, { value: "x", schema: chain(22, "allOf") });
    expect(out.valid).toBeNull();
    expect(out.undetermined).toBe(true);
    expect(out.reason).toMatch(new RegExp(`more than ${DEFAULT_MAX_WORK} subschema`));
  }, 120_000);

  // Slow by construction (it spends the call's whole budget; 7.7 s on CI's loaded runner).
  test("ValidateRecords counts rows it could not decide as neither passed nor failed", async () => {
    const out = await call(validateRecords as typeof jsonSchemaValidate, {
      records: ["x", "y"],
      schema: chain(22, "allOf"),
    });
    expect(out).toMatchObject({ ok: false, total: 2, passed: 0, failed: 0, undetermined: 2 });
    expect(out.undeterminedFrom.row).toBe(0);
  }, 60_000);

  // Slow by construction (it spends the call's whole evaluation budget; 5.9 s on CI's loaded runner).
  test("the rows of one call share one budget", () => {
    const report = validateRecordsFn(Array(1_000).fill("x"), chain(12, "allOf"));
    // 2^12 evaluations a row: the first rows pass, then the budget is spent.
    expect(report.passed).toBeGreaterThan(0);
    expect(report.undetermined).toBeGreaterThan(0);
    expect(report.passed + report.undetermined).toBe(1_000);
    expect(report.ok).toBe(false);
  }, 30_000);

  // Slow by construction (about 620,000 evaluations; 10.9 s on CI's loaded runner).
  test("a large value gets a budget in proportion to its size", () => {
    const branches = Array.from({ length: 30 }, (_, k) => ({ const: k }));
    const schema: Schema = { type: "array", items: { anyOf: branches } };
    // About 31 evaluations for each of 20,000 items: past the flat floor.
    const value = Array(20_000).fill(29);
    const result = validateValue(value, schema);
    expect(result.undetermined).toBeNull();
    expect(result.valid).toBe(true);
    expect(20_000 * 31).toBeGreaterThan(DEFAULT_MAX_WORK);
  }, 60_000);
});

describe("the default budget answers honest wide and nested unions", () => {
  // Chat-message rows whose content blocks are one of ten kinds, each with a
  // source that is one of ten kinds: 0.7.0 answered in 0.4 s, and the fix
  // round's flat 64 units per value node left rows 985-999 undetermined.
  const K = 10;
  const source = {
    oneOf: Array.from({ length: K }, (_, i) => ({
      type: "object",
      required: ["kind"],
      properties: { kind: { const: `s${i}` }, url: { type: "string" }, size: { type: "integer" } },
      additionalProperties: false,
    })),
  };
  const block = {
    oneOf: Array.from({ length: K }, (_, i) => ({
      type: "object",
      required: ["type"],
      properties: { type: { const: `b${i}` }, text: { type: "string" }, source },
      additionalProperties: false,
    })),
  };
  const message: Schema = {
    type: "object",
    required: ["id", "content"],
    properties: {
      id: { type: "string" },
      role: { enum: ["user", "assistant"] },
      content: { type: "array", items: block },
    },
  };
  const rows = Array.from({ length: 1_000 }, (_, i) => ({
    id: `m${i}`,
    role: "user",
    content: Array.from({ length: 3 }, (_, j) => ({
      type: `b${(i + j) % K}`,
      text: "hello world",
      source: { kind: `s${(i * 7 + j) % K}`, url: "https://x.test/a", size: 10 },
    })),
  }));
  // Through JSON, as a tool receives it: the shared `source` becomes ten copies.
  const nested = JSON.parse(JSON.stringify(message)) as Schema;

  // Slow by construction (every block of 1,000 rows is tried against ten block
  // and ten source kinds, twice; 0.9 s here, up to 26.8 s on CI's loaded runner).
  test("a 10 x 10 nested oneOf over 1,000 valid rows", async () => {
    const records = await call(validateRecords as typeof jsonSchemaValidate, {
      records: rows,
      schema: nested,
      summaryOnly: true,
    });
    expect(records).toMatchObject({ ok: true, passed: 1_000, failed: 0 });
    expect(records.undetermined ?? 0).toBe(0);
    const whole = await call(jsonSchemaValidate, {
      value: rows,
      schema: { type: "array", items: nested },
    });
    expect(whole).toMatchObject({ valid: true });
  }, 180_000);

  // Slow by construction (2,000 rows through each of two wide unions; 7.8 s on CI's loaded runner).
  test("a flat 64- and 100-way discriminated union over 2,000 valid rows", async () => {
    for (const width of [64, 100]) {
      const schema = {
        oneOf: Array.from({ length: width }, (_, i) => ({
          type: "object",
          required: ["kind"],
          properties: { kind: { const: `k${i}` }, a: { type: "string" }, b: { type: "number" } },
          additionalProperties: false,
        })),
      };
      const records = Array.from({ length: 2_000 }, (_, i) => ({
        kind: `k${i % width}`,
        a: "x",
        b: i,
      }));
      const out = await call(validateRecords as typeof jsonSchemaValidate, {
        records,
        schema,
        summaryOnly: true,
      });
      expect({ width, ok: out.ok, passed: out.passed }).toEqual({ width, ok: true, passed: 2_000 });
    }
  }, 60_000);

  test("the allowance per value node is the schema's subschema count, between a floor and a ceiling", () => {
    expect(schemaFanout({ type: "string" })).toBe(1);
    expect(schemaFanout(nested)).toBeGreaterThan(400);
    // A $ref is not followed: the shared-ref shape that multiplies earns its
    // written size (31 definitions, 60 branches and the root), not 2^30.
    expect(schemaFanout(chain(30, "anyOf"))).toBe(92);
    expect(defaultWorkLimit("x", chain(30, "anyOf"))).toBe(DEFAULT_MAX_WORK);
    expect(defaultWorkLimit(rows, nested)).toBeGreaterThan(25_000 * 400);
    expect(defaultWorkLimit(Array(1_000_000).fill(1), nested)).toBe(MAX_DEFAULT_WORK);
  });
});

describe("enum candidates and patternProperties tests cost what they do", () => {
  test("an enum is one lookup per value, and still sameJson's answer", () => {
    // 20,000 values against 20,000 candidates compared every pair.
    const candidates = Array.from({ length: 20_000 }, (_, i) => i);
    const budget = { used: 0, limit: 10_000_000 };
    const value = Array.from({ length: 20_000 }, (_, i) => i);
    expect(
      validateValue(value, { type: "array", items: { enum: candidates } }, { budget }).valid,
    ).toBe(true);
    expect(budget.used).toBeLessThan(100_000);
    // Each candidate is read once to build the index, not once per value.
    let reads = 0;
    const counted = new Proxy(
      Array.from({ length: 2_000 }, (_, i) => i),
      {
        get(target, key, receiver) {
          if (typeof key === "string" && /^\d+$/.test(key)) reads += 1;
          return Reflect.get(target, key, receiver);
        },
      },
    );
    const values = Array.from({ length: 2_000 }, (_, i) => 1_999 - i);
    expect(validateValue(values, { type: "array", items: { enum: counted } }).valid).toBe(true);
    expect(reads).toBeLessThanOrEqual(2 * 2_000);
    const mixed: Schema = { enum: [1, "1", null, true, { a: [1, "x"] }, [1, 2], ""] };
    const verdicts = [
      1,
      1.0,
      "1",
      null,
      true,
      false,
      0,
      { a: [1, "x"] },
      { a: [1] },
      [1, 2],
      [2, 1],
      "",
    ].map((v) => validateValue(v, mixed).valid);
    expect(verdicts).toEqual([
      true,
      true,
      true,
      true,
      true,
      false,
      false,
      true,
      false,
      true,
      false,
      true,
    ]);
  });

  test("patternProperties compiles once per map and charges every (key, pattern) test", () => {
    // 8,000 keys under 8,000 patterns ran 64 million tests and answered valid.
    // Now it runs until the value's budget (about 8.2 million evaluations) is
    // spent and answers undetermined: slow by construction, about 2 s here
    // and up to 29.5 s on CI's loaded ubuntu runner.
    const wide = (n: number) => ({
      value: Object.fromEntries(Array.from({ length: n }, (_, i) => [`k${i}`, 1])),
      schema: {
        type: "object",
        patternProperties: Object.fromEntries(
          Array.from({ length: n }, (_, i) => [`^z${i}$`, true]),
        ),
      },
    });
    const small = wide(200);
    const big = wide(8_000);
    const budget = { used: 0, limit: 10_000_000 };
    // A match that took as long as the engine's give-up is undetermined too, and on a busy
    // computer one of millions can. With the clock still, the budget alone decides.
    const clock = spyOn(performance, "now").mockReturnValue(0);
    let out: ReturnType<typeof validateValue>;
    try {
      expect(validateValue(small.value, small.schema, { budget }).valid).toBe(true);
      expect(budget.used).toBeGreaterThanOrEqual(200 * 200);
      out = validateValue(big.value, big.schema);
    } finally {
      clock.mockRestore();
    }
    expect(out.valid).toBe(false);
    expect(out.undetermined).toMatch(/patternProperties over many keys/);
    // One compile per map, not one per object checked.
    let listed = 0;
    const map = new Proxy(
      Object.fromEntries(Array.from({ length: 50 }, (_, i) => [`^z${i}$`, true])),
      {
        ownKeys(target) {
          listed += 1;
          return Reflect.ownKeys(target);
        },
      },
    );
    const objects = Array.from({ length: 1_000 }, () => ({}));
    expect(validateValue(objects, { type: "array", items: { patternProperties: map } }).valid).toBe(
      true,
    );
    expect(listed).toBeLessThanOrEqual(3);
  }, 180_000);

  test("a no-match that took as long as the engine's give-up is undetermined", () => {
    let ms = 0;
    const clock = spyOn(performance, "now").mockImplementation(() => {
      ms += 200;
      return ms;
    });
    try {
      expect(runPatternSync(/^z$/, "k")).toEqual({
        undetermined: expect.stringContaining("gave up after 200 ms"),
      });
      // A match is one however long it took.
      expect(runPatternSync(/^k$/, "k")).toBe(true);
    } finally {
      clock.mockRestore();
    }
  });

  test("an object with no keys does no work per pattern", () => {
    // The compiled list was copied into a fresh array for every object, so
    // 1,000 empty objects under 1,000 patterns did a million uncharged steps
    // (4,000 x 4,000 took 144 ms and grew with the product). Counting the
    // array writes makes that visible without timing anything.
    const map = Object.fromEntries(Array.from({ length: 1_000 }, (_, i) => [`^z${i}$`, true]));
    const objects = Array.from({ length: 1_000 }, () => ({}));
    const push = Array.prototype.push;
    let pushes = 0;
    Array.prototype.push = function (this: unknown[], ...items: unknown[]) {
      pushes += 1;
      return push.apply(this, items);
    };
    let valid: boolean;
    try {
      valid = validateValue(objects, { type: "array", items: { patternProperties: map } }).valid;
    } finally {
      Array.prototype.push = push;
    }
    expect(valid).toBe(true);
    // The patterns are compiled once (1,000 writes), plus a few per object.
    expect(pushes).toBeGreaterThanOrEqual(1_000);
    expect(pushes).toBeLessThan(10 * objects.length);
  });
});

describe("a union's message keeps each branch's decisive reason", () => {
  test("a nested union failure still names the misspelled property", () => {
    const notify = {
      anyOf: [
        { type: "boolean" },
        { type: "string" },
        {
          type: "object",
          properties: { api_key: { type: "string" }, channel: { type: "string" } },
          additionalProperties: false,
        },
      ],
    };
    const schema: Schema = {
      anyOf: [
        { type: "object", properties: { target: { const: "cli" }, notify }, required: ["target"] },
        {
          type: "object",
          properties: { target: { const: "bot" }, token: { type: "string" } },
          required: ["target", "token"],
        },
      ],
    };
    const value = {
      target: "cli",
      notify: { api_key: "$KEY", channel: "#ops-alerts-production", chanel_fallback: "#ops" },
    };
    const message = validateValue(value, schema).errors[0]?.message ?? "";
    // The fix round cut every branch at 200 characters, and this fact with it.
    expect(message).toContain('property "chanel_fallback" is not allowed here');
    expect(message).toContain('required property "token" is missing');
  });

  test("when the branches do not fit, each is cut to a share and short ones stay whole", () => {
    const long = (i: number) => ({
      type: "object",
      required: [`${"very_long_property_name_".repeat(12)}${i}`],
    });
    const branches = [...Array.from({ length: 5 }, (_, i) => long(i)), { type: "string" }];
    const message = validateValue({}, { anyOf: branches }).errors[0]?.message ?? "";
    expect(message.length).toBeLessThanOrEqual(MAX_MESSAGE_CHARS);
    for (let i = 0; i < 5; i++) expect(message).toContain(`[${i}] required property`);
    expect(message).toContain("[5] expected string, found object ({})");
    // Too many to show at the shortest share: the rest are counted, not dropped silently.
    const many = validateValue({}, { anyOf: Array.from({ length: 60 }, (_, i) => long(i)) });
    const text = many.errors[0]?.message ?? "";
    expect(text.length).toBeLessThanOrEqual(MAX_MESSAGE_CHARS);
    expect(text).toMatch(/… \(\+\d+ more\)$/);
  });
});

describe("work that follows the value's size is charged, and messages are built only when kept", () => {
  /** The longest string JSON.stringify is handed while `run` runs, and how many calls. */
  function stringifySpy<T>(run: () => T): { result: T; longest: number; calls: number } {
    const original = JSON.stringify;
    let longest = 0;
    let calls = 0;
    JSON.stringify = ((value: unknown, ...rest: unknown[]) => {
      calls += 1;
      if (typeof value === "string" && value.length > longest) longest = value.length;
      return (original as (...args: unknown[]) => string)(value, ...rest);
    }) as typeof JSON.stringify;
    try {
      return { result: run(), longest, calls };
    } finally {
      JSON.stringify = original;
    }
  }

  test("a failing check on a large value never serializes the whole value", () => {
    // 0.7.1's first cut previewed the whole value once per failed leaf: this
    // 794-character schema on a 2 MB string took 81 s.
    const value = "x ".repeat(500_000);
    const spied = stringifySpy(() =>
      validateValue(value, chain(12, "allOf", { type: "number" }), { maxErrors: 5 }),
    );
    expect(spied.result.undetermined).toBeNull();
    expect(spied.result.valid).toBe(false);
    expect(spied.result.errors).toHaveLength(5);
    expect(spied.result.truncated).toBe(true);
    expect(spied.result.errors[0]?.message).toMatch(/^expected number, found string \("x x x/);
    // A preview reads a prefix, never the value.
    expect(spied.longest).toBeLessThan(2_000);
    // And past maxErrors no message is built at all: 5 kept, not 4,096.
    expect(spied.calls).toBeLessThanOrEqual(5);
  });

  test("preview reads only the prefix it shows, and matches the whole-value rendering", () => {
    const whole = (value: unknown, max: number): string => {
      const text = (JSON.stringify(value) ?? String(value)).replace(/\s+/g, " ");
      return text.length <= max ? text : `${text.slice(0, Math.max(0, max - 3))}...`;
    };
    const values: unknown[] = [
      "short",
      "a\tb\n  c\u2028d",
      ["\ud83d\ude00", 1.5, null, true, { k: [undefined, 2] }],
      { a: undefined, "b c": "x".repeat(300), d: { e: [Number.NaN, Number.POSITIVE_INFINITY] } },
      Array.from({ length: 100 }, (_, i) => ({ i, s: '"quoted\\' })),
    ];
    for (const value of values) {
      for (const max of [0, 3, 10, 60, 120, 1_000]) {
        expect({ value, max, got: preview(value, max) }).toEqual({
          value,
          max,
          got: whole(value, max),
        });
      }
    }
    const big = { list: Array.from({ length: 100_000 }, (_, i) => `item ${i}`) };
    const spied = stringifySpy(() => preview(big, 60));
    expect(spied.result).toBe(whole(big, 60));
    expect(spied.longest).toBeLessThan(1_000);
  });

  test("checks that read a whole string are charged for its length", async () => {
    // 1,024 minLength leaves on a 200 KB string: 0.7.1's first cut counted
    // each as one evaluation and read the string 1,024 times.
    const value = "x".repeat(200_000);
    const result = validateValue(value, chain(10, "allOf", { minLength: 1 }));
    expect(result.undetermined).toMatch(/more than 500000 subschema evaluations/);
    // A value that size checked once is well inside its budget. Its pattern
    // runs in the worker, as the tool runs it: the fallback on this thread
    // does not run a pattern over more than 64 KiB. The worker gets a deadline
    // no runner reaches, and the test a budget above it: under the tool's
    // 5 s, a worker slow to start on a loaded runner could turn the answer
    // undetermined and fail the check for the machine's speed.
    const once = await withRegexAnswers(
      (regex) => validateValue(value, { type: "string", minLength: 1, pattern: "x$" }, { regex }),
      {},
      { deadlineMs: 60_000 },
    );
    expect("value" in once && once.value.valid).toBe(true);
    // And the budget grows with the string, so a larger one checked once still passes.
    expect(validateValue("y".repeat(5_000_000), { maxLength: 5_000_000 }).valid).toBe(true);
  }, 90_000);

  // Slow by construction (it spends a 50,000-member value's budget of about
  // 3.2 million units three times; 2 to 5 s here, 14.7 s on CI's loaded runner).
  test("uniqueItems, an object's keys and enum comparisons are charged per member", () => {
    const array = Array.from({ length: 50_000 }, (_, i) => i);
    expect(
      validateValue(array, chain(12, "anyOf", { uniqueItems: true, maxItems: 1 })).undetermined,
    ).toMatch(/subschema evaluations/);
    const object = Object.fromEntries(Array.from({ length: 50_000 }, (_, i) => [`k${i}`, i]));
    expect(validateValue(object, chain(12, "anyOf", { maxProperties: 1 })).undetermined).toMatch(
      /subschema evaluations/,
    );
    expect(validateValue(object, chain(12, "anyOf", { enum: [{ a: 1 }] })).undetermined).toMatch(
      /subschema evaluations/,
    );
    // Each checked once, all well inside the budget.
    expect(validateValue(array, { uniqueItems: true }).valid).toBe(true);
    expect(validateValue(object, { enum: [object] }).valid).toBe(true);
  }, 60_000);
});

describe("depth is the value's, not the schema's", () => {
  const linked: Schema = {
    $defs: {
      node: {
        type: "object",
        properties: {
          v: { type: "number" },
          next: { anyOf: [{ type: "null" }, { $ref: "#/$defs/node" }] },
        },
        required: ["v", "next"],
      },
    },
    $ref: "#/$defs/node",
  };
  const list = (levels: number): unknown => {
    let value: unknown = null;
    for (let i = 0; i < levels; i++) value = { v: i, next: value };
    return value;
  };

  test("a valid list recursing through anyOf is valid at every depth up to the cap", () => {
    // 0.7.1's first cut spent three depth units per level here and called a
    // valid 35-node list invalid ("matched none of the 2 alternatives").
    for (const levels of [35, 60, 200, MAX_VALUE_DEPTH]) {
      const result = validateValue(list(levels), linked);
      expect({ levels, valid: result.valid, errors: result.errors }).toEqual({
        levels,
        valid: true,
        errors: [],
      });
    }
    const direct: Schema = {
      $defs: { node: { type: ["object", "null"], properties: { next: { $ref: "#/$defs/node" } } } },
      $ref: "#/$defs/node",
    };
    let value: unknown = null;
    for (let i = 0; i < 55; i++) value = { next: value };
    expect(validateValue(value, direct).valid).toBe(true);
  });

  test("a value deeper than the cap is undetermined, never a verdict", () => {
    expect(MAX_VALUE_DEPTH).toBe(512);
    const result = validateValue(list(MAX_VALUE_DEPTH + 1), linked);
    expect(result.valid).toBe(false);
    expect(result.undetermined).toMatch(/the value nests deeper than 512 levels \(at \/next\/next/);
    // An invalid node below the cap is still a verdict.
    const bad = list(40) as { next: { v: unknown } };
    bad.next.v = "not a number";
    const verdict = validateValue(bad, linked);
    expect(verdict.undetermined).toBeNull();
    expect(verdict.valid).toBe(false);
  });

  test("a schema nested past the frame cap is undetermined, not a stack overflow", () => {
    expect(MAX_NESTING).toBe(2_048);
    for (const wrap of [
      (inner: unknown) => ({ allOf: [inner] }),
      (inner: unknown) => ({ anyOf: [{ type: "number" }, inner] }),
      (inner: unknown) => ({ not: { not: inner } }),
      // biome-ignore lint/suspicious/noThenProperty: `then` is a JSON Schema keyword here.
      (inner: unknown) => ({ if: inner, then: true }),
    ]) {
      let schema: unknown = { type: "string" };
      for (let i = 0; i < 5_000; i++) schema = wrap(schema);
      const result = validateValue("x", schema as Schema);
      expect(result.valid).toBe(false);
      expect(result.undetermined).toMatch(
        /nest past 2048 checks inside one another \(at the top\)/,
      );
    }
  });

  test("a $ref that reaches itself with nothing consumed is still a cycle", () => {
    const loop: Schema = {
      $defs: { a: { $ref: "#/$defs/b" }, b: { $ref: "#/$defs/a" } },
      $ref: "#/$defs/a",
    };
    const result = validateValue(1, loop);
    expect(result.undetermined).toBeNull();
    expect(result.errors[0]?.message).toMatch(/cycles at this position/);
  });
});
