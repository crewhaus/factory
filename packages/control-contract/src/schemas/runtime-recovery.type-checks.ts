/**
 * Holds each schema of the runtime area's recovery half to its type in the main entry, at
 * compile time, with the helpers `type-checks.ts` defines and proves.
 */
import type { z } from "zod";
import type * as T from "../index.js";
import type * as S from "./runtime-recovery.js";
import type { Expect, Same } from "./type-checks.js";

export type RuntimeRecoverySchemaTypeChecks = [
  Expect<Same<z.infer<typeof S.harnessAvailability>, T.HarnessAvailability>>,
  Expect<Same<z.infer<typeof S.hostRead>, T.HostRead>>,
];
