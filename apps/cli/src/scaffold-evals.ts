/**
 * @deprecated Import from `@crewhaus/creation-engine`. This module re-exports
 * the engine for one release so every `./scaffold-evals` importer keeps
 * working; `crewhaus init --with-evals` and Home's creation share the one
 * engine. Its grader synthesis is `@crewhaus/feedback-distill`'s, the same
 * code the CLI's `./feedback` re-exports.
 */
export * from "@crewhaus/creation-engine";
