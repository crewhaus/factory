/**
 * One creation command that ends where a power cut would: it kills itself the moment a step's
 * work is done and before its record says so. Started by the journey as its own process.
 *
 *     stop-after.ts clone <creation root> <session> <code host url>
 *     stop-after.ts spec <creation root> <session> <registry root>
 */
import { join } from "node:path";
import { generateHarness } from "@crewhaus/creation-engine";
import { runCreationJob } from "@crewhaus/creation-engine/session";
import { openHangarRegistry } from "@crewhaus/harness-registry";
import { fakeHost } from "../creation-shared";

const [after, root, crs, at, dir] = process.argv.slice(2);
if (root === undefined || crs === undefined || at === undefined) throw new Error("what to run?");
const stop = (): void => {
  process.kill(process.pid, "SIGKILL");
};

if (after === "clone") {
  await runCreationJob(root, crs, "discover", {
    ...fakeHost(at),
    afterClone: stop,
  });
} else {
  await generateHarness(root, crs, {
    dir: dir ?? join(root, "..", "never"),
    owner: true,
    registry: openHangarRegistry({ root: at, env: {} }),
    check: () => [],
    afterResource: (kind) => {
      if (kind === "spec-file:finished") stop();
    },
  });
}
throw new Error(`the ${after} step ended without stopping`);
