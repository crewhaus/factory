/**
 * The assistant's conversations, in memory and nowhere else: a restart ends them all. Each
 * is one member's, through the one credential or session it was opened with, about one
 * object. Anyone else's id, an ended one and one about another object are all the same "this
 * conversation has ended".
 *
 * What is kept of a turn is its question and its answer. The records it read are not: a
 * later turn reads them again, as the member's access then stands.
 *
 * Whether one has ended is decided from the clock when it is used; no timer runs here.
 */
import { mintId } from "@crewhaus/control-contract";
import { type RunContext, createRunContext } from "@crewhaus/run-context";
import type { Caller } from "../access";

export const IDLE_MS = 30 * 60_000;
export const TURNS_MAX = 20;
export const OPEN_PER_MEMBER = 3;
export const OPEN_PER_HOME = 200;

/** One question and what was answered. */
export type Exchange = { readonly question: string; readonly answer: string };

export type Conversation = {
  readonly id: string;
  /** The object it is about. */
  readonly ref: string;
  /** The harness that object is in: everything it reads is there. */
  readonly harness: string;
  /** What entered it, by origin. */
  readonly run: RunContext;
  readonly exchanges: readonly Exchange[];
  /** Questions asked, those that were not answered included. */
  readonly turns: number;
  /** Something that entered it read suspiciously and was kept. It stays marked. */
  readonly suspicious: boolean;
};

type Held = {
  -readonly [K in keyof Conversation]: Conversation[K];
} & { exchanges: Exchange[]; readonly member: string; readonly through: string; at: number };

export type Conversations = {
  /**
   * Take the member's one turn, or `undefined` while another of theirs runs: each question
   * is counted before the next one starts. The answer gives it back.
   */
  begin(caller: Caller): (() => void) | undefined;
  open(caller: Caller, about: { readonly ref: string; readonly harness: string }): Conversation;
  /** The caller's own open conversation about this object, or `undefined`. */
  find(caller: Caller, id: string, ref: string): Conversation | undefined;
  /** Count a question the model was asked; its number, from 1. */
  start(id: string): number;
  /** Keep an answered turn. */
  settle(id: string, turn: { readonly exchange?: Exchange; readonly suspicious: boolean }): void;
  /** How many are held, the ended ones no use has cleared included. */
  size(): number;
};

/** The credential or session a caller came through: another one of theirs has its own conversations. */
function throughOf(caller: Caller): string {
  const credential =
    caller.actor !== null && "credential" in caller.actor ? caller.actor.credential : undefined;
  return JSON.stringify([caller.via, credential ?? null, caller.sessionRef ?? null]);
}

export function createConversations(now: () => number): Conversations {
  const held = new Map<string, Held>();
  const running = new Set<string>();
  const ended = (one: Held): boolean => {
    const idle = now() - one.at;
    return idle >= IDLE_MS || idle < 0 || one.turns >= TURNS_MAX;
  };
  const clear = (): void => {
    for (const [id, one] of held) if (ended(one)) held.delete(id);
  };
  /** End the ones used longest ago, until fewer than `max` of these are left. */
  const makeRoom = (of: () => Held[], max: number): void => {
    const list = of().sort((a, b) => a.at - b.at);
    for (const one of list.slice(0, Math.max(0, list.length - max + 1))) held.delete(one.id);
  };
  return {
    begin(caller) {
      const member = caller.principal;
      if (running.has(member)) return undefined;
      running.add(member);
      return () => void running.delete(member);
    },
    open(caller, about) {
      clear();
      const member = caller.principal;
      makeRoom(() => [...held.values()].filter((one) => one.member === member), OPEN_PER_MEMBER);
      makeRoom(() => [...held.values()], OPEN_PER_HOME);
      const one: Held = {
        id: mintId("cnv"),
        ref: about.ref,
        harness: about.harness,
        run: createRunContext(),
        exchanges: [],
        turns: 0,
        suspicious: false,
        member,
        through: throughOf(caller),
        at: now(),
      };
      held.set(one.id, one);
      return one;
    },
    find(caller, id, ref) {
      const one = held.get(id);
      if (
        one === undefined ||
        one.member !== caller.principal ||
        one.through !== throughOf(caller) ||
        one.ref !== ref
      ) {
        return undefined;
      }
      if (ended(one)) {
        held.delete(id);
        return undefined;
      }
      return one;
    },
    start(id) {
      const one = held.get(id);
      if (one === undefined) return 1;
      one.turns += 1;
      one.at = now();
      return one.turns;
    },
    settle(id, turn) {
      const one = held.get(id);
      if (one === undefined) return;
      one.at = now();
      if (turn.exchange !== undefined) one.exchanges.push(turn.exchange);
      if (turn.suspicious) one.suspicious = true;
    },
    size: () => held.size,
  };
}
