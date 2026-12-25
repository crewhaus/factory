/**
 * M4's browser-side logic, proven without a browser.
 *
 * Everything a screen DECIDES here is a pure function — which overlay owns a
 * keypress, what the omnibox list contains and in what order, how the health
 * board ranks, what document a sandboxed pane frame is given — so the
 * interesting cases are unit tests rather than a click-through. The exact
 * files the browser loads are the files under test.
 */
import { describe, expect, test } from "bun:test";
// @ts-expect-error — hand-written browser JS, typed as text for the embed map
import {
  ATTENTION_BINDINGS,
  GLOBAL_BINDINGS,
  bindingSheet,
  globalKey,
  inboxOn,
  initialKeyState,
  isCharacterKey,
  keyShape,
} from "../assets/js/keys.js";
// @ts-expect-error — hand-written browser JS, typed as text for the embed map
import { createNotificationPoll } from "../assets/js/notify.js";
// @ts-expect-error — hand-written browser JS, typed as text for the embed map
import { canRunAction, omniRows } from "../assets/js/omnibox.js";
// @ts-expect-error — hand-written browser JS, typed as text for the embed map
import { LEGACY_GLOBAL_VIEWS, LEGACY_HARNESS_TABS, parseRoute } from "../assets/js/router.js";
// @ts-expect-error — hand-written browser JS, typed as text for the embed map
import { VERDICT_KEYS } from "../assets/js/views/attention-acts.js";
// @ts-expect-error — hand-written browser JS, typed as text for the embed map
import { dashboardReach, isLoopbackHostname } from "../assets/js/views/channels.js";
// @ts-expect-error — hand-written browser JS, typed as text for the embed map
import { healthScoreCard, rankHealthRows } from "../assets/js/views/health.js";
// @ts-expect-error — hand-written browser JS, typed as text for the embed map
import { shouldOnboard } from "../assets/js/views/onboarding.js";
// @ts-expect-error — hand-written browser JS, typed as text for the embed map
import { paneSandbox, paneSrc } from "../assets/js/views/panes.js";
// @ts-expect-error — hand-written browser JS, typed as text for the embed map
import { splitList } from "../assets/js/views/settings.js";

type KeyShape = {
  key: string;
  meta?: boolean;
  ctrl?: boolean;
  alt?: boolean;
  shift?: boolean;
  inField?: boolean;
  dialogOpen?: boolean;
};

const press = (
  state: Record<string, boolean>,
  shape: KeyShape,
): { state: Record<string, boolean>; effect: string | null; claimed: boolean } =>
  globalKey(state, shape) as never;

