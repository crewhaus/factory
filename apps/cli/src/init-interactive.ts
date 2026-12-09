/**
 * @deprecated Import from `@crewhaus/creation-engine`. This module re-exports
 * the engine for one release so every `./init-interactive` importer keeps
 * working; `crewhaus init` and Home's creation share the one engine.
 *
 * It binds one name to the CLI's own code: {@link provabilityScaffoldNotes}
 * adds `crewhaus lint`'s proof-floor findings (`auditProvability`), which a
 * package cannot import from the CLI.
 */
import { provabilityScaffoldNotes as engineProvabilityScaffoldNotes } from "@crewhaus/creation-engine";
import type { Spec } from "@crewhaus/spec";
import { auditProvability } from "./lint";

export * from "@crewhaus/creation-engine";

/** What a proof floor still needs, in `crewhaus lint`'s words. Never throws. */
export const provabilityScaffoldNotes = (spec: Spec | string): string[] =>
  engineProvabilityScaffoldNotes(spec, auditProvability);
