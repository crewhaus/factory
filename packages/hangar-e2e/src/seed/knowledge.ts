/**
 * What the Knowledge pages show, planted through the stores that own it: a fact with a
 * conversation behind it, a corrected one and its successor, one marked personal, an article
 * with three versions, a plan with one proven step, which runs used what, and one record of a
 * run that kept its wiki here because Thredz could not be reached.
 *
 * The stores mint their own ids, so every id is answered here and none is guessed by a journey.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createContinuityStore } from "@crewhaus/continuity-store";
import { mintRunId } from "@crewhaus/control-contract";
import { append, controlPaths, ensureDigestKey, harnessLedger } from "@crewhaus/control-records";
import { itemDigest } from "@crewhaus/knowledge-index";
import { createMemoryStore } from "@crewhaus/memory-store";
import { createWikiStore } from "@crewhaus/wiki-store";

/** What the seed planted, each by its item id. */
export type KnowledgeSeed = {
  /** A fact a conversation left, used by a run. */
  readonly fact: string;
  readonly factText: string;
  /** The fact that was corrected, and the one in its place. */
  readonly corrected: string;
  readonly successor: string;
  /** The personal fact's own id. Home lists it by another one. */
  readonly personalEntry: string;
  /** The words of the personal fact that are nowhere else. */
  readonly personalMarker: string;
  /** An article with three versions, and its name. */
  readonly article: string;
  readonly articleSlug: string;
  readonly plan: string;
  /** The run that used the fact and the article's first version. */
  readonly run: string;
};

const DAY_MS = 86_400_000;
export const ARTICLE_TEXTS = [
  "Refunds are answered within a week.",
  "Refunds are answered within three days.",
  "Refunds are answered within one day.",
] as const;

/** Plant it in one harness. `run` is a run with records, when the fleet has one. */
export async function seedKnowledge(
  harnessDir: string,
  opts: {
    readonly specName: string;
    readonly session: string;
    readonly run?: string | undefined;
    readonly now: number;
  },
): Promise<KnowledgeSeed> {
  const { specName, session, now } = opts;
  const state = (area: string): string => join(harnessDir, ".crewhaus", area);
  const on = (daysAgo: number) => (): Date => new Date(now - daysAgo * DAY_MS);
  const factId = (id: string): string => `facts~${specName}~-~${id}`;
  const memory = (daysAgo: number) =>
    createMemoryStore({ specName, rootDir: state("memories"), now: on(daysAgo) });

  const factText = "Refunds over five hundred dollars need a second approval.";
  const fact = await memory(40).remember(factText, ["billing"], {
    provenance: { sessionId: session, evidence: ["tu_1"] },
  });
  const old = await memory(50).remember("The office closes at five.", ["hours"]);
  const { successor } = await memory(10).supersede(old.id, "The office closes at six.", {
    reason: "The hours changed in spring.",
    author: { kind: "operator", via: "cli" },
  });
  // Built from parts, so a search of the sources for it finds nothing.
  const personalMarker = ["allergic", "to", "walnuts", "e2e"].join("-");
  const personal = await memory(5).remember(`The customer on line two is ${personalMarker}.`);
  await memory(4).annotate(personal.id, { category: "person" });

  const articleSlug = "billing-faq";
  const title = "Billing questions";
  for (const [i, body] of ARTICLE_TEXTS.entries()) {
    // The last one while Thredz was away, as the record below says.
    const wiki = createWikiStore({
      specName,
      rootDir: state("wiki"),
      now: on([45, 20, 0][i] ?? 0),
    });
    await wiki.write({
      slug: articleSlug,
      title,
      body: `${body}\n`,
      tags: ["billing"],
      // The first as the harness wrote it, the others by a person.
      ...(i > 0 ? { expectedVersion: i, author: { kind: "operator", via: "cli" } as const } : {}),
    });
  }
  const marker = join(harnessDir, controlPaths(harnessDir).knowledgeBackendsFile);
  mkdirSync(dirname(marker), { recursive: true });
  const fellBack = {
    v: 1,
    at: new Date(now - DAY_MS).toISOString(),
    spec: specName,
    tier: "wiki",
    declared: "thredz",
    effective: "local",
  };
  writeFileSync(marker, `${JSON.stringify(fellBack)}\n`);

  const working = createContinuityStore({ specName, rootDir: state("state"), now: on(1) });
  const plan = await working.createPlan({
    title: "Answer the billing backlog",
    steps: ["Read the open questions", "Write the answers"],
  });
  await working.proveStep(plan.id, 1, [{ sessionId: session, toolUseId: "tu_1" }], {
    verification: "unverified",
  });

  const run = opts.run ?? mintRunId({ now: now - DAY_MS });
  const later = mintRunId({ now: now - DAY_MS / 2 });
  const key = await ensureDigestKey(harnessDir);
  if (key.state !== "present") throw new Error(`the digest key of ${specName}: ${key.reason}`);
  const ledger = harnessLedger(harnessDir, { dir: controlPaths(harnessDir).knowledgeUsageDir });
  for (const [by, ago, ref, more] of [
    [run, 1, { store: "fact", localId: fact.id }, { via: "recall" }],
    [run, 1, { store: "wiki", localId: articleSlug }, { via: "tool", tool: "WikiGet", version: 1 }],
    [later, 0.5, { store: "fact", localId: fact.id }, { via: "recall" }],
  ] as const) {
    const record = { backend: "local", spec: specName, ...ref } as const;
    const written = append(ledger, {
      v: 1,
      at: new Date(now - ago * DAY_MS).toISOString(),
      run: by,
      session,
      item: await itemDigest(key.hmac, record),
      store: ref.store,
      backend: "local",
      status: "included",
      ...more,
    });
    if (!written.ok) throw new Error(`the usage log of ${specName}: ${written.reason}`);
  }

  return {
    fact: factId(fact.id),
    factText,
    corrected: factId(old.id),
    successor: factId(successor.id),
    personalEntry: personal.id,
    personalMarker,
    article: `wiki~${specName}~-~${articleSlug}`,
    articleSlug,
    plan: `plans~${specName}~-~${plan.id}`,
    run,
  };
}
