/**
 * Every declared `connection.*` and `project.*` event has something that sends it. The table
 * below has a row for each type the contract declares, so a type with no row fails the
 * typecheck and the first test; each row runs the operation that causes its event and finds
 * exactly one, with exactly the payload keys it names.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CONNECTION_KINDS,
  CONNECTION_KIND_STATES,
  EVENT_TAXONOMY,
  type EventType,
  IDEMPOTENCY_HEADER,
  isId,
} from "@crewhaus/control-contract";
import { append, fleetChangesLedger, projectEventsLedger, resume } from "@crewhaus/control-records";
import { createProjectTools } from "@crewhaus/tool-project";
import { writeBindings } from "../../../tool-work/src/workspace/bindings";
import {
  type Bench,
  REPO,
  TOKEN_VARIABLE,
  bench,
} from "../../../tool-work/src/workspace/test-helpers";
import { bearer } from "../__test__/browser";
import { type V1Home, v1Home } from "../__test__/v1-home";
import { connectionEventsProjection } from "../connection-events";
import { HOME_AREAS } from "./areas";
import { projectLineEvent } from "./project-events";

const SLOW = 60_000; // real git children, a loopback host and Home's own ticks

type EventName = Extract<EventType, `connection.${string}` | `project.${string}`>;

let clock = Date.now();
let home: V1Home;
let h: { id: string; dir: string };
let b: Bench;
let folder: string;
let con = "";
let keys = 0;

beforeAll(async () => {
  home = await v1Home({
    now: () => clock,
    streamTimings: { pollMs: 10, heartbeatMs: 60_000 },
  } as never);
  h = await home.harness("project-events", { specExtra: "tools: [read]" });
  b = await bench(h.dir);
  writeBindings(h.dir, b.bindings);
  writeFileSync(join(h.dir, ".env"), `${TOKEN_VARIABLE}=${b.token}\n`, { mode: 0o600 });
  folder = realpathSync(mkdtempSync(join(tmpdir(), "project-events-folder-")));
  writeFileSync(join(folder, "README.md"), "# planted-title-text\n");
  // Home's read model of connections starts from what is there now.
  await tick();
}, SLOW);

afterAll(async () => {
  await b?.stop();
  await home?.t.stop();
  if (folder !== undefined) rmSync(folder, { recursive: true, force: true });
});

async function tick(): Promise<void> {
  clock += 10_000;
  await home.t.server.scheduler.tick();
}

async function act(method: string, path: string, body: unknown): Promise<Record<string, unknown>> {
  keys += 1;
  const answer = await home.call(method, path, {
    body,
    headers: { [IDEMPOTENCY_HEADER]: `project-events-${keys}` },
  });
  expect(answer.status).toBe(200);
  expect(answer.body["receipt"]).toMatchObject({ state: "succeeded" });
  return answer.body;
}
const onHarness = (method: string, path: string, body: unknown = {}) =>
  act(method, `/api/v1/harnesses/${h.id}${path}`, body);

const CAPS = { maxLines: 10_000, maxBytes: 1 << 24 };
type Sent = { readonly type: string; readonly payload: Record<string, unknown> };

/** What the harness's stream sends for every line of the log, through its registered source. */
function harnessEvents(): Sent[] {
  const source = HOME_AREAS.flatMap((area) => area.streamSources ?? []).find(
    (s) => s.name === "project",
  );
  if (source === undefined) throw new Error("no project stream source");
  return resume({ rows: source.source(h.dir) }, undefined, CAPS).items.flatMap((item) => {
    const event = item.kind === "line" ? source.eventOf(item.record, h.id) : undefined;
    return event === undefined ? [] : [event as unknown as Sent];
  });
}

/** Home's change log, after one tick of its projector. */
async function homeEvents(): Promise<Sent[]> {
  await tick();
  return resume({ rows: fleetChangesLedger(home.t.hangarRoot) }, undefined, CAPS).items.flatMap(
    (item) => (item.kind === "line" ? [item.record as unknown as Sent] : []),
  );
}

type Row = {
  readonly on: "home" | "harness";
  readonly payload: readonly string[];
  readonly run: () => Promise<unknown>;
};