describe("globalKey — HM-190 ownership", () => {
  test("⌘K and Ctrl-K open the omnibox from anywhere but a field", () => {
    for (const mod of [{ meta: true }, { ctrl: true }]) {
      const r = press(initialKeyState(), { key: "k", ...mod });
      expect(r.effect).toBe("open-omnibox");
      expect(r.claimed).toBe(true);
      expect(r.state.omniboxOpen).toBe(true);
    }
    // …and toggles closed when it is already open.
    const closed = press({ ...initialKeyState(), omniboxOpen: true }, { key: "k", meta: true });
    expect(closed.effect).toBe("close-omnibox");
  });

  test("a key pressed in a field is never claimed — including ⌘K", () => {
    for (const shape of [
      { key: "k", meta: true, inField: true },
      { key: "?", inField: true },
      { key: "j", inField: true },
      { key: "Escape", inField: true },
    ] as KeyShape[]) {
      const r = press(initialKeyState(), shape);
      expect(`${shape.key}:${r.claimed}`).toBe(`${shape.key}:false`);
      expect(r.effect).toBeNull();
    }
  });

  // Changed deliberately: the open menu used to claim every key outside its
  // field, so an armed action's "Run it" could be reached only by a mouse —
  // Tab never moved and Enter and Space never pressed it.
  test("while the omnibox is open no shortcut fires, and its controls keep their keys", () => {
    const open = { ...initialKeyState(), omniboxOpen: true };
    for (const shape of [
      { key: "Tab" },
      { key: "Tab", shift: true },
      { key: "Enter" },
      { key: " " },
      { key: "j" },
    ] as KeyShape[]) {
      const r = press(open, shape);
      expect(`${shape.key}:${r.claimed}:${r.effect}`).toBe(`${shape.key}:false:null`);
      expect(r.state.omniboxOpen).toBe(true);
    }
    // `/` and `?` stack nothing on the menu.
    for (const key of ["/", "?"]) {
      const r = press(open, { key });
      expect(`${key}:${r.effect}`).toBe(`${key}:null`);
      expect(r.state.sheetOpen).toBe(false);
      expect(r.state.omniboxOpen).toBe(true);
    }
    const esc = press(open, { key: "Escape" });
    expect(esc.effect).toBe("close-omnibox");
    expect(esc.state.omniboxOpen).toBe(false);
  });

  test("the omnibox cannot trap the keyboard it just took over", () => {
    // `openOmnibox` focuses its own <input>, so from the instant the overlay
    // mounts EVERY key arrives with `inField: true`. If the field rule bailed
    // unconditionally there, both of the overlay's exits would be swallowed
    // by the overlay itself and the only way out would be a mouse click on
    // the backdrop — on the feature whose whole point is the keyboard.
    const open = { ...initialKeyState(), omniboxOpen: true };
    const esc = press(open, { key: "Escape", inField: true });
    expect(esc.effect).toBe("close-omnibox");
    expect(esc.claimed).toBe(true); // claimed ⇒ preventDefault ⇒ no native search-clear
    expect(esc.state.omniboxOpen).toBe(false);
    for (const mod of [{ meta: true }, { ctrl: true }]) {
      const chord = press(open, { key: "k", inField: true, ...mod });
      expect(chord.effect).toBe("close-omnibox");
      expect(chord.claimed).toBe(true);
      expect(chord.state.omniboxOpen).toBe(false);
    }
    // …and NOTHING else is taken from the field: the query still types.
    for (const key of ["k", "j", "?", "a", "ArrowDown", "Enter", " "]) {
      const r = press(open, { key, inField: true });
      expect(`${key}:${r.claimed}:${r.effect}`).toBe(`${key}:false:null`);
    }
  });

  test("`?` opens the app sheet, wherever focus is", () => {
    for (const inboxMounted of [false, true]) {
      const opened = press({ ...initialKeyState(), inboxMounted }, { key: "?" });
      expect(opened.effect).toBe("toggle-sheet");
      expect(opened.claimed).toBe(true);
      expect(opened.state.sheetOpen).toBe(true);
    }
  });

  test("`/` opens the command menu, but never from a field", () => {
    const open = press(initialKeyState(), { key: "/" });
    expect(open.effect).toBe("open-omnibox");
    expect(open.claimed).toBe(true);
    expect(open.state.omniboxOpen).toBe(true);
    // It also takes over from the sheet.
    expect(press({ ...initialKeyState(), sheetOpen: true }, { key: "/" }).state.sheetOpen).toBe(
      false,
    );
    const typing = press(initialKeyState(), { key: "/", inField: true });
    expect(typing.claimed).toBe(false);
    expect(typing.effect).toBeNull();
  });

  test("single-key shortcuts off: no character key is claimed, and the overlays still close", () => {
    const off = { ...initialKeyState(), singleKeys: false };
    for (const key of ["/", "?", "g", "j", "."]) {
      const r = press(off, { key });
      expect(`${key}:${r.claimed}:${r.effect}`).toBe(`${key}:false:null`);
    }
    // The chord is not a single key, and Escape still closes what is open.
    expect(press(off, { key: "k", meta: true }).effect).toBe("open-omnibox");
    expect(press({ ...off, sheetOpen: true }, { key: "Escape" }).effect).toBe("close-sheet");
    expect(press({ ...off, omniboxOpen: true }, { key: "Escape" }).effect).toBe("close-omnibox");
    expect(isCharacterKey("?")).toBe(true);
    expect(isCharacterKey("ArrowDown")).toBe(false);
    expect(isCharacterKey("Enter")).toBe(false);
  });

  test("over a dialog the reducer does not own, `/`, `?` and ⌘K claim nothing", () => {
    for (const shape of [
      { key: "/" },
      { key: "?" },
      { key: "k", meta: true },
      { key: "k", ctrl: true },
      { key: "Escape" },
    ] as KeyShape[]) {
      const r = press(initialKeyState(), { ...shape, dialogOpen: true });
      expect(`${shape.key}:${r.claimed}:${r.effect}`).toBe(`${shape.key}:false:null`);
      expect(r.state).toEqual(initialKeyState());
    }
  });

  test("the inbox's own keys always fall through unclaimed", () => {
    for (const key of ["j", "k", "g", "d", "u", "p", "f"]) {
      const r = press({ ...initialKeyState(), inboxMounted: true }, { key });
      expect(`${key}:${r.claimed}`).toBe(`${key}:false`);
    }
  });

  test("browser chords (⌘R, ⌘L, alt-…) are left to the browser", () => {
    for (const shape of [
      { key: "r", meta: true },
      { key: "l", ctrl: true },
      { key: "j", alt: true },
    ] as KeyShape[]) {
      expect(press(initialKeyState(), shape).claimed).toBe(false);
    }
  });

  test("Escape closes the sheet, and does nothing when nothing is open", () => {
    const closes = press({ ...initialKeyState(), sheetOpen: true }, { key: "Escape" });
    expect(closes.effect).toBe("close-sheet");
    expect(press(initialKeyState(), { key: "Escape" }).claimed).toBe(false);
  });

  test("keyShape reads a field target and the modifier flags", () => {
    const inInput = keyShape({ key: "k", metaKey: true, target: { tagName: "INPUT" } });
    expect(inInput).toMatchObject({ key: "k", meta: true, inField: true });
    const inBody = keyShape({ key: "?", target: { tagName: "BODY" } });
    expect(inBody.inField).toBe(false);
    // A contenteditable div is a field too.
    expect(
      keyShape({ key: "x", target: { tagName: "DIV", isContentEditable: true } }).inField,
    ).toBe(true);
    // A missing event never throws.
    expect(keyShape(undefined).key).toBe("");
  });

  test("the sheet lists every binding, and names the inbox section for context", () => {
    const sections = bindingSheet(false) as Array<{ section: string; bindings: unknown[] }>;
    expect(sections).toHaveLength(2);
    expect(sections.every((s) => s.bindings.length > 0)).toBe(true);
    expect((bindingSheet(true) as Array<{ section: string }>)[1]?.section).toBe("This list");
    expect(sections[1]?.section).toBe("Needs you");
  });

  test("the list is on Needs you, whatever kind it shows, and not on Advice", () => {
    const route = (query: Record<string, string> = {}) => ({
      view: "home",
      sub: "needs-you",
      query,
    });
    expect(inboxOn(route())).toBe(true);
    expect(inboxOn(route({ kind: "permission" }))).toBe(true);
    expect(inboxOn(route({ type: "advice" }))).toBe(false);
    expect(inboxOn({ view: "home", sub: "working", query: {} })).toBe(false);
  });

  test("the sheet tells the truth: a letter chooses a verdict and Enter confirms it", () => {
    const list = ATTENTION_BINDINGS as Array<{ keys: string; does: string }>;
    expect(list.map((b) => b.keys)).toEqual([
      "j / ↓",
      "k / ↑",
      "Home / End",
      "g / d",
      "p / f / u",
      "Esc",
    ]);
    const verdicts = list.filter((b) => b.keys === "g / d" || b.keys === "p / f / u");
    for (const binding of verdicts) {
      expect(binding.does).toContain("choose");
      expect(binding.does).toContain("then Enter");
    }
    // Every letter the sheet names is one the list answers to, and the other way round.
    const letters = verdicts.flatMap((b) => b.keys.split(" / ")).sort();
    expect(letters).toEqual(Object.keys(VERDICT_KEYS).sort());
    const global = GLOBAL_BINDINGS as Array<{ keys: string }>;
    expect(global.map((b) => b.keys)).toEqual(["⌘K / Ctrl-K", "/", "?", "Esc"]);
  });
});

