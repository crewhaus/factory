/**
 * The assistant's conversations: whose each is, when it ends, how many are kept, and one
 * question at a time.
 */
import { describe, expect, test } from "bun:test";
import { mintId } from "@crewhaus/control-contract";
import type { Caller } from "../access";
import {
  IDLE_MS,
  OPEN_PER_HOME,
  OPEN_PER_MEMBER,
  TURNS_MAX,
  createConversations,
} from "./conversations";

const HARNESS = "hrn_00000000000000a1";
const about = { ref: `home/harness/${HARNESS}`, harness: HARNESS };

const member = (credential = mintId("crd"), principal = mintId("prn")): Caller => ({
  principal,
  actor: { principal, credential },
  via: "personal",
});

function clock() {
  const state = { at: 1_000_000 };
  const pass = (ms: number): void => {
    state.at += ms;
  };
  return { now: () => state.at, pass };
}

describe("whose a conversation is", () => {
  test("the member's, through the credential it was opened with, about its object", () => {
    const all = createConversations(clock().now);
    const ana = member();
    const { id } = all.open(ana, about);
    expect(all.find(ana, id, about.ref)?.id).toBe(id);
    expect(all.find(member(), id, about.ref)).toBeUndefined();
    // The same member with another token, or signed in through a browser.
    expect(all.find(member(mintId("crd"), ana.principal), id, about.ref)).toBeUndefined();
    const session: Caller = {
      principal: ana.principal,
      actor: { principal: ana.principal },
      via: "session",
      sessionRef: mintId("crd"),
    };
    expect(all.find(session, id, about.ref)).toBeUndefined();
    const other = all.open(session, about);
    expect(
      all.find({ ...session, sessionRef: mintId("crd") }, other.id, about.ref),
    ).toBeUndefined();
    expect(all.find(session, other.id, about.ref)?.id).toBe(other.id);
    expect(all.find(ana, id, `${HARNESS}/run/${mintId("run")}`)).toBeUndefined();
    expect(all.find(ana, mintId("cnv"), about.ref)).toBeUndefined();
  });
});

describe("a plan that waits", () => {
  const plan = (number: number, digest = "a".repeat(64)) => ({
    plan: number,
    digest,
    rule: mintId("rule"),
    revision: 1,
    operations: [],
  });

  test("is taken once, by its number and digest; what was taken stays recognizable", () => {
    const all = createConversations(clock().now);
    const ana = member();
    const { id } = all.open(ana, about);
    const one = plan(all.start(id));
    all.hold(id, one);
    expect(all.take(id, 2, one.digest)).toBeUndefined();
    expect(all.take(id, 1, "b".repeat(64))).toBeUndefined();
    expect(all.take(mintId("cnv"), 1, one.digest)).toBeUndefined();
    expect(all.findOwn(ana, id)?.plan).toEqual(one);
    expect(all.take(id, 1, one.digest)).toEqual(one);
    expect(all.take(id, 1, one.digest)).toBeUndefined();
    expect(all.findOwn(ana, id)).toMatchObject({ taken: one });
    expect(all.findOwn(ana, id)?.plan).toBeUndefined();
  });

  test("the next question drops it, and so does the conversation's end", () => {
    const { now, pass } = clock();
    const all = createConversations(now);
    const ana = member();
    const { id } = all.open(ana, about);
    const one = plan(all.start(id));
    all.hold(id, one);
    all.start(id);
    expect(all.take(id, 1, one.digest)).toBeUndefined();
    all.hold(id, plan(2));
    pass(IDLE_MS);
    expect(all.findOwn(ana, id)).toBeUndefined();
    // Kept with no conversation, it is kept nowhere.
    all.hold(id, plan(2));
    expect(all.take(id, 2, one.digest)).toBeUndefined();
  });

  test("a conversation is found by its id alone only by whoever opened it, the way they did", () => {
    const all = createConversations(clock().now);
    const ana = member();
    const { id } = all.open(ana, about);
    expect(all.findOwn(ana, id)?.ref).toBe(about.ref);
    expect(all.findOwn(member(), id)).toBeUndefined();
    expect(all.findOwn(member(mintId("crd"), ana.principal), id)).toBeUndefined();
  });
});

describe("when it ends", () => {
  test("after half an hour of nothing, counted from its last question", () => {
    const time = clock();
    const all = createConversations(time.now);
    const ana = member();
    const { id } = all.open(ana, about);
    time.pass(IDLE_MS - 1);
    expect(all.find(ana, id, about.ref)).toBeDefined();
    all.start(id);
    time.pass(IDLE_MS - 1);
    expect(all.find(ana, id, about.ref)).toBeDefined();
    time.pass(1);
    expect(all.find(ana, id, about.ref)).toBeUndefined();
    expect(all.size()).toBe(0);
  });

  test("a clock that was set back ends it too", () => {
    const time = clock();
    const all = createConversations(time.now);
    const ana = member();
    const { id } = all.open(ana, about);
    time.pass(-1);
    expect(all.find(ana, id, about.ref)).toBeUndefined();
  });

  test("after its last question", () => {
    const all = createConversations(clock().now);
    const ana = member();
    const { id } = all.open(ana, about);
    for (let i = 1; i <= TURNS_MAX; i += 1) {
      expect(all.find(ana, id, about.ref)).toBeDefined();
      expect(all.start(id)).toBe(i);
    }
    expect(all.find(ana, id, about.ref)).toBeUndefined();
  });

  test("the one used longest ago, past what a member and a Home keep open", () => {
    const time = clock();
    const all = createConversations(time.now);
    const ana = member();
    const ids = Array.from({ length: OPEN_PER_MEMBER + 1 }, () => {
      time.pass(1);
      return all.open(ana, about).id;
    });
    expect(ids.map((id) => all.find(ana, id, about.ref) !== undefined)).toEqual([
      false,
      ...Array(OPEN_PER_MEMBER).fill(true),
    ]);
    const others = Array.from({ length: OPEN_PER_HOME }, () => {
      time.pass(1);
      const caller = member();
      return { caller, id: all.open(caller, about).id };
    });
    expect(all.size()).toBe(OPEN_PER_HOME);
    expect(ids.some((id) => all.find(ana, id, about.ref) !== undefined)).toBe(false);
    expect(others.every(({ caller, id }) => all.find(caller, id, about.ref) !== undefined)).toBe(
      true,
    );
  });
});

describe("a turn", () => {
  test("one at a time for a member, whatever they came through", () => {
    const all = createConversations(clock().now);
    const ana = member();
    const done = all.begin(ana);
    expect(done).toBeDefined();
    expect(all.begin(member(mintId("crd"), ana.principal))).toBeUndefined();
    expect(all.begin(member())).toBeDefined();
    done?.();
    expect(all.begin(ana)).toBeDefined();
  });

  test("a mark stays, and only an answered question is kept", () => {
    const all = createConversations(clock().now);
    const ana = member();
    const one = all.open(ana, about);
    all.settle(one.id, { exchange: { question: "q", answer: "a" }, suspicious: true });
    all.settle(one.id, { suspicious: false });
    expect(one.suspicious).toBe(true);
    expect(one.exchanges).toEqual([{ question: "q", answer: "a" }]);
  });
});