/** In the order a person meets them: each row uses what the ones before it left. */
const EMITTERS = {
  "connection.added": {
    on: "home",
    payload: ["connection", "kind", "state"],
    run: async () => {
      const added = await act("POST", "/api/v1/connections/repositories", {
        provider: "github",
        repo: REPO,
        credentialRef: { kind: "env", name: TOKEN_VARIABLE },
        // The fake code host's server: the one this connection's credential goes to.
        apiOrigin: b.fake.url,
      });
      con = String(added["connection"]);
    },
  },
  "connection.bound": {
    on: "harness",
    payload: ["connection"],
    run: () => onHarness("POST", "/connections", { name: "app", connection: con, scope: "read" }),
  },
  "connection.state": {
    on: "home",
    payload: ["connection", "kind", "state"],
    run: () => onHarness("POST", "/connections/app/sync"),
  },
  "connection.synced": {
    on: "harness",
    payload: ["connection", "state", "sync"],
    run: () => onHarness("POST", "/connections/app/sync"),
  },
  "project.discovered": {
    on: "harness",
    payload: ["counts"],
    run: () => onHarness("POST", "/project/discover"),
  },
  "project.report": {
    on: "harness",
    payload: ["week"],
    run: () => createProjectTools({ harnessDir: h.dir }).projectReport.execute({}, {}),
  },
  "connection.unbound": {
    on: "harness",
    payload: ["connection"],
    run: () => onHarness("DELETE", "/connections/app"),
  },
  "connection.removed": {
    on: "home",
    payload: ["connection", "kind", "state"],
    run: () => act("DELETE", `/api/v1/connections/${con}`, {}),
  },
} as const satisfies Record<EventName, Row>;

describe("each declared event", () => {
  test("has a row, and no row names an event nobody declared", () => {
    const declared = Object.keys(EVENT_TAXONOMY).filter((type) =>
      /^(?:connection|project)\./.test(type),
    );
    expect(declared.length).toBeGreaterThan(0);
    expect(Object.keys(EMITTERS).sort()).toEqual([...declared].sort());
  });

  for (const [type, row] of Object.entries(EMITTERS) as [EventName, Row][]) {
    test(
      `${type}: its operation sends exactly one, with ${row.payload.join(", ")} and no more`,
      async () => {
        const read = async () =>
          (row.on === "home" ? await homeEvents() : harnessEvents()).filter((e) => e.type === type);
        const before = (await read()).length;
        await row.run();
        const after = await read();
        expect(after).toHaveLength(before + 1);
        const sent = after.at(-1) as Sent & { sensitivity: string; title?: unknown };
        expect(Object.keys(sent.payload).sort()).toEqual([...row.payload].sort());
        expect(sent.sensitivity).toBe("internal");
        const text = JSON.stringify(sent);
        for (const named of [
          REPO,
          b.fake.url,
          "app-",
          "planted-title-text",
          h.dir,
          TOKEN_VARIABLE,
          folder,
        ]) {
          expect(text).not.toContain(named);
        }
        if (sent.payload["connection"] !== undefined) {
          expect(sent.payload["connection"]).toBe(con);
        }
        if (row.on === "home") expect(sent.payload["kind"]).toBe("repository");
      },
      SLOW,
    );
  }

  test("a tick with nothing new on the connections log sends nothing", async () => {
    const count = async () =>
      (await homeEvents()).filter((e) => e.type.startsWith("connection.")).length;
    const before = await count();
    expect(before).toBeGreaterThan(0);
    expect(await count()).toBe(before);
  });
});

