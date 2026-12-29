/**
 * Holds each integrations schema to its type in the main entry, at compile time, with
 * the helpers `type-checks.ts` defines and proves.
 */
import type { z } from "zod";
import type * as T from "../index.js";
import type * as S from "./integrations.js";
import type { Expect, Same } from "./type-checks.js";

export type IntegrationsSchemaTypeChecks = [
  Expect<Same<z.infer<typeof S.pluginGrantRequest>, T.PluginGrantRequest>>,
  Expect<Same<z.infer<typeof S.pluginReview>, T.PluginReview>>,
  Expect<Same<z.infer<typeof S.githubAppStartRequest>, T.GithubAppStartRequest>>,
  Expect<Same<z.infer<typeof S.githubAppStartAnswer>, T.GithubAppStartAnswer>>,
  Expect<Same<z.infer<typeof S.githubUrlAnswer>, T.GithubUrlAnswer>>,
  Expect<Same<z.infer<typeof S.githubReplaceKeyRequest>, T.GithubReplaceKeyRequest>>,
  Expect<Same<z.infer<typeof S.githubDisconnectRequest>, T.GithubDisconnectRequest>>,
  Expect<Same<z.infer<typeof S.githubLinkStartRequest>, T.GithubLinkStartRequest>>,
  Expect<Same<z.infer<typeof S.githubStatusQuery>, T.GithubStatusQuery>>,
  Expect<Same<z.infer<typeof S.githubStatus>, T.GithubStatus>>,
];
