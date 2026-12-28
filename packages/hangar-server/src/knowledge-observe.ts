/**
 * What only Home can see of a command whose outcome nobody saw: its own search index, its
 * settings, and what a harness keeps in Thredz. The control service asks through
 * `ControlDeps.observeExternal`; it reads nothing here itself.
 *
 * - An article's new version says which command wrote it, in its edit message.
 * - What Thredz keeps no name for is compared as it is now with what was asked: an article in
 *   the trash, its checked mark, a record's fields.
 * - A workspace that does not answer, and a state that anything else could have left, is
 *   `unknown`. `not-done` waits until a request still on its way would have landed.
 * - Thredz is asked about one command less and less often, and not at all after a day: what
 *   nobody can tell by then stays `unknown`.
 */
import {
  type CommandReceipt,
  type KnowledgeSignalsRequest,
  parseRef,
} from "@crewhaus/control-contract";
import { type KnowledgeIdParts, parseKnowledgeId } from "@crewhaus/control-contract/knowledge";
import { readDigestKey } from "@crewhaus/control-records";
import {
  type Reconciliation,
  askedRequest,
  harnessNames,
  harnessOfTarget,
} from "@crewhaus/control-service";
import { Shard } from "@crewhaus/knowledge-index";
import type { AssistantSettings } from "./settings";
import { arrayFrom, asRecord, callThredz, resolveThredzIdentity, stringField } from "./thredz";
import type { ThredzPort } from "./thredz-index";
import {
  type ThredzPlace,
  fieldDigest,
  oneOf,
  placeIn,
  placeOf,
  readArticle,
} from "./thredz-items";

/** How long a write that was not answered may still land. */
const LANDING_MS = 60_000;
/** The shortest wait between two looks at one command. */
const LOOK_AGAIN_MS = 30_000;
/** How long after it was accepted a command is looked for. */
const LOOK_FOR_MS = 24 * 60 * 60_000;
/** How many of an article's versions a checked mark is looked for at. */
const VERSIONS = 200;

export type ObserverDeps = {
  readonly hangarRoot: string;
  /** The live directory of a registered harness. */
  readonly harnessDirOf: (hrn: string) => string | undefined;
  /** A harness's short name, which a request may have named it by. */
  readonly slugOf: (hrn: string) => string | undefined;
  /** Absent: nothing in Thredz is looked at. */
  readonly thredz?: ThredzPort;
  /** The assistant's setting as Home's file holds it; `undefined` while it is off. */
  readonly assistant?: () => AssistantSettings | undefined;
  readonly now: () => number;
};

type Subject = {
  readonly harness: string;
  readonly dir: string;
  /** The item's id, as the receipt names it. */
  readonly id: string;
  readonly parts: KnowledgeIdParts;
};

function subjectOf(receipt: CommandReceipt, deps: ObserverDeps): Subject | undefined {
  const ref = parseRef(receipt.target);
  if ("error" in ref || ref.kind !== "knowledge") return undefined;
  const dir = deps.harnessDirOf(ref.scope);
  const parts = parseKnowledgeId(ref.id);
  return dir === undefined || parts === undefined
    ? undefined
    : { harness: ref.scope, dir, id: ref.id, parts };
}

/** An index built since the command was accepted is what it asked for. */
function reindexed(receipt: CommandReceipt, deps: ObserverDeps): Reconciliation {
  const hrn = harnessOfTarget(receipt.target);
  const dir = hrn === undefined ? undefined : deps.harnessDirOf(hrn);
  if (hrn === undefined || dir === undefined) return "unknown";
  const asOf = Shard.open(deps.hangarRoot, hrn, dir)?.meta.asOf;
  return asOf !== undefined && Date.parse(asOf) >= Date.parse(receipt.acceptedAt)
    ? "done"
    : "unknown";
}

/** Nothing of a command is there: it did not happen, once it can no longer be on its way. */
const notThere = (receipt: CommandReceipt, deps: ObserverDeps): Reconciliation =>
  deps.now() - Date.parse(receipt.acceptedAt) > LANDING_MS ? "not-done" : "unknown";

/** Where a receipt's item is in Thredz. An article sent there is named by its local id. */
function thereOf(
  receipt: CommandReceipt,
  { harness, dir, parts }: Subject,
  port: ThredzPort,
): ThredzPlace | undefined {
  const ctx = port.contextOf({ id: harness, dir });
  if (receipt.kind !== "knowledge.thredz.save") {
    const place = placeOf(ctx, parts);
    return typeof place === "string" || "keyless" in place ? undefined : place;
  }
  const identity = resolveThredzIdentity(ctx);
  return identity === undefined || identity.session === null || parts.store !== "wiki"
    ? undefined
    : placeIn({ ...identity, session: identity.session }, "wiki", parts.localId);
}

/** A version of an article whose edit message names the command. */
async function versioned(
  receipt: CommandReceipt,
  place: ThredzPlace,
  deps: ObserverDeps,
): Promise<Reconciliation> {
  const result = await callThredz(place.session, "GET", `${place.path}/versions`, {
    query: place.query,
  });
  // An article that is not there was never sent, or is gone since.
  if (result.status === 404) {
    return receipt.kind === "knowledge.thredz.save" ? notThere(receipt, deps) : "unknown";
  }
  if (!result.ok) return "unknown";
  const versions = arrayFrom(result.data, "versions").map(asRecord);
  if (versions.length === 0) return "unknown";
  const wrote = versions.some(
    (version) => stringField(version["editMessage"])?.includes(receipt.id) === true,
  );
  return wrote ? "done" : notThere(receipt, deps);
}