describe("a line on the log", () => {
  const at = "2026-11-26T12:00:00.000Z";

  test("is sent field by field: what the log does not define is not carried", () => {
    const connection = "con_01m76e6f05hp514w9j4v3qymka";
    expect(isId("con", connection)).toBe(true);
    expect(
      projectLineEvent(
        {
          v: 1,
          at,
          type: "connection.synced",
          connection,
          sync: "failed",
          why: "planted words",
          name: "planted-name",
          counts: { included: 1 },
          state: "planted-state",
        },
        h.id,
      ),
    ).toEqual({
      type: "connection.synced",
      at,
      ingestedAt: at,
      harness: h.id,
      sensitivity: EVENT_TAXONOMY["connection.synced"].sensitivity,
      payload: { connection, sync: "failed" },
    });
  });

  test("of Home's connections log says what kind of connection it is, or sends nothing", () => {
    const projection = connectionEventsProjection();
    const connection = "con_01m76e6f05hp514w9j4v3qymka";
    const sent = (kind: unknown, state: string) => {
      const record = { v: 1, at, id: connection, event: "added", state, kind };
      const after = projection.fold(
        projection.empty(),
        { kind: "line", record } as never,
        "evt_1" as never,
      );
      return projection.changes?.(projection.empty(), after, at).map((change) => change.payload);
    };
    for (const kind of CONNECTION_KINDS) {
      const [state] = CONNECTION_KIND_STATES[kind];
      expect(sent(kind, state as string)).toEqual([{ connection, kind, state }]);
    }
    // One from before kinds existed is a repository's; one of no known kind is no event.
    expect(sent(undefined, "pending")).toEqual([
      { connection, kind: "repository", state: "pending" },
    ]);
    expect(sent("planted-kind", "pending")).toEqual([]);
  });

  test("of a type this log does not hold, or that is no event, sends nothing", () => {
    for (const line of [
      { v: 1, at, type: "connection.added", connection: "con_01m76e6f05hp514w9j4v3qymka" },
      { v: 1, at, type: "run.completed" },
      { v: 1, at, type: "__proto__" },
      { v: 1, at, type: "project.report", week: "../../x" },
      { v: 1, at: "soon", type: "project.report", week: "2026-W48" },
      {},
    ]) {
      expect(projectLineEvent(line, h.id)).toBeUndefined();
    }
  });
});

/** The frames a stream sends from `path` until `type` arrives. */
async function frames(path: string, type: string, cause: () => Promise<unknown>) {
  const controller = new AbortController();
  const res = await fetch(`${home.t.base}${path}`, {
    headers: bearer(home.session),
    signal: controller.signal,
  });
  expect(res.status).toBe(200);
  const reader = (res.body as ReadableStream<Uint8Array>).getReader();
  const decoder = new TextDecoder();
  let text = decoder.decode((await reader.read()).value, { stream: true });
  // The stream is open: what happens now is sent as it happens.
  await cause();
  while (!text.includes(`event: ${type}\n`) || !text.endsWith("\n\n")) {
    const chunk = await reader.read();
    if (chunk.done) break;
    text += decoder.decode(chunk.value, { stream: true });
  }
  controller.abort();
  await reader.cancel().catch(() => undefined);
  return text
    .split("\n\n")
    .filter((block) => block.includes(`event: ${type}\n`))
    .map((block) => {
      const data = block.split("\n").find((row) => row.startsWith("data: "));
      return JSON.parse((data ?? "data: {}").slice(6)) as Record<string, unknown>;
    });
}

describe("an open stream", () => {
  test(
    "a harness's carries its discovery, and Home's a new connection, as each happens",
    async () => {
      const added = await frames("/api/v1/events", "connection.added", async () => {
        const answer = await act("POST", "/api/v1/connections/repositories", {
          provider: "local",
          path: folder,
        });
        con = String(answer["connection"]);
        await tick();
      });
      expect(added).toHaveLength(1);
      expect(added[0]).toMatchObject({
        payload: { connection: con, kind: "repository", state: "pending" },
      });
      await onHarness("POST", "/connections", { name: "notes", connection: con, scope: "read" });
      const found = await frames(`/api/v1/harnesses/${h.id}/events`, "project.discovered", () =>
        onHarness("POST", "/project/discover"),
      );
      expect(found).toHaveLength(1);
      expect(found[0]).toMatchObject({
        harness: h.id,
        payload: { counts: { included: expect.any(Number) } },
      });
      for (const frame of [...added, ...found]) {
        const text = JSON.stringify(frame);
        expect(text).not.toContain(folder);
        expect(text).not.toContain("planted-title-text");
        expect(text).not.toContain("notes");
      }
    },
    SLOW,
  );

  test("a line that is no event moves the stream on and sends nothing", async () => {
    const ledger = projectEventsLedger(h.dir);
    const before = harnessEvents().length;
    expect(append(ledger, { v: 1, at: new Date(clock).toISOString(), type: "odd" }).ok).toBe(true);
    expect(harnessEvents()).toHaveLength(before);
  });
});
