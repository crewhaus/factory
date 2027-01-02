/**
 * Signing a browser in, under a stubbed `fetch`, sessionStorage, address and an
 * in-memory IndexedDB. Home's half is the real one (`@crewhaus/access-control`'s sealing,
 * loaded by path), so a sealed answer here opens exactly as it would in a browser.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
// @ts-expect-error — hand-written browser JS, typed as text for the embed map
import { ApiError, api, onUnauthorized } from "../assets/js/api.js";
// @ts-expect-error — hand-written browser JS, typed as text for the embed map
import { onSomebodyElse, personNow } from "../assets/js/assistant/ask.js";
import {
  QUESTION_DRAFT,
  TRANSCRIPT,
  keepQuestion,
  keepTranscript,
  readQuestion,
  readTranscript,
  // @ts-expect-error — hand-written browser JS, typed as text for the embed map
} from "../assets/js/assistant/model.js";
import {
  NOT_ENCRYPTED,
  OWN_KEY,
  acceptInvite,
  boot,
  canonicalJson,
  exchangeCode,
  parseSignInLink,
  recover,
  signOut,
  // @ts-expect-error — hand-written browser JS, typed as text for the embed map
} from "../assets/js/sign-in.js";
// @ts-expect-error — hand-written browser JS, typed as text for the embed map
import { draftKey, keepDraftsFor, restore, stash, waitForPerson } from "../assets/js/ui/draft.js";
// @ts-expect-error — hand-written browser JS, typed as text for the embed map
import { resetDiscovery } from "../assets/js/v1.js";

type Jwk = { kty: "EC"; crv: "P-256"; x: string; y: string };
type SealSecret = (seal: Jwk, secret: string, op: string) => Promise<unknown>;

const sealSecret = async (): Promise<SealSecret> =>
  (
    (await import(new URL("../../access-control/src/sealed.ts", import.meta.url).href)) as {
      sealSecret: SealSecret;
    }
  ).sealSecret;

const SESSION = `cha_${"S".repeat(43)}`;
const BOOT_PATH = `/boot/${"ab".repeat(32)}`;

// ---------------------------------------------------------------------------
// The browser around the module
// ---------------------------------------------------------------------------

type Call = {
  method: string;
  path: string;
  body: unknown;
  hashAtSend: string;
  auth: string | null;
};

let calls: Call[] = [];
let storage: Map<string, string>;
let idb: ReturnType<typeof fakeIndexedDB>;
let navigatedTo: string[] = [];
const real = {
  fetch: globalThis.fetch,
  sessionStorage: (globalThis as Record<string, unknown>)["sessionStorage"],
  location: (globalThis as Record<string, unknown>)["location"],
  history: (globalThis as Record<string, unknown>)["history"],
  indexedDB: (globalThis as Record<string, unknown>)["indexedDB"],
};

function fakeIndexedDB() {
  const stores = new Map<string, Map<unknown, unknown>>();
  let created = false;
  const request = (run: () => unknown) => {
    const req: Record<string, unknown> = {};
    queueMicrotask(() => {
      try {
        req["result"] = run();
        (req["onsuccess"] as (() => void) | undefined)?.();
      } catch (err) {
        req["error"] = err;
        (req["onerror"] as (() => void) | undefined)?.();
      }
    });
    return req;
  };
  return {
    stores,
    open() {
      const req: Record<string, unknown> = {};
      queueMicrotask(() => {
        req["result"] = {
          createObjectStore: (name: string) => stores.set(name, new Map()),
          transaction: () => ({
            objectStore: (name: string) => {
              const map = stores.get(name) as Map<unknown, unknown>;
              return {
                get: (key: unknown) => request(() => map.get(key)),
                put: (value: unknown, key: unknown) => request(() => map.set(key, value) && key),
                delete: (key: unknown) => request(() => map.delete(key) && undefined),
              };
            },
          }),
          close: () => {},
        };
        if (!created) {
          created = true;
          (req["onupgradeneeded"] as (() => void) | undefined)?.();
        }
        (req["onsuccess"] as (() => void) | undefined)?.();
      });
      return req;
    },
  };
}

const location = { pathname: "/", search: "", hash: "" } as Record<string, unknown>;

type Responder = (call: Call) => Promise<Response> | Response;
let respond: Responder;

beforeEach(() => {
  calls = [];
  navigatedTo = [];
  storage = new Map();
  idb = fakeIndexedDB();
  location["hash"] = "";
  location["replace"] = (url: string) => navigatedTo.push(url);
  location["assign"] = (url: string) => navigatedTo.push(url);
  const g = globalThis as Record<string, unknown>;
  g["location"] = location;
  g["history"] = {
    replaceState: (_s: unknown, _t: string, url: string) => {
      const hash = url.indexOf("#");
      location["hash"] = hash === -1 ? "" : url.slice(hash);
    },
  };
  g["sessionStorage"] = {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => storage.set(k, String(v)),
    removeItem: (k: string) => storage.delete(k),
    get length() {
      return storage.size;
    },
    key: (i: number) => [...storage.keys()][i] ?? null,
  };
  g["indexedDB"] = idb;
  respond = () => new Response("{}", { status: 404 });
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const call: Call = {
      method: init?.method ?? "GET",
      path: String(input),
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
      hashAtSend: String(location["hash"]),
      auth: headers["authorization"] ?? null,
    };
    calls.push(call);
    return respond(call);
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = real.fetch;
  const g = globalThis as Record<string, unknown>;
  for (const key of ["sessionStorage", "location", "history", "indexedDB"] as const) {
    if (real[key] === undefined) Reflect.deleteProperty(g, key);
    else g[key] = real[key];
  }
});

const ok = (body: unknown): Response =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
const refusal = (status: number, reason: string): Response =>
  new Response(
    JSON.stringify({
      error: { code: "unauthenticated", message: reason, retryable: false, details: { reason } },
    }),
    {
      status,
    },
  );

/** Home's sealed answer to an exchange or a session request. */
async function sealedAnswer(
  call: Call,
  op: string,
  device = "dev_01JD0000000000000000000000",
): Promise<Response> {
  const seal = (call.body as { seal: Jwk }).seal;
  return ok({
    issued: await (await sealSecret())(seal, SESSION, op),
    expiresAt: "2026-11-11T12:00:00.000Z",
    principal: "prn_01JD0000000000000000000000",
    device,
  });
}

