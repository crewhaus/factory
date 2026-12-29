# crewhaus

The [factory](https://github.com/crewhaus/factory) command line: compile, run, eval, and deploy agent harness specs (`crewhaus.yaml`).

CrewHaus compiles one spec into the shape each situation calls for — a CLI agent, channel bot, RAG pipeline, multi-agent crew, eval bundle, and more. Every factory workflow starts with a `crewhaus` subcommand.

> This is the bare, unscoped `crewhaus` package. (The earlier `@crewhaus/cli` name is deprecated and points here; the supporting libraries remain scoped under `@crewhaus/*`.)

## Install

The path we recommend is [chvm](https://github.com/crewhaus/chvm), the CrewHaus
version manager. It puts `crewhaus` on your PATH and switches which version your
shell runs, the way nvm switches Node. macOS, Linux, and Windows:

```sh
npm install -g @crewhaus/chvm
chvm use latest
```

It buys what a plain package install cannot: `chvm use 0.5.4` pins a project to
the release it was built against, and a switch takes effect immediately in every
open shell. Mind the scope — the bare `chvm` on npm is an unrelated package.

For a self-contained binary on a box with no Bun, take a package channel:

```bash
brew tap crewhaus/tap && brew install crewhaus          # macOS / Linux (Homebrew)
scoop install crewhaus                       # Windows (Scoop; see repo for the bucket)
winget install CrewHaus.CLI                   # Windows (winget)
# Debian / Ubuntu (apt): signed repo at https://crewhaus.github.io/apt
```

Or install this package from npm — it runs on [Bun](https://bun.sh) ≥ 1.3.14:

```bash
npm install -g crewhaus        # global
bun add -d crewhaus            # project-local dev dependency
```

`chvm use system` hands control back to whichever of those you have installed.

Confirm it:

```bash
crewhaus --version
```

## Quickstart

```bash
# Scaffold a starter spec
crewhaus init my-agent
cd my-agent

# Inspect the lowered IR — a quick sanity check of what the compiler sees
crewhaus compile crewhaus.yaml --emit-ir

# Set a provider credential (the starter spec uses an Anthropic model;
# --model accepts other providers, e.g. openai/<m>, gemini/<m>, local/<m>@<url>)
export ANTHROPIC_API_KEY=sk-ant-...

# Compile in-memory and run the agent
crewhaus run crewhaus.yaml
```

To emit a runnable bundle on disk instead, use `crewhaus compile crewhaus.yaml -o build`.

## Subcommands

Run `crewhaus` with no arguments for the full usage text, or any subcommand with `--help` for its flags.

| Subcommand | What it does |
|---|---|
| `compile <spec.yaml> -o <out-dir>` | Compile a spec to a runnable bundle; `--emit-ir` prints the lowered IR as JSON instead |
| `run <spec.yaml>` | Compile in-memory and execute the agent (`--model`, `--resume <id>` / `--continue`, `--prompt <text>`, …) |
| `serve --mcp <spec.yaml>` | Project the agent as an MCP server over stdio; with `--sse` it listens on this computer and answers a request that carries `Authorization: Bearer <token>`, where the token is `CREWHAUS_MCP_TOKEN`, else one saved at each start to `.crewhaus/run/mcp-token` (0600); `--host <address>` listens elsewhere, and beyond this computer needs `CREWHAUS_MCP_TOKEN` of at least 32 characters. Each tool call's message is classified at `api` before its turn |
| `eval <spec.yaml> --dataset <data> --graders <graders.yaml>` | Run the agent against a dataset and grade (deterministic graders + LLM-as-judge); every run is indexed and auto-diffed against the pinned baseline (`--gate` exits non-zero on regression, `--no-promote` keeps the pin); the per-spec `<specName>-regressions` suite is unioned in by default (`--no-regressions` skips) |
| `eval-report diff <prev> <new>` | Compare two eval runs and emit a diff report; `history` lists recorded runs, `baseline show\|set <runId>` inspects or pins baselines |
| `optimize <spec.yaml> --dataset <data> --graders <graders.yaml>` | Active eval-driven optimization; `--write-back` rewrites the spec in place; accepted patches pin their fail→pass recoveries into `<specName>-regressions` (`--no-pin-regressions` skips) |
| `init [name]` | Scaffold a new `crewhaus.yaml`; `--provability <rung>` declares how much proof its answers carry |
| `provability show\|check\|audit\|checkers\|prune` | Inspect what the provability gate checked: `show` one turn's proof bundle, `audit` them across sessions, `prune` old ones, list the proof `checkers`; `check <answer.md> --level <rung>` runs the gate offline over any document and exits 1 unless it passes, so a generated report can be gated in CI |
| `doctor` | Check environment health |
| `context --bundle` | Emit a single-markdown orientation manifest |
| `cost-summary --session <id>` | Summarize cost-accrual events for a session |
| `secrets doctor` / `secrets rotate <name>` | List or rotate secrets via the configured backend |
| `spec put\|list\|get\|pin\|alias …` | Versioned spec storage |
| `deploy promote\|rollback …` | Re-pin a spec for an environment |
| `migrate-all --from N --to N` | Batch-migrate every spec in the registry |
| `build-image <target> --tag <tag>` | Build the docker image for a target shape |
| `cloud deploy` / `cloud teardown` | Deploy or tear down a managed CrewHaus cluster |
| `federation discover <deployment>` | Resolve a federated peer's endpoint and cert fingerprint |
| `sandbox doctor` | List registered sandbox images and healthcheck status |
| `compliance evidence` | Collect SOC 2 / ISO 27001 / HIPAA evidence |
| `version` | Print the CLI version (also `--version`, `-v`) |

The full list of commands, with their sub-commands and flags, is
[`verbs.json`](verbs.json), generated from the CLI's own verb inventory
(`src/verbs.ts`) by `bun scripts/generate-verbs-json.ts`. A new command is a
`src/<command>-cmd.ts` module that exports `CLI_FAMILY`, plus one dispatch line;
a new sub-command or flag on an older command edits its row in `src/verbs.ts` or
its schema in `src/arg-schemas.ts`. Each new command and sub-command also gets its
row in `src/verb-starters.ts`, which says who may start it.

## Docs

- [Documentation](https://crewhaus.ai/docs) — start with the [quickstart](https://crewhaus.ai/docs/quickstart) and the [CLI target guide](https://crewhaus.ai/docs/targets/cli)
- [factory repository](https://github.com/crewhaus/factory) — architecture, contributing, and the full target-shape table

Apache-2.0.
