# @crewhaus/tool-project

Read a project without running any of it. Module brief:
[336-tool-project](https://github.com/crewhaus/docs/blob/main/module-briefs/336-tool-project.md).

A person connects a repository once (`crewhaus repo add`), binds it to a harness
(`crewhaus repo bind`), and discovery reads its README, contributing and agent instruction
files, package manifests, docs, recent commit subjects and the issues a person picks, each
within a cap. It keeps what it read and what it left out, with a reason, under
`.crewhaus/run/project/`. Nothing in the repository is installed, built, tested or run.

## The tools

| Tool | readOnly | destructive | scope · io | What |
|---|---|---|---|---|
| `SourcesRefresh` | no | no | external · network | syncs each bound repository, collects and records; ids and counts only |
| `SourceList` | yes | no | internal | the sources, newest first, with why each one was left out |
| `SourceGet` | yes | no | internal | one source's stored excerpts, at most 32 KiB |
| `ProjectMap` | yes | no | internal | each repository's map: directories, languages, manifests, tests, docs |
| `OutcomesRefresh` | no | no | external · network | how delivered pull requests ended, from tool-work's tracker |
| `ProjectReport` | no | no | internal | this week's (or last week's) report, written and returned |

A spec gets them by listing them (`tools: [sourcesRefresh, sourceList, sourceGet]`), on the
`cli`, `workflow`, `channel`, `managed` and `batch` shapes. `OutcomesRefresh` reads the
`repositories:` block like the workspace tools; the others read the harness's bindings.

## Text from a project is checked

Every excerpt is classified at TrustOrigin `source` before it is stored: each chunk alone,
then the chunks of one source side by side. A malicious one stores the whole source as the
redaction notice and lists it as left out (`instructions`); a suspicious one is kept and
marked. The read tools classify every line of stored text they return again at `source`, row
by row and side by side (a source's excerpts as one contiguous text), and tag what they keep
into the run's lineage; they set `classifyOutput: false`, so the runtime does not check the
same text twice. The map counts a language only by a short extension; any other file name is
counted under `(other)`.

At most 20 issues are read per repository: adopted issues first, then the ones picked now,
then earlier picks, newest first. An excluded issue takes no place.

## What is left out, and why

| Reason | When |
|---|---|
| `secret-shaped` | a credential or key file's name, or a chunk holding a credential |
| `binary` | a NUL byte in the first 8 KiB |
| `too-large` | past the file cap, refused from its size before it is read |
| `encrypted` | an encrypted PDF |
| `unsupported` | a document format no reader is registered for |
| `outside-root` · `link` · `submodule` | anything that leads out of the repository, and a folder's commit history when its `.git` is not a directory of its own |
| `cap-reached` | read after the collection's file or byte cap |
| `excluded` | a person excluded it |
| `instructions` | a chunk that looked like instructions to an AI |
| `unreadable` | it could not be read |

## Entry points

- `.`: the six tools, and `createProjectTools(deps)` for a test.
- `./repo-discovery`: `collectRepository`, `collectIssues`, `collectDocuments` (PDF, DOCX
  and `.ics` through tool-docs' readers, registered with tool-document-ingest under the upload
  caps), `discoverProject`, `syncBinding`, `issueSource`, `projectStore` and `renderReport`.
