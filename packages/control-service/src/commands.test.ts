import { afterAll, afterEach, describe, expect, spyOn, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { ensureAccessSetUp, localActorOf } from "@crewhaus/access-control";
import { LOCAL_ACTOR_RE, isId, isStoredActor } from "@crewhaus/control-contract";
import { commandReceipt } from "@crewhaus/control-contract/schemas";
import { rotateDigestKey } from "@crewhaus/control-records";
import { isCredentialKey } from "@crewhaus/spec-patch";
import { IDEMPOTENCY_TTL_MS } from "./idempotency";
import { commandsLedgerOf, workspaceCommandsLedger } from "./ledgers";
import {
  HOST,
  IDENTITY,
  NOW,
  deferred,
  fakeProbe,
  plantProjection,
  plantReceipt,
  removeTempDirs,
  rig,
  rowsOf,
  tempDir,
  treeBytes,
} from "./test-helpers";

let clockSpy: { mockRestore(): void } | undefined;
afterEach(() => {
  clockSpy?.mockRestore();
  clockSpy = undefined;
});
afterAll(removeTempDirs);

/** Empty every segment: the state a crash between a claim and its append leaves. */
function loseRows(harness: string): void {
  const dir = join(harness, ".crewhaus", "run", "control", "commands");
  for (const name of readdirSync(dir)) {
    if (name.endsWith(".jsonl")) truncateSync(join(dir, name), 0);
  }
}

const HRN = "home/harness/hrn_0123456789abcdef";

/** Every key at every depth of a JSON value. */
function fieldNames(value: unknown, into: Set<string> = new Set()): Set<string> {
  if (Array.isArray(value)) for (const item of value) fieldNames(item, into);
  else if (typeof value === "object" && value !== null) {
    for (const [name, inner] of Object.entries(value)) {
      into.add(name);
      fieldNames(inner, into);
    }
  }
  return into;
}

describe("persist, then act", () => {
  test("an effect sees its own accepted receipt on disk before it runs", async () => {
    const { service, harness } = rig();
    const ledger = commandsLedgerOf(harness);
    let seen: Record<string, unknown>[] = [];
    const answer = await service.commands.submit(
      { kind: "controls.stop", target: HRN, ledger: { harness }, via: "cli" },
      async (receipt) => {
        seen = rowsOf(ledger);
        expect(seen.map((row) => row["id"])).toEqual([receipt.id]);
        return { settle: { state: "succeeded" }, value: "done" };
      },
    );
    expect(seen).toHaveLength(1);
    expect(seen[0]?.["state"]).toBe("accepted");
    if (!answer.ok || answer.replayed) throw new Error("submit refused");
    expect(answer.value).toBe("done");
    expect(answer.receipt.state).toBe("succeeded");
  });

  test("an inline effect goes accepted straight to its final state, never running", async () => {
    const { service, harness, supervisor } = rig();
    await service.commands.submit(
      { kind: "controls.stop", target: HRN, ledger: { harness }, via: "cli" },
      async () => ({ settle: { state: "rejected" }, value: undefined }),
    );
    expect(rowsOf(commandsLedgerOf(harness)).map((row) => row["state"])).toEqual([
      "accepted",
      "rejected",
    ]);
    expect(supervisor.calls).toEqual([]);
  });

  test("with no effect, a registered executor runs it: accepted, running, final", async () => {
    const { service, harness, supervisor } = rig({ pid: 1000 });
    const answer = await service.commands.submit({
      kind: "controls.stop",
      target: HRN,
      ledger: { harness },
      via: "home",
    });
    if (!answer.ok) throw new Error(answer.refusal.message);
    expect(answer.receipt.state).toBe("succeeded");
    expect(supervisor.calls).toEqual(["adopt", "stop"]);
    const rows = rowsOf(commandsLedgerOf(harness));
    expect(rows.map((row) => row["state"])).toEqual(["accepted", "running", "succeeded"]);
    expect((rows[1]?.["executor"] as { pid: number }).pid).toBe(1000);
  });

  test("a throwing effect leaves unknown for a kind not safe to repeat, and rethrows", async () => {
    const { service, harness } = rig();
    await expect(
      service.commands.submit(
        { kind: "controls.start", target: HRN, ledger: { harness }, via: "cli" },
        async () => {
          throw new Error("boom");
        },
      ),
    ).rejects.toThrow("boom");
    const rows = rowsOf(commandsLedgerOf(harness));
    expect(rows.map((row) => row["state"])).toEqual(["accepted", "unknown"]);
    expect(rows[1]?.["outcome"]).toEqual({
      code: "internal",
      message: "not done: it stopped with an error",
    });
  });

  test("a refused request writes nothing: an unknown kind, a bad key, a bad target", async () => {
    const { service, harness } = rig();
    for (const request of [
      { kind: "controls.nope" },
      { kind: "legacy.Bad-Key" },
      { kind: "controls.stop", idempotency: "has space" },
      { kind: "controls.stop", idempotency: "x".repeat(129) },
      { kind: "controls.stop", target: "not a ref" },
    ]) {
      const answer = await service.commands.submit({
        ledger: { harness },
        via: "cli",
        ...request,
      } as never);
      expect(answer).toMatchObject({ ok: false, refusal: { code: "invalid" } });
    }
    expect(existsSync(join(harness, ".crewhaus"))).toBe(false);
  });

  test("an unreadable digest key refuses as unavailable and writes no receipt", async () => {
    const { service, harness } = rig();
    const keyDir = join(harness, ".crewhaus", "run", "control", "keys");
    mkdirSync(keyDir, { recursive: true });
    writeFileSync(join(keyDir, "digest.key"), "not a key\n");
    const answer = await service.commands.submit({
      kind: "controls.stop",
      ledger: { harness },
      via: "cli",
    });
    expect(answer).toMatchObject({ ok: false, refusal: { code: "unavailable" } });
    expect(existsSync(join(harness, ".crewhaus", "run", "control", "commands"))).toBe(false);
  });

  test("a command with no target targets its own receipt, in Home's ledger", async () => {
    const { service, hangarRoot } = rig();
    const answer = await service.commands.submit(
      { kind: "legacy.setReadOnly", ledger: "workspace", via: "home" },
      async () => ({ settle: { state: "succeeded" }, value: undefined }),
    );
    if (!answer.ok) throw new Error(answer.refusal.message);
    expect(answer.receipt.target).toBe(`home/cmd/${answer.receipt.id}`);
    expect(rowsOf(workspaceCommandsLedger(hangarRoot))).toHaveLength(2);
  });

  test("a queued command's accepted row carries the job effect", async () => {
    const { service, harness } = rig();
    const answer = await service.commands.submit(
      { kind: "legacy.submitJob", target: HRN, ledger: { harness }, via: "home", queued: true },
      async () => ({ value: undefined }),
    );
    if (!answer.ok) throw new Error(answer.refusal.message);
    expect(answer.receipt.state).toBe("accepted");
    expect(answer.receipt.effects).toEqual([{ kind: "job", status: "unknown" }]);
  });
});

describe("idempotency", () => {
  const stop = (harness: string, body: Record<string, unknown> = { grace: 5 }) => ({
    kind: "controls.stop",
    target: HRN,
    ledger: { harness },
    via: "home" as const,
    body,
    idempotency: "retry-1",
  });

  test("the same key twice: one effect, one receipt, and the second is a replay", async () => {
    const { service, harness } = rig();
    let effects = 0;
    const effect = async () => {
      effects += 1;
      return { settle: { state: "succeeded" as const }, value: undefined };
    };
    const first = await service.commands.submit(stop(harness), effect);
    const second = await service.commands.submit(stop(harness), effect);
    if (!first.ok || !second.ok) throw new Error("refused");
    expect(effects).toBe(1);
    expect(first.replayed).toBe(false);
    expect(second.replayed).toBe(true);
    expect(second.receipt.id).toBe(first.receipt.id);
    expect(second.receipt.state).toBe("succeeded");
    expect(rowsOf(commandsLedgerOf(harness))).toHaveLength(2);
  });

  test("the same key after the harness's digest key is replaced is refused, never run twice", async () => {
    const { service, harness } = rig();
    let effects = 0;
    const effect = async () => {
      effects += 1;
      return { settle: { state: "succeeded" as const }, value: undefined };
    };
    const first = await service.commands.submit(stop(harness), effect);
    if (!first.ok) throw new Error("refused");
    expect(first.receipt.actor).toMatch(/^local:#[0-9a-f]{64}$/);
    expect(await rotateDigestKey(harness)).toEqual({ rotated: true });
    const found = await service.commands.replayOf(stop(harness));
    expect(found?.kind).toBe("reused");
    const second = await service.commands.submit(stop(harness), effect);
    expect(second.ok).toBe(false);
    if (second.ok) throw new Error("ran twice");
    expect(second.refusal.code).toBe("idempotency_key_reused");
    expect(effects).toBe(1);
  });

  test("a duplicate while the first is in flight answers the same receipt, not a second effect", async () => {
    const { service, harness } = rig();
    const gate = deferred();
    let effects = 0;
    const first = service.commands.submit(stop(harness), async () => {
      effects += 1;
      await gate.promise;
      return { settle: { state: "succeeded" as const }, value: undefined };
    });
    await Bun.sleep(0);
    for (let i = 0; i < 50 && rowsOf(commandsLedgerOf(harness)).length === 0; i++)
      await Bun.sleep(1);
    const second = await service.commands.submit(stop(harness), async () => {
      effects += 1;
      return { settle: { state: "succeeded" as const }, value: undefined };
    });
    gate.open();
    const done = await first;
    if (!second.ok || !done.ok) throw new Error("refused");
    expect(second.replayed).toBe(true);
    expect(second.receipt.state).toBe("accepted");
    expect(second.receipt.id).toBe(done.receipt.id);
    expect(effects).toBe(1);
  });

  test("two callers racing on one key: one wins, one effect, both answer the same id", async () => {
    const { service, harness } = rig();
    let effects = 0;
    const effect = async () => {
      effects += 1;
      return { settle: { state: "succeeded" as const }, value: undefined };
    };
    const [a, b] = await Promise.all([
      service.commands.submit(stop(harness), effect),
      service.commands.submit(stop(harness), effect),
    ]);
    if (!a?.ok || !b?.ok) throw new Error("refused");
    expect(effects).toBe(1);
    expect(a.receipt.id).toBe(b.receipt.id);
    expect([a.replayed, b.replayed].sort()).toEqual([false, true]);
  });

  test("a different body under the same key is refused, and the ledger is unchanged", async () => {
    const { service, harness } = rig();
    await service.commands.submit(stop(harness), async () => ({
      settle: { state: "succeeded" as const },
      value: undefined,
    }));
    const before = treeBytes(join(harness, ".crewhaus"));
    let ran = false;
    const answer = await service.commands.submit(stop(harness, { grace: 6 }), async () => {
      ran = true;
      return { settle: { state: "succeeded" as const }, value: undefined };
    });
    expect(answer).toMatchObject({ ok: false, refusal: { code: "idempotency_key_reused" } });
    expect(ran).toBe(false);
    expect(treeBytes(join(harness, ".crewhaus"))).toEqual(before);
  });

  test("a key is honoured for seven days, and a day later than that is a new command", async () => {
    for (const [age, fresh] of [
      [IDEMPOTENCY_TTL_MS + 1, true],
      [IDEMPOTENCY_TTL_MS - 1, false],
    ] as const) {
      const { service, harness, clock } = rig();
      // The claim's `at` is stamped by the records layer's own clock: fake both.
      clockSpy?.mockRestore();
      clockSpy = spyOn(Date, "now").mockImplementation(() => clock.now);
      const first = await service.commands.submit(stop(harness), async () => ({
        settle: { state: "succeeded" as const },
        value: undefined,
      }));
      clock.now += age;
      const later = await service.commands.submit(stop(harness), async () => ({
        settle: { state: "succeeded" as const },
        value: "again",
      }));
      if (!first.ok || !later.ok) throw new Error("refused");
      expect(later.replayed).toBe(!fresh);
      if (fresh) {
        expect(later.receipt.id).not.toBe(first.receipt.id);
        expect(service.commands.get({ harness }, later.receipt.id)?.state).toBe("succeeded");
        expect(service.commands.get({ harness }, first.receipt.id)?.state).toBe("succeeded");
      } else {
        expect(later.receipt.id).toBe(first.receipt.id);
      }
    }
  });

  test("a claim whose receipt never landed is completed from the claim on the next touch", async () => {
    const { service, harness } = rig({ pid: 1000 });
    const first = await service.commands.submit(stop(harness), async () => ({ value: undefined }));
    if (!first.ok) throw new Error("refused");
    loseRows(harness);
    expect(rowsOf(commandsLedgerOf(harness))).toHaveLength(0);
    const touch = await service.commands.submit(stop(harness));
    if (!touch.ok) throw new Error("refused");
    expect(touch.replayed).toBe(true);
    expect(touch.receipt.id).toBe(first.receipt.id);
    expect(touch.receipt.state).toBe("accepted");
    expect(rowsOf(commandsLedgerOf(harness))[0]?.["repaired"]).toBe(true);
  });
});

describe("what a receipt holds", () => {
  const CANARY = "canary-7f3a1c";
  const RETRY = "idem-canary-5d2e9b";

  test("no argument, input or secret reaches the ledger or its claims", async () => {
    const { service, harness } = rig();
    const secret = ["sk", "live", "0123456789abcdef"].join("-");
    await service.commands.submit(
      {
        kind: "legacy.envSet",
        target: HRN,
        ledger: { harness },
        via: "home",
        body: { key: "API", value: secret, note: CANARY },
        secretFields: ["value"],
        idempotency: RETRY,
      },
      async () => ({ settle: { state: "succeeded" }, value: undefined }),
    );
    const bytes = [...treeBytes(join(harness, ".crewhaus")).entries()].filter(
      ([path]) => !path.endsWith("digest.key"),
    );
    expect(bytes.length).toBeGreaterThanOrEqual(3);
    // The person's name as a word of its own, alone in a field or inside a longer text: an id
    // can hold its letters, but never apart. This computer's name, which a receipt does hold,
    // may be the same word, so it is taken out first.
    const person = /\bsam\b/;
    expect(localActorOf(IDENTITY)).toMatch(person);
    for (const [, raw] of bytes) {
      const text = raw.replaceAll(`"host":${JSON.stringify(HOST)}`, "");
      expect(text).not.toContain(CANARY);
      expect(text).not.toContain(secret);
      expect(text).not.toContain(RETRY);
      expect(text).not.toMatch(person);
    }
  });

  test("two bodies that differ only in a secret field fingerprint the same", async () => {
    const { service, harness } = rig();
    const submit = (value: string) =>
      service.commands.submit(
        {
          kind: "legacy.envSet",
          target: HRN,
          ledger: { harness },
          via: "home",
          body: { name: "API", value },
          secretFields: ["value"],
        },
        async () => ({ settle: { state: "succeeded" }, value: undefined }),
      );
    const a = await submit("one");
    const b = await submit("two");
    if (!a.ok || !b.ok) throw new Error("refused");
    expect(a.receipt.fingerprint).toBe(b.receipt.fingerprint);
    const c = await service.commands.submit(
      {
        kind: "legacy.envSet",
        target: HRN,
        ledger: { harness },
        via: "home",
        body: { name: "OTHER" },
      },
      async () => ({ settle: { state: "succeeded" }, value: undefined }),
    );
    if (!c.ok) throw new Error("refused");
    expect(c.receipt.fingerprint).not.toBe(a.receipt.fingerprint);
  });

  test("path parameters and the query are part of the fingerprint; the query's order is not", async () => {
    const { service, harness } = rig();
    const submit = async (
      params: Record<string, string>,
      query: (readonly [string, string])[] = [],
    ): Promise<string> => {
      const answer = await service.commands.submit(
        { kind: "legacy.envUnset", target: HRN, ledger: { harness }, via: "home", params, query },
        async () => ({ settle: { state: "succeeded" }, value: undefined }),
      );
      if (!answer.ok) throw new Error("refused");
      return answer.receipt.fingerprint;
    };
    const a = await submit({ key: "ALPHA" });
    expect(await submit({ key: "ALPHA" })).toBe(a);
    expect(await submit({ key: "BETA" })).not.toBe(a);
    const q = await submit({ key: "ALPHA" }, [
      ["b", "2"],
      ["a", "1"],
    ]);
    expect(q).not.toBe(a);
    expect(
      await submit({ key: "ALPHA" }, [
        ["a", "1"],
        ["b", "2"],
      ]),
    ).toBe(q);
  });

  test("an unlinked local user is a keyed digest; a linked one is its principal", async () => {
    const unlinked = rig();
    const a = await unlinked.service.commands.submit(
      { kind: "controls.stop", target: HRN, ledger: { harness: unlinked.harness }, via: "cli" },
      async () => ({ settle: { state: "succeeded" }, value: undefined }),
    );
    if (!a.ok) throw new Error("refused");
    expect(isStoredActor(a.receipt.actor)).toBe(true);
    expect(LOCAL_ACTOR_RE.test(a.receipt.actor)).toBe(false);
    expect(a.receipt.actor).toMatch(/^local:#[0-9a-f]{64}$/);

    const hangarRoot = tempDir("control-service-linked-");
    const setUp = await ensureAccessSetUp(hangarRoot, { localActor: localActorOf(IDENTITY) });
    if (!setUp.ok) throw new Error("access setup refused");
    const linked = rig({ hangarRoot });
    const b = await linked.service.commands.submit(
      { kind: "controls.stop", target: HRN, ledger: { harness: linked.harness }, via: "cli" },
      async () => ({ settle: { state: "succeeded" }, value: undefined }),
    );
    if (!b.ok) throw new Error("refused");
    expect(isId("prn", b.receipt.actor)).toBe(true);
    expect(b.receipt.actor).toBe(setUp.result.localPrincipal as string);
  });

  test("on a harness whose approver list names another Home, a linked user is the keyed digest, and its retry replays", async () => {
    const hangarRoot = tempDir("control-service-linked-");
    const setUp = await ensureAccessSetUp(hangarRoot, { localActor: localActorOf(IDENTITY) });
    if (!setUp.ok) throw new Error("access setup refused");
    const linked = rig({ hangarRoot });
    plantProjection(linked.harness, setUp.result.owner, [], {
      accessRoot: tempDir("control-service-other-home-"),
    });
    const request = {
      kind: "controls.stop",
      target: HRN,
      ledger: { harness: linked.harness },
      via: "cli" as const,
      body: { grace: 5 },
      idempotency: "retry-linked",
    };
    let effects = 0;
    const effect = async () => {
      effects += 1;
      return { settle: { state: "succeeded" as const }, value: undefined };
    };
    const first = await linked.service.commands.submit(request, effect);
    const second = await linked.service.commands.submit(request, effect);
    if (!first.ok || !second.ok) throw new Error("refused");
    expect(first.receipt.actor).toMatch(/^local:#[0-9a-f]{64}$/);
    // The lookup a head makes before it plans a command finds the same claim.
    const found = await linked.service.commands.replayOf(request);
    expect(found?.kind === "replay" && found.receipt.id).toBe(first.receipt.id);
    expect(second.replayed).toBe(true);
    expect(second.receipt.id).toBe(first.receipt.id);
    expect(effects).toBe(1);
  });

  test("a workspace-ledger command acting on a harness stores the actor that harness's approver list allows", async () => {
    const hangarRoot = tempDir("control-service-linked-");
    const setUp = await ensureAccessSetUp(hangarRoot, { localActor: localActorOf(IDENTITY) });
    if (!setUp.ok) throw new Error("access setup refused");
    const effect = async () => ({ settle: { state: "succeeded" as const }, value: undefined });
    const retire = (harness: string, idempotency: string) => ({
      kind: "controls.retire",
      target: HRN,
      ledger: "workspace" as const,
      onHarness: harness,
      via: "cli" as const,
      body: { stop: false, force: false, forceUnverified: false },
      idempotency,
    });
    const linked = rig({ hangarRoot });
    plantProjection(linked.harness, setUp.result.owner, [], {
      accessRoot: tempDir("control-service-other-home-"),
    });
    const foreign = await linked.service.commands.submit(
      retire(linked.harness, "retire-foreign"),
      effect,
    );
    if (!foreign.ok) throw new Error("refused");
    expect(foreign.receipt.actor).toMatch(/^local:#[0-9a-f]{64}$/);
    const found = await linked.service.commands.replayOf(retire(linked.harness, "retire-foreign"));
    expect(found?.kind === "replay" && found.receipt.id).toBe(foreign.receipt.id);
    // A harness whose list names this Home root names the linked principal.
    const ownHome = rig({ hangarRoot });
    plantProjection(ownHome.harness, setUp.result.owner, [], {
      accessRoot: realpathSync(hangarRoot),
    });
    const own = await ownHome.service.commands.submit(
      retire(ownHome.harness, "retire-own"),
      effect,
    );
    if (!own.ok) throw new Error("refused");
    expect(own.receipt.actor).toBe(setUp.result.localPrincipal as string);
  });

  test("every row validates as a receipt, and no field name is one the masker eats", async () => {
    const { service, harness, hangarRoot } = rig({ pid: 1000, authorizeActor: () => true });
    await service.commands.submit(
      { kind: "controls.stop", target: HRN, ledger: { harness }, via: "home", idempotency: "k" },
      async () => ({ value: undefined }),
    );
    loseRows(harness);
    await service.commands.submit({
      kind: "controls.stop",
      target: HRN,
      ledger: { harness },
      via: "home",
      idempotency: "k",
    });
    await service.commands.submit({
      kind: "controls.stop",
      target: HRN,
      ledger: { harness },
      via: "cli",
    });
    await service.commands.submit(
      { kind: "legacy.scan", ledger: "workspace", via: "home" },
      async () => ({
        settle: { state: "rejected", outcome: { code: "invalid", message: "m" } },
        value: 0,
      }),
    );
    // A caller that authenticated with a credential.
    await service.commands.submit(
      {
        kind: "controls.stop",
        target: HRN,
        ledger: { harness },
        via: "home",
        actor: "prn_01jc0000000000000000000003",
        credentialRef: "crd_01jc0000000000000000000003",
      },
      async () => ({ settle: { state: "succeeded" }, value: undefined }),
    );
    // A stamp the probe could not confirm.
    const unprobed = rig({ probe: fakeProbe() });
    await unprobed.service.commands.submit(
      { kind: "controls.stop", target: HRN, ledger: { harness: unprobed.harness }, via: "cli" },
      async () => ({ settle: { state: "succeeded" }, value: undefined }),
    );
    const rows = [
      ...rowsOf(commandsLedgerOf(harness)),
      ...rowsOf(workspaceCommandsLedger(hangarRoot)),
      ...rowsOf(commandsLedgerOf(unprobed.harness)),
    ];
    expect(rows.length).toBeGreaterThanOrEqual(8);
    for (const row of rows) {
      const parsed = commandReceipt.safeParse(row);
      if (!parsed.success) throw new Error(JSON.stringify(parsed.error.issues));
    }
    const names = new Set<string>();
    for (const row of rows) fieldNames(row, names);
    for (const name of [
      "claim",
      "repaired",
      "gen",
      "probed",
      "dedupeRef",
      "fingerprint",
      "credentialRef",
    ]) {
      expect(names.has(name)).toBe(true);
    }
    expect([...names].filter(isCredentialKey)).toEqual([]);
  });

  test("a ledger that refuses the write refuses the command, and the effect never runs", async () => {
    if (process.platform === "win32" || process.getuid?.() === 0) return;
    const { service, harness } = rig();
    await service.commands.submit(
      { kind: "controls.stop", target: HRN, ledger: { harness }, via: "cli" },
      async () => ({ settle: { state: "succeeded" }, value: undefined }),
    );
    const segment = join(harness, ".crewhaus", "run", "control", "commands", "000001.jsonl");
    chmodSync(segment, 0o400);
    let ran = false;
    try {
      const answer = await service.commands.submit(
        { kind: "controls.stop", target: HRN, ledger: { harness }, via: "cli" },
        async () => {
          ran = true;
          return { settle: { state: "succeeded" }, value: undefined };
        },
      );
      expect(answer).toMatchObject({ ok: false, refusal: { code: "unavailable" } });
      expect(ran).toBe(false);
    } finally {
      chmodSync(segment, 0o600);
    }
    expect(rowsOf(commandsLedgerOf(harness))).toHaveLength(2);
  });
});

test("NOW is a fixed time", () => {
  expect(new Date(NOW).toISOString()).toBe("2026-11-11T12:00:00.000Z");
});

describe("the actor is the caller, and is checked again before a command runs", () => {
  const MEMBER = "prn_01jc0000000000000000000001";
  const OTHER = "prn_01jc0000000000000000000002";

  test("a command from a member whose authority is gone settles rejected and never runs", async () => {
    const asked: Array<readonly [string, string, string]> = [];
    const { service, harness, supervisor } = rig({
      authorizeActor: (actor, permission, target) => {
        asked.push([actor, permission, target]);
        return false;
      },
    });
    const answer = await service.commands.submit({
      kind: "controls.stop",
      target: HRN,
      ledger: { harness },
      via: "home",
      actor: MEMBER,
    });
    if (!answer.ok || answer.replayed) throw new Error("submit refused");
    expect(answer.receipt.actor).toBe(MEMBER);
    expect(answer.receipt.state).toBe("rejected");
    expect(answer.receipt.outcome?.code).toBe("forbidden");
    expect(supervisor.calls).not.toContain("stop");
    expect(asked).toEqual([[MEMBER, "h.control", HRN]]);
    expect(rowsOf(commandsLedgerOf(harness)).map((row) => row["state"])).toEqual([
      "accepted",
      "rejected",
    ]);
  });

  test("an accepted command recovered after its actor's grant was revoked is rejected, not run", async () => {
    let allowed = true;
    const r = rig({ authorizeActor: () => allowed });
    const ledger = commandsLedgerOf(r.harness);
    // Accepted while the member could stop this harness; the grant is revoked before it runs.
    plantReceipt(ledger, { id: "cmd_01jc00000000000000000000aa", actor: MEMBER });
    allowed = false;
    await r.service.commands.recover({ harness: r.harness });
    expect(r.supervisor.calls).not.toContain("stop");
    const last = rowsOf(ledger).at(-1);
    expect([last?.["state"], (last?.["outcome"] as { code?: string })?.code]).toEqual([
      "rejected",
      "forbidden",
    ]);
  });

  test("the Home's owner, a system actor and an unlinked local user pass without asking", async () => {
    const { service, harness, hangarRoot, supervisor } = rig({ authorizeActor: () => false });
    const setUp = await ensureAccessSetUp(hangarRoot, {
      localActor: localActorOf(IDENTITY),
      now: () => NOW,
    });
    if (!setUp.ok) throw new Error(setUp.reason);
    const owner = setUp.result.owner;
    const asOwner = await service.commands.submit({
      kind: "controls.stop",
      target: HRN,
      ledger: { harness },
      via: "home",
      actor: owner,
    });
    expect(asOwner.ok && !asOwner.replayed && asOwner.receipt.state).toBe("succeeded");
    // No actor given: the head's own user, which is the linked owner here.
    const asHead = await service.commands.submit({
      kind: "controls.stop",
      target: HRN,
      ledger: { harness },
      via: "cli",
    });
    expect(asHead.ok && !asHead.replayed && asHead.receipt.state).toBe("succeeded");
    expect(supervisor.calls.filter((call) => call === "stop")).toHaveLength(2);
  });

  test("an authority that cannot be determined runs the command, with one warning", async () => {
    const { service, harness, supervisor, warnings } = rig({ authorizeActor: () => undefined });
    for (const _ of [1, 2]) {
      const answer = await service.commands.submit({
        kind: "controls.stop",
        target: HRN,
        ledger: { harness },
        via: "home",
        actor: MEMBER,
      });
      expect(answer.ok && !answer.replayed && answer.receipt.state).toBe("succeeded");
    }
    expect(supervisor.calls.filter((call) => call === "stop")).toHaveLength(2);
    expect(warnings.filter((w) => w.includes("could not be determined"))).toHaveLength(1);
  });

  test("a receipt that names a credential is rejected at submit when its check cannot be decided, and never runs", async () => {
    const SERVICE = "prn_01jc000000000000000000000b";
    const CRD = "crd_01jc000000000000000000000b";
    const { service, harness, supervisor, warnings } = rig({ authorizeActor: () => undefined });
    const answer = await service.commands.submit({
      kind: "controls.stop",
      target: HRN,
      ledger: { harness },
      via: "home",
      actor: SERVICE,
      credentialRef: CRD,
    });
    if (!answer.ok || answer.replayed) throw new Error("submit refused");
    expect([answer.receipt.state, answer.receipt.outcome?.code]).toEqual(["rejected", "forbidden"]);
    expect(supervisor.calls).toEqual([]);
    expect(warnings.filter((w) => w.includes("could not be determined"))).toEqual([]);
  });

  test("recovery leaves a credentialed receipt it cannot decide exactly as it is", async () => {
    const SERVICE = "prn_01jc000000000000000000000c";
    const CRD = "crd_01jc000000000000000000000c";
    const r = rig({ authorizeActor: () => undefined });
    const ledger = commandsLedgerOf(r.harness);
    // From a dead executor: one safe to repeat, and one recovery would otherwise observe.
    plantReceipt(ledger, {
      id: "cmd_01jc00000000000000000000b1",
      actor: SERVICE,
      credentialRef: CRD,
    });
    plantReceipt(ledger, {
      id: "cmd_01jc00000000000000000000b2",
      kind: "controls.start",
      actor: SERVICE,
      credentialRef: CRD,
      retry: { retryable: true, safety: "reconcile-first" },
    });
    const before = rowsOf(ledger).length;
    await r.service.commands.recover({ harness: r.harness });
    expect(rowsOf(ledger)).toHaveLength(before);
    expect(r.service.commands.get(ledger, "cmd_01jc00000000000000000000b1")?.state).toBe(
      "accepted",
    );
    expect(r.service.commands.get(ledger, "cmd_01jc00000000000000000000b2")?.state).toBe(
      "accepted",
    );
    expect(r.supervisor.calls).toEqual([]);
  });

  for (const through of ["credentialRef", "sessionRef"] as const) {
    test(`a recovered receipt whose ${through} is allowed when first asked and undecided at its dispatch is left accepted, and nothing runs`, async () => {
      let asked = 0;
      const r = rig({
        authorizeActor: () => {
          asked += 1;
          return asked === 1 ? true : undefined;
        },
      });
      const ledger = commandsLedgerOf(r.harness);
      const id = "cmd_01jc00000000000000000000b3";
      plantReceipt(ledger, {
        id,
        actor: "prn_01jc000000000000000000000d",
        [through]: "crd_01jc000000000000000000000d",
      });
      const before = rowsOf(ledger).length;
      await r.service.commands.recover({ harness: r.harness });
      expect(asked).toBe(2);
      expect(rowsOf(ledger)).toHaveLength(before);
      expect(r.service.commands.get(ledger, id)?.state).toBe("accepted");
      expect(r.supervisor.calls).toEqual([]);
    });
  }

  test("two principals with one idempotency key get two receipts", async () => {
    const { service, harness } = rig({ authorizeActor: () => true });
    const ask = (actor: string) =>
      service.commands.submit({
        kind: "controls.stop",
        target: HRN,
        ledger: { harness },
        via: "home",
        actor,
        idempotency: "same-key",
      });
    const first = await ask(MEMBER);
    const second = await ask(OTHER);
    if (!first.ok || !second.ok) throw new Error("submit refused");
    expect(first.replayed).toBe(false);
    expect(second.replayed).toBe(false);
    expect(first.receipt.id).not.toBe(second.receipt.id);
    const again = await ask(MEMBER);
    expect(again.ok && again.replayed).toBe(true);
  });

  test("a command is checked against the credential that submitted it, and every row keeps it", async () => {
    const SERVICE = "prn_01jc0000000000000000000005";
    const CRD_A = "crd_01jc0000000000000000000005";
    const asked: Array<readonly string[]> = [];
    const { service, harness, supervisor } = rig({
      authorizeActor: (...args) => {
        asked.push(args.filter((arg) => arg !== undefined) as string[]);
        return false;
      },
    });
    const answer = await service.commands.submit({
      kind: "controls.stop",
      target: HRN,
      ledger: { harness },
      via: "home",
      actor: SERVICE,
      credentialRef: CRD_A,
    });
    if (!answer.ok || answer.replayed) throw new Error("submit refused");
    expect(answer.receipt.credentialRef).toBe(CRD_A);
    expect([answer.receipt.state, answer.receipt.outcome?.code]).toEqual(["rejected", "forbidden"]);
    expect(supervisor.calls).not.toContain("stop");
    expect(asked).toEqual([[SERVICE, "h.control", HRN, CRD_A]]);
    const rows = rowsOf(commandsLedgerOf(harness));
    expect(rows.map((row) => row["state"])).toEqual(["accepted", "rejected"]);
    expect(rows.map((row) => row["credentialRef"])).toEqual([CRD_A, CRD_A]);
  });

  test("the Home's owner submitting with a credential is checked against it", async () => {
    const asked: Array<readonly string[]> = [];
    const { service, harness, hangarRoot, supervisor } = rig({
      authorizeActor: (...args) => {
        asked.push(args.filter((arg) => arg !== undefined) as string[]);
        return false;
      },
    });
    const setUp = await ensureAccessSetUp(hangarRoot, {
      localActor: localActorOf(IDENTITY),
      now: () => NOW,
    });
    if (!setUp.ok) throw new Error(setUp.reason);
    const owner = setUp.result.owner;
    const CRD = "crd_01jc0000000000000000000006";
    const answer = await service.commands.submit({
      kind: "controls.stop",
      target: HRN,
      ledger: { harness },
      via: "home",
      actor: owner,
      credentialRef: CRD,
    });
    expect(answer.ok && !answer.replayed && answer.receipt.state).toBe("rejected");
    expect(asked).toEqual([[owner, "h.control", HRN, CRD]]);
    expect(supervisor.calls).not.toContain("stop");
  });

  test("a recovered command is checked against the credential its receipt names", async () => {
    const SERVICE = "prn_01jc0000000000000000000007";
    const CRD = "crd_01jc0000000000000000000007";
    const asked: Array<readonly string[]> = [];
    const r = rig({
      authorizeActor: (...args) => {
        asked.push(args.filter((arg) => arg !== undefined) as string[]);
        return false;
      },
    });
    const ledger = commandsLedgerOf(r.harness);
    plantReceipt(ledger, {
      id: "cmd_01jc00000000000000000000ab",
      actor: SERVICE,
      credentialRef: CRD,
    });
    await r.service.commands.recover({ harness: r.harness });
    // Recovery asks before it acts and dispatch asks again: always this one question.
    expect(asked.length).toBeGreaterThan(0);
    for (const question of asked) expect(question).toEqual([SERVICE, "h.control", HRN, CRD]);
    expect(r.supervisor.calls).not.toContain("stop");
    const last = rowsOf(ledger).at(-1);
    expect([
      last?.["state"],
      (last?.["outcome"] as { code?: string })?.code,
      last?.["credentialRef"],
    ]).toEqual(["rejected", "forbidden", CRD]);
  });

  test("a recovered running command runs again only while the credential its receipt names may still do it", async () => {
    const SERVICE = "prn_01jc0000000000000000000009";
    const CRD = "crd_01jc0000000000000000000009";
    for (const allowed of [false, true]) {
      const asked: Array<readonly string[]> = [];
      const r = rig({
        authorizeActor: (...args) => {
          asked.push(args.filter((arg) => arg !== undefined) as string[]);
          return allowed;
        },
      });
      const ledger = commandsLedgerOf(r.harness);
      plantReceipt(ledger, {
        id: "cmd_01jc00000000000000000000ac",
        actor: SERVICE,
        credentialRef: CRD,
        state: "running",
        startedAt: new Date(NOW - 30_000).toISOString(),
      });
      await r.service.commands.recover({ harness: r.harness });
      expect(asked.length).toBeGreaterThan(0);
      for (const question of asked) expect(question).toEqual([SERVICE, "h.control", HRN, CRD]);
      const last = rowsOf(ledger).at(-1);
      if (allowed) {
        expect(r.supervisor.calls).toContain("stop");
        expect(last?.["state"]).toBe("succeeded");
      } else {
        expect(r.supervisor.calls).not.toContain("stop");
        expect([
          last?.["state"],
          (last?.["outcome"] as { code?: string })?.code,
          last?.["credentialRef"],
        ]).toEqual(["failed", "forbidden", CRD]);
      }
    }
  });

  test("a head that cannot check a credential leaves a receipt that names one for a head that can", async () => {
    const SERVICE = "prn_01jc000000000000000000000a";
    const CRD = "crd_01jc000000000000000000000a";
    const r = rig();
    const ledger = commandsLedgerOf(r.harness);
    plantReceipt(ledger, {
      id: "cmd_01jc00000000000000000000ad",
      actor: SERVICE,
      credentialRef: CRD,
    });
    plantReceipt(ledger, {
      id: "cmd_01jc00000000000000000000ae",
      kind: "controls.drain",
      actor: SERVICE,
      credentialRef: CRD,
      state: "running",
      startedAt: new Date(NOW - 30_000).toISOString(),
    });
    const before = rowsOf(ledger).length;
    await r.service.commands.recover({ harness: r.harness });
    expect(r.supervisor.calls).toEqual([]);
    expect(rowsOf(ledger)).toHaveLength(before);
    expect(
      r.service.commands.get({ harness: r.harness }, "cmd_01jc00000000000000000000ad")?.state,
    ).toBe("accepted");
    // …and one submitted to it with a credential does not run.
    const answer = await r.service.commands.submit({
      kind: "controls.stop",
      target: HRN,
      ledger: { harness: r.harness },
      via: "home",
      actor: SERVICE,
      credentialRef: CRD,
    });
    expect(
      answer.ok && !answer.replayed && [answer.receipt.state, answer.receipt.outcome?.code],
    ).toEqual(["rejected", "forbidden"]);
    expect(r.supervisor.calls).not.toContain("stop");
  });

  test("a credential without its principal, or one that is not a credential id, is refused before anything is written", async () => {
    const { service, harness } = rig();
    const withoutActor = await service.commands.submit({
      kind: "controls.stop",
      target: HRN,
      ledger: { harness },
      via: "home",
      credentialRef: "crd_01jc0000000000000000000008",
    });
    expect(withoutActor.ok === false && withoutActor.refusal.code).toBe("invalid");
    const underASystemActor = await service.commands.submit({
      kind: "controls.stop",
      target: HRN,
      ledger: { harness },
      via: "home",
      actor: "sys:ingress",
      credentialRef: "crd_01jc0000000000000000000008",
    });
    expect(underASystemActor.ok === false && underASystemActor.refusal).toEqual({
      code: "invalid",
      message: "a command's credential is given with its principal",
    });
    const notACredential = await service.commands.submit({
      kind: "controls.stop",
      target: HRN,
      ledger: { harness },
      via: "home",
      actor: MEMBER,
      credentialRef: "prn_01jc0000000000000000000008",
    });
    expect(notACredential.ok === false && notACredential.refusal.code).toBe("invalid");
    expect(existsSync(join(harness, ".crewhaus", "run", "control", "commands"))).toBe(false);
  });

  test("a recovered receipt that names a credential under a system actor is rejected unasked", async () => {
    const asked: unknown[] = [];
    const r = rig({
      authorizeActor: (...args) => {
        asked.push(args);
        return true;
      },
    });
    const ledger = commandsLedgerOf(r.harness);
    plantReceipt(ledger, {
      id: "cmd_01jc00000000000000000000ab",
      actor: "sys:ingress",
      credentialRef: "crd_01jc0000000000000000000009",
    });
    await r.service.commands.recover({ harness: r.harness });
    expect(asked).toEqual([]);
    expect(r.supervisor.calls).not.toContain("stop");
    const rows = rowsOf(ledger);
    expect(rows.map((row) => row["state"])).toEqual(["accepted", "rejected"]);
    expect((rows.at(-1)?.["outcome"] as { code?: string })?.code).toBe("forbidden");
  });

  test("an actor that is not a principal is refused before anything is written", async () => {
    const { service, harness } = rig();
    for (const actor of ["operator@example.invalid", "sys:nobody", "local:sam@laptop"]) {
      const answer = await service.commands.submit({
        kind: "controls.stop",
        target: HRN,
        ledger: { harness },
        via: "home",
        actor,
      });
      expect(answer.ok === false && answer.refusal).toEqual({
        code: "invalid",
        message: "the command's actor is not a principal or a system actor",
      });
    }
    expect(existsSync(join(harness, ".crewhaus", "run", "control", "commands"))).toBe(false);
  });

  test("settle moves an accepted receipt this head wrote to its end, once", async () => {
    const { service, hangarRoot } = rig();
    const answer = await service.commands.submit({
      kind: "legacy.hookDelivery",
      ledger: "workspace",
      via: "github",
      actor: "sys:ingress",
    });
    if (!answer.ok) throw new Error(answer.refusal.message);
    const settled = await service.commands.settle("workspace", answer.receipt.id, {
      state: "succeeded",
    });
    expect(settled.ok && settled.receipt.state).toBe("succeeded");
    expect(rowsOf(workspaceCommandsLedger(hangarRoot)).map((row) => row["state"])).toEqual([
      "accepted",
      "succeeded",
    ]);
  });

  test("settle answers why it refuses, and every refusal leaves the receipt accepted", async () => {
    const a = rig();
    const deliver = (service: typeof a.service, actor: string) =>
      service.commands.submit({
        kind: "legacy.hookDelivery",
        ledger: "workspace",
        via: "github",
        actor,
      });
    const ledger = workspaceCommandsLedger(a.hangarRoot);
    const stateOf = (id: string) =>
      rowsOf(ledger)
        .filter((row) => row["id"] === id)
        .map((row) => row["state"]);

    const byPrincipal = await deliver(a.service, "prn_01jc0000000000000000000003");
    if (!byPrincipal.ok) throw new Error(byPrincipal.refusal.message);
    expect(
      await a.service.commands.settle("workspace", byPrincipal.receipt.id, { state: "succeeded" }),
    ).toEqual({ ok: false, reason: "not-a-system-actor" });
    expect(stateOf(byPrincipal.receipt.id)).toEqual(["accepted"]);

    const b = rig({ hangarRoot: a.hangarRoot, harness: a.harness, pid: 2000 });
    const byOtherHead = await deliver(b.service, "sys:ingress");
    if (!byOtherHead.ok) throw new Error(byOtherHead.refusal.message);
    expect(
      await a.service.commands.settle("workspace", byOtherHead.receipt.id, { state: "succeeded" }),
    ).toEqual({ ok: false, reason: "another-head" });
    expect(stateOf(byOtherHead.receipt.id)).toEqual(["accepted"]);

    expect(
      await a.service.commands.settle("workspace", "cmd_01m76e6f05hp514w9j4v3qymkt", {
        state: "failed",
      }),
    ).toEqual({ ok: false, reason: "not-found" });

    const own = await deliver(a.service, "sys:ingress");
    if (!own.ok) throw new Error(own.refusal.message);
    expect(
      (await a.service.commands.settle("workspace", own.receipt.id, { state: "succeeded" })).ok,
    ).toBe(true);
    expect(
      await a.service.commands.settle("workspace", own.receipt.id, { state: "failed" }),
    ).toEqual({ ok: false, reason: "not-accepted" });
    expect(stateOf(own.receipt.id)).toEqual(["accepted", "succeeded"]);
  });

  test("a delivery claim is answered as a replay eight days later", async () => {
    const { service, hangarRoot, clock } = rig();
    // The claim's `at` is stamped by the records layer's own clock: fake both.
    clockSpy = spyOn(Date, "now").mockImplementation(() => clock.now);
    const claim = `ingress/test-${"e".repeat(32)}`;
    const deliver = () =>
      service.commands.submit({
        kind: "legacy.hookDelivery",
        ledger: "workspace",
        via: "github",
        actor: "sys:ingress",
        params: { provider: "test", delivery: "e".repeat(32) },
        dedupeClaim: claim,
      });
    const first = await deliver();
    clock.now += IDEMPOTENCY_TTL_MS + 86_400_000 + 60_000;
    const later = await deliver();
    if (!first.ok || !later.ok) throw new Error("refused");
    expect(later.replayed).toBe(true);
    expect(later.receipt.id).toBe(first.receipt.id);
    expect(rowsOf(workspaceCommandsLedger(hangarRoot))).toHaveLength(1);
    expect(
      existsSync(join(hangarRoot, "control", "claims", "ingress", `test-${"e".repeat(32)}.json`)),
    ).toBe(true);
  });

  test("only the ingress takes a delivery claim, and only of the delivery claim grammar", async () => {
    const { service, hangarRoot } = rig();
    const hex = "a".repeat(32);
    const grammar = "a delivery claim is ingress/<provider>-<32 hex>";
    const actorOnly = "only the ingress claims a delivery";
    const cases: [string, string | undefined, string][] = [
      [`idem/${hex}`, "sys:ingress", grammar],
      ["recover/x", "sys:ingress", grammar],
      ["gen/d/1", "sys:ingress", grammar],
      [`ingress/Test-${hex}`, "sys:ingress", grammar],
      [`ingress/test-${"a".repeat(31)}`, "sys:ingress", grammar],
      [`ingress/test-${hex}`, "sys:scheduler", actorOnly],
      [`ingress/test-${hex}`, "prn_01jc0000000000000000000003", actorOnly],
      [`ingress/test-${hex}`, undefined, actorOnly],
    ];
    for (const [dedupeClaim, actor, message] of cases) {
      const answer = await service.commands.submit({
        kind: "legacy.hookDelivery",
        ledger: "workspace",
        via: "github",
        ...(actor !== undefined ? { actor } : {}),
        dedupeClaim,
      });
      expect(answer.ok === false && answer.refusal).toEqual({ code: "invalid", message });
    }
    expect(existsSync(join(hangarRoot, "control"))).toBe(false);
    // The longest provider name the receivers' grammar allows.
    const longest = `ingress/a${"b".repeat(31)}-${hex}`;
    const taken = await service.commands.submit({
      kind: "legacy.hookDelivery",
      ledger: "workspace",
      via: "github",
      actor: "sys:ingress",
      dedupeClaim: longest,
    });
    expect(taken.ok && taken.receipt.dedupeRef).toBe(longest);
  });

  test("a delivery claim accepts one receipt, and answers every later request as its replay", async () => {
    const { service, hangarRoot } = rig();
    const deliver = () =>
      service.commands.submit({
        kind: "legacy.hookDelivery",
        ledger: "workspace",
        via: "github",
        actor: "sys:ingress",
        params: { provider: "test", delivery: "d".repeat(32) },
        dedupeClaim: `ingress/test-${"d".repeat(32)}`,
      });
    const first = await deliver();
    const second = await deliver();
    if (!first.ok || !second.ok) throw new Error("refused");
    expect(first.replayed).toBe(false);
    expect(second.replayed).toBe(true);
    expect(second.receipt.id).toBe(first.receipt.id);
    expect(first.receipt.dedupeRef).toBe(`ingress/test-${"d".repeat(32)}`);
    expect(rowsOf(workspaceCommandsLedger(hangarRoot))).toHaveLength(1);
    expect(
      existsSync(join(hangarRoot, "control", "claims", "ingress", `test-${"d".repeat(32)}.json`)),
    ).toBe(true);
    const both = await service.commands.submit({
      kind: "legacy.hookDelivery",
      ledger: "workspace",
      via: "github",
      idempotency: "k",
      dedupeClaim: "ingress/test-x",
    });
    expect(both.ok === false && both.refusal.code).toBe("invalid");
  });

  test("a system actor is accepted: a receiver's verified delivery", async () => {
    const { service, hangarRoot } = rig();
    const answer = await service.commands.submit({
      kind: "legacy.hookDelivery",
      ledger: "workspace",
      via: "github",
      actor: "sys:ingress",
    });
    if (!answer.ok) throw new Error(answer.refusal.message);
    expect(answer.receipt.actor).toBe("sys:ingress");
    expect(answer.receipt.state).toBe("accepted");
    expect(rowsOf(workspaceCommandsLedger(hangarRoot)).map((row) => row["actor"])).toEqual([
      "sys:ingress",
    ]);
  });
});
