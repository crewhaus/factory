/**
 * `@crewhaus/model-router` — parse `agent.model` strings and lazy-load
 * the matching `ProviderAdapter` (Section 17). Critical-path module —
 * every non-Anthropic provider routes through `resolveModel`.
 */

export type { BedrockModelFamily, ParsedModelString, ProviderId } from "./parse.js";
export {
  LOCAL_DEFAULT_BASE_URL,
  MODEL_CREDENTIAL_VARIABLES,
  OPENAI_COMPAT_HOSTS,
  parseModelString,
} from "./parse.js";
export type { ModelEndpoint } from "./locality.js";
export {
  assertFenceAllows,
  fencedAdapter,
  localityRefusal,
  modelEndpointOf,
} from "./locality.js";
export type { ModelResolution } from "./router.js";
export { clearAdapterCache, resolveModel } from "./router.js";
export type {
  CreateFailoverChainOptions,
  FailoverActiveInfo,
  FailoverBreakerTuning,
  FailoverCandidateSnapshot,
  FailoverChain,
  FallbackRankInput,
} from "./failover.js";
export { FailoverExhaustedError, createFailoverChain } from "./failover.js";
export type {
  ModelTier,
  ResolvedTier,
  TierDecision,
  TierRouter,
  TierRouterOptions,
  TierRoutingConfig,
  TierSignals,
} from "./tier-router.js";
export { createTierRouter, pickTier } from "./tier-router.js";
export type {
  ArmScore,
  PolicyDecision,
  PolicyDecisionPolicy,
  PolicyFloorVerdict,
  PolicyRouter,
  PolicyRouteHint,
  PolicyRouterOptions,
  PoolCandidate,
  PoolCandidateServed,
  PoolFloorConfig,
  PoolLearningConfig,
  PoolPolicy,
  PoolRoutingConfig,
  RouteSignals,
  ScoreLookup,
} from "./policy-router.js";
export {
  FLOOR_BLOCKED_ROUTE_REASON,
  ROUTE_SCOPE_SEPARATOR,
  createPolicyRouter,
  poolCandidateArmId,
  scopedRouteKey,
  splitRouteKey,
  unscopedRouteKey,
} from "./policy-router.js";
