# @crewhaus/creation-engine

One way to create a harness. `crewhaus init`, `crewhaus create` and Home all create through this package.

- `@crewhaus/creation-engine` holds init's scaffolds and scripted questionnaire, the eval scaffold, the catalog of
  outcomes and shapes, the questionnaire and the spec edits its answers make, project claims with their provenance,
  reflection (off in this release), the agreement a person reads before anything is generated, the plan of what their
  answers make, and generation.
- `@crewhaus/creation-engine/session` holds durable creation sessions: their records under Home's root, the step and
  session machines, resume, cleanup, and the workspace jobs that discover sources.
- `@crewhaus/creation-engine/interview` holds `crewhaus init`'s conversational interview, the one module that runs a
  tool-using chat loop. Neither other entry imports it.

Settings come only from choices a person made. Reflection writes claims and questions, never settings. What a person
writes is classified as operator text, and fetched pages and uploads as source material, before any model sees them.

Nothing here is imported by an emitter or by a compiled harness bundle.

Module brief: [`module-briefs/337-creation-engine.md`](https://github.com/crewhaus/docs/blob/main/module-briefs/337-creation-engine.md).

## License

Apache-2.0