// ---------------------------------------------------------------------------

describe("a boot link's #x= code", () => {
  test("is off the address before the exchange is sent, and signs the tab in", async () => {
    location["hash"] = `#x=${"c".repeat(43)}`;
    respond = (call) =>
      call.path === "/api/v1/auth/exchange"
        ? sealedAnswer(call, "auth.exchange")
        : refusal(404, "x");
    const answer = await boot();
    expect(answer.signedIn).toBe(true);
    const exchange = calls.find((c) => c.path === "/api/v1/auth/exchange");
    expect(exchange).toBeDefined();
    expect(exchange?.hashAtSend).toBe("");
    expect((exchange?.body as { code: string }).code).toBe("c".repeat(43));
    expect(storage.get("hangar.session")).toBe(SESSION);
    expect(location["hash"]).toBe("#/");
    // The new device key is kept, non-extractable.
    const record = idb.stores.get("device")?.get("current") as { id: string; key: CryptoKey };
    expect(record.id).toBe("dev_01JD0000000000000000000000");
    expect(record.key.extractable).toBe(false);
  });
});

describe("a tab an earlier release left holding Home's own key", () => {
  test("trades it once for a boot link, and deletes it", async () => {
    storage.set("hangar.token", "legacy-key");
    location["hash"] = "#/h/hrn_0123456789abcdef/runs";
    respond = (call) =>
      call.path === "/api/boot-ticket" ? ok({ bootPath: BOOT_PATH }) : refusal(404, "x");
    const answer = await boot();
    expect(answer).toEqual({ signedIn: false, navigating: true });
    const traded = calls.filter((c) => c.path === "/api/boot-ticket");
    expect(traded.length).toBe(1);
    expect(traded[0]?.auth).toBe("Bearer legacy-key");
    expect(storage.has("hangar.token")).toBe(false);
    expect(navigatedTo).toEqual([BOOT_PATH]);
    // The screen it was on comes back after the link.
    expect(storage.get("hangar.return")).toBe("#/h/hrn_0123456789abcdef/runs");
  });

  test("deletes it when Home refuses it too, and shows the screen", async () => {
    storage.set("hangar.token", "legacy-key");
    respond = (call) =>
      call.path === "/api/boot-ticket"
        ? refusal(401, "bootstrap_not_accepted_here")
        : call.path === "/api/v1/auth/challenge"
          ? ok({ nonce: "n", expiresAt: "2026-11-11T00:01:00.000Z" })
          : refusal(404, "x");
    const answer = await boot();
    expect(answer.signedIn).toBe(false);
    expect(calls.filter((c) => c.path === "/api/boot-ticket").length).toBe(1);
    expect(storage.has("hangar.token")).toBe(false);
    expect(navigatedTo).toEqual([]);
  });
});

