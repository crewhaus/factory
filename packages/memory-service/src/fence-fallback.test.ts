import { describe, expect, test } from "bun:test";
import { LocalityRefusedError } from "@crewhaus/errors";
import { EMBEDDER_FENCED_NOTE, fenceFallbackEmbedder } from "./index";

describe("recall when the embedder is fenced out", () => {
  test("answers no vectors, so recall ranks by keyword, and warns once", async () => {
    const lines: string[] = [];
    const embedder = fenceFallbackEmbedder(
      {
        provider: "openai",
        async embed() {
          throw new LocalityRefusedError("openai:api.openai.com", "not on this computer");
        },
      },
      (line) => lines.push(line),
    );
    expect(embedder.provider).toBe("openai");
    expect(await embedder.embed(["q"])).toEqual([]);
    expect(await embedder.embed(["q"])).toEqual([]);
    expect(lines).toEqual([EMBEDDER_FENCED_NOTE]);
  });

  test("any other failure is the embedder's own", async () => {
    const embedder = fenceFallbackEmbedder(
      {
        async embed() {
          throw new Error("503");
        },
      },
      undefined,
    );
    await expect(embedder.embed(["q"])).rejects.toThrow("503");
  });
});