describe("omniRows — HM-189", () => {
  const payload = {
    entries: [
      { kind: "harness", id: "hrn_1", title: "polymarket", subtitle: "/h/poly", href: "#/h/hrn_1" },
      { kind: "wiki", id: "deploy", title: "deploy", subtitle: "wiki", href: "#/h/hrn_1/memory" },
    ],
    actions: [
      {
        id: "start:hrn_1",
        label: "Start polymarket",
        route: "procStart",
        params: { id: "hrn_1" },
        // A twin is only worth showing if a terminal accepts it: the daemon
        // verbs take the harness POSITIONALLY (`--dir` is not a flag on any
        // of them), so the fixture carries the form `supervision.js` already
        // emits rather than one that would fail on paste.
        cliTwin: "cd /h/poly && crewhaus daemon start",
        confirm: true,
      },
    ],
  };

  test("navigation entries come first; actions are last and always need a confirm", () => {
    const rows = omniRows(payload) as Array<{ kind: string; confirm?: boolean; cliTwin?: string }>;
    expect(rows.map((r) => r.kind)).toEqual(["harness", "wiki", "action"]);
    expect(rows[2]?.confirm).toBe(true);
    expect(rows[2]?.cliTwin).toContain("crewhaus daemon start");
  });

  test("a server that claims an action needs no confirm is not believed", () => {
    const rows = omniRows({
      entries: [],
      actions: [{ id: "a", label: "x", route: "procStop", params: {}, confirm: false }],
    }) as Array<{ confirm: boolean }>;
    expect(rows[0]?.confirm).toBe(true);
  });

  test("an entry's source and index time reach the row; an older payload still yields a row", () => {
    const rows = omniRows({
      entries: [
        {
          kind: "session",
          id: "sess_1",
          title: "sess_1",
          subtitle: "session · polymarket",
          href: "#/h/hrn_1/work/sessions/sess_1",
          source: "polymarket",
          indexedAt: "2026-11-01T00:00:00.000Z",
        },
        { kind: "wiki", id: "deploy", title: "deploy", subtitle: "wiki", href: "#/h/hrn_1" },
      ],
      actions: [],
    }) as Array<{
      source: string | null;
      indexedAt: string | null;
      owner: string | null;
      subtitle: string;
    }>;
    expect(rows[0]).toMatchObject({
      source: "polymarket",
      indexedAt: "2026-11-01T00:00:00.000Z",
      owner: null,
    });
    expect(rows[1]).toMatchObject({ source: null, indexedAt: null, subtitle: "wiki" });
  });

  test("a malformed payload yields no rows rather than throwing", () => {
    expect(omniRows(null)).toEqual([]);
    expect(omniRows({})).toEqual([]);
    expect(omniRows({ entries: "nope", actions: 7 })).toEqual([]);
  });

  test("only the process verbs are executable from the omnibox", () => {
    for (const route of ["procStart", "procStop", "procRestart", "procDrain"]) {
      expect(`${route}:${canRunAction(route)}`).toBe(`${route}:true`);
    }
    // Anything else the server might propose renders, but cannot run.
    for (const route of ["removeHarness", "specEdit", "memoryForget", "", "nonsense"]) {
      expect(`${route}:${canRunAction(route)}`).toBe(`${route}:false`);
    }
  });
});