describe("an old #t= link, which carried Home's own key in the address", () => {
  test("is off the address before the first request, traded once, and never stored", async () => {
    const key = "ab".repeat(32);
    location["hash"] = `#t=${key}`;
    respond = (call) =>
      call.path === "/api/boot-ticket" ? ok({ bootPath: BOOT_PATH }) : refusal(404, "x");
    const answer = await boot();
    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) expect(call.hashAtSend).not.toContain(key);
    expect(location["hash"]).toBe("#/");
    const traded = calls.filter((c) => c.path === "/api/boot-ticket");
    expect(traded.length).toBe(1);
    expect(traded[0]?.auth).toBe(`Bearer ${key}`);
    expect(answer).toEqual({ signedIn: false, navigating: true });
    expect(navigatedTo).toEqual([BOOT_PATH]);
    for (const value of storage.values()) expect(value).not.toContain(key);
  });

  test("a tab that already has a session drops the key without sending it", async () => {
    const key = "cd".repeat(32);
    storage.set("hangar.session", SESSION);
    location["hash"] = `#t=${key}`;
    expect((await boot()).signedIn).toBe(true);
    expect(location["hash"]).toBe("#/");
    expect(calls).toEqual([]);
    for (const value of storage.values()) expect(value).not.toContain(key);
  });
});

describe("a Home that answers without a credential", () => {
  test("behind a trusted proxy that vouched for this person, the tab is signed in", async () => {
    respond = (call) =>
      call.path === "/api/version" && call.auth === null
        ? ok({ hangar: "0.9.0", protocolV: 1 })
        : call.path === "/api/v1/auth/challenge"
          ? ok({ nonce: "n", expiresAt: "2026-11-11T00:01:00.000Z" })
          : refusal(401, "no_credential");
    expect(await boot()).toEqual({ signedIn: true });
    const probe = calls.find((c) => c.path === "/api/version");
    expect(probe?.auth).toBeNull();
  });

  test("one that refuses it shows the sign-in screen", async () => {
    respond = (call) =>
      call.path === "/api/v1/auth/challenge"
        ? ok({ nonce: "n", expiresAt: "2026-11-11T00:01:00.000Z" })
        : refusal(401, "no_credential");
    expect((await boot()).signedIn).toBe(false);
    expect(calls.some((c) => c.path === "/api/version")).toBe(true);
  });
});

