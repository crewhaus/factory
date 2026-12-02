/**
 * The plugin family on Home's stream (#507, #522): a grant and a revoke each become one
 * event with a stable id, an unchanged inventory becomes none, a revoke names only the
 * harnesses a subscriber may read, and a subscriber without `home.read` is sent no plugin
 * event at all. Every test runs the projector over a temp Hangar root, then reads Home's
 * stream through its handler with the access a batch would be decided on.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EVENT_ID_RE, encodeCursor } from "@crewhaus/control-contract";
import {
  appendFleetChanges,
  eventIdOf,
  fleetChangesLedger,
  readFleetState,
  resume,
} from "@crewhaus/control-records";
import { projectOnce } from "@crewhaus/control-service";
import type { RequestAccess } from "./access";
import { pluginEventsProjection } from "./plugin-events";
import {
  grantPlugin,
  pluginGrantsLedger,
  readPluginGrants,
  revokePlugin,
  standingFrom,
} from "./plugin-grants";
import { readPluginInventory } from "./plugins";
import type { V1Context } from "./v1/context";
import { EVENT_HANDLERS } from "./v1/events";
import type { StreamFrame, StreamPlan } from "./v1/stream";

let root: string;
let pluginsDir: string;
let hangarRoot: string;

const HRN_A = "hrn_00000000000000a1";
const HRN_B = "hrn_00000000000000b2";

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "plugin-events-"));
  pluginsDir = join(root, "plugins");
  hangarRoot = join(root, "hangar");
  mkdirSync(pluginsDir, { recursive: true });
  mkdirSync(hangarRoot, { recursive: true });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const MANIFEST = {
  name: "notes-pane",
  version: "1.0.0",
  entrypointDigest: "a".repeat(64),
  panes: [{ id: "board", title: "Board", file: "board.html" }],
  permissions: { fs: ["read:/h/**"], net: [], tools: ["Read"] },
  integration: { protocol: "crewhaus.hangar.v1", events: ["run"], data: { reads: [] } },
};

function install(manifest: Record<string, unknown> = MANIFEST) {
  const dir = join(pluginsDir, String(manifest["name"]));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "plugin.json"), JSON.stringify(manifest));
}

function rowOf(name = "notes-pane") {
  const grants = readPluginGrants(hangarRoot);
  if (!grants.ok) throw new Error(grants.reason);
  const found = readPluginInventory(pluginsDir, standingFrom(grants.grants)).plugins.find(
    (p) => p.name === name,
  );
  if (found === undefined) throw new Error(`no plugin ${name}`);
  return found;
}

/** Two harnesses whose crewhaus.yaml loads the plugin. */
function harnesses() {
  return [HRN_A, HRN_B].map((id) => {
    const dir = join(root, "harnesses", id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "crewhaus.yaml"),
      "name: probe\ntarget: cli\nagent:\n  model: x\nplugins: [notes-pane]\n",
    );
    return { id, dir };
  });
}

const STAMP = { by: "prn_00000000000000000000000001", cmd: "cmd_00000000000000000000000001" };

async function pass(live = harnesses()) {
  const projection = pluginEventsProjection({ hangarRoot, pluginsDir, liveHarnesses: () => live });
  return projectOnce({
    hangarRoot,
    harnesses: [],
    homeProjections: [projection as never],
    now: Date.now(),
  });
}

/** Every line of the fleet log. */
function fleetLines(): Record<string, unknown>[] {
  return resume({ rows: fleetChangesLedger(hangarRoot) }, undefined, {
    maxLines: 10_000,
    maxBytes: 1 << 24,
  }).items.flatMap((item) => (item.kind === "line" ? [item.record] : []));
}

/** A caller: reads the harnesses given, and holds `home.read` or not. */
function accessOf(readable: readonly string[], homeRead: boolean): RequestAccess {
  return {
    caller: {} as RequestAccess["caller"],
    authorize: (permission: string) =>
      ({ allow: permission === "home.read" ? homeRead : false }) as ReturnType<
        RequestAccess["authorize"]
      >,
    canRead: (harness: string) => readable.includes(harness),
    canReadContent: () => false,
    peopleAllowed: () => false,
  };
}

/** Home's stream from the start of the log, one batch read with `access`. */
async function fleetBatch(access: RequestAccess): Promise<readonly StreamFrame[]> {
  const state = readFleetState(hangarRoot);
  const epoch = state.state === "present" ? state.fleet.epoch : 1;
  const after = encodeCursor({ v: 1, kind: "fleet", epoch, seq: 0 });
  const ctx = {
    req: new Request("http://home.test/api/v1/events"),
    query: { after },
    // No harness is registered: a run frame reads as marked, which these tests do not read.
    deps: { hangarRoot, registry: { get: () => undefined } },
  } as unknown as V1Context;
  const answer = (await (EVENT_HANDLERS["events.fleet"] as (c: V1Context) => Promise<unknown>)(
    ctx,
  )) as { stream: StreamPlan };
  try {
    return (await answer.stream.read(access)).frames;
  } finally {
    answer.stream.dispose();
  }
}