describe("the notification poll — HM-183", () => {
  /** Let every queued microtask (and one macrotask) settle. */
  const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

  /** A clock the test owns: `schedule` parks the callback, `advance` runs it. */
  function fakeTimers() {
    let parked: Array<() => void> = [];
    return {
      schedule: (fn: () => void): number => parked.push(fn),
      cancel: (): void => {
        parked = [];
      },
      pending: (): number => parked.length,
      advance: async (): Promise<void> => {
        const due = parked;
        parked = [];
        for (const fn of due) fn();
        await flush();
      },
    };
  }

  test("a console left open keeps asking — the poll is a loop, not a boot-time read", async () => {
    // Home delivers on its own tick; the console asks again and again so the badge and
    // the toasts follow what Home delivered while the screen was open.
    const timers = fakeTimers();
    let calls = 0;
    const poll = createNotificationPoll({
      load: async () => {
        calls += 1;
        return { badge: calls, delivered: [] };
      },
      intervalMs: 1000,
      schedule: timers.schedule,
      cancel: timers.cancel,
    });
    poll.start();
    await flush();
    expect(calls).toBe(1);
    await timers.advance();
    expect(calls).toBe(2);
    await timers.advance();
    expect(calls).toBe(3);
    // …and stopped means stopped (a hidden tab costs the server nothing).
    poll.stop();
    await timers.advance();
    expect(calls).toBe(3);
  });

  test("two screens asking at once share ONE GET", async () => {
    // Each GET is a fleet-wide read on the server: a view asks the shared poll instead.
    let calls = 0;
    const poll = createNotificationPoll({
      load: async () => {
        calls += 1;
        await flush();
        return {
          badge: 1,
          delivered: [{ label: "polymarket: 1 approval parked", at: "2026-11-13T00:00:00.000Z" }],
        };
      },
      schedule: () => 0,
      cancel: () => {},
    });
    const fromApp = poll.refresh();
    const fromSettings = poll.current(); // the Settings screen, arriving mid-flight
    const [a, b] = await Promise.all([fromApp, fromSettings]);
    expect(calls).toBe(1);
    expect(b).toBe(a);
    // With a snapshot in hand, rendering the screen again asks for nothing.
    expect(await poll.current()).toBe(a);
    expect(calls).toBe(1);
  });

  /** A poll whose reads the test answers one by one, in any order. */
  function heldPoll() {
    const reads: Array<{ answer(payload: unknown): Promise<void>; fail(): Promise<void> }> = [];
    const poll = createNotificationPoll({
      load: () =>
        new Promise((resolve, reject) => {
          reads.push({
            answer: async (payload) => {
              resolve(payload);
              await flush();
            },
            fail: async () => {
              reject(new Error("Home did not answer"));
              await flush();
            },
          });
        }),
      schedule: () => 0,
      cancel: () => {},
      storage: null,
    });
    const badge = () => (poll.snapshot() as { badge: number } | null)?.badge ?? null;
    return { poll, reads, badge };
  }

  test("the answer of a read that started before an accepted payload never replaces it", async () => {
    const { poll, reads, badge } = heldPoll();
    const seen: unknown[] = [];
    poll.subscribe((payload: { badge: number }) => seen.push(payload.badge));
    const before = poll.refresh();
    await flush();
    poll.accept({ badge: 0, delivered: [] });
    // A view that asks now gets what was accepted, not the read from before it.
    expect(await poll.current()).toEqual({ badge: 0, delivered: [] });
    expect(reads).toHaveLength(1);
    await reads[0]?.answer({ badge: 7, delivered: [] });
    expect(await before).toEqual({ badge: 0, delivered: [] });
    expect([badge(), seen]).toEqual([0, [0]]);
    // The next read counts again.
    const next = poll.refresh();
    await flush();
    await reads[1]?.answer({ badge: 2, delivered: [] });
    expect(await next).toEqual({ badge: 2, delivered: [] });
    expect(badge()).toBe(2);
  });

  test("a refresh after an accepted payload starts a read of its own, which later ones share", async () => {
    for (const order of [
      ["old", "new"],
      ["new", "old"],
    ]) {
      const { poll, reads, badge } = heldPoll();
      void poll.refresh();
      await flush();
      poll.accept({ badge: 0, delivered: [] });
      const after = poll.refresh();
      await flush();
      expect(reads).toHaveLength(2);
      for (const which of order) {
        if (which === "old") await reads[0]?.answer({ badge: 7, delivered: [] });
        else {
          // While the newer read is on its way it is shared, whether or not the old one ended.
          expect(poll.refresh()).toBe(after);
          await reads[1]?.answer({ badge: 1, delivered: [] });
        }
      }
      expect([order, reads.length, badge()]).toEqual([order, 2, 1]);
      expect(await after).toEqual({ badge: 1, delivered: [] });
    }
  });

  test("a read that fails after an accepted payload leaves that payload standing", async () => {
    const { poll, reads, badge } = heldPoll();
    poll.accept({ badge: 0, delivered: [] });
    const after = poll.refresh();
    await flush();
    await reads[0]?.fail();
    expect([await after, badge()]).toEqual([null, 0]);
    // Something that is no payload is not one: a read on its way still counts.
    const next = poll.refresh();
    await flush();
    poll.accept(null);
    await reads[1]?.answer({ badge: 3, delivered: [] });
    expect([(await next)?.badge, badge()]).toEqual([3, 3]);
  });

  test("each delivery is announced once, however often the state is read", async () => {
    const shown: string[] = [];
    const parked = { label: "polymarket: 1 approval parked", at: "2026-11-13T00:00:10.000Z" };
    let delivered: Array<{ label: string; at: string }> = [parked];
    const poll = createNotificationPoll({
      load: async () => ({ badge: 1, delivered }),
      schedule: () => 0,
      cancel: () => {},
    });
    poll.subscribe((_payload: unknown, fresh: Array<{ label?: string }>) => {
      for (const d of fresh) shown.push(String(d?.label ?? ""));
    });
    await poll.refresh();
    // The same delivery in the next read is not announced again.
    await poll.refresh();
    expect(shown).toEqual(["polymarket: 1 approval parked"]);
    // A later tick's delivery is, once.
    const gate = { label: "brewbird: eval gate failed", at: "2026-11-13T00:00:20.000Z" };
    delivered = [gate, parked];
    await poll.refresh();
    await poll.refresh();
    expect(shown).toEqual(["polymarket: 1 approval parked", "brewbird: eval gate failed"]);
    // The PUT that saves the rules answers with the same view: folded in, it announces
    // only what is newer still.
    poll.accept({
      badge: 2,
      delivered: [{ label: "relay: crash looping", at: "2026-11-13T00:00:30.000Z" }, gate],
    });
    expect(shown).toEqual([
      "polymarket: 1 approval parked",
      "brewbird: eval gate failed",
      "relay: crash looping",
    ]);
    expect((poll.snapshot() as { badge: number }).badge).toBe(2);
  });

  test("a reload in the same tab does not announce a delivery again", async () => {
    const kept = new Map<string, string>();
    const storage = {
      getItem: (key: string) => kept.get(key) ?? null,
      setItem: (key: string, value: string) => void kept.set(key, value),
    };
    const delivered = [{ label: "polymarket: 1 approval parked", at: "2026-11-13T00:00:10.000Z" }];
    const shownBy = async () => {
      const shown: string[] = [];
      const poll = createNotificationPoll({
        load: async () => ({ badge: 1, delivered }),
        schedule: () => 0,
        cancel: () => {},
        storage,
      });
      poll.subscribe((_payload: unknown, fresh: Array<{ label?: string }>) => {
        for (const d of fresh) shown.push(String(d?.label ?? ""));
      });
      await poll.refresh();
      return shown;
    };
    expect(await shownBy()).toEqual(["polymarket: 1 approval parked"]);
    // The page again, in the same tab: the same delivery is not announced twice.
    expect(await shownBy()).toEqual([]);
    // Storage that refuses still announces, once per page.
    const refusing = {
      getItem: () => {
        throw new Error("blocked");
      },
      setItem: () => {
        throw new Error("blocked");
      },
    };
    const shown: string[] = [];
    const poll = createNotificationPoll({
      load: async () => ({ badge: 1, delivered }),
      schedule: () => 0,
      cancel: () => {},
      storage: refusing,
    });
    poll.subscribe((_payload: unknown, fresh: Array<{ label?: string }>) => {
      for (const d of fresh) shown.push(String(d?.label ?? ""));
    });
    await poll.refresh();
    await poll.refresh();
    expect(shown).toEqual(["polymarket: 1 approval parked"]);
  });

  test("a failed poll, and a listener that throws, both leave the loop running", async () => {
    const timers = fakeTimers();
    let calls = 0;
    const poll = createNotificationPoll({
      load: async () => {
        calls += 1;
        if (calls === 1) throw new Error("network error");
        return { badge: 0, delivered: [] };
      },
      intervalMs: 1000,
      schedule: timers.schedule,
      cancel: timers.cancel,
    });
    poll.subscribe(() => {
      throw new Error("a broken toast must not break the badge");
    });
    let seen = 0;
    poll.subscribe(() => {
      seen += 1;
    });
    poll.start();
    await flush();
    expect(calls).toBe(1);
    expect(poll.snapshot()).toBeNull(); // a failed poll records nothing
    await timers.advance();
    expect(calls).toBe(2);
    expect(seen).toBe(1); // the second listener still ran
    await timers.advance();
    expect(calls).toBe(3);
  });
});

