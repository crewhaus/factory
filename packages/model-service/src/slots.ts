/**
 * `@crewhaus/model-service/slots`: the one check of a harness's data path
 * against a conversation's processing rule, used at compile time (a spec's
 * `people.processing: local-only`), when a grant is made ("Only this
 * computer" is offered only when every place is on this computer; "Only these
 * services" must cover every remote place) and when a harness boots (with the
 * `--model` override, the injection classifier's model and the environment's
 * base-URL overrides added).
 *
 * Light on purpose: it imports the IR's data-path walk and run-context's pure
 * host helpers, never this package's `.` (which loads the runtime).
 */
import { type DataPathEntry, type DataPathManifest, modelDataPath } from "@crewhaus/ir/slots";
import {
  type FenceEndpoint,
  type LocalityFence,
  endpointLocality,
  endpointOfUrl,
  fenceRefusal,
  googleEndpointOf,
  withProxies,
} from "@crewhaus/run-context/hosts";

/** A harness's posture (`people.processing`) or a grant's own rule. */
export type PeopleProcessing = "any" | "local-only" | LocalityFence;

/** What {@link fenceFor} decides. */
export type FenceDecision = {
  /** The fence a conversation arms; `undefined` when nothing limits it. */
  readonly fence: LocalityFence | undefined;
  /** Every place that would carry the conversation's content outside the fence. */
  readonly refused: readonly DataPathEntry[];
  /** Whether "Only this computer" can be offered: every content-carrying place is local. */
  readonly allLocal: boolean;
};

/**
 * The places that carry a conversation's content without a tool call: the
 * models, the embedders, federated peers and the trace exporter. MCP servers
 * and Thredz are reached only through a tool call, which the run-time sink
 * check decides one call at a time.
 */
export function carriesContent(entry: DataPathEntry): boolean {
  return entry.kind !== "tool";
}

/** The fence a processing rule arms. `any` arms none. */
export function fenceOf(processing: PeopleProcessing): LocalityFence | undefined {
  if (processing === "any") return undefined;
  if (processing === "local-only") return { mode: "this-computer" };
  return processing;
}

/**
 * Check `manifest` against `processing`: the fence it arms, every
 * content-carrying place outside it, and whether every such place is local.
 * Pure: the same answer at compile time, grant time and boot.
 */
export function fenceFor(processing: PeopleProcessing, manifest: DataPathManifest): FenceDecision {
  const fence = fenceOf(processing);
  const content = manifest.entries.filter(carriesContent);
  const refused =
    fence === undefined ? [] : content.filter((entry) => fenceRefusal(fence, entry) !== undefined);
  return {
    fence,
    refused,
    allLocal: content.every((entry) => entry.locality === "loopback"),
  };
}

/** The boot-time inputs that move where a harness's requests go. */
export type BootDataPathInputs = {
  /** `crewhaus run --model <m>`: replaces the agent's model and drops its roster. */
  readonly modelOverride?: string;
  /** `CREWHAUS_PI_CLASSIFIER_MODEL`, the injection classifier's model. */
  readonly classifierModel?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
};

/**
 * The environment variable that moves each provider's endpoint, with the provider it moves;
 * of two for one provider, the later row wins. Gemini and Vertex AI are `googleEndpointOf`'s.
 */
const BASE_URL_OVERRIDES: ReadonlyArray<readonly [provider: string, name: string]> = [
  ["anthropic", "ANTHROPIC_BASE_URL"],
  ["openai", "OPENAI_BASE_URL"],
  ["azure", "AZURE_OPENAI_ENDPOINT"],
  ["bedrock", "AWS_ENDPOINT_URL"],
  ["bedrock", "AWS_ENDPOINT_URL_BEDROCK_RUNTIME"],
];

/** `entry` at `at`, with nothing of where it was before. */
function movedTo(entry: DataPathEntry, at: FenceEndpoint): DataPathEntry {
  return {
    kind: entry.kind,
    label: entry.label,
    ...(entry.family !== undefined ? { family: entry.family } : {}),
    ...at,
    locality: endpointLocality(at),
  };
}

/**
 * `manifest` as a booting harness sees it: a `--model` override replaces
 * the agent's model slots (a pool, tiers and failovers are dropped with it),
 * the injection classifier's model is added, a base-URL override in the
 * environment moves its provider's entries to the URL's host, a Gemini or
 * Vertex AI entry goes where the environment sends its own client, and every
 * entry carries the proxies its requests are judged by (`proxiesOf`).
 */
export function withBootInputs(
  manifest: DataPathManifest,
  inputs: BootDataPathInputs,
): DataPathManifest {
  const env = inputs.env ?? {};
  let entries = [...manifest.entries];
  if (inputs.modelOverride !== undefined && inputs.modelOverride !== "") {
    entries = entries.filter((e) => !(e.kind === "model" && /^agent\.model/.test(e.label)));
    entries.unshift(modelDataPath(inputs.modelOverride, "--model"));
  }
  if (inputs.classifierModel !== undefined && inputs.classifierModel !== "") {
    entries.push(modelDataPath(inputs.classifierModel, "CREWHAUS_PI_CLASSIFIER_MODEL"));
  }
  for (const [provider, name] of BASE_URL_OVERRIDES) {
    const url = env[name];
    if (url === undefined || url === "") continue;
    entries = entries.map((e) =>
      e.kind === "model" && e.family === undefined && e.provider === provider
        ? movedTo(e, { provider, ...endpointOfUrl(url) })
        : e,
    );
  }
  entries = entries.map((e) =>
    e.family !== undefined ? movedTo(e, googleEndpointOf(e.family, env).at) : e,
  );
  return { entries: entries.map((e) => withProxies(e, env)) };
}