describe("plugin events", () => {
  test("one grant and one revoke each yield one event with a stable eid, unchanged by a rebuild", async () => {
    install();
    // The first pass is a baseline: nothing is logged.
    expect((await pass()).appended).toBe(0);
    const granted = await grantPlugin(hangarRoot, {
      row: rowOf(),
      grant: {
        harnesses: [HRN_A],
        panes: ["board"],
        events: ["run"],
        reads: [],
        net: [],
        tools: ["Read"],
      },
      ...STAMP,
    });
    expect(granted.ok).toBe(true);
    await pass();
    const revoked = await revokePlugin(hangarRoot, { plugin: "notes-pane", ...STAMP });
    expect(revoked.ok).toBe(true);
    await pass();
    const lines = fleetLines().filter((l) => String(l["type"]).startsWith("plugin."));
    expect(lines.map((l) => l["type"])).toEqual(["plugin.granted", "plugin.revoked"]);
    for (const l of lines) expect(EVENT_ID_RE.test(String(l["eid"]))).toBe(true);
    // Each eid is its ledger line's, made as every stream makes one.
    const rows = resume({ rows: pluginGrantsLedger(hangarRoot) }, undefined, {
      maxLines: 100,
      maxBytes: 1 << 20,
    }).items.flatMap((item) => (item.kind === "line" ? [item] : []));
    expect(lines.map((l) => l["eid"])).toEqual(
      rows.map((item) =>
        eventIdOf({
          scope: "home",
          source: "plugins/grants",
          seg: item.seg,
          off: item.off,
          digest: item.digest,
        }),
      ),
    );
    // A pass over an unchanged inventory and ledger appends nothing.
    expect((await pass()).appended).toBe(0);
    // The projection deleted and rebuilt: a baseline again, and the events stand as they were.
    rmSync(join(hangarRoot, "cache", "index", "home"), { recursive: true, force: true });
    expect((await pass()).appended).toBe(0);
    const again = fleetLines().filter((l) => String(l["type"]).startsWith("plugin."));
    expect(again.map((l) => l["eid"])).toEqual(lines.map((l) => l["eid"]));
  });

  test("a new version is plugin.installed once; a version asking for more is plugin.asks-for-more once", async () => {
    install();
    await pass();
    await grantPlugin(hangarRoot, {
      row: rowOf(),
      grant: { harnesses: [HRN_A], panes: ["board"], events: [], reads: [], net: [], tools: [] },
      ...STAMP,
    });
    await pass();
    install({
      ...MANIFEST,
      version: "2.0.0",
      entrypointDigest: "b".repeat(64),
      permissions: { ...MANIFEST.permissions, tools: ["Read", "Bash"] },
    });
    await pass();
    await pass();
    const types = fleetLines()
      .map((l) => l["type"])
      .filter((t) => String(t).startsWith("plugin."));
    expect(types).toEqual(["plugin.granted", "plugin.installed", "plugin.asks-for-more"]);
  });

  test("a revoke names only the harnesses a subscriber may read; one without home.read gets no plugin frame", async () => {
    install();
    await pass();
    await grantPlugin(hangarRoot, {
      row: rowOf(),
      grant: { harnesses: [HRN_A], panes: ["board"], events: [], reads: [], net: [], tools: [] },
      ...STAMP,
    });
    await revokePlugin(hangarRoot, { plugin: "notes-pane", ...STAMP });
    await pass();
    // A run frame about harness A beside them, for a subscriber who reads A.
    const done = await appendFleetChanges(hangarRoot, [
      {
        v: 1,
        type: "run.started",
        at: new Date().toISOString(),
        ingestedAt: new Date().toISOString(),
        harness: HRN_A,
        run: "run_00000000000000000000000001",
        sensitivity: "internal",
      },
    ]);
    expect(done.ok).toBe(true);
    const onlyA = await fleetBatch(accessOf([HRN_A], true));
    const revoke = onlyA.find((f) => f.event === "plugin.revoked");
    const still = (revoke?.data.payload as Record<string, unknown>)["stillLoadedBy"] as Array<{
      id: string;
    }>;
    expect(still.map((r) => r.id)).toEqual([HRN_A]);
    const both = await fleetBatch(accessOf([HRN_A, HRN_B], true));
    const all = (
      both.find((f) => f.event === "plugin.revoked")?.data.payload as Record<string, unknown>
    )["stillLoadedBy"] as Array<{ id: string }>;
    expect(all.map((r) => r.id).sort()).toEqual([HRN_A, HRN_B]);
    // Holding h.read on A but not home.read: A's run frames, and no plugin frame.
    const noHome = await fleetBatch(accessOf([HRN_A], false));
    expect(noHome.map((f) => f.event)).toEqual(["run.started"]);
  });
});
