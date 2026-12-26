/**
 * Every CLI head that wires the control plane passes the same `authorizeActor` Home
 * passes, so a command the CLI dispatches from its receipt is checked as Home checks it.
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureAccessSetUp, localActorOf, openAccess } from "@crewhaus/access-control";
import { openHangarRegistry } from "@crewhaus/harness-registry";
import { cliAuthorizeActor } from "./control-authority";

const SRC = import.meta.dir;

/** Each `wireControl(` call in `text`, and whether its deps name `authorizeActor`. */
function wireCalls(text: string): { readonly at: number; readonly checked: boolean }[] {
  const calls: { at: number; checked: boolean }[] = [];
  for (
    let at = text.indexOf("wireControl(");
    at !== -1;
    at = text.indexOf("wireControl(", at + 1)
  ) {
    const options = text.indexOf("{ mode:", at);
    const deps = text.slice(at, options === -1 ? undefined : options);
    calls.push({ at, checked: /\bauthorizeActor\s*:/.test(deps) });
  }
  return calls;
}

/** Every non-test source file under `apps/cli/src`, relative. */
function sources(): string[] {
  return (readdirSync(SRC, { recursive: true }) as string[])
    .filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"))
    .sort();
}

describe("every CLI head checks a recovered command's actor", () => {
  test("every wireControl call under apps/cli/src passes authorizeActor", () => {
    const found: string[] = [];
    for (const name of sources()) {
      const text = readFileSync(join(SRC, name), "utf8");
      for (const call of wireCalls(text)) found.push(`${name} ${call.checked}`);
    }
    expect(found).toEqual([
      "daemon-cmd.ts true",
      "deploy-activate-cmd.ts true",
      "hangar-cmd.ts true",
      "people-cmd.ts true",
      "quality-receipts.ts true",
    ]);
  });

  test("the scanner finds a call that passes no authorizeActor", () => {
    const planted = [
      "const control = wireControl(",
      "  { hangarRoot, identity, probe, supervisorFor, drainRequest },",
      '  { mode: "direct" },',
      ");",
      "const checked = wireControl(",
      "  { hangarRoot, authorizeActor: cliAuthorizeActor({ hangarRoot }) },",
      '  { mode: "direct" },',
      ");",
    ].join("\n");
    expect(wireCalls(planted).map((call) => call.checked)).toEqual([false, true]);
  });
});

test("a role on a group: a no for a start while the list of harnesses cannot be read, and undecided for who asks to be told", async () => {
  const root = mkdtempSync(join(tmpdir(), "crewhaus-cli-authority-"));
  try {
    const hangarRoot = join(root, "hangar");
    const env = { CREWHAUS_REGISTRY_ROOT: root, CREWHAUS_WATCHME_ROOT: join(root, "watchme") };
    const setUp = await ensureAccessSetUp(hangarRoot, {
      localActor: localActorOf({ username: "olive", hostname: "test-host" }),
    });
    if (!setUp.ok) throw new Error(setUp.reason);
    const granted = await openAccess(hangarRoot).grant(
      { principal: setUp.result.owner },
      { member: "Ana", create: true, role: "operator", scope: "group:team" },
    );
    if (!granted.ok) throw new Error(granted.reason);
    const dir = join(root, "bot");
    mkdirSync(dir);
    const registry = openHangarRegistry({ env });
    const { id } = registry.upsert({ dir, specName: "bot", target: "cli", groups: ["team"] });
    const authorizeActor = cliAuthorizeActor({ hangarRoot, env });
    const ask = (how?: { readonly unknownGroups: "undecided" }) =>
      authorizeActor(
        granted.result.principal,
        "h.run.submit",
        `home/harness/${id}`,
        undefined,
        undefined,
        how,
      );
    const both = () => [ask(), ask({ unknownGroups: "undecided" })];
    expect(both()).toEqual([true, true]);
    writeFileSync(registry.path, "{ not json");
    expect(both()).toEqual([false, undefined]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