describe("two people, one after the other in one tab", () => {
  const ANA = "prn_01jd000000000000000000000a";
  const BEN = "prn_01jd000000000000000000000b";
  const ABOUT = "home/harness/hrn_0123456789abcdef";
  let now = ANA;
  /** Home, for whoever is signed in now. */
  const home: Responder = async (call) => {
    const sealed: Record<string, string> = {
      "/api/v1/auth/exchange": "auth.exchange",
      "/api/v1/auth/accept-invite": "auth.acceptInvite",
      "/api/v1/auth/session": "auth.session",
    };
    const op = sealed[call.path];
    if (op !== undefined) return await sealedAnswer(call, op);
    if (call.path === "/api/v1/auth/challenge") {
      return ok({ nonce: "n", expiresAt: "2026-11-11T00:01:00.000Z" });
    }
    if (call.path === "/api/version") return ok({ hangar: "0.9.0", protocolV: 1 });
    if (call.path === "/api/v1/me") return ok({ principal: { id: now }, grants: [], can: {} });
    if (call.path === "/api/v1") {
      return ok({ operations: [{ id: "me.get", method: "GET", path: "/api/v1/me" }] });
    }
    return refusal(404, "x");
  };
  const wrote = (): void => {
    const turns = [{ question: "ANA-QUESTION", answer: { text: "ANA-ANSWER" } }];
    keepTranscript({ principal: ANA, ref: ABOUT, conversation: "cnv_1", turns });
    keepQuestion(ANA, "ANA-DRAFT");
    for (const key of DRAFTS) stash(key, "ANA-TEXT");
  };
  /** What somebody typed on two pages and did not send. */
  const DRAFTS = [
    draftKey("h/hrn_1/advisor/a1", "comment"),
    draftKey("hrn_1/knowledge", "wiki~bot~-~billing-faq"),
  ];
  const kept = (): string[] => [TRANSCRIPT, QUESTION_DRAFT].filter((key) => storage.has(key));
  const drafts = (): string[] => DRAFTS.filter((key) => storage.has(key));

  beforeEach(async () => {
    resetDiscovery();
    now = ANA;
    respond = home;
    // This browser's key, saved by whoever signed in last here.
    expect((await exchangeCode("c".repeat(43))).ok).toBe(true);
    expect(await personNow()).toBe(ANA);
    wrote();
  });

  // Each as the page takes it; a sign-in screen and the dialog over a page both trade a code.
  const ways: [string, () => Promise<unknown>][] = [
    ["the sign-in screen, or the dialog over a page", () => exchangeCode("d".repeat(43))],
    ["an invite", () => acceptInvite(`chi_${"e".repeat(43)}`, "Ben")],
    [
      "a one-time link",
      () => {
        location["hash"] = `#x=${"f".repeat(43)}`;
        return boot();
      },
    ],
    [
      "this browser's own key, when the tab is loaded again",
      () => {
        storage.delete("hangar.session");
        return boot();
      },
    ],
    [
      "a proxy that vouches for someone else",
      () => {
        storage.delete("hangar.session");
        idb.stores.get("device")?.clear();
        return boot();
      },
    ],
  ];
  for (const [way, comesIn] of ways) {
    test(`by ${way}: nothing of the first one's conversation is left`, async () => {
      now = BEN;
      expect(await comesIn()).toMatchObject(
        way.includes("dialog") || way === "an invite" ? { ok: true } : { signedIn: true },
      );
      // Not shown even before anything is dropped, and then dropped.
      expect(readTranscript(ABOUT, BEN)).toMatchObject({ conversation: null, turns: [] });
      expect(readQuestion(BEN)).toBe("");
      expect(await personNow()).toBe(BEN);
      expect(kept()).toEqual([]);
      expect(drafts()).toEqual([]);
    });

    test(`by ${way}: the same person finds theirs`, async () => {
      await comesIn();
      expect(await personNow()).toBe(ANA);
      expect(readTranscript(ABOUT, ANA).turns).toHaveLength(1);
      expect(readQuestion(ANA)).toBe("ANA-DRAFT");
      expect(drafts()).toEqual(DRAFTS);
    });
  }

  test("by this browser's own key after a 401, without a word", async () => {
    now = BEN;
    expect(await recover()).toBe(true);
    // Nobody knows yet that it is somebody else: nothing is shown.
    expect(DRAFTS.map((key) => restore(key))).toEqual([null, null]);
    expect(await personNow()).toBe(BEN);
    expect(kept()).toEqual([]);
    expect(drafts()).toEqual([]);
  });

  test("after a session ran out, the same person's drafts are shown once Home says it is them", async () => {
    // Later than the last silent sign-in, so this one is tried.
    const later = spyOn(Date, "now").mockReturnValue(Date.now() + 3_600_000);
    expect(await recover()).toBe(true);
    later.mockRestore();
    expect(DRAFTS.map((key) => restore(key))).toEqual([null, null]);
    expect(await personNow()).toBe(ANA);
    expect(DRAFTS.map((key) => restore(key))).toEqual(["ANA-TEXT", "ANA-TEXT"]);
  });

  test("a check that fails shows no draft and deletes none; a later one that answers shows them", async () => {
    const later = spyOn(Date, "now").mockReturnValue(Date.now() + 7_200_000);
    expect(await recover()).toBe(true);
    later.mockRestore();
    respond = () => refusal(503, "unavailable");
    resetDiscovery();
    expect(await personNow()).toBeNull();
    expect(DRAFTS.map((key) => restore(key))).toEqual([null, null]);
    expect(drafts()).toEqual(DRAFTS);
    respond = home;
    resetDiscovery();
    expect(await personNow()).toBe(ANA);
    expect(DRAFTS.map((key) => restore(key))).toEqual(["ANA-TEXT", "ANA-TEXT"]);
  });

  test("a check that failed is no answer: whoever comes next is told apart when one succeeds", async () => {
    let loadedAgain = 0;
    onSomebodyElse(() => {
      loadedAgain += 1;
    });
    try {
      for (const [who, times] of [
        [ANA, 0],
        [BEN, 1],
      ] as const) {
        const later = spyOn(Date, "now").mockReturnValue(Date.now() + 10_800_000 * (times + 1));
        expect(await recover()).toBe(true);
        later.mockRestore();
        now = who;
        respond = () => refusal(503, "unavailable");
        resetDiscovery();
        expect(await personNow()).toBeNull();
        expect([who, loadedAgain]).toEqual([who, 0]);
        respond = home;
        resetDiscovery();
        // Whatever asks next, the page and what was typed on it are compared there.
        expect(await personNow()).toBe(who);
        expect([who, loadedAgain]).toEqual([who, times]);
        expect(drafts()).toEqual(times === 0 ? DRAFTS : []);
      }
    } finally {
      onSomebodyElse(null);
    }
  });

  test("a tab loaded with an ended session signs in before it is drawn, and is not loaded again", async () => {
    let loadedAgain = 0;
    onSomebodyElse(() => {
      loadedAgain += 1;
    });
    try {
      for (const [drawn, times] of [
        [false, 0],
        [true, 1],
      ] as const) {
        // As the page is when it is loaded: nobody is known, and nobody was.
        keepDraftsFor(null, { storage: null });
        waitForPerson({ drawn: false });
        const later = spyOn(Date, "now").mockReturnValue(Date.now() + 36_000_000 * (times + 1));
        expect(await recover({ drawn })).toBe(true);
        later.mockRestore();
        expect(await personNow()).toBe(ANA);
        expect([drawn, loadedAgain]).toEqual([drawn, times]);
        expect(drafts()).toEqual(DRAFTS);
      }
    } finally {
      onSomebodyElse(null);
    }
  });

  test("when Home does not say who it is, nothing is shown, and nobody else's is given up", async () => {
    respond = () => refusal(503, "unavailable");
    resetDiscovery();
    expect(await personNow()).toBeNull();
    expect(readTranscript(ABOUT, null).turns).toEqual([]);
    expect(kept()).toHaveLength(2);
    expect(drafts()).toEqual(DRAFTS);
  });

  test("a Home nobody has joined is one person's; what it kept goes once someone has", async () => {
    const error = { code: "unavailable", reason: "no_members", message: "No members yet." };
    respond = (call) =>
      call.path === "/api/v1/me" ? Response.json({ error }, { status: 503 }) : home(call);
    const at = await personNow();
    expect(at).toBe("home");
    keepQuestion(at, "before anyone joined");
    expect(readQuestion(await personNow())).toBe("before anyone joined");
    respond = home;
    expect(await personNow()).toBe(ANA);
    expect(kept()).toEqual([]);
  });

  test("an entry that names nobody is dropped too", async () => {
    storage.set(TRANSCRIPT, JSON.stringify({ ref: ABOUT, turns: [{ question: "whose?" }] }));
    storage.set(QUESTION_DRAFT, "whose?");
    expect(await personNow()).toBe(ANA);
    expect(kept()).toEqual([]);
  });

  test("signing out clears both", async () => {
    expect(kept()).toHaveLength(2);
    await signOut();
    expect(drafts()).toEqual([]);
    expect(kept()).toEqual([]);
  });

  test("the page asks who it is each time it is signed in, before it draws, and in no other place", () => {
    const app = readFileSync(new URL("../assets/js/app.js", import.meta.url), "utf8");
    // Every way in ends in one of these two.
    for (const name of ["start", "resume"]) {
      expect(app).toMatch(
        new RegExp(`const ${name} = async \\(\\) => \\{[^}]*await meetPerson\\(\\)`),
      );
    }
    // The start draws the shell after the answer. A return draws nothing over another person's
    // page, which is loaded again, and covers the page while nobody can say whose it is.
    // It can sign the tab in by itself, before there is a page to throw away.
    expect(app).toMatch(/onUnauthorized\(meetEnded\);\s*await meetPerson\(\);\s*renderShell\(/);
    expect(app).toMatch(/recover\(\{ drawn \}\)/);
    // What met the ended session is sent again only when that is settled, and for nobody else.
    expect(app).toMatch(/await resumed;\s*if \(leaving\) return false;/);
    expect(app).toMatch(
      /somebodySignedIn\(\);\s*if \(\(await meetPerson\(\)\) === null\) await coverUntilKnown\(\);\s*if \(leaving\) return;/,
    );
    expect(app).toMatch(
      /onSomebodyElse\(\(\) => \{\s*leaving = true;\s*window\.location\.reload\(\);/,
    );
    expect(app.match(/meetPerson\(\)/g)).toHaveLength(3);
    const ends = [...app.matchAll(/onSignedIn: ([^\n]*)/g)].map(([, to]) => to);
    expect(ends).toEqual(["() => {", "start });", "start });"]);
    expect(app).toMatch(
      /onSignedIn: \(\) => \{\s*signInShowing = false;\s*resumed = resume\(\);\s*\}/,
    );
  });
});

describe("a request that meets an ended session", () => {
  afterEach(() => onUnauthorized(null));

  test("is sent once more when the tab signs in again, so the action is not lost", async () => {
    let asked = 0;
    onUnauthorized(() => {
      asked += 1;
      storage.set("hangar.session", SESSION);
      return Promise.resolve(true);
    });
    let seen = 0;
    respond = () => {
      seen += 1;
      return seen === 1 ? refusal(401, "session_expired") : ok({ hangar: "0.9.0" });
    };
    expect(await api.version()).toEqual({ hangar: "0.9.0" });
    expect(asked).toBe(1);
    expect(calls.length).toBe(2);
    expect(calls[1]?.auth).toBe(`Bearer ${SESSION}`);
  });

  test("is refused when signing in again did not work, and is never sent a third time", async () => {
    let asked = 0;
    onUnauthorized(() => {
      asked += 1;
      return asked === 1;
    });
    respond = () => refusal(401, "session_expired");
    const error = await api.version().catch((err: unknown) => err);
    expect(error).toBeInstanceOf(ApiError);
    expect((error as { status: number }).status).toBe(401);
    expect(calls.length).toBe(2);
    expect(asked).toBe(2);
  });
});

describe("a pasted value", () => {
  test("Home's own key is recognised, so it is never sent or stored", () => {
    expect(parseSignInLink("ab".repeat(32))).toEqual({ kind: "key" });
    expect(parseSignInLink(` ${"AB".repeat(32)} `)).toEqual({ kind: "key" });
    expect(calls).toEqual([]);
    expect(storage.size).toBe(0);
    expect(OWN_KEY).toContain("crewhaus hangar open");
  });

  test("a boot link and a #x= link are read; anything else is not a link", () => {
    expect(parseSignInLink(`http://127.0.0.1:4200${BOOT_PATH}`)).toEqual({
      kind: "boot",
      path: BOOT_PATH,
    });
    expect(parseSignInLink(BOOT_PATH)).toEqual({ kind: "boot", path: BOOT_PATH });
    expect(parseSignInLink(`http://localhost:4200/#x=${"d".repeat(43)}`)).toEqual({
      kind: "code",
      code: "d".repeat(43),
    });
    for (const text of ["", "hello", "/boot/xyz", "#t=abc", "https://evil.example.test/#x=a"]) {
      expect(parseSignInLink(text).kind).toBe("invalid");
    }
  });
});

describe("this browser's key", () => {
  async function enrolled(): Promise<void> {
    location["hash"] = `#x=${"c".repeat(43)}`;
    respond = (call) =>
      call.path === "/api/v1/auth/exchange"
        ? sealedAnswer(call, "auth.exchange")
        : refusal(404, "x");
    expect((await boot()).signedIn).toBe(true);
    storage.delete("hangar.session");
    calls = [];
  }

  test("signs a returning tab in, binding its signature to the seal it sends", async () => {
    await enrolled();
    respond = (call) =>
      call.path === "/api/v1/auth/challenge"
        ? ok({ nonce: "nonce-1", expiresAt: "2026-11-11T00:01:00.000Z" })
        : call.path === "/api/v1/auth/session"
          ? sealedAnswer(call, "auth.session")
          : refusal(404, "x");
    expect((await boot()).signedIn).toBe(true);
    const session = calls.find((c) => c.path === "/api/v1/auth/session");
    const body = session?.body as { device: string; nonce: string; signature: string; seal: Jwk };
    expect(body.nonce).toBe("nonce-1");
    expect(body.signature).toMatch(/^[A-Za-z0-9_-]{86}$/);
    expect(storage.get("hangar.session")).toBe(SESSION);
  });

  test("survives a network error, and is deleted when Home says it was withdrawn", async () => {
    await enrolled();
    respond = () => {
      throw new TypeError("network down");
    };
    expect((await boot()).signedIn).toBe(false);
    expect(idb.stores.get("device")?.has("current")).toBe(true);

    respond = (call) =>
      call.path === "/api/v1/auth/challenge"
        ? ok({ nonce: "nonce-2", expiresAt: "2026-11-11T00:01:00.000Z" })
        : call.path === "/api/v1/auth/session"
          ? refusal(401, "device_revoked")
          : refusal(404, "x");
    expect((await boot()).signedIn).toBe(false);
    expect(idb.stores.get("device")?.has("current")).toBe(false);
  });

  test("after signing out, a reload waits to be asked rather than signing straight back in", async () => {
    await enrolled();
    storage.set("hangar.session", SESSION);
    respond = (call) =>
      call.path === "/api/v1/auth/sign-out" ? ok({ signedOut: true }) : refusal(404, "x");
    expect(await signOut()).toBe(true);
    expect(storage.has("hangar.session")).toBe(false);
    expect(idb.stores.get("device")?.has("current")).toBe(true);
    calls = [];
    respond = (call) =>
      call.path === "/api/v1/auth/challenge"
        ? ok({ nonce: "n", expiresAt: "x" })
        : refusal(404, "x");
    expect((await boot()).signedIn).toBe(false);
    expect(calls.some((c) => c.path === "/api/v1/auth/session")).toBe(false);
  });
});

describe("the signed bytes", () => {
  test("canonical JSON sorts keys and drops undefined, as the server's does", () => {
    expect(canonicalJson({ b: 1, a: [true, null, "x"], c: undefined, d: { z: 1, y: 2 } })).toBe(
      '{"a":[true,null,"x"],"b":1,"d":{"y":2,"z":1}}',
    );
  });

  test("a page that is not encrypted is told so", async () => {
    (globalThis as Record<string, unknown>)["isSecureContext"] = false;
    try {
      respond = (call) =>
        call.path === "/api/v1/auth/challenge"
          ? ok({ nonce: "n", expiresAt: "x" })
          : refusal(404, "x");
      const answer = await boot();
      expect(answer).toEqual({ signedIn: false, message: NOT_ENCRYPTED });
    } finally {
      Reflect.deleteProperty(globalThis, "isSecureContext");
    }
  });
});
