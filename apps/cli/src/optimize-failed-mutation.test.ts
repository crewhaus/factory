/**
 * A `--mutator claude` call that was sent and then failed is counted on the
 * harness's period at its reserved estimate: the Claude provider flags it
 * `failed`, and the optimizer's budget gate settles it at what it reserved.
 * The provider and the optimizer are wired as `crewhaus optimize` wires them,
 * over an adapter whose stream starts and then errors, and a ledger that
 * records its lines.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProviderAdapter } from "@crewhaus/adapter-anthropic";
import type { SpendLedgerPort } from "@crewhaus/cost-tracker/spend";
import { optimizeSpec } from "@crewhaus/eval-optimizer-orchestrator";
import { createClaudeMutationProvider } from "@crewhaus/prompt-optimizer-claude";

const ROOT = mkdtempSync(join(tmpdir(), "crewhaus-optimize-failed-"));
afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

const SPEC =
  "name: failed\ntarget: cli\nagent:\n  model: claude-sonnet-4-5\n  instructions: Answer.\n";

/** An adapter whose stream is sent, starts, and then errors. */
function erroringAdapter(): ProviderAdapter & { calls: number } {
  const adapter = {
    calls: 0,
    providerId: "anthropic",
    features: { caching: false, tool_use: true, vision: false, thinking: false, web_search: false },
    estimateTokens: () => 0,
    stream() {
      adapter.calls += 1;
      return (async function* () {
        yield { kind: "message_start", usage: { input: 10, output: 0 } };
        throw new Error("connection reset");
      })();
    },
  };
  return adapter as unknown as ProviderAdapter & { calls: number };
}

describe("a --mutator claude call that was sent and failed", () => {
  test("settles on the period at the estimate it reserved", async () => {
    const specPath = join(ROOT, "crewhaus.yaml");
    writeFileSync(specPath, SPEC);
    const lines: Array<{ op: string; usdMicros: number | null }> = [];
    const ledger: SpendLedgerPort = {
      reserve: async ({ usdMicros }) => {
        lines.push({ op: "reserve", usdMicros });
        return { admit: true };
      },
      settle: async ({ usdMicros }) => {
        lines.push({ op: "settle", usdMicros });
      },
      release: async () => {
        lines.push({ op: "release", usdMicros: null });
      },
    };
    const adapter = erroringAdapter();
    await optimizeSpec({
      specPath,
      fitness: async (p: string) => p.length / 100,
      trainSet: [{ id: "t1", input: "x", expected_output: "y" }],
      devSet: [{ id: "d1", input: "x", expected_output: "y" }],
      iterations: 1,
      mutator: createClaudeMutationProvider({ adapter, model: "claude-sonnet-4-5" }),
      outDir: join(ROOT, "out"),
      spendLedger: ledger,
    });
    expect(adapter.calls).toBe(1);
    expect(lines.map((l) => l.op)).toEqual(["reserve", "settle"]);
    const reserved = lines[0]?.usdMicros;
    expect(typeof reserved).toBe("number");
    expect(reserved).toBeGreaterThan(0);
    expect(lines[1]?.usdMicros).toBe(reserved as number);
  });
});
