/** Whether what a run in progress holds may come from a person's records, by what is on record. */
import { afterAll, describe, expect, test } from "bun:test";
import {
  appendFileSync,
  chmodSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { mintId, mintRunId } from "@crewhaus/control-contract";
import { _setIoTapForTest } from "./io";
import { append } from "./ledger";
import { controlPaths, runsLedger } from "./paths";
import { appendTouchedRow } from "./people";
import { runMayHoldPeople } from "./run-people";
import { recordRunSensitivity } from "./runs";
import { removeTempDirs, tempDir } from "./test-helpers";

afterAll(removeTempDirs);

const START = Date.now() - 3_600_000;
const MARK = { peopleProjection: [`home/person/${mintId("psn")}`] };
let count = 0;

/** A harness, with an empty people directory unless `held` is false. */
function harness(held = true) {
  const dir = tempDir();
  const sessionRoot = join(dir, ".crewhaus", "sessions");
  mkdirSync(sessionRoot, { recursive: true });
  if (held) mkdirSync(join(dir, dirname(controlPaths(dir).peopleTouchedFile)), { recursive: true });
  let at = START;
  /** One row, a minute after the one before it. */
  const row = (id: string, more: Readonly<Record<string, unknown>> = {}): string => {
    at += 60_000;
    const base = { id, state: "running", at: new Date(at).toISOString(), trigger: { kind: "cli" } };
    expect(append(runsLedger(dir), { ...base, ...more }).ok).toBe(true);
    return id;
  };
  /** A run minted when its row is written, or `early` before that. */
  const run = (more: Readonly<Record<string, unknown>> = {}, early = 0) =>
    row(mintRunId({ now: at + 60_000 - early }), more);
  const session = (): string => {
    count += 1;
    return `sess_${count.toString(16).padStart(16, "0")}`;
  };
  const log = (id: string, ...stamps: ReadonlyArray<Readonly<Record<string, unknown>>>): string => {
    const lines = stamps.map((payload) =>
      JSON.stringify({ ts: new Date(START).toISOString(), kind: "run_stamp", payload }),
    );
    writeFileSync(join(sessionRoot, `${id}.jsonl`), lines.map((line) => `${line}\n`).join(""));
    return id;
  };
  const damage = (text = "{half a line\n"): void => {
    const at = join(dir, controlPaths(dir).runsDir);
    const newest = readdirSync(at)
      .filter((name) => name.endsWith(".jsonl"))
      .sort()
      .at(-1) as string;
    appendFileSync(join(at, newest), text);
  };
  const asks = (
    own: readonly string[],
    sessions: readonly string[] = [],
    from: readonly string[] = [],
  ): boolean => runMayHoldPeople(dir, { own, from, sessions, sessionRoot });
  /** A sub-agent's run, minted now: it has no row. */
  const sub = (): string => mintRunId({ now: at });
  return { dir, sessionRoot, row, run, sub, session, log, damage, asks };
}

describe("a run whose lineage holds a marked run", () => {
  test("itself; a job's root, by its own row or by another loop of the job; one it continues or tries again", () => {
    const h = harness();
    const plain = h.run();
    expect(h.asks([h.run(MARK)])).toBe(true);
    const again = h.run({ ...MARK, state: "queued" });
    expect(h.asks([h.run({ parent: again })])).toBe(true);
    const root = h.run({ state: "queued" });
    const [first, second] = [h.run({ parent: root }), h.run({ parent: root })];
    expect(h.asks([second])).toBe(false);
    h.row(first, { ...MARK, state: undefined, mark: "sensitivity" });
    expect(h.asks([second])).toBe(true);
    // Asked with the root alone, as a loop that has no row of its own is.
    expect(h.asks([mintRunId()], [], [root])).toBe(true);
    expect(h.asks([mintRunId(), root])).toBe(true);
    const source = h.run(MARK);
    for (const link of ["continues", "attemptOf"]) {
      const next = h.run({ [link]: source });
      expect(h.asks([next])).toBe(true);
      expect(h.asks([h.run({ parent: next })])).toBe(true);
    }
    expect(h.asks([plain])).toBe(false);
  });

  test("never by a run that came after it, or a job beside it", () => {
    const h = harness();
    const source = h.run();
    h.run({ ...MARK, continues: source });
    h.run({ ...MARK, parent: h.run({ state: "queued" }) });
    expect(h.asks([source])).toBe(false);
  });

  test("a run of a conversation an earlier run of which was marked, by its rows or by the stamps of its log", () => {
    const h = harness();
    const [named, stamped, plain] = [h.session(), h.session(), h.session()];
    h.run({ ...MARK, session: named });
    expect(h.asks([h.run({ session: named })], [named])).toBe(true);
    // A sub-agent's conversation, carried on as one of its own.
    const parent = h.run({ ...MARK, session: h.session() });
    const now = h.run({ session: stamped });
    h.log(stamped, { run: mintRunId(), parent }, { run: now });
    expect(h.asks([now], [stamped])).toBe(true);
    const own = h.run({ session: plain });
    h.log(plain, { run: own });
    expect(h.asks([own], [plain])).toBe(false);
  });

  test("a conversation on record as having used profile notes, whatever its runs say", async () => {
    const h = harness();
    const session = h.session();
    const written = await appendTouchedRow(
      h.dir,
      {
        at: new Date(START).toISOString(),
        session,
        grant: mintId("pgr"),
        rev: 1,
        slot: "asker",
        purpose: "communication",
        domains: ["work"],
        claims: 1,
      },
      { sessionRoot: join(h.dir, ".crewhaus", "sessions") },
    );
    expect(written).toBe(true);
    expect(h.asks([h.run({ session })], [session])).toBe(true);
    expect(h.asks([h.run()], [h.session()])).toBe(false);
  });

  test("the mark counts with the people records gone, and as the runtime writes it", async () => {
    const h = harness(false);
    const [marked, plain] = [h.run(), h.run()];
    expect(await recordRunSensitivity(h.dir, marked, MARK)).toEqual({ ok: true });
    expect([h.asks([marked]), h.asks([plain])]).toEqual([true, false]);
  });
});

describe("a sub-agent's conversation, carried on as one of its own", () => {
  /** A conversation that starts a sub-agent, whose conversation is carried on. */
  function carriedOn(h: ReturnType<typeof harness>) {
    const [outer, inner] = [h.session(), h.session()];
    const before = h.run({ session: outer });
    const parent = h.run({ session: outer });
    const child = h.sub();
    const now = h.run({ session: inner });
    h.log(outer, { run: before }, { run: parent });
    h.log(inner, { run: child, parent }, { run: now });
    return { outer, inner, before, parent, child, now };
  }

  test("is not marked by a run beside it, though its first run has no row", () => {
    const h = harness();
    h.run({ ...MARK, session: h.session() });
    const { inner, child, now } = carriedOn(h);
    expect(h.asks([now], [inner])).toBe(false);
    // Nor where a row or the run in progress names that first run itself.
    expect(h.asks([now], [inner], [child])).toBe(false);
    expect(h.asks([h.run({ session: inner, continues: child })], [inner])).toBe(false);
  });

  test("is marked by the run that started it, by what that run came from, and by an earlier run of its conversation", () => {
    for (const of of ["parent", "before", "child"] as const) {
      const h = harness();
      const { inner, now, ...ids } = carriedOn(h);
      h.row(ids[of], { ...MARK, state: undefined, mark: "sensitivity" });
      expect([of, h.asks([now], [inner])]).toEqual([of, true]);
    }
    const h = harness();
    const source = h.run(MARK);
    const { inner, now, parent } = carriedOn(h);
    h.row(parent, { continues: source });
    expect(h.asks([now], [inner])).toBe(true);
  });

  test("is not marked by a run its starter's conversation had after it", () => {
    const h = harness();
    const { inner, outer, before, parent, now } = carriedOn(h);
    h.run({ ...MARK, session: outer });
    // Nor by one that only a stamp in its log tells about.
    h.log(outer, { run: before }, { run: parent }, { run: mintRunId() });
    expect(h.asks([now], [inner])).toBe(false);
  });

  test("a sub-agent's sub-agent goes by the logs of the conversations between, and by the run at their top", () => {
    for (const marked of [false, true]) {
      const h = harness();
      h.run(MARK);
      const [outer, middle, inner] = [h.session(), h.session(), h.session()];
      const top = h.run({ session: outer, ...(marked ? MARK : {}) });
      const between = h.sub();
      h.log(outer, { run: top });
      h.log(middle, { run: between, parent: top });
      const now = h.run({ session: inner });
      h.log(inner, { run: mintRunId({ now: START + 3_000_000 }), parent: between }, { run: now });
      expect(h.asks([now], [inner])).toBe(marked);
      // Any log may hold another start of it, so all of them have to be read.
      const other = h.log(h.session());
      appendFileSync(join(h.sessionRoot, `${other}.jsonl`), '{"kind":"run_stamp","payl\n');
      expect(h.asks([now], [inner])).toBe(true);
      rmSync(join(h.sessionRoot, `${other}.jsonl`));
      // With the log between gone nothing says what started that one.
      rmSync(join(h.sessionRoot, `${middle}.jsonl`));
      expect(h.asks([now], [inner])).toBe(true);
    }
  });

  test("is marked when what started it can't be told: no row of it, no conversation in its rows, a circle, a log that can't be read whole", () => {
    const h = harness();
    const [inner, now] = [h.session(), h.run()];
    const asks = (...stamps: Parameters<typeof h.log>[1][]): boolean => {
      h.log(inner, ...stamps, { run: now });
      return h.asks([now], [inner]);
    };
    const [talk, job] = [h.run({ session: h.session() }), h.run({ state: "queued" })];
    const child = h.sub();
    expect(asks({ run: child, parent: talk })).toBe(false);
    expect(asks({ run: child, parent: mintRunId({ now: START }) })).toBe(true);
    // A job's loop has rows of its own, so one with none is not known.
    expect(asks({ run: child, parent: job })).toBe(true);
    expect(asks({ run: child, parent: child })).toBe(true);
    const [one, two] = [h.sub(), h.sub()];
    expect(asks({ run: one, parent: two }, { run: two, parent: one })).toBe(true);
    expect(asks({ run: child, parent: talk })).toBe(false);
    appendFileSync(join(h.sessionRoot, `${inner}.jsonl`), '{"kind":"run_stamp","payload":{"ru\n');
    expect(h.asks([now], [inner])).toBe(true);
  });
});

describe("a conversation whose own log does not say how it began", () => {
  type Line = { readonly kind: string; readonly payload: Readonly<Record<string, unknown>> };
  const message: Line = { kind: "user_message", payload: { content: "go on" } };
  const stamp = (run: string, parent?: string): Line => ({
    kind: "run_stamp",
    payload: { run, ...(parent !== undefined ? { parent } : {}) },
  });
  const start = (session: string, run?: string): Line => ({
    kind: "sub_agent_start",
    payload: { childSessionId: session, ...(run !== undefined ? { childRunId: run } : {}) },
  });
  const write = (h: ReturnType<typeof harness>, session: string, ...lines: Line[]): void => {
    const ts = new Date(START).toISOString();
    writeFileSync(
      join(h.sessionRoot, `${session}.jsonl`),
      lines.map((line) => `${JSON.stringify({ ts, ...line })}\n`).join(""),
    );
  };

  for (const stamped of [true, false]) {
    for (const above of [true, false]) {
      const name = `${above ? "a message above its first stamp" : "no stamp at all"}, its starter's log ${stamped ? "with" : "without"} stamps`;
      test(`goes by what started it, at any depth: ${name}`, () => {
        for (const marked of [false, true]) {
          for (const depth of [1, 2]) {
            const h = harness();
            // Another conversation's mark says nothing of it.
            h.run({ ...MARK, session: h.session() });
            const [outer, middle, inner] = [h.session(), h.session(), h.session()];
            const top = h.run({ session: outer, ...(marked ? MARK : {}) });
            const between = h.sub();
            const child = h.sub();
            const of = (run: string): Line[] => (stamped ? [stamp(run)] : []);
            if (depth === 1) write(h, outer, ...of(top), message, start(inner, child));
            else {
              write(h, outer, ...of(top), message, start(middle, between));
              write(h, middle, message, ...of(between), start(inner, child));
            }
            const now = h.run({ session: inner });
            write(h, inner, message, ...(above ? [stamp(now)] : []));
            expect([marked, depth, h.asks([now], [inner])]).toEqual([marked, depth, marked]);
            // Any log may hold another start of it, so all of them have to be read.
            const other = h.log(h.session());
            appendFileSync(join(h.sessionRoot, `${other}.jsonl`), '{"kind":"run_stamp","payl\n');
            expect([marked, depth, h.asks([now], [inner])]).toEqual([marked, depth, true]);
          }
        }
      });
    }
  }

  test("goes by what its starter's conversation held by then, and not by what came after", () => {
    for (const [before, after] of [
      [MARK, {}],
      [{}, MARK],
    ]) {
      const h = harness();
      const [outer, inner] = [h.session(), h.session()];
      h.run({ session: outer, ...before });
      const child = h.sub();
      h.run({ session: outer, ...after });
      write(h, outer, message, start(inner, child));
      write(h, inner, message);
      expect(h.asks([h.run({ session: inner })], [inner])).toBe(before === MARK);
    }
  });

  test("a start that names no run of its own is asked of its conversation, whenever that was", () => {
    for (const marked of [false, true]) {
      for (const stamped of [false, true]) {
        const h = harness();
        h.run({ ...MARK, session: h.session() });
        const [outer, inner] = [h.session(), h.session()];
        const top = h.run({ session: outer });
        write(h, outer, ...(stamped ? [stamp(top)] : []), message, start(inner));
        write(h, inner, message);
        const now = h.run({ session: inner });
        h.run({ session: outer, ...(marked ? MARK : {}) });
        expect([marked, stamped, h.asks([now], [inner])]).toEqual([marked, stamped, marked]);
      }
    }
  });

  test("is marked when no run is known of the conversation that started it, or two started each other", () => {
    const h = harness();
    const [outer, inner, now] = [h.session(), h.session(), h.run()];
    write(h, inner, message);
    expect(h.asks([now], [inner])).toBe(false);
    for (const child of [h.sub(), undefined]) {
      write(h, outer, message, start(inner, child));
      expect([child, h.asks([now], [inner])]).toEqual([child, true]);
    }
    write(h, inner, message, start(outer));
    expect(h.asks([now], [inner])).toBe(true);
  });

  test("a sub-agent of a later run of it goes by it too: one whose first stamp is cut short can't be told", () => {
    const h = harness();
    const [outer, middle, inner] = [h.session(), h.session(), h.session()];
    const top = h.run({ ...MARK, session: outer });
    const first = h.sub();
    const later = h.run({ session: middle });
    const child = h.sub();
    const now = h.run({ session: inner });
    write(h, outer, stamp(top), start(middle, first));
    write(h, middle, stamp(later), start(inner, child));
    const rest = readFileSync(join(h.sessionRoot, `${middle}.jsonl`), "utf8");
    writeFileSync(
      join(h.sessionRoot, `${middle}.jsonl`),
      `{"kind":"run_stamp","payload":{"run":"${first}\n${rest}`,
    );
    write(h, inner, stamp(child, later), stamp(now));
    expect(h.asks([now], [inner])).toBe(true);
  });

  test("goes by the conversation the line that started it is in, whatever run that line stands under", () => {
    for (const marked of [false, true]) {
      // With a stamp of its own that names its starter, and by the line alone.
      for (const stamped of [false, true]) {
        const h = harness();
        h.run({ ...MARK, session: h.session() });
        const [outer, middle, inner] = [h.session(), h.session(), h.session()];
        const top = h.run({ session: outer });
        const between = h.sub();
        // A run that left no stamp carried the sub-agent's conversation on, and started another.
        h.run({ session: middle, ...(marked ? MARK : {}) });
        const child = h.sub();
        const now = h.run({ session: inner });
        write(h, outer, stamp(top), message, start(middle, between));
        write(h, middle, stamp(between, top), message, start(inner, child));
        write(h, inner, ...(stamped ? [stamp(child, between)] : []), message);
        expect([marked, stamped, h.asks([now], [inner])]).toEqual([marked, stamped, marked]);
      }
    }
  });

  test("also when the rows of the run that line stands under name another conversation", () => {
    for (const marked of [false, true]) {
      const h = harness();
      h.run({ ...MARK, session: h.session() });
      const [outer, other, inner] = [h.session(), h.session(), h.session()];
      const by = h.run({ session: other });
      // It left no stamp in the conversation the line is in.
      h.run({ session: outer, ...(marked ? MARK : {}) });
      const child = h.sub();
      const now = h.run({ session: inner });
      write(h, outer, stamp(by), message, start(inner, child));
      write(h, inner, message);
      expect([marked, h.asks([now], [inner])]).toEqual([marked, marked]);
    }
  });

  test("is marked when a later stamp of its own log can't be read, however it began", () => {
    const h = harness();
    h.run({ ...MARK, session: h.session() });
    const [session, now] = [h.session(), h.run()];
    write(h, session, stamp(now), message);
    expect(h.asks([now], [session])).toBe(false);
    appendFileSync(join(h.sessionRoot, `${session}.jsonl`), '{"kind":"run_stamp","payl\n');
    expect(h.asks([now], [session])).toBe(true);
  });

  /** The logs a question opened, by conversation. */
  const opened = (ask: () => void): string[] => {
    const logs = new Set<string>();
    _setIoTapForTest({
      open: (given) => {
        const id = /(sess_[0-9a-f]{16})\.jsonl$/.exec(given)?.[1];
        if (id !== undefined) logs.add(id);
      },
    });
    try {
      ask();
    } finally {
      _setIoTapForTest(undefined);
    }
    return [...logs];
  };

  test("no other log is opened for one that begins with a stamp, or whose run says that nothing started it", () => {
    const h = harness();
    h.run({ ...MARK, session: h.session() });
    const [session, other, now] = [h.session(), h.session(), h.run()];
    write(h, other, message);
    for (const [lines, answer] of [
      [[stamp(now)], false],
      [[stamp(now, "fedrun_abc1")], false],
      // A run without a row is marked, whatever its stamp says.
      [[stamp(mintRunId()), stamp(now)], true],
    ] as const) {
      write(h, session, ...lines, message);
      let said: boolean | undefined;
      const logs = opened(() => {
        said = h.asks([now], [session]);
      });
      expect([said, logs]).toEqual([answer, [session]]);
    }
    write(h, session, message, stamp(now));
    expect(opened(() => h.asks([now], [session]))).toContain(other);
  });
});

describe("what can't be told", () => {
  test("a line that can't be read counts from when the run was minted, however late its first readable row", () => {
    const h = harness();
    h.run();
    h.damage();
    h.run();
    h.run();
    expect(h.asks([h.run()])).toBe(false);
    expect(h.asks([h.run({ state: "preparing" }, 180_000)])).toBe(true);
    // So it does for a run whose only row it may be.
    expect(h.asks([mintRunId({ now: START + 60_000 })])).toBe(true);
    expect(h.asks([mintRunId()])).toBe(false);
  });

  test("a line that can't be read counts from the run's first row on, or where the ledger ends in it, and never before", () => {
    const h = harness();
    h.run();
    h.damage();
    h.run();
    const later = h.run();
    expect(h.asks([later])).toBe(false);
    // One just before its first row may have been the row it entered with.
    h.damage();
    const entered = h.run();
    expect(h.asks([entered])).toBe(true);
    h.damage();
    expect(h.asks([later])).toBe(true);
    h.row(entered, { state: "succeeded" });
    expect(h.asks([later])).toBe(true);
  });

  test("so does one that names no run, and one that was never finished", () => {
    for (const text of [`${JSON.stringify({ at: "x", ...MARK })}\n`, '{"id":"run_']) {
      const h = harness();
      const run = h.run();
      expect(h.asks([run])).toBe(false);
      h.damage(text);
      expect(h.asks([run])).toBe(true);
    }
  });

  test("on a harness with no people records and no marked run nothing damaged counts", () => {
    const h = harness(false);
    const run = h.run();
    h.damage();
    expect(h.asks([run])).toBe(false);
    expect(
      runMayHoldPeople(tempDir(), { own: [run], from: [], sessions: [], sessionRoot: h.dir }),
    ).toBe(false);
  });

  /** Each way a run comes from one that no row tells about, and the run that asks. */
  const UNTOLD: ReadonlyArray<readonly [string, (h: ReturnType<typeof harness>) => string]> = [
    [
      "one it continues, whose segment is gone",
      (h) => {
        const gone = h.run();
        const at = join(h.dir, controlPaths(h.dir).runsDir);
        for (const name of readdirSync(at)) rmSync(join(at, name));
        return h.run({ continues: gone });
      },
    ],
    [
      "one it tries again, whose only row is damaged, long before",
      (h) => {
        const lost = mintRunId({ now: START });
        h.run();
        h.damage(`{"id":"${lost}","state":"que\n`);
        for (let n = 0; n < 5; n += 1) h.run();
        return h.run({ attemptOf: lost });
      },
    ],
    ["a parent two steps up", (h) => h.run({ parent: h.run({ parent: mintRunId() }) })],
  ];
  for (const [name, plant] of UNTOLD) {
    test(`a run it came from that no row tells about: ${name}`, () => {
      const [h, none] = [harness(), harness(false)];
      expect(h.asks([plant(h)])).toBe(true);
      expect(none.asks([plant(none)])).toBe(false);
    });
  }

  test("a run asked about with no row of its own is not one of them; one it is said to come from is", () => {
    for (const held of [true, false]) {
      const h = harness(held);
      h.run();
      expect(h.asks([mintRunId(), mintRunId()])).toBe(false);
      expect(h.asks([mintRunId()], [], [mintRunId()])).toBe(held);
    }
  });

  test("a conversation an earlier run of which, or what started it, is in no row", () => {
    const h = harness();
    const [session, bare, now] = [h.session(), h.session(), h.run()];
    h.log(session, { run: h.run(), parent: mintRunId() }, { run: now });
    expect(h.asks([now], [session])).toBe(true);
    h.log(bare, { run: mintRunId() }, { run: now });
    expect(h.asks([now], [bare])).toBe(true);
    // The run that asks says itself what it is part of.
    const [child, sub] = [mintRunId(), h.session()];
    h.log(sub, { run: child, parent: mintRunId() });
    expect(h.asks([child, now], [sub])).toBe(false);
  });

  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "a ledger that can't be opened",
    () => {
      for (const held of [true, false]) {
        const h = harness(held);
        const run = h.run();
        const at = join(h.dir, controlPaths(h.dir).runsDir);
        chmodSync(at, 0o000);
        try {
          expect(h.asks([run])).toBe(true);
        } finally {
          chmodSync(at, 0o700);
        }
      }
    },
  );
});
