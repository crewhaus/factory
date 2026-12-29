# @crewhaus/creation-engine

One way to create a harness. `crewhaus init`, `crewhaus create` and Home all create through this package.

- `@crewhaus/creation-engine` holds init's scaffolds and scripted questionnaire, the eval scaffold, the catalog of
  outcomes and shapes, the questionnaire and the spec edits its answers make, project claims with their provenance,
  reflection (off in this release), the agreement a person reads before anything is generated, the plan of what their
  answers make, and generation. The agreement's rows are read and written by `@crewhaus/control-service/agreement-view`,
  which judges a build by them before it is activated, and are exported from here too.
- `@crewhaus/creation-engine/session` holds durable creation sessions: their records under Home's root, the step and
  session machines, resume, cleanup, and the workspace jobs that discover sources.
- `@crewhaus/creation-engine/interview` holds `crewhaus init`'s conversational interview, the one module that runs a
  tool-using chat loop. Neither other entry imports it.

Settings come only from choices a person made. Reflection, the one step of a session that asks a model, writes claims
and questions, never settings.

Repositories, folders, links, uploads and a watch-me digest are checked as `source` before any text taken from them is
stored. What a person writes is checked as `api` before the one step of a session that asks a model, which ships off. A
generated spec or eval file holds it as that person's own words. The interview checks a watch-me digest before its first
question.

A file is a session's own while it holds the bytes the session recorded. An interrupted generate replaces its own files
when the answers change, and stops at one a person edited. Cleanup removes only the session's own files, then the folder
when nothing but that setup's records is left in it, then the registry entry. What has to stay of a harness that is not
finished is let go: the session makes it in another folder next. Once a harness is registered, only someone who may
remove it can clean it up, with the folder's name typed, and never while it runs. A harness with GitHub access on record
keeps its files and its entry until that access is ended; the plan and the refusal name the command that ends it. When
another Home of this computer recorded the access, the terminal's answer names that Home, and Home's own answer says only
that another one has it.

A setup reads a connected repository on GitHub's own server, with the variable its connection names. One on another server
is refused, because the harness would be made for the repository of that name on GitHub's own; when Home has no connection
to that one, the refusal says how to connect it. One connected through the
GitHub App is refused too, and can still be named as the repository to work on.

One command changes a session at a time, and a second one is told what it is waiting for. The last thing a command
writes, once it did what it was asked, is a row in the session's `commands.jsonl`: the time, its receipt's id and its
kind, and nothing about what it said or wrote. Recovery calls a command done only when that row is there.

Nothing here is imported by an emitter or by a compiled harness bundle.

Module brief: [`module-briefs/337-creation-engine.md`](https://github.com/crewhaus/docs/blob/main/module-briefs/337-creation-engine.md).

## License

Apache-2.0
