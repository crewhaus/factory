/**
 * Holds each home schema to its type in the main entry, at compile time, with the
 * helpers `type-checks.ts` defines and proves.
 */
import type { z } from "zod";
import type * as T from "../index.js";
import type * as S from "./home.js";
import type { Expect, Same } from "./type-checks.js";

export type HomeSchemaTypeChecks = [
  Expect<Same<z.input<typeof S.exportFormatQuery>, { format?: T.ExportFormat }>>,
  Expect<Same<z.infer<typeof S.specExport>, T.SpecExport>>,
  Expect<Same<z.infer<typeof S.evalResultsExport>, T.EvalResultsExport>>,
  Expect<
    Same<
      Pick<z.infer<typeof S.harnessExportAccepted>, "path" | "command" | "job">,
      T.HarnessExportStarted
    >
  >,
  Expect<Same<z.infer<typeof S.harnessExportList>, T.HarnessExportList>>,
  Expect<Same<z.infer<typeof S.homeStatus>, T.HomeStatus>>,
  Expect<Same<z.infer<typeof S.homeSpend>, T.HomeSpend>>,
  Expect<Same<z.infer<typeof S.harnessAccess>, T.HarnessAccess>>,
  Expect<Same<z.infer<typeof S.assistantStatus>, T.AssistantStatus>>,
  Expect<Same<z.input<typeof S.assistantAskRequest>, T.AssistantAskRequest>>,
  Expect<Same<z.infer<typeof S.assistantAnswer>, T.AssistantAnswer>>,
  Expect<Same<z.input<typeof S.assistantSettingsRequest>, T.AssistantSettingsRequest>>,
  Expect<Same<z.input<typeof S.assistantActRequest>, T.AssistantActRequest>>,
  Expect<Same<z.infer<typeof S.assistantActed>, T.AssistantActed>>,
];
