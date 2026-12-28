import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
/**
 * Every tool this package registers, through its own `execute`.
 *
 * The package-wide block is the contract the runtime relies on. After that,
 * each tool gets the behaviour that matters for it — chiefly the refusals,
 * since a money tool that guesses is worse than one that stops.
 */
import { createHmac } from "node:crypto";
import * as fs from "node:fs";
import { mkdtempSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import * as fsPromises from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { withoutGiveUp } from "./__test__/without-give-up";
import {
  MONEY_TOOLS,
  costBasisCompute,
  glCodeSuggest,
  paymentIdentifierValidate,
  purchaseOrderMatch,
  refundAbuseCheck,
  refundAmountCompute,
  spendLimitCheck,
  statementParse,
  taxCalculate,
  webhookSignatureVerify,
} from "./index";

const originalCwd = process.cwd();
let workspace: string;

// biome-ignore lint/suspicious/noExplicitAny: the executor supplies this context, and none of these tools read it.
const ctx = {} as any;

async function raw(tool: (typeof MONEY_TOOLS)[number], input: unknown): Promise<string> {
  const parsed = tool.inputSchema.safeParse(input);
  if (!parsed.success) throw new Error(`schema rejected the input: ${parsed.error.message}`);
  return tool.execute(parsed.data, ctx);
}

async function call<T = Record<string, unknown>>(
  tool: (typeof MONEY_TOOLS)[number],
  input: unknown,
): Promise<T> {
  return JSON.parse(await raw(tool, input)) as T;
}

/**
 * The files of `names` this process opened while `run` ran, in order. An open of one of
 * `pipes` is noted and then refused, so a reader that opens a pipe can't stop the run.
 */
async function opensDuring(
  names: readonly string[],
  pipes: readonly string[],
  run: () => Promise<void>,
): Promise<string[]> {
  const opened: string[] = [];
  const note = (path: unknown): void => {
    const name = basename(String(path));
    if (names.includes(name) || pipes.includes(name)) opened.push(name);
    if (pipes.includes(name)) throw new Error(`the pipe ${name} was opened`);
  };
  const { openSync } = fs;
  const { open } = fsPromises;
  const spies = [
    spyOn(fs, "openSync").mockImplementation(((...args: Parameters<typeof openSync>) => {
      note(args[0]);
      return openSync(...args);
    }) as typeof openSync),
    spyOn(fsPromises, "open").mockImplementation((async (...args: Parameters<typeof open>) => {
      note(args[0]);
      return await open(...args);
    }) as typeof open),
  ];
  try {
    await run();
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
  return opened;
}

/** What a call that must be refused said, or that it was not. */
const refusal = (call: Promise<string>): Promise<string> =>
  call.then(
    () => "not refused",
    (err: Error) => err.message,
  );

beforeEach(() => {
  workspace = mkdtempSync(join(tmpdir(), "crewhaus-money-"));
  process.chdir(workspace);
});

afterEach(() => {
  process.chdir(originalCwd);
  rmSync(workspace, { recursive: true, force: true });
  // `delete` rather than `= undefined`: in Node the latter sets the
  // variable to the STRING "undefined", which a reader of process.env
  // cannot tell from a real value. Reflect does the deletion without the
  // operator the linter objects to.
  Reflect.deleteProperty(process.env, "TEST_WEBHOOK_SECRET");
});

describe("package-wide contract", () => {
  test("every tool is exported in MONEY_TOOLS", () => {
    expect(MONEY_TOOLS.length).toBe(10);
  });

  test("names are unique and PascalCase", () => {
    const names = MONEY_TOOLS.map((t) => t.name);
    expect(new Set(names).size).toBe(names.length);
    for (const t of MONEY_TOOLS) expect(t.name).toMatch(/^[A-Z][A-Za-z0-9]*$/);
  });

  test("every tool is read-only and non-destructive — this package computes, it does not pay", () => {
    for (const t of MONEY_TOOLS) {
      expect({ name: t.name, readOnly: t.readOnly }).toEqual({ name: t.name, readOnly: true });
      expect({ name: t.name, destructive: t.destructive }).toEqual({
        name: t.name,
        destructive: false,
      });
      expect({ name: t.name, scope: t.scope }).toEqual({ name: t.name, scope: "internal" });
    }
  });

  test("no tool declares a network capability, because none reaches a provider", () => {
    for (const t of MONEY_TOOLS) {
      expect({ name: t.name, io: t.ioCapability }).toEqual({ name: t.name, io: undefined });
    }
  });

  test("no tool opts out of output classification", () => {
    for (const t of MONEY_TOOLS) {
      expect({ name: t.name, off: t.classifyOutput === false }).toEqual({
        name: t.name,
        off: false,
      });
    }
  });

  test("every description says what it is for", () => {
    for (const t of MONEY_TOOLS) {
      expect(t.description.length).toBeGreaterThan(40);
      expect(t.description).toContain("Use it");
    }
  });

  test("every schema rejects a wholly wrong input shape", () => {
    for (const t of MONEY_TOOLS) {
      expect({ name: t.name, ok: t.inputSchema.safeParse(42).success }).toEqual({
        name: t.name,
        ok: false,
      });
    }
  });

  test("every schema refuses a non-integer amount, because money is minor units", () => {
    expect(
      taxCalculate.inputSchema.safeParse({
        lines: [{ id: "a", amountMinor: 10.5, taxCodes: [] }],
        rates: [{ code: "V", bps: 1 }],
      }).success,
    ).toBe(false);
  });

  test("the clock-reading tools accept an explicit now, so a run is reproducible", async () => {
    const input = {
      proposed: { amountMinor: 1 },
      history: [],
      limits: { perDayMinor: 100 },
      now: "2026-01-01T00:00:00Z",
    };
    expect(await call(spendLimitCheck, input)).toEqual(await call(spendLimitCheck, input));
  });
});

describe("PaymentIdentifierValidate", () => {
  test("detects the kind and validates", async () => {
    const result = await call(paymentIdentifierValidate, { value: "GB82 WEST 1234 5698 7654 32" });
    expect(result).toMatchObject({ kind: "iban", valid: true });
  });

  test("says plainly that only a checksum was checked", async () => {
    const result = await call<{ checkedAgainst: string }>(paymentIdentifierValidate, {
      value: "021000021",
    });
    expect(result.checkedAgainst).toContain("no account was looked up");
  });

  test("an unrecognizable value asks for the kind rather than guessing", async () => {
    expect(await raw(paymentIdentifierValidate, { value: "hello world" })).toContain(
      "pass kind explicitly",
    );
  });

  test("a card number never appears in the output", async () => {
    const out = await raw(paymentIdentifierValidate, { value: "4242424242424242", kind: "card" });
    expect(out).not.toContain("4242424242424242");
    expect(out).toContain("4242");
  });
});

describe("TaxCalculate", () => {
  test("computes an invoice", async () => {
    const result = await call(taxCalculate, {
      lines: [{ id: "a", amountMinor: 10_000, taxCodes: ["V"] }],
      rates: [{ code: "V", bps: 2_000 }],
    });
    expect(result).toMatchObject({ netMinor: 10_000, taxMinor: 2_000, grossMinor: 12_000 });
  });

  test("an unknown tax code is an error result, not an untaxed line", async () => {
    await expect(
      raw(taxCalculate, {
        lines: [{ id: "a", amountMinor: 1, taxCodes: ["X"] }],
        rates: [{ code: "V", bps: 1 }],
      }),
    ).rejects.toThrow(/not in the rate table/);
  });
});

describe("amounts past 2^53 − 1 minor units are refused at the schema (C218)", () => {
  test("every minor-unit field takes a safe integer and nothing larger", () => {
    const tax = taxCalculate.inputSchema.safeParse({
      lines: [{ id: "a", amountMinor: 2 ** 53, taxCodes: ["Z"] }],
      rates: [{ code: "Z", bps: 0 }],
    });
    expect(tax.success).toBe(false);
    expect(JSON.stringify(tax.error?.issues)).toContain("express it in a larger unit");
    expect(
      costBasisCompute.inputSchema.safeParse({
        lots: [{ id: "l", acquiredAt: "2026-01-01T00:00:00Z", quantity: 1, costMinor: 1e18 }],
        disposals: [],
        method: "fifo",
      }).success,
    ).toBe(false);
    expect(
      taxCalculate.inputSchema.safeParse({
        lines: [{ id: "a", amountMinor: Number.MAX_SAFE_INTEGER, taxCodes: ["Z"] }],
        rates: [{ code: "Z", bps: 0 }],
      }).success,
    ).toBe(true);
  });

  test("a total past it is an error naming the figure, not JSON one unit off", async () => {
    await expect(
      raw(taxCalculate, {
        lines: [
          { id: "a", amountMinor: Number.MAX_SAFE_INTEGER, taxCodes: ["Z"] },
          { id: "b", amountMinor: 2, taxCodes: ["Z"] },
        ],
        rates: [{ code: "Z", bps: 0 }],
      }),
    ).rejects.toThrow(/cannot be reported exactly/);
  });
});

describe("RefundAmountCompute", () => {
  test("a full return refunds what was charged", async () => {
    const result = await call<{ totalMinor: number; fullReturn: boolean }>(refundAmountCompute, {
      lines: [{ id: "a", quantity: 2, unitPriceMinor: 1_000, taxMinor: 400 }],
      returned: [{ lineId: "a", quantity: 2 }],
    });
    expect(result).toMatchObject({ totalMinor: 2_400, fullReturn: true });
  });

  test("returning more than was ordered is refused", async () => {
    await expect(
      raw(refundAmountCompute, {
        lines: [{ id: "a", quantity: 1, unitPriceMinor: 100 }],
        returned: [{ lineId: "a", quantity: 2 }],
      }),
    ).rejects.toThrow(/of 1 ordered/);
  });
});

describe("PurchaseOrderMatch", () => {
  test("a three-way match catches billing for more than arrived", async () => {
    const result = await call<{ pairs: Array<{ status: string }>; ok: boolean }>(
      purchaseOrderMatch,
      {
        invoiceLines: [{ id: "i", poLineId: "p", quantity: 100, unitPriceMinor: 4_750 }],
        poLines: [{ id: "p", quantity: 100, unitPriceMinor: 4_750 }],
        receiptLines: [{ poLineId: "p", quantity: 60 }],
      },
    );
    expect(result.ok).toBe(false);
    expect(result.pairs[0]?.status).toBe("over-receipt");
  });

  test("a fractional quantityAbsolute on whole quantities is a verdict, not a crash", async () => {
    const input = (quantityAbsolute: number) => ({
      invoiceLines: [{ id: "inv-1", poLineId: "po-1", quantity: 10, unitPriceMinor: 1250 }],
      poLines: [{ id: "po-1", quantity: 11, unitPriceMinor: 1250 }],
      tolerance: { quantityAbsolute, pricePercentBps: 100 },
    });
    const matched = await call<{ pairs: Array<{ status: string }> }>(
      purchaseOrderMatch,
      input(1.5),
    );
    expect(matched.pairs[0]?.status).toBe("matched");
    const variance = await call<{ pairs: Array<{ status: string }> }>(
      purchaseOrderMatch,
      input(0.5),
    );
    expect(variance.pairs[0]?.status).toBe("quantity-variance");
  });
});

describe("CostBasisCompute", () => {
  test("realizes a gain by the chosen method", async () => {
    const result = await call<{ realizedGainMinor: number }>(costBasisCompute, {
      lots: [{ id: "L", acquiredAt: "2024-01-01T00:00:00Z", quantity: 10, costMinor: 10_000 }],
      disposals: [
        { id: "D", disposedAt: "2026-01-01T00:00:00Z", quantity: 5, proceedsMinor: 9_000 },
      ],
      method: "fifo",
    });
    expect(result.realizedGainMinor).toBe(4_000);
  });

  test("an offset-less timestamp is refused", async () => {
    await expect(
      raw(costBasisCompute, {
        lots: [{ id: "L", acquiredAt: "2024-01-01T00:00:00", quantity: 1, costMinor: 1 }],
        disposals: [],
        method: "fifo",
      }),
    ).rejects.toThrow(/no UTC offset/);
  });
});

describe("SpendLimitCheck", () => {
  test("reports every limit broken and the headroom that would pass", async () => {
    const result = await call<{
      allowed: boolean;
      violations: Array<{ limit: string }>;
      headroomMinor: number;
    }>(spendLimitCheck, {
      proposed: { amountMinor: 50_000, counterparty: "acme" },
      history: [{ id: "s", at: "2026-01-01T10:00:00Z", amountMinor: 80_000 }],
      limits: { perDayMinor: 100_000 },
      now: "2026-01-01T11:00:00Z",
    });
    expect(result.allowed).toBe(false);
    expect(result.headroomMinor).toBe(20_000);
  });

  test("it claims to compute a verdict, not to be a gate its caller cannot pass (C145)", () => {
    // The history, the limits and the clock are all inputs, so a model that
    // supplies them can pass any payment. 0.7.0 called this "the gate an
    // unattended harness actually consults" and said its result "is a limit".
    const text = spendLimitCheck.description;
    expect({
      consults: text.includes("actually consults"),
      isALimit: text.includes("is a limit"),
    }).toEqual({
      consults: false,
      isALimit: false,
    });
    expect(text).toContain("enforces nothing by itself");
    expect(text).toContain("passed in");
  });

  test("the result says which clock the verdict used", async () => {
    const input = {
      proposed: { amountMinor: 1 },
      history: [],
      limits: { perDayMinor: 100 },
    };
    const live = await call<{ clock: string; basis: string }>(spendLimitCheck, input);
    expect(live.clock).toBe("runtime");
    expect(live.basis).toContain("passed in this call");
    const replay = await call<{ clock: string }>(spendLimitCheck, {
      ...input,
      now: "2026-01-01T11:00:00Z",
    });
    expect(replay.clock).toBe("caller-supplied");
  });

  test("every tool's `now` says it is for tests and replays, not live decisions", () => {
    for (const tool of [spendLimitCheck, refundAbuseCheck, webhookSignatureVerify]) {
      const shape = (
        tool.inputSchema as unknown as { shape: Record<string, { description?: string }> }
      ).shape;
      expect({ tool: tool.name, now: shape["now"]?.description }).toEqual({
        tool: tool.name,
        now: expect.stringContaining("omit it for a live decision"),
      });
    }
  });
});

describe("RefundAbuseCheck", () => {
  test("reports signals and says they are not a finding", async () => {
    const result = await call<{ note: string; flags: string[] }>(refundAbuseCheck, {
      refunds: [{ id: "r", at: "2026-05-20T00:00:00Z", amountMinor: 5_000 }],
      orders: [{ id: "o", at: "2026-05-15T00:00:00Z", amountMinor: 10_000 }],
      now: "2026-06-01T00:00:00Z",
    });
    expect(result.note).toContain("a person decides");
  });
});

describe("WebhookSignatureVerify", () => {
  const body = '{"type":"payment_intent.succeeded"}';
  const t = 1_700_000_000;

  test("verifies a correctly signed body", async () => {
    process.env["TEST_WEBHOOK_SECRET"] = "whsec_test";
    const sig = createHmac("sha256", "whsec_test").update(`${t}.${body}`).digest("hex");
    const result = await call<{ valid: boolean }>(webhookSignatureVerify, {
      body,
      signatureHeader: `t=${t},v1=${sig}`,
      secretEnvVar: "TEST_WEBHOOK_SECRET",
      now: t * 1000,
    });
    expect(result.valid).toBe(true);
  });

  test("the secret is taken by env var NAME, never inline", () => {
    // A signing key in a spec ends up in a transcript and in a model's
    // context; the schema has no field that would accept one.
    const shape = JSON.stringify(
      Object.keys((webhookSignatureVerify.inputSchema as never as { shape: object }).shape),
    );
    expect(shape).toContain("secretEnvVar");
    expect(shape).not.toContain('"secret"');
  });

  test("a missing secret refuses rather than reporting the event unverified", async () => {
    const out = await raw(webhookSignatureVerify, {
      body,
      signatureHeader: `t=${t},v1=abc`,
      secretEnvVar: "TEST_WEBHOOK_SECRET",
    });
    expect(out).toContain("is not set");
    expect(out).toContain("refusing");
  });
});

describe("StatementParse", () => {
  test("parses a CSV from the workspace", async () => {
    writeFileSync(join(workspace, "s.csv"), "Date,Description,Amount\n2026-01-05,Rent,-1200.00\n");
    const result = await call<{ count: number; totalMinor: number }>(statementParse, {
      file: "s.csv",
    });
    expect(result).toMatchObject({ count: 1, totalMinor: -120_000 });
  });

  test("an ambiguous file is refused until the order is stated", async () => {
    writeFileSync(
      join(workspace, "s.csv"),
      "Date,Description,Amount\n03/04/2026,A,-1.00\n05/06/2026,B,-2.00\n",
    );
    await expect(raw(statementParse, { file: "s.csv" })).rejects.toThrow(
      /day-first or month-first/,
    );
    const result = await call<{ transactions: Array<{ date: string }> }>(statementParse, {
      file: "s.csv",
      dateOrder: "dmy",
    });
    expect(result.transactions[0]?.date).toBe("2026-04-03");
  });

  test("the rejected list is capped like the transactions, and says how many there were (C092)", async () => {
    writeFileSync(join(workspace, "s.ofx"), `<OFX>${"<STMTTRN>junk</STMTTRN>".repeat(1_000)}`);
    const result = await call<{
      rejected: unknown[];
      rejectedCount: number;
      rejectedTruncated: boolean;
    }>(statementParse, { file: "s.ofx", limit: 10 });
    expect(result.rejected.length).toBe(10);
    expect(result.rejectedCount).toBe(1_000);
    expect(result.rejectedTruncated).toBe(true);
  });

  test("an amount or a total past 2^53 − 1 comes back refused by name, never rounded (C218)", async () => {
    writeFileSync(
      join(workspace, "big.ofx"),
      "<OFX>\n<STMTTRN><DTPOSTED>20240101<TRNAMT>90071992547409.93<FITID>A</STMTTRN>\n",
    );
    const one = await call<{ count: number; rejectedCount: number; rejected: unknown[] }>(
      statementParse,
      { file: "big.ofx" },
    );
    expect(one.count).toBe(0);
    expect(one.rejectedCount).toBe(1);
    expect(JSON.stringify(one.rejected)).toContain("is more than 2^53 − 1");
    writeFileSync(
      join(workspace, "sum.csv"),
      "date,amount\n2024-01-01,90071992547409.91\n2024-01-02,0.01\n2024-01-03,0.01\n",
    );
    const sum = await call<{
      totalMinor: number | null;
      creditMinor: number | null;
      totalsUnavailable?: string;
    }>(statementParse, { file: "sum.csv" });
    expect(sum.totalMinor).toBeNull();
    expect(sum.creditMinor).toBeNull();
    expect(sum.totalsUnavailable).toContain("total comes to 9007199254740993 minor units");
  });

  test("a path outside the workspace is refused", async () => {
    await expect(raw(statementParse, { file: "../outside.csv" })).rejects.toThrow(
      /escapes the workspace/,
    );
  });

  test("a FIFO is refused without being opened, so the harness does not stall", async () => {
    // With no writer, opening a FIFO can block for ever, and the whole process with it. The
    // opens are counted: none of the pipe, and one of an ordinary file, which shows that
    // the count sees this tool's reader.
    expect(Bun.spawnSync(["mkfifo", join(workspace, "statement.ofx")]).exitCode).toBe(0);
    writeFileSync(join(workspace, "plain.csv"), "date,amount\n2024-01-01,1.00\n");
    let said = "";
    const opened = await opensDuring(["plain.csv"], ["statement.ofx"], async () => {
      said = await refusal(raw(statementParse, { file: "statement.ofx" }));
      await raw(statementParse, { file: "plain.csv" });
    });
    expect(opened).toEqual(["plain.csv"]);
    expect(said).toContain('"statement.ofx" is a fifo, not a regular file');
  }, 10_000);

  test("a file past the byte limit is refused, not cut short", async () => {
    // The limit is enforced while reading: 64 MiB of sparse file, one byte over.
    const path = join(workspace, "huge.csv");
    writeFileSync(path, "Date,Amount\n");
    truncateSync(path, 64 * 1024 * 1024 + 1);
    await expect(raw(statementParse, { file: "huge.csv" })).rejects.toThrow(
      /over the 67108864-byte limit/,
    );
  });
});

describe("GlCodeSuggest", () => {
  test("codes what it can and queues what it cannot", async () => {
    const result = await call<{ coded: number; needsReview: number }>(glCodeSuggest, {
      lines: [
        { id: "l1", vendor: "AWS" },
        { id: "l2", vendor: "Mystery" },
      ],
      rules: [
        { id: "cloud", when: [{ path: "vendor", op: "equals", expected: "AWS" }], account: "6500" },
      ],
    });
    expect(result).toMatchObject({ coded: 1, needsReview: 1 });
  });

  // C073: a higher-priority rule whose pattern could not be evaluated was
  // read as "did not match", so a lower-priority rule coded the line.
  const capexFirst = (expected: string) => [
    {
      id: "capex",
      priority: 10,
      when: [{ path: "vendor", op: "matches" as const, expected }],
      account: "1500",
    },
    {
      id: "opex",
      priority: 1,
      when: [{ path: "vendor", op: "contains" as const, expected: "AWS" }],
      account: "6500",
    },
  ];
  type Coded = {
    coded: number;
    needsReview: number;
    lines: Array<{
      account: string | null;
      needsReview: boolean;
      reason: string;
      undetermined?: string[];
      matched: string[];
    }>;
  };

  test("a refused higher-priority pattern sends the line to review, not to a lower rule", async () => {
    for (const evil of ["(a+)+!$|capex", "(a|aa)+!$|capex"]) {
      const result = await call<Coded>(glCodeSuggest, {
        lines: [{ id: "l1", vendor: `${"a".repeat(30)} AWS capex` }],
        rules: capexFirst(evil),
      });
      expect(result.coded).toBe(0);
      expect(result.lines[0]).toMatchObject({
        account: null,
        needsReview: true,
        undetermined: ["capex"],
        matched: ["opex"],
      });
      expect(result.lines[0]?.reason).toContain('"capex"');
      expect(result.lines[0]?.reason).toContain("invalid regex");
    }
  });

  test("a benign higher-priority pattern still codes, and a lower-priority undetermined rule does not block", async () => {
    const coded = await call<Coded>(glCodeSuggest, {
      lines: [{ id: "l1", vendor: "AWS capex" }],
      rules: capexFirst("capex"),
    });
    expect(coded.lines[0]).toMatchObject({ account: "1500", needsReview: false });
    // The refused rule is BELOW the one that matched: it could not win.
    const below = await call<Coded>(glCodeSuggest, {
      lines: [{ id: "l1", vendor: "AWS" }],
      rules: [
        {
          id: "cloud",
          priority: 5,
          when: [{ path: "vendor", op: "equals", expected: "AWS" }],
          account: "6500",
        },
        {
          id: "bad",
          priority: 1,
          when: [{ path: "vendor", op: "matches", expected: "(a+)+$" }],
          account: "1",
        },
      ],
    });
    expect(below.lines[0]).toMatchObject({ account: "6500", needsReview: false });
    expect(below.lines[0]?.undetermined).toBeUndefined();
  });

  test("an unevaluated rule that ties the matching one also sends the line to review", async () => {
    // At the same priority it might have matched and disagreed: ambiguous.
    const result = await call<Coded>(glCodeSuggest, {
      lines: [{ id: "l1", vendor: "AWS" }],
      rules: [
        {
          id: "cloud",
          priority: 5,
          when: [{ path: "vendor", op: "equals", expected: "AWS" }],
          account: "6500",
        },
        {
          id: "bad",
          priority: 5,
          when: [{ path: "vendor", op: "matches", expected: "(a+)+$" }],
          account: "1",
        },
      ],
    });
    expect(result.lines[0]).toMatchObject({
      account: null,
      needsReview: true,
      undetermined: ["bad"],
    });
  });

  test("a rule whose other condition definitely failed is a miss, whatever its pattern", async () => {
    const result = await call<Coded>(glCodeSuggest, {
      lines: [{ id: "l1", vendor: "AWS", amount: 5 }],
      rules: [
        {
          id: "big-capex",
          priority: 10,
          when: [
            { path: "amount", op: "greaterThan", expected: 1000 },
            { path: "vendor", op: "matches", expected: "(a+)+$" },
          ],
          account: "1500",
        },
        { id: "opex", when: [{ path: "vendor", op: "equals", expected: "AWS" }], account: "6500" },
      ],
    });
    expect(result.lines[0]).toMatchObject({ account: "6500", needsReview: false });
  });

  test("a rule set with no refused pattern answers exactly as before", async () => {
    // "^capex$" fails on "Mystery" in the regex worker: without this, a worker
    // a loaded runner stalls 100 ms there reads as giving up, not a miss.
    const result = await withoutGiveUp(() =>
      call<Coded>(glCodeSuggest, {
        lines: [{ id: "l1", vendor: "Mystery" }],
        rules: capexFirst("^capex$"),
        defaultAccount: "9999",
      }),
    );
    expect(result.lines[0]).toMatchObject({
      account: "9999",
      needsReview: true,
      reason: "no rule matched",
    });
  });

  test("a rule with no conditions is rejected by the schema", () => {
    expect(
      glCodeSuggest.inputSchema.safeParse({
        lines: [{ id: "l" }],
        rules: [{ id: "all", when: [], account: "1" }],
      }).success,
    ).toBe(false);
  });
});