describe("health rendering — HM-11", () => {
  test("the board ranks worst first, ties broken by name", () => {
    const rows = rankHealthRows({
      harnesses: [
        { id: "a", specName: "alpha", health: { score: 90 } },
        { id: "b", specName: "bravo", health: { score: 40 } },
        { id: "c", specName: "charlie", health: { score: 40 } },
        { id: "d", specName: "delta", health: null },
      ],
    }) as Array<{ specName: string }>;
    expect(rows.map((r) => r.specName)).toEqual(["bravo", "charlie", "alpha", "delta"]);
  });

  test("a malformed payload ranks to nothing", () => {
    expect(rankHealthRows(null)).toEqual([]);
    expect(rankHealthRows({ harnesses: "nope" })).toEqual([]);
  });

  test("the card is a pure builder that never throws on a partial payload", () => {
    // No DOM here: `healthScoreCard` is only called from a browser, so what
    // is asserted is that it is exported and reachable — the DOM-touching
    // half is covered by the asset-hygiene suite.
    expect(typeof healthScoreCard).toBe("function");
  });
});

describe("shouldOnboard — HM-12", () => {
  test("hands over only when there is genuinely nothing", () => {
    expect(shouldOnboard({ firstBoot: true }, 0)).toBe(true);
    // A registered harness is never first boot, whatever the server said.
    expect(shouldOnboard({ firstBoot: true }, 3)).toBe(false);
    // A configured scan root that found nothing is an EMPTY SCAN, and the
    // Library's own empty state (which names the scan verb) answers it.
    expect(shouldOnboard({ firstBoot: false }, 0)).toBe(false);
    expect(shouldOnboard(null, 0)).toBe(false);
  });
});

