/** A page shows each object as its newest move leaves it, also while that move has no line yet. */
import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync } from "node:fs";
import { join } from "node:path";
import { mintId } from "@crewhaus/control-contract";
import { casAppend, deploymentsLedger, segmentRel } from "@crewhaus/control-records";
import { pageObjects } from "./pages";
import { removeTempDirs, tempDir } from "./test-helpers";

afterAll(removeTempDirs);

// Root writes a file whatever its mode says.
describe.skipIf(process.getuid?.() === 0)("a page of builds", () => {
  test("shows the build that is active and the one before it as ended, before their lines are there", async () => {
    const dir = tempDir();
    const ledger = deploymentsLedger(dir);
    const [before, after] = [mintId("dep"), mintId("dep")];
    for (const id of [before, after]) await casAppend(ledger, id, null, { state: "prepared" });
    await casAppend(ledger, before, "prepared", { state: "active" });
    const file = join(dir, segmentRel(ledger.records, 1));
    const page = () =>
      pageObjects(ledger, {
        limit: 10,
        entry: ["prepared"],
        view: (record) => [record["id"], record["state"]],
      }).items;
    expect(page()).toEqual([
      [after, "prepared"],
      [before, "active"],
    ]);
    chmodSync(file, 0o400);
    await casAppend(ledger, after, "prepared", { state: "active" });
    await casAppend(ledger, before, "active", { state: "superseded" });
    const during = page();
    chmodSync(file, 0o600);
    expect(during).toEqual([
      [after, "active"],
      [before, "superseded"],
    ]);
  });
});