async function trashed(
  receipt: CommandReceipt,
  place: ThredzPlace,
  deps: ObserverDeps,
): Promise<Reconciliation> {
  const read = await readArticle(place);
  if ("refused" in read) return "unknown";
  const inTrash = read.article === undefined;
  return inTrash === (receipt.kind === "knowledge.thredz.trash") ? "done" : notThere(receipt, deps);
}

/** A checked mark or a confidence that is what was asked for, at any version it can have been. */
async function signalled(
  receipt: CommandReceipt,
  { harness, dir, id }: Subject,
  place: ThredzPlace,
  deps: ObserverDeps,
): Promise<Reconciliation> {
  const read = await readArticle(place);
  if ("refused" in read || read.article === undefined) return "unknown";
  const { verified, confidence, version } = read.article;
  const now: readonly Omit<KnowledgeSignalsRequest, "expectVersion">[] = [
    { verified },
    ...(confidence !== null ? [{ confidence }, { verified, confidence }] : []),
  ];
  const requests = function* () {
    for (let n = version; n >= 1 && version - n < VERSIONS; n -= 1) {
      for (const h of harnessNames(harness, deps.slugOf(harness))) {
        for (const body of now) {
          yield { params: { h, item: id }, body: { ...body, expectVersion: n } };
        }
      }
    }
  };
  const at = { ledger: { harness: dir }, hangarRoot: deps.hangarRoot };
  return (await askedRequest(receipt, at, requests())) !== undefined ? "done" : "unknown";
}

/** A record that has every field its receipt keeps a digest of. */
async function revised(
  receipt: CommandReceipt,
  { dir }: Subject,
  place: ThredzPlace,
): Promise<Reconciliation> {
  const asked = (receipt.effects ?? []).flatMap(({ kind, observed }) =>
    kind === "field" && observed !== undefined ? [observed] : [],
  );
  const key = await readDigestKey(dir);
  if (asked.length === 0 || key.state !== "present") return "unknown";
  const result = await callThredz(place.session, "GET", place.path);
  if (!result.ok) return "unknown";
  const record = oneOf(result.data, "record");
  const fields = Object.entries({
    ...asRecord(record["customFields"]),
    title: record["title"],
    status: record["status"],
  });
  const there = new Set(
    await Promise.all(
      fields.flatMap(([name, value]) =>
        value === undefined ? [] : [fieldDigest(key.hmac, name, value)],
      ),
    ),
  );
  return asked.every((digest) => there.has(digest)) ? "done" : "unknown";
}

/** The setting is what was asked for. */
async function indexSet(receipt: CommandReceipt, deps: ObserverDeps): Promise<Reconciliation> {
  if (deps.thredz === undefined) return "unknown";
  const now = [{ body: { enabled: deps.thredz.indexed() } }];
  const at = { ledger: "workspace", hangarRoot: deps.hangarRoot } as const;
  return (await askedRequest(receipt, at, now)) !== undefined ? "done" : "unknown";
}

/** Every request that leaves the assistant's setting as it is now. */
function* assistantRequests(stored: AssistantSettings | undefined) {
  if (stored === undefined) {
    yield { body: { enabled: false } };
    return;
  }
  const { connection: provider, dailyCapUsd, dailyCapAnswers } = stored;
  for (const on of [{ enabled: true, provider }, {}]) {
    for (const usd of [{}, { dailyCapUsd }]) {
      for (const answers of [{}, { dailyCapAnswers }]) {
        yield { body: { ...on, ...usd, ...answers } };
      }
    }
  }
}

/** The assistant is set up as was asked for. */
async function assistantSet(receipt: CommandReceipt, deps: ObserverDeps): Promise<Reconciliation> {
  if (deps.assistant === undefined) return "unknown";
  const at = { ledger: "workspace", hangarRoot: deps.hangarRoot } as const;
  const asked = await askedRequest(receipt, at, assistantRequests(deps.assistant()));
  return asked !== undefined ? "done" : "unknown";
}

/** What Thredz says of a command that may have reached it. */
async function askThredz(receipt: CommandReceipt, deps: ObserverDeps): Promise<Reconciliation> {
  const at = subjectOf(receipt, deps);
  const place =
    at === undefined || deps.thredz === undefined ? undefined : thereOf(receipt, at, deps.thredz);
  if (at === undefined || place === undefined) return "unknown";
  switch (receipt.kind) {
    case "knowledge.wiki.revise":
    case "knowledge.wiki.archive":
    case "knowledge.wiki.rollback":
    case "knowledge.thredz.save":
      return await versioned(receipt, place, deps);
    case "knowledge.thredz.trash":
    case "knowledge.thredz.untrash":
      return await trashed(receipt, place, deps);
    case "knowledge.wiki.signals":
      return await signalled(receipt, at, place, deps);
    case "knowledge.records.revise":
      return await revised(receipt, at, place);
    default:
      return "unknown";
  }
}

/** Home's answer for the kinds whose effect it alone can see. */
export function homeObserver(
  deps: ObserverDeps,
): (receipt: CommandReceipt) => Promise<Reconciliation> {
  /** When each command still unknown is looked at next. */
  const next = new Map<string, number>();
  return async (receipt) => {
    if (receipt.kind === "knowledge.reindex") return reindexed(receipt, deps);
    if (receipt.kind === "knowledge.thredz.index") return await indexSet(receipt, deps);
    if (receipt.kind === "assistant.settings.set") return await assistantSet(receipt, deps);
    const age = deps.now() - Date.parse(receipt.acceptedAt);
    if (age > LOOK_FOR_MS || deps.now() < (next.get(receipt.id) ?? 0)) return "unknown";
    const answer = await askThredz(receipt, deps);
    if (answer === "unknown") {
      next.set(receipt.id, deps.now() + Math.max(LOOK_AGAIN_MS, age));
    } else next.delete(receipt.id);
    return answer;
  };
}