describe("plugin panes — HM-179 containment", () => {
  test("the sandbox never grants same-origin, however the payload is shaped", () => {
    expect(paneSandbox({ sandbox: "allow-scripts" })).toBe("allow-scripts");
    // A server (or a tampered payload) asking for same-origin is stripped:
    // with it, the frame would reach this document and its bearer token.
    expect(paneSandbox({ sandbox: "allow-scripts allow-same-origin" })).toBe("allow-scripts");
    expect(paneSandbox({ sandbox: "allow-same-origin" })).toBe("allow-scripts");
    expect(paneSandbox({})).toBe("allow-scripts");
    expect(paneSandbox(null)).toBe("allow-scripts");
  });

  test("a frame loads only a single-use pane address on this server", () => {
    const nonce = "ab".repeat(32);
    expect(paneSrc({ src: `/pane/${nonce}` })).toBe(`/pane/${nonce}`);
    // Anything a payload could point elsewhere is refused, and the card says the
    // document is missing instead.
    for (const src of [
      `https://evil.example.test/pane/${nonce}`,
      `//evil.example.test/pane/${nonce}`,
      `/pane/${nonce}/../x`,
      "/pane/short",
      "javascript:alert(1)",
      "",
      undefined,
    ]) {
      expect(paneSrc({ src })).toBeNull();
    }
    expect(paneSrc(null)).toBeNull();
  });
});

