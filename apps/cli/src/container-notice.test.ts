import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { CONTAINER_NOTICE, writeContainerNotice } from "./container-notice";

describe("the container notice", () => {
  test("says containers are not yet a supported way to run continuously, and what is", () => {
    const said: string[] = [];
    writeContainerNotice((line) => said.push(line));
    expect(said).toEqual([CONTAINER_NOTICE]);
    expect(CONTAINER_NOTICE).toBe(
      "Containers aren't a supported way to run continuously yet. Use a Linux or Mac machine with the service installed.",
    );
  });

  test("build-image and cloud deploy each say it once", () => {
    const source = readFileSync(join(import.meta.dir, "index.ts"), "utf8");
    for (const [name, end] of [
      ["async function runBuildImage(", "\nasync function "],
      ["async function runCloud(", "\nasync function "],
    ] as const) {
      const from = source.indexOf(name);
      expect(from).toBeGreaterThan(-1);
      const body = source.slice(from, source.indexOf(end, from + name.length));
      expect([name, body.split("writeContainerNotice()").length - 1]).toEqual([name, 1]);
    }
  });
});
