import { describe, expect, test } from "bun:test";
import { IN_PROPORTION, growth } from "../../control-records/src/__test__/work";
import { revisionOf } from "./criteria-rows";

describe("revisionOf", () => {
  const line = (digest: string, criterion = "c1") => ({ criterion, digest });

  test("counts the digests of the criterion in the order they came, each once", () => {
    const history = [line("a"), line("x", "c2"), line("b"), line("a"), line("c")];
    const revisions = ["a", "b", "c", "x"].map((digest) => revisionOf(history, "c1", digest));
    expect(revisions).toEqual(["r1", "r2", "r3", "edited outside Home"]);
  });

  test("a long history costs what its lines cost", async () => {
    const history = (lines: number) => Array.from({ length: lines }, (_, i) => line(`sha256:${i}`));
    expect(revisionOf(history(500), "c1", "sha256:499")).toBe("r500");
    const grows = await growth((size) => {
      const lines = history(size);
      return () => revisionOf(lines, "c1", `sha256:${size - 1}`);
    }, 500);
    expect(grows).toBeLessThan(IN_PROPORTION);
  }, 60_000);
});