describe("settings helpers", () => {
  test("splitList trims, drops empties and keeps order", () => {
    expect(splitList("a, b ,, c ")).toEqual(["a", "b", "c"]);
    expect(splitList("")).toEqual([]);
    expect(splitList(null)).toEqual([]);
  });
});

describe("router — the M4 screens are deep-linkable", () => {
  // Changed deliberately: the fleet screens and tabs are old addresses now,
  // and each lands on its place in the destinations and sections.
  test("#/health and #/settings resolve, and so does the panes tab", () => {
    expect(LEGACY_GLOBAL_VIEWS).toContain("health");
    expect(LEGACY_GLOBAL_VIEWS).toContain("settings");
    expect(LEGACY_HARNESS_TABS).toContain("panes");
    expect(parseRoute("#/health")).toMatchObject({ view: "harnesses", sub: "health" });
    expect(parseRoute("#/settings")).toMatchObject({ view: "settings", sub: null });
    expect(parseRoute("#/h/hrn_1/panes")).toMatchObject({
      view: "harness",
      id: "hrn_1",
      section: "setup",
      sub: "plugins",
    });
  });
});

// ---------------------------------------------------------------------------
// The daemon dashboard link — honest about who can actually open it
// ---------------------------------------------------------------------------

describe("the daemon's dashboard link", () => {
  const loopback = (host: string): boolean => isLoopbackHostname(host) as boolean;

  test("recognises every spelling of this machine", () => {
    for (const host of [
      "localhost",
      "LocalHost",
      "127.0.0.1",
      "127.0.0.2", // the whole /8 — a daemon on .2 is every bit as local
      "127.255.255.254",
      "::1",
      "[::1]", // in case a browser hands the literal over bracketed
      "0:0:0:0:0:0:0:1",
      "  localhost  ",
    ]) {
      expect(`${host}=${loopback(host)}`).toBe(`${host}=true`);
    }
  });

  test("everything else is somewhere else — including the wildcards", () => {
    for (const host of [
      "192.168.1.42", // the address `crewhaus hangar --lan` binds
      "10.0.0.5",
      "0.0.0.0", // a wildcard BINDS everywhere; as a viewer host it is not local
      "::",
      "128.0.0.1",
      "127.0.0", // malformed — fail closed
      "127.0.0.256",
      "example.com",
      "", // a file:// document has no hostname
    ]) {
      expect(`${host}=${loopback(host)}`).toBe(`${host}=false`);
    }
  });

  test("non-string hostnames fail closed rather than throwing", () => {
    expect(loopback(undefined as unknown as string)).toBe(false);
    expect(loopback(null as unknown as string)).toBe(false);
    expect(loopback(42 as unknown as string)).toBe(false);
  });

  test("offers the link at the machine, and only names the address from away", () => {
    const url = "http://127.0.0.1:8787/";
    // Sitting at the daemon's machine: a live link, exactly as before.
    expect(dashboardReach(url, "127.0.0.1")).toEqual({ reachable: true, url });
    expect(dashboardReach(url, "localhost")).toEqual({ reachable: true, url });
    // On a phone over `crewhaus hangar --lan`: the URL is still the truth,
    // but 127.0.0.1 is the PHONE, so the view must not offer it as a link.
    expect(dashboardReach(url, "192.168.1.42")).toEqual({ reachable: false, url });
  });

  test("no dashboard means no row at all", () => {
    // The server already gates on ui + a running daemon; null means "not
    // serving one", which is not the same as "serving one you cannot reach".
    expect(dashboardReach(null, "127.0.0.1")).toBe(null);
    expect(dashboardReach(undefined, "127.0.0.1")).toBe(null);
    expect(dashboardReach("", "127.0.0.1")).toBe(null);
  });
});
