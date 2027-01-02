# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed

#### Before you upgrade

**Changes that can affect a harness without opting in.** No spec has to turn
these on: they reach every harness that uses what each one names.

- **A run that measured nothing is no longer a baseline.** `EvalBaselinePin` and
  `crewhaus eval`'s automatic pin refuse a run that measured nothing or in which
  every case errored, as they already refused a budget-aborted run. The eval
  still prints its result and keeps the baseline it had.

- **`crewhaus serve --mcp` classifies a tool call's message before its turn,
  and takes `--host <address>`.** On stdio and `--sse`, a tool call's message
  is classified at `api`, as managed run input is: a malicious one returns a
  tool error naming `input_blocked` and its rules, with no model call, and a
  suspicious one runs with a warning. Kept text carries its origin, so a call
  to an external tool that carries a match goes out with a warning. With
  `--sse`, `--host <address>` listens on another address; beyond this
  computer it needs `CREWHAUS_MCP_TOKEN` of at least 32 characters, and the
  bearer travels as sent, so keep such a listener on a private network or
  behind TLS.

- **The optimizer changes a whole step, node or role only through settings it
  may tune.** `crewhaus optimize`, `crewhaus advise --apply` and Hangar's
  automatic apply accept a change to a whole `steps` list, `nodes` map or
  `roles` map, or to one entry, only when every setting it adds, removes or
  changes is tunable on its own. A step's, node's or role's `model`, `tools`,
  `tool_config`, `permissions` and `hitl` now need a person, as does a pool's
  `model_pool.candidates`, and a setting the optimizer may never change is
  refused inside such a value too. A change that keeps those settings as the
  spec has them still applies. On a `cli` harness the intent gate's
  `security.justification.model` needs a person too; its `judge` stays
  tunable. The refusal names the setting; a person can make it with
  `crewhaus propose` or by editing `crewhaus.yaml`.

- **Daemon verbs and Home's changes leave a receipt, and long CLI verbs take
  turns with Home.** `crewhaus daemon start`, `stop`, `restart` and `drain`,
  `crewhaus approvals grant`, `deny`, `supersede` and `revoke`, and every
  change made in Home, first write a receipt under the harness's
  `.crewhaus/run/control/` (ids and states, never arguments or secrets). A
  verb whose receipt cannot be written does nothing and exits 52. A job Home
  queued runs only once its receipt says `running`: when that cannot be
  written, the job is cancelled. `crewhaus
  eval --rebaseline`, `crewhaus eval --regrade-baseline` and `crewhaus
  eval-report baseline set` write a receipt before they move a baseline,
  creating the harness's `harness.json` when it has none; when the receipt
  cannot be written they keep the baseline and exit non-zero. `crewhaus
  daemon start` and `restart` exit 55, where they exited 1, when the start is
  refused: already running, or stopped by preflight. `crewhaus approvals`
  exits 51 or 55, where it exited 1, when it refuses a decision: 51 when the
  person may not decide it, 55 for an unknown or malformed id, a request
  already decided or withdrawn, a reason it does not know, or `deny --always`.
  `compile`, `eval`,
  `optimize`, `flywheel run`, `dream run`, `changes propose`, `changes check`,
  `changes adopt`, `changes decline`, `changes withdraw` and `changes rollback`
  wait up to 10 seconds while a
  Home job changes the same harness, then exit 53 naming it; a Home job that
  meets one of them fails the same way. A Home write whose body is not a JSON
  object is answered 400 before anything runs.

- **The first decision on an approval wins.** A second grant or deny on the same
  request, from Home, the CLI or a channel, is refused and names the first
  decision. To change a decision before it is used, run
  `crewhaus approvals supersede` with the request's id and a `--reason` code: it
  parks a fresh request in its place.

- **Approval decisions are recorded once, and reads never rewrite the approvals
  file.** Each session root gains `approvals.d/`: a lock every write takes, a
  claim file that records the first decision, and a decision log of ids, keyed
  digests, times and reason codes, never tool input or names. `crewhaus
  approvals list|show`, the runtime and a channel daemon no longer compact
  `approvals.jsonl` when they read it, and the TTL sweep at start writes a log
  line before it drops a request. When the session root holds the working
  directory, the runtime-state floor protects `approvals.d/` as it protects the
  approvals file.

- **Run ids have one form.** A run's id is now `run_` and 26 lowercase letters
  and digits (it was `run_` and 8 hex characters), in trace events, logs and
  pending approvals. A sub-agent's run names the run that started it. A
  one-shot job started under supervision names its job's run, and a workflow
  job uses that id to resume its steps unless you set `CREWHAUS_RUN_ID`.

- **Every run is recorded.** Each run appends a few lines to
  `.crewhaus/run/control/runs/` in the harness directory when it starts, when it
  waits for an approval and when it ends: ids, state, what started it and its
  cost, never its messages. `CREWHAUS_RUN_LEDGER=0` turns this off and changes
  nothing else.

- **Fact compaction keeps what it removes, and fact writes take a lock.**
  Compaction, from `crewhaus memory sweep --compact` and the dream pass, moves
  superseded and expired facts and their tombstones to
  `.crewhaus/memories/archive/<spec>/` and keeps them there, so a forget's reason
  and a correction's old text stay in the history. Every fact write takes
  `.crewhaus/memories/.<spec>.lock`, so a fact remembered while a compaction
  runs is kept. The dream's duplicate pass records which fact replaced each
  duplicate. Upgrade every CrewHaus install that touches a harness: an older CLI
  or daemon still drops those lines when it compacts.

- **`wiki_write` keeps a person's edit (local wiki).** An agent's `wiki_write`
  writes over the version its session last read with `wiki_get` or
  `wiki_recall`. It refuses, writing nothing, when the article changed since that
  read, and when a person wrote the current version (with `crewhaus wiki write`
  or in Hangar) and the session has not read it; the reply says to read the
  article and re-apply the edit. An agent's own earlier version is written over
  as before, and a Thredz-backed wiki is not affected.

- **The runtime-state floor also covers the staged proposals, the routing
  freeze marker, the scope-audit baseline, the security corpus, the SLO
  intake gate, watchme's records and each steward workspace's git directory.** Beside
  `.crewhaus/sessions`, `.crewhaus/tool-results` and `.crewhaus/proofs`, no
  permission rule lets an agent's tool write: `.crewhaus/run` (the runfiles, logs
  and control files a daemon keeps there); `.crewhaus/rehearsal-work`, the copies
  its rehearsals run in; the settings file
  `.crewhaus/settings.json`; what a harness's gates and janitors read,
  `.crewhaus/approvals`, `.crewhaus/environments.json`, `.crewhaus/graders`,
  `.crewhaus/judge-calibration.json`, `.crewhaus/evals`, `.crewhaus/datasets`,
  `.crewhaus/retention.json`, `.crewhaus/audit`, `.crewhaus/graphs`,
  `.crewhaus/advice`, `.crewhaus/cloud`, the knowledge-sync marker
  `.crewhaus/knowledge.json`,
  exactly that file, the proposals staged for a person to adopt,
  `.crewhaus/proposals`, the routing freeze marker
  `.crewhaus/routing/freeze.json`, the scope-audit baseline
  `.crewhaus/scope-audit/baseline.json`, the security corpus
  `.crewhaus/security-corpus/corpus.json` and the SLO intake gate
  `.crewhaus/slo/intake.json`, exactly each of those files; watchme's
  records, the judgments `crewhaus watchme report` appends and the specs
  `crewhaus watchme synthesize` writes for a person to adopt,
  `.crewhaus/watchme`; the ratings the web UI, the gateway and the
  CLI record, `.crewhaus/feedback`, and the few-shot pools
  `crewhaus fewshot harvest` writes, `.crewhaus/fewshot`; each steward
  workspace's git directory, `.crewhaus/workspaces/<binding>/repo`, the managed
  clone a harness that declares `repositories:` publishes from (its worktrees
  are where the agent works, and the `.git` file in each is a `.git` name the
  floor already keeps from a write); the
  durable-execution idempotency records,
  `.crewhaus/idempotency` and the directory `CREWHAUS_IDEMPOTENCY_STORE=file:<dir>`
  names; the continuity store's own files under `.crewhaus/state/<spec>/`,
  `focus.md`, `goals.yaml`, `plans` and `handoff.md`, and the same for each of
  its sessions, which only the plan tools write, and no tool acting beneath a
  directory that holds them does either (`StateImport` merging into the whole of
  `.crewhaus/state` keeps working, and refuses an entry that lands on one of
  them); the working directory's `.env`,
  `.env.local`, `.env.development`, `.env.development.local`, `.env.production`,
  `.env.production.local`, `.env.test` and `.env.test.local`, and any file
  `manager.envFiles` names; its `bunfig.toml` and `.npmrc`; the files a hook in
  `.crewhaus/settings.json` (`manager.hooks` or `hooks`) or in the spec names
  directly, exactly those files (a command word written as a path, and the
  script a shell or an interpreter it starts is given, read through `cd`,
  `sh -c` and wrappers such as `env`, `exec` and `timeout`; not a word built
  when the hook runs, a here-document, a package script or a module, or what
  that script runs in turn); for `crewhaus run` or `crewhaus runs resume` of
  a spec in another directory, that directory's `.crewhaus/run` (its spec
  record, and the period ledger and intake state a declared `budget.period`
  keeps there) and its `.crewhaus/rehearsal-work`; the `approvals.jsonl`
  beside session logs that `CREWHAUS_SESSION_DIR` puts at the working directory;
  a managed run's whole tenants root; on a `channel` or `managed` run, and in
  the loops it starts, whose spec at the working directory has that target or
  cannot be read, the project memory files the runtime loads there,
  `AGENTS.md`, `CLAUDE.md`, `CODE-COMPANION.md`, `AGENT.md` and `LESSONS.md`,
  exactly those files, and the skill directories `.crewhaus/skills` and
  `~/.crewhaus/skills`, which an operator edits; Hangar's directory and
  registry:
  `~/.crewhaus/hangar` and `~/.crewhaus/harnesses.json` always, and wherever the
  run's `CREWHAUS_HANGAR_ROOT` or `CREWHAUS_REGISTRY_ROOT` puts them; and the
  user-level hooks file `~/.crewhaus/settings.json`, exactly that file. The floor
  also reads the directory a call keeps a tool's store in. In a working directory
  that holds `crewhaus.yaml` or `crewhaus.yml`, it also covers `dist`, `build` and
  `node_modules`; in a compiled non-interactive bundle running from that
  directory, it also covers `crewhaus.yaml`, `crewhaus.yml`, `tsconfig.json`,
  `jsconfig.json` and `package.json`; a bundle started from inside its own
  directory covers its own code files and the other spellings of their names,
  `package.json`, `bun.lock`, `bun.lockb`, `node_modules`, `tsconfig.json`,
  `jsconfig.json`, `crewhaus.yaml` and `crewhaus.yml`; and a compiled
  non-interactive bundle in a directory below covers that directory, the spec's
  names at the working directory, and `node_modules`, `package.json`,
  `tsconfig.json` and `jsconfig.json` from its parent up to the working directory.
  `CompileBundle` refuses another directory whose output leads into one of these
  or holds one.
  Read from a tool that declares no paths, a relative `dist`, `build`,
  `node_modules`, `package.json`, `tsconfig.json` or `jsconfig.json`, or a name
  below one, is not taken for a path; an absolute one is. The compiled CLI is built
  with `--no-compile-autoload-bunfig`, so it reads no `bunfig.toml` from the working
  directory. Only `bypass` mode skips the floor, and the file tools that check
  their own targets refuse even then, as `DatasetPut`, `SpecPin` and `DeployRollback` do for what lands in one
  of these, and `EmitTraceEvent`, `ExperimentLedger`, `KvSet`, `KvDelete`,
  `CounterIncrement`, `CheckpointSave`, `JournalAppend`, `BlackboardPost`,
  `NoteWrite`, `IndexBuild` and `DedupeMark` for a record a link leads to one.
  CrewHaus itself still writes these files, and a tool that keeps its own store
  there, `EmitTraceEvent` in the run's own record, `DatasetPut` in
  `.crewhaus/datasets` and `EvalBaselinePin` in `.crewhaus/evals`, still adds to
  it. The floor refuses `HooksManage` on the harness it runs in, and
  `EnvFileUpsert`, `SecretRotate` or `DoctorFix` on those environment files; they
  work on other files and other harnesses as before. `RouteControl` reads and
  steers the routing store as before and leaves the freeze marker to
  `crewhaus route freeze`. An agent tool call through a workspace link that
  leads to a runtime-state floor root outside the workspace (the user-level hooks
  file, Hangar's directory, the idempotency store, the tenants root) is refused by
  the floor, whether the link is the file itself or a directory above it, and a
  deny or an ask on the place the link leads to fires too. A path a tool walks is
  read where the system lands it, with every link along it followed, and compared
  there with these roots, and on a `channel` or `managed` run with the credential
  files the run keeps. Rules and approvals read that place too: an allow covers
  the call only when it covers that place. Where a path leads cannot always be told:
  it runs into a loop of links, or, on macOS, goes through a dotted name at the
  root such as `/.vol/…`, or it is far longer than the system takes and reads as
  inside the workspace or has a `..` after a name. Such a path may lie
  anywhere: a tool that is not read-only is refused, and no allow scoped to a path
  covers the call, so write the file's ordinary path. From a tool that declares no
  paths, each string that reads as a path, an object's keys and the path a `file:`
  URL names included, is compared where it lands: from the working directory, or
  from the home directory when it starts with `~/`, with every link along it
  followed. Input too large or too deeply nested to check whole is refused. Each
  name in a path is read as the system reads it: on macOS and Linux a `\` is part of
  a name. `Bash` and `RunCommand` remain outside what the floor can see. Recompile a
  daemon to pick this up.

- **`crewhaus eval`, `crewhaus optimize` and `crewhaus serve` keep a spec's
  records out of an agent's reach wherever the spec lives.** When the CLI's eval
  runner or `crewhaus serve --mcp` starts an agent for a spec whose real
  directory is not the working directory, under `crewhaus eval` (suites and
  matrices included), `crewhaus optimize` (`--from-advice` included),
  `crewhaus flywheel`, `crewhaus model-scan`, `crewhaus model right-size`,
  `crewhaus deploy canary`, `crewhaus changes check` (for the spec the change
  targets) or `crewhaus serve --mcp`, that directory's `.crewhaus/run` is
  on the runtime-state floor, as it is for `crewhaus run`.

- **A harness's own files are protected whatever its spec file is called.** The
  runtime-state floor holds what a harness's next start runs, so no permission
  rule lets an agent's tool write it. In a compiled harness whose target is
  neither `cli` nor `browser`, that is the spec under the name it was compiled
  from (`agent.yaml`, say; `crewhaus.yaml` and `crewhaus.yml` always), `dist`,
  `build`, `node_modules`, `package.json`, `tsconfig.json`, `jsconfig.json` and
  the directory the bundle was written to, or, when that is the working
  directory, the code files and lockfiles at its top, whoever wrote the
  `package.json` there; on `channel` and `managed`, project memory and skills as
  well. Compile into a directory of its own to keep a project's code the
  permission rules' to decide. For `cli` and `browser`, compiled or started with
  `crewhaus run`, and for `crewhaus serve --mcp` and the evals the CLI runs
  in-process, a multi-stage spec's `crewhaus optimize` included, it is `dist`,
  `build` and `node_modules` in the working directory that holds the spec, while
  the spec and `package.json` stay the project's to edit. A run whose own program
  file is gone or cannot be read holds those three too. An eval bundle that
  `--with-eval-harness` writes holds what the harness it measures holds. A bundle
  compiled from a spec that is not called `crewhaus.yaml` or `crewhaus.yml` holds
  the file's name, without its directory. A compiled harness picks this up when
  it is compiled again and its `@crewhaus` packages are installed at this release.

- **An approval covers the work it was asked in, and is used once.** A grant
  counts for the call it was asked about, in the conversation, batch job,
  scheduled lane or supervised job that asked, and only while the harness runs
  the deployment and spec it was granted under (and, for a tool that reports
  one, the same version of what it acts on); anywhere else the call is asked
  again. Using a grant is an exclusive claim checked just before the tool runs,
  so it is spent once even across processes, and only while the person who
  granted it can still approve at that level. Destructive tools, and tools that
  ask for a justification, need a maintainer or the owner once a harness has
  members. In a harness with members, a grant counts only when it names the
  owner or a member: a chat channel's buttons count once the person who clicks
  is linked to a member (`crewhaus access link`). Cancelling a run withdraws the
  requests it was waiting on. A denied call's message to the model names the
  role that denied it, never a person's own words, and a parked run says to
  continue with `crewhaus runs resume`.
  Requests parked before the upgrade count for their conversation only, so a
  batch job or a scheduled lane parked before it asks once more.

- **`crewhaus eval --gate` fails when a run is not comparable with its
  baseline.** A changed measuring instrument (the graders config, the judge,
  the judge calibration, plugin grader code, the routing snapshot or policy),
  cases removed or changed since the baseline, a baseline run that cannot be
  read, cases the baseline measured that this run did not, a run that measured
  nothing and a run stopped at its budget each fail with the reason and the
  case ids, and the baseline stays as it was. Without `--gate` the same lines
  are warnings. A run that is not comparable never re-pins on its own:
  `--rebaseline --reason <code>` re-anchors the baseline, and the pin records
  it. Cases added since the baseline are listed, and the gate compares the
  cases both runs share.

- **Provability graders record a case they could not measure as not
  measured.** With no proof bundle, an answer the verifier could not verify,
  invalid provability metadata on the case, or a case floor above the
  bundle's, the result carries that reason, the case is listed under
  `notMeasured` in `results.json`, and the pass rate leaves it out, as it
  leaves out an abstained case. A case with a measured failure still fails.

- **A failing in-loop `evaluation:` judge leaves an `eval_unmeasured` trace
  event.** The turn still stands, ungraded, as it did.

- **Restarts run the build you activated.** A crash restart, a restart after a
  reboot, or a start whose compile `manager.autoCompile` decides, runs only the
  active deployment's build. When a later compile left another one in `dist/`,
  the active build's kept copy is put back first; with no copy that can be used
  the harness stays stopped, with the reason. `autoCompile` rebuilds only the
  active revision, and only when no copy of it is kept. Home's Start runs the
  active build; after a compile, rehearse it and run `crewhaus deploy activate`,
  or start it with `crewhaus daemon start`, which records it. A harness with no
  deployment record is recorded at its next start.

- **Compile keeps a copy of each build** under `.crewhaus/run/artifacts/`, in
  the harness's own folder: the active build, the one before it, the twenty
  newest that wait to be activated, and the five newest others. One that was
  rehearsed, that a rollback made, or that waits for an environment's approval
  stays beside them. Its installed packages are not copied, only the lockfile
  they were installed by, and an environment file or `.npmrc` beside it is never
  part of a build. A build over 5,000 files or 256 MB is not kept, nor is one
  whose own `bunfig.toml` holds a registry credential, one with an environment
  file a program can load (`.env.json`), or one whose entry or compiled files
  `manager.envFiles` names. Whatever a restart finds in `dist/` is kept too,
  before it is replaced.

- **A protected environment's approval counts only for the spec it names.**
  Every change to a protected environment's pin — `deploy promote`, `rollback`,
  `canary`, an SLO rollback, `spec pin`, and the `SpecPin` and `DeployRollback`
  tools — needs the same approval quorum, and a recorded approval counts only
  when its `specHash` matches the version's content. The refusal prints the
  value to record.

- **`--check-pr` takes as a witness only a proposal PR that names the
  candidate's exact spec revision.** `crewhaus propose` writes the revision
  into the PR it opens, as a `Spec revision:` line. A proposal PR opened
  before this release names none, so open it again with `crewhaus propose`.

- **A supervised start takes loader and interpreter settings, `PATH` among
  them, only from the environment it was started with,** never from a harness's
  env files; `crewhaus harness show` lists any it left out. If a harness set
  `PATH` in an env file, export it before starting the manager.

- **A group start includes a harness registered after this release once it is
  adopted** (`crewhaus harness adopt`); harnesses registered before keep
  starting.

- **A bundle at a harness's root runs once `crewhaus compile` has recorded
  it.** A root `agent.ts` or `daemon.ts` is a bundle when a deployment record
  names it or compile's stamped manifest sits beside it, and a start records
  one only from compile's record. A harness compiled into its own directory
  starts after it is compiled there again with this release (`crewhaus compile
  <spec> -o .`).

- **`crewhaus compile` writes each output file as a new regular file.** A link
  at a name it writes is replaced by a file, and it stops, naming the path,
  when a directory between the output directory and a file it writes is a
  link, or when the harness's own bundle directory is one.

- **The crash-loop count outlives the manager.** A harness's recent restarts
  are kept in `.crewhaus/run/supervision.json`, so a manager that takes over a
  running harness counts the restarts before it toward `crash-looping`; a
  person's start still resets the count.

- **Spec writers refuse a change made meanwhile and keep a draft.** `crewhaus
  optimize --write-back`, `flywheel`, `upgrade --write`, `lint --fix`,
  `model-scan --write` and `model right-size --write` check that
  `crewhaus.yaml` is still the version they started from; if it changed, they
  write nothing, save their result as a draft under `.crewhaus/run/spec/drafts/`
  and exit 53.

- **`crewhaus run` says at start which security settings changed since the
  last start.** It keeps a record in `.crewhaus/run/spec/` and prints one line
  naming the settings (never their values); the run continues. `crewhaus dev`
  is for development and reloads every change.

- **A supervised or Home start uses a harness's own
  `node_modules/.bin/crewhaus` only when it resolves inside the harness
  directory**, otherwise the `crewhaus` on `PATH`. Home's jobs for a harness
  not adopted on this machine use Home's own `crewhaus`.

- **A restart that would be refused leaves the daemon running.** `crewhaus
  daemon restart` and Home's Restart first check what the new start would
  refuse: its plan, preflight (a directory that holds the home directory among
  it) and the build it would run. When one refuses, nothing is stopped and the
  refusal says the daemon keeps running; Home's answer carries `running: true`.
  Ports the daemon holds are checked after it stops, and a start that compiles
  first decides its build after the compile.

- **While a deployment is active, an automatic restart of `crewhaus run` or
  `serve --mcp` runs only that deployment's spec.** When the saved spec is not
  the active revision, the restart stays stopped and says why; activate it with
  `crewhaus deploy activate`, or restore the active spec. With no active
  deployment, the saved spec runs.

- **A Home job in a directory that holds the home directory needs the same
  acknowledgement a start needs, for each job.** Home answers 409 with the
  acknowledgeable `workspace.holds-home` item until the request acknowledges it;
  the acknowledgement covers that one job and is not kept. A job with no harness
  is checked in Home's own directory.

- **Home's jobs and spec checks use a harness's own `crewhaus` and spec library
  only after `crewhaus harness adopt` on this machine.** Until then, Home runs
  the harness's jobs with its own `crewhaus`, which reads no `bunfig.toml` from
  the harness directory, and checks its spec with Home's own schema. A harness
  registered before this release keeps group start without adopting it. A Home
  job runs with only the absolute entries of `PATH`.

- **A supervised daemon's environment comes only from the manager:** it reads
  the env files Bun reads (`.env`, `.env.<mode>`, `.env.local`,
  `.env.<mode>.local`, by `NODE_ENV`), leaves out loader settings, and the
  daemon reads no env file itself. A loader setting that an env file in the
  harness or the manager's directory names is left out whatever its value. The
  mode is `production` or `test` when `NODE_ENV` names it and `development`
  otherwise, and `test` reads no `.env.local`. The compiled daemon runs as
  `bun --no-env-file`, and so does a stdio MCP server started with `bun` or
  `bunx`: give such a server what it needs through its `env`.

- **A build runs from regular files only.** A start refuses a build whose files
  hold a link, naming the path, and neither a start nor `crewhaus compile`
  records one. Replace the link with the file, then run `crewhaus compile` and
  `crewhaus deploy activate`.

- **A daemon's control port can stop a run and re-read its operator settings,
  and every daemon records when it was last alive.** `crewhaus.control.v1`
  adds `POST /control/v1/runs/<run>/cancel`, `POST /control/v1/operator/reload`
  and `POST /control/v1/runs/claim`, and `/status` shows the pause and disable
  state, the controls the daemon supports and its active runs. Each daemon
  writes `.crewhaus/run/control-heartbeat.json` every 15 seconds, with or
  without a control port. A successful `/healthz` or `/status` call is not
  written to the audit log; a refused call and every other call are. A control
  port bound beyond this computer with `CREWHAUS_CONTROL_BIND` opens only with a
  token set in `CREWHAUS_CONTROL_TOKEN`. Recompile a daemon to pick this up.

- **Daemons honour pause and disable.** A daemon reads
  `.crewhaus/run/control/operator.json` before new work starts. While it is
  paused, scheduled lanes skip their ticks; a chat channel answers a new
  message with "Paused by its operator; this message was not processed." (or
  nothing, for a quiet pause) and keeps answering Slack's URL check and button
  clicks; the managed API answers `runs.create` and `runs.continue` with
  `paused` (HTTP 503 with `Retry-After`); a batch worker takes no jobs; a crew
  or graph does not start its first step. Work already running finishes, and
  while it is paused only the re-drive of a parked call a person granted runs,
  once: a new message in that conversation is refused as paused, and a grant
  made from the CLI or before a restart runs once intake resumes. While it is
  disabled the same places refuse with `disabled`, and a
  daemon started while disabled exits 38. A record that cannot be read counts
  as paused and stops a start. SLO recovery lifts neither. A voice daemon
  honours disable when it starts. The supervisor does not restart a daemon that
  exits 34 (time limit), 35 (evaluation), 37 (provability) or 38 (disabled),
  and the exit-code table gains 38 and 39. Recompile a daemon to pick this up.

- **An agent's tools' children carry `CREWHAUS_AGENT_TOOL`.** The programs these
  tools start have it set to the tool's name, whatever the call's `envSet` or
  `forwardEnv` says: `Bash`; `RunCommand`, `RunPipeline`, `Retry` and
  `ProcessStart`; `RunTests`, `RunBuild`, `Typecheck`, `Lint`, `Format`,
  `FormatCheck` and `Diagnostics`; the Git tools, hooks included, and `DiffLint`;
  `WorkspaceCheck` and `WorkspacePublish`, for checks that run on this computer;
  `ArchiveCreate`, `ArchiveExtract` and `MediaProbe`; `CompileBundle` and
  `CliVersionPin`. A local MCP server has it set to `mcp__<server>`, whatever its
  `env` says, and a hook has it as the run that starts it does. The commands
  listed under "These refuse inside a run" refuse under it, and so does
  `delegations apply` (exit 51). The programs of those tools and a local MCP server
  also get an empty `CREWHAUS_SERVER`, so a `crewhaus` command in them acts on this
  computer unless it names a Home with `--server`. It marks a tool's child; it is
  not a boundary.
  A test suite that runs a command that acts as you passes that command an
  environment of its own.
  `Bash` hands its command the environment as it is when the command starts, so a
  variable the run set after it started reaches it too.

- **A standing allow covers the call it came from, expires, and stops when
  revoked.** `crewhaus approvals grant <id> --always` writes `Tool(<the call's
  value>)` for 30 days (`--days`, at most 365) and only for the harness's owner; a
  member's `--always` grants once and asks the owner. On a call no narrow rule
  can name (a tool with no argument that decides where it acts, a call on
  several places, a value that carries a credential), `--always` is refused
  with exit 55 and nothing is decided. A revoked or expired rule
  stops matching within a second, in a run already going too. A rule
  `.crewhaus/settings.json` holds with no record keeps working and `crewhaus
  approvals rules` lists it to narrow or remove. The file keeps its 0.8 shape.
- **`crewhaus permissions suggest` proposes no rule whose value the credential
  screen flags.** When the screen flags the value a recorded call's rule would
  name (a token, a header whose name names a credential, a URL password, or a
  variable or query key that names one), `crewhaus permissions suggest` and the
  `PermissionsSuggest` tool propose no `alwaysAllow` for that tool, neither
  scoped nor for the whole tool. They name the tool as skipped and never print
  the value, so `--apply` never writes it to `.crewhaus/settings.json`. An
  `alwaysAsk` for recurring denials is still proposed, for the whole tool. A
  rule names a value of at most 8192 characters.
- **`crewhaus permissions suggest` and the `PermissionsSuggest` tool show an
  existing settings rule that holds a credential without its pattern.** The
  diff prints `<type> <Tool>(… holds a credential)` for it, or
  `<type> (… holds a credential)` when the text before its argument is not a
  plain tool name. `--json` and the tool return `merged: null` with a
  `withheldRules` count. `--apply` keeps the rule in `.crewhaus/settings.json`
  unchanged.
- **A managed daemon records each run before its turn starts.** `runs.create` and
  `runs.continue` write content-free rows to `.crewhaus/run/control/runs/` with a
  canonical run id (`run_` and 26 characters) and the tenant: `running` before
  the turn, then how it ended; a run cut off when its daemon stops is marked
  `interrupted` at the next start, and never run again. An input the
  prompt-injection check refuses is recorded as `failed` with `input_blocked`,
  and its caller gets `input_blocked`. When a token names a `sub`, the run's
  last row keeps only a keyed digest of it (`subjectRef`). `runs.cancel` stops a
  run of the caller's tenant; `sessions.list` and `sessions.fork` answer
  `unsupported` (HTTP 501); `audit.tail` honours `sinceTs`. The daemon also runs
  the runs queued for it, so control.v1's `/status` lists `runs.create` and
  `POST /control/v1/runs/claim` wakes it. A `sessionId` that is not a session id
  (`sess_` and 16 hex) is refused with `bad_request` (HTTP 400) before anything is
  written. While `/status` lists `runs.clientRunId`, `runs.create` and
  `runs.continue` take `idempotency` (a repeat answers the first run) and `runId`
  (the run's own canonical id); a reused value with other params, or a run id
  already taken, answers `conflict` (HTTP 409). `CREWHAUS_RUN_LEDGER=0` turns the
  rows off with the other run rows. Recompile a daemon to pick this up.
- **A one-shot job the control API starts has its input checked at `api`.**
  Under `CREWHAUS_INPUT_ORIGIN=api`, the first top-level loop checks its seed
  messages before its first model call, a document's text included; a refused
  seed, or one with a block whose text cannot be read, ends the job with exit 41
  (`input_blocked`), which a supervisor records as `failed` with `input_blocked`
  and does not restart, and a kept one is tagged at `api`. The variable takes the
  one value `api`; unset, nothing changes.
- **A managed daemon whose spec declares a tool that works on files starts only
  with `CREWHAUS_TENANTS_ROOT` outside the harness directory.** Otherwise it
  exits 21 and names the variable, so tenant data stays apart from the harness's
  own files. Set it to an absolute path such as `~/.crewhaus/tenants/<harness>`.
  Recompile a daemon to pick this up.
- **A managed tenants root may neither be the harness directory nor contain
  it.** A managed daemon whose spec declares a tool that works on files exits 21
  and names `CREWHAUS_TENANTS_ROOT` when the root is the harness directory, lies
  inside it or holds it, such as `..`. Give tenants a directory of their own,
  such as `~/.crewhaus/tenants/<harness>`. Recompile a daemon to pick this up.
- **On a `channel` or `managed` harness, a tool call that names the run records
  or the inputs waiting for a run or a decision is refused.** As with the
  credential files, an agent's tool call that names `.crewhaus/run/control/runs`
  or `.crewhaus/run/control/inputs`, or a file inside either, is denied whatever
  a rule says, reads included, so a run that answers one person never sees
  another's runs or inputs. A run a managed daemon takes from its queue keeps
  its input there only until the daemon reads it, or the run is cancelled.
  Only `bypass` mode skips this. Recompile a daemon to pick this up.
- **On a `channel` or `managed` harness, a tool call that names a rehearsal's
  copy is refused.** As with the credential files, `.crewhaus/rehearsal-work` and
  everything inside it are denied to an agent's tool whatever a rule says, reads
  included. A rehearsal works in its own copy. Only `bypass` mode skips this.
  Recompile a daemon to pick this up.

- **A protected quality bar only tightens, and only a person sets its
  protection.** `crewhaus optimize`, `crewhaus advise --apply` and Home's
  automatic apply never set or clear `evaluation.protected`,
  `provability.protected` or `judge.protected`, alone or inside a whole
  `steps`, `nodes` or `roles` value. On a protected block they only raise
  `threshold` and `provability.grounded.coverage`, only lower
  `provability.grounded.window_tokens` and a judge gate's or `evaluation`'s
  `max_retries`, and change nothing else in it or in a `models:` profile its
  judge reads. A person can make any of these
  changes with `crewhaus propose` or by editing `crewhaus.yaml`.

- **Only an owner sets how long delegation rules may last.** `crewhaus
  optimize`, `crewhaus advise --apply` and Home's automatic apply never set or
  change `permissions.delegation`, alone or inside a whole `permissions` value.
  An owner sets it by editing `crewhaus.yaml`.

- **Only an owner sets what a harness may do on its own, and what happens when
  nobody answers.** `crewhaus optimize`, `crewhaus advise --apply` and Home's
  automatic apply never set or change `permissions.authority` or
  `permissions.decisions`, alone or inside a whole `permissions` value. An
  owner sets them by editing `crewhaus.yaml`.

- **An eval judge with no credentials leaves its cases not measured.** When
  a judge's model provider has no credentials, `crewhaus eval` records its
  cases as not measured (`no_judge_credentials`), never a pass or a fail:
  they leave the pass rate, `eval --gate` reports them (a case the baseline
  measured fails the gate), and the judge is not retried.

- **A retried workflow step or graph node receives its judge's feedback as a
  user message.** On `on_fail: retry_previous`, the judge's rationale is
  screened like a consult reply and sent after the step's input or the
  node's upstream state; feedback the screen blocks is left out, and the
  retry carries the score alone. A retried node's upstream state carries its
  judge's verdict and score, not the rationale.

- **Every run records what started it and what each model call was given, by
  reference.** Before its first turn a run writes a `run_stamp` line to its
  session log: what started it, the run it belongs to, its model, the spec
  and runtime revisions it ran under and which recordings were on. Before
  each model call it writes a `context_manifest` line: each prompt region's
  kind, size and keyed fingerprint, the project memory files by name, the
  recalled items by ref with what became of each, and the tools and model
  settings. Neither line holds prompt, memory or tool text. Every line a run
  writes to its own session log carries `run`, its run id. Fingerprints use
  the harness's digest key in `.crewhaus/run/control/keys/`, which a harness
  without one gets on its first recorded run. `CREWHAUS_RUN_STAMPS=0` turns
  all of this off and restores the previous session-log and trace output.

- **The memory seam returns recalled items with refs.** `wireMemory`'s memory
  seam has `recallItems` beside `recall`: the same items in the same order,
  each naming the fact, wiki article or session summary it came from. The
  runtime asks `recallItems` when a seam has it, once per recall, and puts the
  same text in the prompt.

- **A `context_assembled` trace event before each model call.** It counts
  the prompt's regions, the recalled items included, redacted or kept with a
  warning, the tools advertised and carried, and the messages, and carries no
  text. It reaches the JSON trace, the pretty printer and OpenTelemetry, as a
  point span with `crewhaus.context.*` attributes. `CREWHAUS_RUN_STAMPS=0`
  turns it off.

- **The requirements ledger names where each entry came from.** An entry
  that a crew role, a workflow step's input, a channel message or API input
  wrote is labelled `(crew)`, `(workflow step)`, `(channel)` or `(API input)`.
  On a `channel` or `managed` harness every entry carries the channel's or
  the API's label, and the model reads that the entries remain binding. An
  entry marked `(crew)` or `(workflow step)` is presented as written by
  another agent or an earlier step, with no more authority than that source,
  and the compaction summarizer is told the same. A labelled entry's text
  cannot start a line of its own in the ledger. A seed's `user_message` line
  and an entry's `context_evicted` line record its `source` when it is not
  the user's, and a resumed run reads both back. A ledger of the user's own
  entries is unchanged.

- **A compaction summary carries its origin into the run.** A summary that
  passes the compaction check is recorded in the run's lineage at
  `compaction`, so an external tool call that carries summary text meets the
  egress check as other non-user text does: a warning on a configured sink,
  a block on a dynamic one. A line the summary repeats verbatim keeps the
  origin it entered with.

- **Reading held-out cases is counted.** `crewhaus eval --allow-test-split`,
  `crewhaus deploy canary --allow-test-split`, `crewhaus datasets release` and
  a `target: eval` bundle with `split: test` add one line to
  `<version>.uses.jsonl` beside the dataset version before they read its cases,
  and a read whose line cannot be written does not start. `crewhaus datasets
  uses` lists every read, and `status`, `card` and Home count them.

- **`deploy canary` needs every case the control version measured.** A step
  fails, and the ramp rolls back, when the candidate did not measure a case the
  control version measured (not measured, skipped, only observed or
  abstained, or left out); the reason names the cases. With
  `--traffic-split`, such a case counts as a failure for the candidate.

- **Agent dataset and baseline tools stay out of the holdout and off
  re-anchors.** `DatasetInspect`, `DatasetLint` and `DatasetPut` never return
  or write held-out cases, from any version of the dataset: they report the
  holdout's size and hash check, and a re-put carries the newest holdout
  forward as it was. `EvalBaselinePin` moves or clears a pinned baseline only
  onto a run measured like it, never over a protected criterion, and each move
  is recorded with the run, session, tool call and reason, and shown in Home's
  Quality section; a re-anchor across measuring instruments is `crewhaus eval
  --rebaseline --reason <code>`.

- **What an agent's tool cleared stays the baseline of a run that judges itself,
  until a run passes against it, the tool sets a run measured the same way, or a
  person sets a new one.** `crewhaus eval` compares and gates its next run
  against the cleared baseline and says so, and `crewhaus criteria preview`,
  `crewhaus fleet status` and `crewhaus harness show` read the same baseline. A
  run that cannot be compared with it sets no baseline, and a requested `--gate`
  fails. `crewhaus eval --rebaseline --reason <code>`, `crewhaus eval-report
  baseline set` and a person's pin in Home still pin; a run measured differently
  is recorded as a re-anchor from the run that was cleared, when the record names
  it. A service credential, or a command an agent's tool started, re-anchors
  nothing there.

- **Write-backs and proposals keep a change record.** `crewhaus optimize
  --write-back`, `crewhaus optimize --from-advice --write-back` and an accepted
  `crewhaus flywheel run` record the change they wrote to the spec: the spec
  before and after under `.crewhaus/proposals/<id>/` (`0600`), and a row in
  `.crewhaus/run/control/changes.jsonl`. `crewhaus
  propose` files its proposal as a change record first, names its branch
  `propose/<id>` after it, and stops before any git step when the record
  cannot be written.

- **The raw inspector shows a harness's identity file as its fingerprint and
  key presence only**, by any path, link or view that leads to it. Home's raw
  file browser, every store view (the identity store included), a store entry
  and a skill's `SKILL.md` answer `.crewhaus/identity.json` (at any depth, in
  any letter case, through a symbolic or hard link, and when it does not
  parse) as its fingerprint and whether each key is present. A JSON file that
  holds a top-level `privateKey` is answered the same way.

- **The raw inspector refuses a nested harness's run, audit and key files, and
  paths inside another registered harness.** The inspector's exclusions under
  `.crewhaus/` apply at every `.crewhaus` in a path, so
  `apps/sub/.crewhaus/run/control-token` is refused like the harness's own. A
  path whose real place, or would-be place, is inside another harness
  registered with Home is refused whether or not anything is there, and is
  left out of listings; that harness's own inspector reads it. A path through
  a link into an excluded folder is refused the same way.

- **Only someone who can manage Home's registry sees scan-root paths, folder
  suggestions and the demo source in onboarding.** For anyone else,
  `GET /api/onboarding` and `GET /api/registry/scan-roots` answer no
  suggestions, no scan roots, an unknown scan-root count (`null`), no demo
  source, and a note saying who to ask.

- **Starting Home from code with sign-in off fails when a trusted proxy is set,
  anyone other than the owner has access, or it would listen beyond this
  computer**, as `crewhaus hangar --no-auth` does: `startHangarServer` with
  `noAuth` throws before it binds anything unless it listens on a loopback
  address only.

- **Home's settings editor reads and replaces only a harness's own
  `.crewhaus/settings.json`.** `PUT /api/h/:id/inspect/settings` refuses a
  settings file that is a link or whose real place is elsewhere (409, edit it
  in the harness's own directory), and one that an inspector exclusion or
  another registered harness holds (403), before it shows or writes anything.

- **Trace spans nest from turn to tool to check.** A turn's model calls and
  tool calls nest under the turn's span, and each tool call's checks
  (`permission_decision`, `hook_fired`, `approval_requested`) nest under that
  call's own span, also when calls run at once. A turn's start and end share
  one span id. A sub-agent's run nests under the Task call that started it,
  and side calls under the turn or the Consult call. A retried model call is
  a sibling of the call it retries and names it: `retryOf` on its
  `model_request`, `crewhaus.retry_of` on its OpenTelemetry span. OTLP traces
  change shape, so a dashboard that expects a flat tree sees depth. Every line
  a run writes to its session log carries `span`, the span it belongs to, and
  each span a run closes writes a `span_closed` line: its kind, parent, start,
  duration and how it ended. `CREWHAUS_RUN_STAMPS=0` drops the `span_closed`
  lines and the `span` keys; the nesting stays.

- **Every check writes a `verdict` line that names what it judged.** Each
  permission, justification, egress, post-tool, hook, approval, rate-limit,
  loop, evaluation and provability decision writes one `verdict` line to the
  session log, bound to the run, the check's span, the tool call (its id and
  its number in the run) and the keyed action digest the approvals decision
  log uses for the same action. The line holds outcome codes, rule ids and
  ids: never tool input or model text, and never a judge's or a hook's own
  words. `permission_decision`, `hook_fired` and `approval_requested` carry
  `toolUseId`. The `permission_justification_evaluated` and `egress_decision`
  audit records carry `runId`, `sessionId`, `toolUseId` and `actionDigest`.
  `CREWHAUS_RUN_STAMPS=0` drops the `verdict` lines.

- **`crewhaus retire` ends what a harness could still do, and refuses while
  its daemon runs.** With the daemon running, `crewhaus retire` stops nothing
  and says so; `--stop` stops it first. Before the backup it leaves the
  harness disabled, cancels its queued runs, expires its open approvals and
  unspent grants, revokes its standing rules and runs each area's revoker.
  After the archive the harness stays disabled where it lives, so nothing
  starts it from its spec and bundle; then retire records `harness.retired`
  in Home's lifecycle record (`control/lifecycle.jsonl` under Home's
  directory) and marks the harness's registry row archived, so a group start
  passes it by. A step that fails
  stops the retire before anything is archived, and the harness stays
  disabled until `crewhaus daemon enable`. The retire's receipt is kept in
  Home's own ledger.

- **A drain from Home always ends with the daemon stopped.** Home's
  control-port drain goes through the supervisor, as its process drain does:
  when the daemon refuses the call or cannot be reached, it is stopped by
  signal, and the answer adds `stopped` and `viaSignal: true`. The request
  answers once the daemon has exited.

- **The tarballs `crewhaus state backup` and `crewhaus retire` write leave a
  harness's run tokens out, and are `0600`.**
  `.crewhaus/run/gateway-jwt-secret`, `.crewhaus/run/control-token` and
  `.crewhaus/run/mcp-token` are made again at every start, so a restore loses
  nothing. `crewhaus state backup --include <glob>` keeps one, with a warning.
  The tarball is readable only by its owner. `crewhaus retire` also leaves them
  out of the state it keeps in its `--archive` directory.

- **The `HarnessRetire` tool leaves a harness's run tokens out of the state it
  keeps in its archive**, as `crewhaus retire` does:
  `.crewhaus/run/control-token`, `.crewhaus/run/gateway-jwt-secret` and
  `.crewhaus/run/mcp-token`, which a daemon makes again at start. Its answer
  lists them as `runTokensLeftOut`.

- **Backups, retired harnesses and shared knowledge leave out profile data.**
  `crewhaus state backup` and `crewhaus retire` leave every file under
  `.crewhaus/run/control/people/`, and every file and approval request of a
  conversation that used a person's profile, out of the archive and out of the
  state a retire keeps. `crewhaus state backup` and `crewhaus retire` keep them
  only with `--include-people`, and erasing that person then names that backup
  or archive; `HarnessRetire` refuses a harness that holds people records and
  names `crewhaus retire`. `knowledge sync --push` never shares a fact
  captured in such a conversation. A session log can hold two content-free
  kinds, `people_projected` and `people_withheld`, which replay and `--resume`
  skip; a conversation with a `people_projected` line is one that used a
  profile. A harness that has never used a profile sees no change.

- **Default copies leave out what a conversation that used a profile saved.** A
  default `crewhaus state backup` and the archive `crewhaus retire` keeps leave
  out what such a conversation saved: facts, wiki versions, a conversation's own
  working state, the focus, plans and goals of a shared one that it wrote, with
  the handoff made from them, trash snapshots, the words of a work item that it
  wrote or that the item quotes from it, its reasons for forgetting a fact,
  standing rules made from a call of its, the question a run was started with, the
  drafts of the spec that runs left, ratings, review entries, run inputs, spilled
  tool results and the incidents that name it, and with one there, the output
  captured from the harness's runs and what its rehearsals showed.
  `--include-people` keeps them. What was left out is counted, and the work items
  that lost words are named. A harness notes which conversation wrote each of
  those files and texts, by id, and a copy goes by these notes: a file or a text
  stays with everyone who wrote it until it is cleared or emptied, a restore and a
  merge bring the notes along, and the note of the files stays out of such a copy.
  `crewhaus state restore --merge` also notes which conversations of the archive
  used a profile before it brings a file in; where an archive can't say that for
  certain, as one made with `--include-people` and without a record a copy goes
  by, a restore and a merge note and say that it can't be told. In every
  harness, `--merge all` brings standing rules in only with the archive's
  `settings.json`, and leaves out settings that allow a call for good when the
  archive has no record of its standing rules; the command says how to take the
  entries over by hand. A new branch for a work item has no word of a title that
  a run wrote, only the item's id. A conversation whose log is gone is known by
  its saved summary, and while who started one can't be read, a copy leaves out
  what names any conversation, and a retire refuses. A record of the standing
  rules that isn't there then counts as lost, and so does who wrote a shared
  focus, plan or goals that nobody is on record for: each allowed call no rule
  names, and that spec's working state, is left out and the place named. A file
  that can't be copied at all stops a backup. What a filter can't read in the
  copy is left out, counted and named, and so is each file that no filter reads
  outside the places a copy keeps whole, where a person, a verb or Home writes,
  among them what `KvSet`, `NoteWrite`, `JournalAppend`, `BlackboardPost` and
  `CheckpointSave` wrote.
  Locks and what an operating system leaves beside the stores' files and the
  session logs are left out without being named. Where a backup names something,
  `crewhaus retire` refuses before it changes anything, a dry run too, and says
  what to look at. `DatasetPut`, `SpecPin`, `HooksManage`, `RouteControl`'s
  freeze and `ExperimentLedger` write nothing for such a conversation, since a
  copy keeps their places. `crewhaus retention export` and `StoreMigrate` leave
  these conversations' sessions where they are and count them. The live state is
  never changed. A harness that never used a profile sees no change in its
  copies. Whether one did is asked of its session folder too, so in Home a
  harness whose usual `.crewhaus/sessions` leads outside it can't be told, and
  its conversations are withheld there.

- **A run's trace can carry a content-free `people_context` event.** A
  conversation a person let a harness use their profile notes in publishes one
  for each model call that carries the notes: the slot, the grant and its
  revision, and counts, never a note. On a `run.trace` frame it is a restricted
  kind. A harness that has never used a profile sees no change.

- **A Slack click decides an approval only for a linked member whose role can
  decide it.** An Approve, Always allow or Deny click on a channel daemon's card
  counts once the clicker's Slack account is linked (`crewhaus access link
  slack:<team>:<user> --member <name>`), as that member, and only when their
  role reaches what the request needs; anyone else is told how to link and
  nothing is decided. Always allow from the owner makes a rule for exactly that
  call for 30 days; from anyone else it allows the call once and asks the owner.
  Approve appears only when the whole request fits the card; otherwise the card
  links to Home. A grant made in Home or with `crewhaus approvals` on a card with
  buttons continues the waiting reply in its thread. Recompile a daemon to pick
  this up.

- **A channel message is on record before it is acknowledged.** For each
  accepted message a channel daemon appends content-free run rows to
  `.crewhaus/run/control/runs/` before it answers the platform; one cut off
  before its turn starts shows as not processed. `CREWHAUS_RUN_LEDGER=0` turns
  it off with the other run rows. Recompile a daemon to pick this up.

- **Slack approval clicks are answered once the decision is recorded.** The
  card update, the follow-up and the continued reply happen after the answer.
  Recompile a daemon to pick this up.

- **A standing rule's pattern is printable, and a damaged rule record loads
  only the allows it names.** `crewhaus permissions suggest`, the
  `PermissionsSuggest` tool, `crewhaus approvals grant --always` and a wider
  `--pattern` never make a rule whose pattern holds a control or
  bidirectional-text character, an invisible format character such as a
  zero-width space, a line or paragraph separator, a tag character, or any
  other character Unicode marks as default-ignorable (a Hangul filler, the
  combining grapheme joiner, a variation selector past U+FE0F), a multi-line
  command's newline included (the value "cannot be written as a rule"). The
  variation selectors U+FE00-U+FE0F, as in an emoji, are kept.
  An agreement's `sources`, `commands` and `destinations` (`permissions.authority`) refuse the same characters.
  A tool whose approved calls hold such
  a value gets no allow proposal from `crewhaus permissions suggest` or
  `PermissionsSuggest`, neither for that value nor for the whole tool, and
  the report names the tool. `crewhaus approvals` prints any such pattern it
  finds as an escaped string. While the harness's
  standing-rule record (`standing-rules.jsonl` under `.crewhaus/run/control/`)
  cannot be read in full, the `alwaysAllow` entries of
  `.crewhaus/settings.json` load only where a readable row names them; denies
  and asks always load, and a `.crewhaus` kept elsewhere through a link, which
  holds no record, loads them as written.

- **A graph node's upstream state is labelled as a workflow step's.** The
  input a graph node receives — the run's state with earlier nodes' outputs,
  and a retried node's judge feedback — is recorded with `source: "workflow"`
  on its `user_message` line. In a loop that keeps a requirements ledger, an
  evicted copy carries the same `source` on its `context_evicted` line and is
  labelled `(workflow step)` in the ledger and in the compaction summarizer's
  anchor: presented as written by an earlier step, with no more authority than
  that source. The run's own input, carried in that state, is labelled with it.

- **One manager writes a run's events at a time.** The supervisor copies a
  run's output into `.crewhaus/run/logs/<run>.events.jsonl` only while it holds
  that run's lease, `<run>.pump.lock` beside it. A second manager over the
  same run, for example one that adopted it, waits: it appends nothing and
  sees none of the run's events until the first lets go of the lease or has
  exited. Each event line it writes carries `ingestedAt`, the time it was
  copied, which Home's run detail shows with the rest of the line. Retention
  lists the runs it removes in `.crewhaus/run/pruned.jsonl` before removing
  them, and removes nothing when it cannot write that list.

- **Home refuses a spec edit that would write a hidden value's placeholder.** A
  change to `crewhaus.yaml` through Home or its API is refused, and writes or
  stages nothing, when its new value or key holds `[redacted]` or any `«NAME»`
  word of a placeholder's shape (letters, digits, `_`, `.` or `-` between
  guillemets) that the file does not already hold. The shape alone decides,
  whether or not the name is one of the harness's secrets, so a single word
  quoted in guillemets, such as `«Bonjour»`, is refused too; `«two words»` is
  ordinary text. The spec editor answers `edit_rejected` naming the
  setting. This holds for the settings form, a patch, a preview, a proposal, an
  advice apply, watch-me and the connector builders. Type the real value, or
  edit `crewhaus.yaml`.

- **A schedule's time zone and cron are checked when the spec compiles.** On
  channel, managed and batch, a `schedule:` (the single object and every named
  lane) is refused when its `timezone` is not one the runtime knows, or when
  its `cron` names only days its months do not have, such as `0 0 31 2 *`, or
  only 29 February, while the day of the week is left open. The error names the
  lane and the field (`schedule[1].timezone`).

- **A schedule lane's next wake in `/control/v1/status` is its recorded fire
  time.** The `nextDueAt` of a channel or batch `schedule` row and of every
  `schedule:<name>` row is the fire time the armed schedule recorded, jitter
  included; a status read does no schedule arithmetic. A lane with no pending
  wake — in the middle of a wake, or not armed (a managed daemon started with
  `CREWHAUS_SCHEDULE=0`) — has no `nextDueAt`.

- **Home's device sign-in page starts with an empty code field; the member
  types the code.** `#/device` never takes a code from its address. It shows
  where Home saw the request come from and how long ago, apart from the name
  the request gave, and a warning before Allow: allow only a sign-in you just
  started yourself.

- **`crewhaus access approve` shows the request and asks before allowing; with
  no terminal it needs `--yes`.** It prints where Home saw the request come
  from, when, the name it gave, what it may do and for how long, and the same
  warning, then allows only on a yes at a terminal or with `--yes`. Without
  either it exits 1 and the request keeps waiting. `--deny` asks nothing.

- **One address can have at most 4 device sign-ins waiting at once.** The next
  `POST /api/v1/auth/device` from it answers 429 `too_many_pending_here` with
  `Retry-After`. An IPv6 address counts by its /64, and one /48 has at most 8
  waiting. A trusted proxy's requests count by the address it reports and hold
  at most half of Home's waiting slots.

- **A device name with bidi or invisible formatting characters is refused.**
  `POST /api/v1/auth/device` answers 400 `body_invalid` for a `clientName` that
  holds a control or format character, bidi and zero-width ones among them, or
  a line or paragraph separator.

- **A managed daemon refuses a client token whose `tenant_id` is `home`.** The
  id is refused in any letter case, with 401, before the request reaches the
  daemon's handler. It is reserved for the runs Home starts on a managed
  daemon, so a deployment that issued tokens for a tenant named `home` issues
  them under another id. A spec that declares a tenant `home`, in any letter
  case, fails validation, and a daemon whose
  `CREWHAUS_FEDERATION_DEPLOYMENT_ID` is `home` exits 21 before it listens. A
  declared `home` tenant must be renamed before you compile; its saved state is
  not carried over to the new name, and its folder is moved out of
  `CREWHAUS_TENANTS_ROOT`, where that name is Home's own. Recompile a daemon to
  pick up the boot check.

- **Managed tenant ids are told apart without letter case, declared or not.** A
  spec that declares two tenants whose ids are equal, or differ only in letter
  case, fails validation: give each tenant its own id. A token names a declared
  tenant as the spec writes it, and any other tenant as its folder under
  `CREWHAUS_TENANTS_ROOT` is spelled, or as the running daemon first served it.
  Another letter case is refused with 401, and a queued run that names one ends
  as failed. An issuer with two ids that differ only in letter case keeps one and
  gives the other tenant a new id. If `CREWHAUS_TENANTS_ROOT` lists a folder for
  each of the two, rename the one of the tenant that gets the new id.

- **A client token's `sub`, when present, must be a non-empty string.** Any
  other value is refused with 401, before the request reaches the daemon's
  handler. A token without a `sub` is served.

- **A managed deployment's scheduled turns run inside their tenant's scope.**
  Their conversations, parked approvals, saved tool results, proof bundles and
  audit records are kept under `<CREWHAUS_TENANTS_ROOT>/<tenant>/`. The default
  root is `/tmp/crewhaus-tenants`. `crewhaus state backup` carries only
  `.crewhaus/`, so back up a tenants root kept elsewhere yourself; a spec with
  file tools needs one outside the harness. Each run is recorded with its tenant
  and its lane and, like every managed run, without a cost. Decide a parked one
  from the harness's folder with the command the daemon's log names,
  `CREWHAUS_SESSION_DIR=<CREWHAUS_TENANTS_ROOT>/<tenant>/sessions crewhaus approvals grant <id>`.
  The harness in whose folder it is run decides. A grant is for one run; with
  `--always` it also makes a standing rule for that call, which covers every
  tenant of the harness. A call no such rule can name needs an `alwaysAllow` rule
  in the spec to run without asking. The Work tools are refused there, as in
  every tenant's run. Recompile a daemon to pick this up.

- **A harness's Panes tab lists only the plugins waiting to add a tab or
  observer there.** `GET /api/h/:id/panes` lists in `waiting` an installed
  plugin that declares a pane or a run observer, asks to see that harness, and
  is not allowed there yet. Only a caller who can read Settings › Plugins
  (`home.read`) gets the names; any other caller gets `waiting: []` and
  `waitingCount`.

- **A hook that cannot run denies the call it gates.** A `pre-tool`,
  `pre-model` or `pre-slash` hook whose command cannot be started counts as a
  deny (`[blocked by hook] hook could not run`), as does a firing that fails
  (`hook firing failed`), and a deny another hook returned in the same firing
  stands. Each hook settles on its own, and a hook's verdict is read from
  everything it wrote before it exited, even while a process it started keeps
  its output open. For `session-start`, `stop`, `post-tool`, `post-model`,
  `pre-compact`, `post-compact` and `alert` the failure is logged and the run
  goes on.

- **Home reads and decides a harness's approvals only inside that harness's
  folder.** When the harness's sessions folder (`.crewhaus/sessions`, or where
  `CREWHAUS_SESSION_DIR` moves it) lies outside the harness once every link is
  followed, Home and its API read no approvals from it and decide none there:
  the harness shows no pending approvals, `GET /api/v1/decisions` answers the
  empty reason `unreachable`, a decision or ref in that folder answers 404, and
  `POST /api/h/:id/approvals/:id/grant` answers 409. Cancelling a run or
  retiring the harness, from Home or the CLI, withdraws or expires nothing
  there, and resuming a parked run is refused with `decisions_unreachable`. A
  sessions folder that links to another place inside the harness works as
  before. Keep the sessions folder inside the harness folder.

- **Home shows a harness's sessions only from a sessions folder that belongs to
  it.** When the sessions folder (`.crewhaus/sessions`, or where
  `CREWHAUS_SESSION_DIR` moves it) lies outside the harness once every link is
  followed, or inside another harness nested in it, Home shows no sessions,
  transcripts, ratings, run traces, activity, costs, model routes or search
  results from it, reads and decides no approvals there, records no review
  verdict there, and says the folder is `unreachable`: the cost is unknown,
  never $0. A sessions folder that links elsewhere inside the harness works as
  before.

- **Context curation works where it is accepted, and managed harnesses use
  their compaction settings.** Setting `compaction.curate` to `true` now trims
  repeated context before compaction on cli, channel and managed harnesses and
  in `crewhaus run` and `crewhaus serve`, dropping exact repeats of a message
  (no embeddings), so a message whose words differ in any way is kept.
  `compaction.dedupeThreshold` tunes an embedding comparison these harnesses do
  not run, and the compiler notes it. Managed harnesses now apply
  `compaction.model`, `threshold`, `snip_keep_head` and `snip_keep_tail`.
  Recompile to pick this up.

- **Settings a shape ignores now say so, so `compile --strict` fails on
  them.** An `accepted-but-unwired` warning is printed for `compaction` on
  workflow, graph, pipeline, crew, research, batch, voice, browser, onchain
  and onchain-game harnesses and in a Cloudflare Worker build of a cli
  harness; for `permissions` on voice, onchain and onchain-game (which run no
  tools for those rules to govern); for `failure_taxonomy` on voice, onchain
  and onchain-game (which run no recovery engine); for
  `permissions.decisions.questions` on cli, workflow, channel, graph, managed,
  pipeline, crew, research, batch and browser (no loop parks a question yet);
  and for `observability` on crew. A `model-plan-ignored-on-shape` warning is printed for a model pool's
  `strategy.cascade` on pipeline, crew, research, batch and browser, where no
  gate escalates to it. A Cloudflare Worker build also warns for `chains`,
  `contracts`, `wallets`, `transaction_policy` and `failure_taxonomy` on cli,
  workflow and graph specs; for `mcp_servers` and `repositories` on cli and
  workflow; for `parallel` on graph; and on cli for `continuity`, `cli`, `expose`,
  `feedback`, `knowledge`, `learning`, `memory`, `observability` (every
  sub-block but `trace`), `plugins`, `thredz` and `watchme`. A build without
  `--emit-as cf-worker` warns for `cf_worker.public_chat` on cli, workflow and
  graph specs, which only a Cloudflare Worker build reads. Removing the setting
  changes nothing the harness does.

- **Recall shows each memory's id, and Remember records the session that
  saved it.** Each Recall result reads `• (<id> · <score>) <text>`, so an
  answer can name the memory it used and `crewhaus memory show <id>` opens it.
  Remember stamps `provenance.sessionId` from the run that called it, never
  from what the model passes, and marks the fact as written by the agent
  (`provenance.author`), so a dream pass does not count it as a conversation
  that corroborates another. If an eval grades Recall's exact output,
  rebaseline it.

- **Runs record which knowledge they used.** A tool call that returns stored
  knowledge (Recall's facts, the wiki read tools' articles, Retrieve's
  documents) adds a `knowledge_read` line to the session log: the items' ids
  and versions and what the output check did with them, no text. Auto-recall,
  the plan tail and those calls also add lines to
  `.crewhaus/run/knowledge/usage/`, one per item the first time a run uses it
  each way: the item as a keyed digest under the harness's digest key, its
  store, version and status, no text. Usage lines are kept 13 months:
  `crewhaus retention sweep` removes older segments, and
  `knowledge.usageMaxAgeDays` in `.crewhaus/retention.json` sets another
  window. `CREWHAUS_RUN_STAMPS=0` turns both off.

- **A harness with `knowledge:` writes `.crewhaus/run/knowledge/corpus.json`
  at boot.** It lists each declared source by its label, whether it was
  included, empty or failed and why, and each document by a fingerprint, its
  part count and a hash of its text. No document text. A failed write is one
  log line, and boot goes on.

- **A declared Thredz backend that falls back is recorded.** When `thredz:` or
  `memory.backend: thredz` is declared and no connection comes up, boot adds
  one line per part Thredz would have served (the wiki, the goal mirror,
  learning's records) to `.crewhaus/run/knowledge/backends.jsonl`, once per
  boot, beside the warning it prints. `crewhaus retention sweep` keeps 13
  months of them.

- **Text the runtime re-reads from earlier work is screened as remembered
  memory.** The plan, focus and goals in the `<current_plan>` block, a
  `LESSONS.md` that `crewhaus lessons update` wrote and the per-user
  preference files are checked with the screen recalled memories pass, line
  by line, two adjacent lines at a time and as a whole, and plan steps, goals
  and list items are also read as their text, without the markers around it.
  What it withholds reaches the model as a notice. The findings
  the dream pass starts from are checked the same way; a withheld one is left
  out and counted. `crewhaus optimize --few-shot` checks each example's input
  and output, leaves out one the screen withholds, prints the ids it injects,
  and skips a pool line whose id is not the one its provenance names.
  `AGENTS.md`, `CLAUDE.md` and the other project memory files an operator
  writes are read as the operator's own.

- **`crewhaus lessons update` shows what it will write, and asks for `--yes`
  when anything came from somewhere other than your own ratings.** It prints
  every new lesson and preference note as it will be written. When one of
  them came from a record in `.crewhaus/feedback/` or from a failure a session
  recorded, rather than from your own `crewhaus rate` or `crewhaus feedback`,
  it writes nothing and stops with an error that names
  `crewhaus lessons update --yes`. A candidate the memory screen withholds is
  left out and counted. A script that runs it unattended adds `--yes`.

- **The permission rule-order check does a bounded amount of work.**
  `crewhaus lint`, `crewhaus compile` and the compiler worker's `POST /compile`
  compare a bounded number of rule pairs, with a bounded amount of matching
  work, when they look for a deny or ask that an allow above it always beats.
  A spec that needs more gets one `permission-rule-note` naming the rule and
  list where the check stopped, and the rules after it are not checked for
  order. A Cloudflare Worker build does not check the order of
  `permissions.rules`, which a worker reads deny-first.

- **The permission rule-order check reads an MCP tool in both of its
  spellings.** `crewhaus lint`, `crewhaus compile` and the compiler worker's
  `POST /compile` compare a deny or ask on an MCP tool with the allows above it
  as the engine matches them, as `mcp__<server>__<tool>` and as
  `<server>__<tool>`. A rule that such an allow always decides first gets a
  `permission-rule` warning naming the allow, and `crewhaus compile --strict`
  fails on it. Move the rule above that allow.

- **A model with no price has an unknown cost, never $0.** Run summaries, the
  session log's cost lines, `crewhaus cost-summary`, Home's cost views and the
  optimizer's report count a call to a model nothing can price as unknown: a
  total that includes one reads `+ unknown`, and `cost-summary --format json`
  and Home's costs route carry `unpricedCalls`. Budget gates still let such a
  call run, and a budgeted run publishes `budget_unpriced` once per model. A
  price declared in `models.<name>.price` makes the cost known, and the
  optimizer may never change it, `models.*.price`. The price is ignored, with
  an `accepted-but-unwired` warning, on voice, eval, onchain and onchain-game
  harnesses and in a Cloudflare Worker build. Home's harness signal
  `budgetUsedRatio` is now empty unless the spec declares `budget.period`.
  When no call in a total had a price, the totals on the Overview, Costs and
  Models and the Harnesses table's 7-day spend read `Unknown: no price`. An
  advisor item about spend says `at least` when some calls had no price, and the
  one about the judge's share opens only when every other call was priced. Where
  a session log is too long to read whole, those totals and items say `at least`
  too, and none is given about the judge's share.

- **Every model call in a budgeted run reserves its worst case first.** Before
  a call is sent, its worst case (its request at about four characters a
  token, plus its `max_tokens`) is reserved against the run's cap: it is
  admitted while the spend so far plus the other calls in flight stays under
  the cap, and it settles to its real cost when it answers. A call that
  reached no provider spends nothing, and one the provider refused outright,
  before any reply, counts $0; any other call that fails after it was sent, or
  whose reply ends before its final counts, counts the usage it reported, or
  its worst case when it reported none. A call made inside a tool never waits
  on the call running that tool. Sub-agents spend from their parent's budget
  as they go, so calls made at the same time pass the cap by at most one call.
  A call of the run's own that is not admitted ends the run with exit 33, as
  reaching the cap does, and nothing of it is logged. The in-run `evaluation:`
  judge, the route classifier, and shadow and committee calls and their judges
  reserve against the run's cap too: a refused evaluation judge call ends the
  run with exit 33 under `on_fail: retry`, `halt` or `escalate` (under `note`
  the turn stands ungraded), and a refused classifier, shadow or committee
  call falls back as it does on any other error.

- **Managed tenant budgets reserve an estimate of each request instead of
  zero.** A `runs.create` or `runs.continue` request, and a queued run,
  reserves its input at about four characters a token plus an output ceiling
  against the tenant's budget while it runs. One past what the tenant has left
  is refused with 429 `budget_exceeded`, or for a queued run ends as
  `crewhaus_budget`. A bundle that supplies its own `estimateUsage` keeps it.

- **A used-up budget period closes intake until it renews.** With
  `budget.period` declared, a period whose limit is used up writes
  `budget-state.json` under `.crewhaus/run/control/`, and new work is refused
  with `budget_exceeded` (exit 33), naming when the period renews and
  `crewhaus budget extend`. `--ignore-pause`, `crewhaus daemon resume` and SLO
  recovery never lift it, and renewal never lifts a pause. A daemon keeps
  answering with the notice, and its refusal carries `Retry-After` until the
  renewal.

- **A run stopped by its own budget answers 429 `budget_exceeded` on a
  gateway.** On a managed or gateway harness, a run that stops at its own
  `budget.usd` cap answers HTTP 429 `budget_exceeded` with
  `data.retryable: false` and no `Retry-After`, where it answered 500
  `internal_error`. Sending the same request again starts a new run that
  spends again, so a client that retries a 429 should check `retryable` first.

- **The permission rule checks do a bounded amount of work.** `crewhaus lint`,
  `crewhaus compile` and the compiler worker's `POST /compile` check each
  rule's tool name and argument with a bounded amount of matching work, shared
  by every rule list of a spec. A spec that needs more gets one
  `permission-rule-note` naming the rule where the checks stopped; that rule
  and the rules after it are not checked.

- **A deny or ask rule on a shell command fires on what the shell runs.** A deny
  or an ask is checked against the programs and files the line names, as each
  common shell reads it, with the quoting taken off and the text the line itself
  gives a variable put in. Where the program can't be told from the text, every
  deny and every ask fires; an argument or a file that can't be told, and a
  variable the line never sets, are read as written. This holds in `Bash`,
  `Shell` and a line a command hands to `sh -c`. A scoped allow rule reads the
  line as written, and covers it only where each of those shells runs the
  commands the text shows. `Bash(**)`, `Bash(*)` where the line holds no `/`,
  and an allow that writes out the exact line grant it too. Where the gate cannot
  read a line to its end, because it nests deeper or its texts come to more than
  is read, only an allow for every command, such as `Bash(**)`, grants it.

- **`PermissionAudit` matches rules against tools within one bound.** On a very
  large spec, where the bound is reached, it marks each tool it did not decide
  `unverified`, leaves the rules it did not classify out of `unusedRules`,
  `mcpServerRules` and `runtimeToolRules`, and says once, under `<every tool>`,
  where matching stopped.

- **A deny or ask on a file or folder in a path a tool declares also reads each
  name's plain form where the file system ignores letter case.** The plain form
  is the part of a name before its first `:`, without dots and spaces at its
  end: the file Windows opens for it. There, and on macOS,
  `alwaysDeny Write(AGENTS.md)` fires on `AGENTS.md.` and `AGENTS.md::$DATA`
  too. An allow grants only the name it writes.

- **A graph run paused for a decision says so, and is resumed once.** A pause
  records in the run's `_meta.json` (`pendingHitl`) which checkpoint waits, and
  a resume clears it. A pause can be resumed once, and only where the run waits:
  a second resume answers that it was already decided, and one naming another
  checkpoint, or a run that recorded a pause and waits nowhere now, that the run
  is not waiting there. A resume started for one pause never settles another:
  `crewhaus runs resume` and Home bind it to the pause they read as waiting (or
  the one `--checkpoint` names), and the build's engine, told it in
  `CREWHAUS_GRAPH_RESUME_CHECKPOINT`, refuses to resume the run anywhere else.
  The decision is checked at `api` before the paused node reads it: one the
  check refuses fails the resume, and the pause still waits. A run
  whose resumed step fails is run again from its checkpoint with
  `--branch-from`. It reaches a `graph` harness with `hitl:` nodes once it is
  compiled again.

- **Every tool has an action class, and merging, deploying, paying and
  governing tools park for the right person.** Each tool is research, draft,
  publish, ship or govern: its builtin row's class, else the one its flags give
  (a read-only tool researches, one that changes the run's own work drafts, one
  that reaches outside publishes). Once a harness has members, a parked call of a
  tool in the merge, deploy and money class (`DeployRollback`,
  `EvmSendTransaction`, `PaymentFileBuild`, `ReleaseCreate`, `SpecPin`) needs a
  maintainer or the owner, and one in the owner-only class (`DatasetPut`,
  `DoctorFix`, `EvalBaselinePin`, `GoldenUpdate`, `HarnessRegister`,
  `HarnessRetire`, `HooksManage`, `SpecPatchApply`) needs the owner. No
  agreement lets a tool in either class run on its own. The class is recorded on
  every new parked request, which a 0.8.x reader reads as before. Recompile a
  daemon to pick this up.

- **Under an agreement, changing what a harness's evals measure with asks the
  owner.** A tool the agreement lets write on its own asks the owner before it
  changes `eval/graders.yaml`, `graders.yaml`, `eval/dataset.jsonl`,
  `eval/sentinel.jsonl`, `eval/sentinel-baseline/`, the files `learning.exam`
  names, a spec compiled under a name other than `crewhaus.yaml`, or a file a
  stdio MCP server starts from. When the spec, a memory file, `skills/` or one
  of these files is a link, or sits under one, the file it leads to inside the
  harness's directory asks too, and so does what a link kept in `skills/` or in
  an MCP server's directory leads to. Such a request, and a command line that
  names the harness's own setup, by a file's name alone or by `skills` as well,
  waits for the owner. Recompile a daemon to pick this up.

- **The message about a refused spec stays short.** It names the first 50
  problems, each with a short path, and says how many more there are. The
  `issues` a hosted compile answers with do the same. An editor still marks
  every problem.

- **An agreement's listed commands are checked for programs that run another
  command.** `permissions.authority.classes.draft.commands` refuses runners
  such as `corepack`, `mise exec`, `direnv exec` and `pipenv run` without the
  program they run, a command with nothing after its `run`, `exec` or `x`
  (`npm run`) or with such a runner there (`bundle exec bash`, `npm run watch`),
  one that holds `--`, and one that holds `git push`, `gh pr merge`,
  `npm publish` or another of the commands that always ask. List the command
  itself, such as `npx tsc`. Suggestions made from what people approve leave
  these out too.

- **Under an agreement, every built-in tool that runs a command line on this
  computer runs on its own only what the agreement lists.** `RunTests`,
  `RunBuild`, `RunPipeline`, `ProcessStart` and `Retry` run the listed commands
  on their own, as `Bash` and `RunCommand` do, once the owner allowed them on
  this computer and while drafts run on their own. That holds whether the
  agreement places such a tool in `research`, `draft`, `publish` or no class.
  Place it in `ship` to have it ask each time. Anything not listed asks.
  `Format`, which also writes the files it is given, asks each time. Recompile a
  daemon to pick this up.

- **Under an agreement, a command line that names a ship command waits for the
  person the agreement names for shipping,** whichever built-in tool runs it on
  this computer and wherever in the line the command stands. The ship commands
  are `git push`, `git send-pack`, `git http-push`, `gh pr merge`, `gh release`,
  `gh api`, `npm publish`, `bun publish`, `pnpm publish`, `yarn publish`,
  `yarn npm publish`, `crewhaus deploy`, `crewhaus work merge` and
  `crewhaus work revert`. A line that sets a git alias counts as one. A line that
  also names the harness's own setup waits for the owner. A line that only looks
  like a ship command, such as `bun test publish.test.ts` or `npm run pull`, asks
  too, and an agreement that lists one is refused when it compiles.

- **Under an agreement, a listed command asks first when its line holds a
  variable or a substitution,** inside quotes too and whichever tool runs it. A
  `Bash` line that holds a file pattern, a `~` path or a brace list asks as well,
  and so does any line that names a shell as a word of its own, with options, such
  as `find . -exec sh -c 'wc -l' {} +`, or as its last word, such as
  `ssh host bash`. The line's first word does not count.
  A listed command that ends in an option, such as `tsc --noEmit`, runs on its
  own only as written. A line that holds a variable or a substitution, a `Bash`
  line that holds a `~` path, and one with a file pattern that can be one of the
  setup's names wait for the owner, listed or not.

- **A managed daemon's `schedule:` object honours its time zone and waits any
  length.** It arms with the same schedule runtime as channel and batch: a cron
  is read in its declared `timezone`, in UTC when none is declared, and a wake
  of any length fires once at its time. `/control/v1/status` shows the armed
  wake's time as the lane's next wake. Declare `timezone:` to run on a local
  clock. Recompile a daemon to pick this up.

- **Supervised channel daemons keep webhook dedupe on disk.** A channel daemon
  Home or `crewhaus daemon` starts records the webhook ids it has seen in
  `.crewhaus/run/dedup.sqlite` unless `CREWHAUS_DEDUP_STORE` is set, so a
  platform's retry after a restart is answered once. A value set in the
  harness's env files or the manager's environment still wins.

- **A queued run waits at most 24 hours unless it says otherwise.** A run
  queued through Home's `runs.create` with `admission: "queue"`, or with
  `crewhaus runs create --admission queue`, that has not started within 24
  hours is cancelled with reason `queue_expired`, by Home and by a managed
  daemon's follower. `queueFor` (or `--queue-for`, up to `7d`) sets another
  limit.

- **A run that read a person's records is served by its people mark on Home's
  session, transcript, raw file and run-detail routes.** `GET
  /api/h/:id/sessions/:sess` (its view, `?raw=1` and the saved summary), a file
  in `inspect/raw` named for such a session or run, and the run detail and feed
  at `GET /api/h/:id/runs/:runId` refuse with `people_withheld`, or leave out,
  what such a run wrote, unless the people domain releases it to the caller; the
  sessions list leaves out such a session's summary. A sub-agent's conversation
  goes by the run that started it. A run Home's run index cannot vouch for is
  withheld from every caller: one the index is still catching up on, and those
  the bullets below on 20,000 runs and on an unreadable line name. With no
  people domain configured, the refusal of a marked run reaches every caller
  too, the owner included. The same check decides the `api/v1` reads.

- **A run started from a people-marked run, or started by one, is shown only to
  a caller the marked run is released to.** A run takes its class from its own
  records and from every run it came from, over any number of steps: the ones
  its records name as `parent`, `attemptOf` or `continues`. A job's root and its
  loop, which is a run of its own, share a mark. A mark written later counts
  too, and a run takes none from an attempt or a continuation that came after
  it. A supervisor execution reads as the runs its log belongs to.

- **Run again and retry of a run that read a person's records need its
  release, and the new run carries its marks.** `runs.create` with `from` and
  `runs.retry` refuse such a run with `people_withheld` to a caller the people
  domain does not release it to. The run a released caller, or Home's automatic
  retry, starts is marked as its source was from its first row on.

- **`crewhaus runs create --from` and `crewhaus runs retry` carry the source
  run's people mark to the new run.** Its first row holds the refs the source's
  records carry, or the source run's own ref when the class comes from another
  run or its records cannot be read. A paused graph resumed with `crewhaus runs
  resume`, or from Home, does the same: the new run names the run that paused as
  the one it `continues`. When the pause names no run the ledger knows, the new
  run is treated as people-marked on a harness that uses profiles or has a
  marked run.

- **On a harness past 20,000 runs, a run reads as people-marked only when its
  records mark it or Home's run index has let go of a mark that may be its.**
  The index remembers the mark of every run it pushes out, and the executions
  each one named, for up to 20,000 runs each, so an unmarked run stays
  `internal` however old it is. Beyond that memory, these are treated as
  people-marked: an older run the index has pushed out, once it has let go of
  more than 20,000 marked runs; every new supervisor execution, once it has let
  go of more than 20,000 marked executions; and every execution, once a mark
  lands on a run whose executions it has let go of. Once the index has let go of
  a mark, or a mark lands on a run it has pushed out, the saved summary of a
  session with no transcript left is withheld too. On a harness that has a
  marked run, an older run is also treated as people-marked, and such a summary
  withheld, once the index has let go of the links of more than 20,000
  pushed-out runs that came from another.

- **On a harness that uses profiles, runs recorded up to an unreadable
  run-ledger line are withheld.** The line may have been a run's people mark, so
  every run started before the next readable row, or within half a minute of it,
  is withheld from every caller, and so is each run that came from one. While
  the ledger ends in such a line, that is every run. A run whose own first row
  cannot be found after the line is withheld too, and a line that marks or links
  a run without naming it counts as unreadable. This covers a supervisor
  execution such a run names, or that no readable row names, and the saved
  summary of a session with no transcript left. Runs started later are
  unaffected, and so is a harness with no people records and no marked run.

- **Home's inspections, run details and streams withhold a conversation that
  used private profile notes, as its session page does.** The v1 inspections
  of its session and runs, its run detail and feed, the last output Home shows
  of a daemon that failed, its files in `inspect/raw` and the trace on its v1
  streams refuse with `people_withheld`, or leave out what it wrote, for every
  caller for now. When the records of which
  conversations used such notes can't be read, or a folder that holds its
  session logs can't be, every conversation of that harness is withheld. When
  the records can't say which execution such a conversation ran in, each one
  that had not ended before its first use is withheld. `runs.create` with
  `from` and `runs.retry` refuse a run of such a conversation the same way, and
  a trash snapshot of its working memory is not there for a caller who may not
  read it. An article is not rolled back, in Home or with `crewhaus wiki
  rollback`, to a version written in such a conversation. Its runs' rows, ids,
  states and counts stay. A harness with no people records is unchanged.

- **Proofs, a sub-agent's saved tool results and review excerpts are withheld
  with the conversation they came from.** `GET /api/runs/:id/proof` and
  `quality.proof.get` refuse with `people_withheld`; asked of every harness, the
  first leaves such a harness's bundles out and says `hidden: ["people"]`. A
  file in `inspect/raw` named for a run with no rows of its own goes by the run
  that started it, as the session logs say, and is withheld when they can't say
  and the harness keeps something from the caller. In `GET /api/review` and the
  attention list, and in the answer to a verdict on it, the entry keeps its row
  and choices, without the text it quotes; a mined case that does not say which
  conversation it quotes is withheld where anything is. `inspect/raw` does not
  open `.crewhaus/review/`. A run's search row leaves out such a conversation's
  name. Proofs and review excerpts are also withheld, with or without people
  records, for as long as Home has not caught up with a harness's run records.

- **A sub-agent's conversation whose transcript is gone is shown only to whom
  the run that started it is released.** A saved session summary names the runs
  of its conversation, each with the run that started it (`runs`), and Home's
  sessions list, session page, inspections, proofs and `inspect/raw` go by
  them once the transcript is gone, for a customer's conversation as for the
  harness's own. A summary saved by an earlier release names none, since no run
  could read a person's notes then, and is decided by the runs Home knows.
  Session recall and the knowledge index leave out the summary of a
  conversation that used private profile notes, and of each one its runs
  started, over any number of steps. There, as in Home, it is the conversation
  that is kept: when a run of one was started by such a run, so is what its
  other runs started. Where a conversation did use such notes, they also leave
  out one that names a starter which can't be told, or whose record of its runs
  can't be read; when which did can't be told, session recall brings back none.

- **The ratings browser and the list of mined cases show text only to a caller
  who may read the conversation it is from.** `GET /api/h/:id/feedback` serves
  a comment or a correction, with who wrote it, and
  `GET /api/h/:id/data/quarantine` what a case quotes, to a caller with
  `h.read.content` whom that conversation is not kept from. Every row, score
  and count stays, and `hidden` says why a text is left out. `inspect/raw`
  opens a `.jsonl` file of `.crewhaus/feedback/` or
  `.crewhaus/datasets/_quarantine/` for a caller who gets the text of every
  record in it. Where something is kept from the caller, so are words quoted
  from a conversation when nothing left says which runs were in it or what
  started it, in these lists, in `GET /api/review` and in the attention list; a
  summary saved by an earlier release doesn't say. With or without people
  records, for as long as Home has not caught up with a harness's run records,
  what is quoted from a conversation they name is left out too. When it could
  not be told whether a conversation used such notes, both lists say so in
  their note and with `unsure`. An
  article's older version that was written with private profile notes is not
  listed, nor, where a conversation used such notes, one that can't be read for
  who wrote it.

- **The sessions list carries summary text and channel peer names only for
  callers who may read conversation content.** `GET /api/h/:id/sessions` stays
  open to `h.read`; without `h.read.content` a saved summary is its counts, a
  channel conversation has no name or model, and the row says
  `hidden: ["content"]`. A conversation kept from the caller keeps its id,
  times and counts and says `hidden: ["people"]`. Search follows the list. An
  execution's row in the run list, the run detail, its feed, the process view
  and the dev and MCP server panels leaves out which conversation it ran when
  that conversation, or what the execution printed, is kept from the caller.
  With or without people records, for as long as Home has not caught up with a
  harness's run records, a conversation they name has no name or model in the
  sessions list, whose note says why, and no execution's row names its
  conversation. The note also says so when a row is kept back because what
  started its conversation could not be told.

- **A delegated merge never changes what judges it.** With
  `permissions.delegation.merge` set, a pull request waits for a person when it
  changes a file or directory a check's words select (in any spelling its
  runner accepts, including a filter such as `bun test tests/holdout`), the
  files that define how a check runs (such as `package.json`, a lockfile,
  `bunfig.toml`, `tsconfig.json`, `pyproject.toml` or a `Makefile`) and the
  scripts and files they name, a top-level module Python would import ahead
  of its own, a symbolic link, or a protected path in any spelling a
  case-insensitive file system opens as the same file. Held-out checks run in a fresh copy of the
  merge result of their own. A held-out check run by a program Home does not
  know needs the files that define it listed in `protected_paths`.

- **A request from a conversation that used private notes is shown without its
  input, and can still be decided.** It is marked when it is parked, and so is
  one of a run that holds what was read from a person's records, or where that
  can't be told. `GET /api/approvals`, `decisions.list` and the attention list
  keep its id, tool, run, state and times, and say `inputWithheld`
  (`bodyWithheld` on an attention item) and `hidden: ["people"]` in the place of
  the input. Its channel card, `crewhaus approvals show` and `crewhaus inbox
  show` leave the input out too. A request marked so is allowed once, never from
  now on: no standing rule is made from it. For any request, an input's digest
  (`inputHash`) is served only beside the input, and `inspect/raw` opens neither
  `approvals.jsonl` nor `approvals.d/`. A harness with no people records and no
  marked run or request keeps every request's input, except that of a run Home
  can't place while it has not caught up with the harness's run records. A
  compiled daemon marks its requests once it is compiled again. In Home the
  input is withheld the same way for a request of a run marked as having read a
  person's records, where they are not released to the caller.

- **An overdue dream's webhook notice names its harness.** On Home's webhook,
  `ref` on an overdue dream's notice is the harness id.

- **Failed runs with one cause are one notice.** While runs keep failing on one
  provider credential, its funding or a budget, they share one notice, and its
  `ref` is the id of their item in Needs you (`att_…`). It counts every failed
  run in a harness's records, also one started in a terminal and a failed turn
  of a daemon that keeps running. When another harness starts to fail for the
  same cause, that is another notice. While a harness's run records cannot be
  read, its failed runs wait; after ten minutes one notice of the kind
  `runs-unreadable` says so.

- **Incident and budget notices go when the number rises.** On Home's webhook,
  open incidents and the tenth of a budget that is spent are told when they
  rise; a fall sends nothing.

- **Home reads article and record names from a harness's Thredz workspace.** On
  a timer, a Home asks the workspace each registered harness's `thredz:` block
  names for the names of its articles and records, so search can find them. It
  asks with a key only when the harness's own `.env` or `.env.local` holds it,
  over https or on this computer, for at most 250 names per key every 15
  minutes. Names stay on this machine and no article's text is read. An owner
  turns it off with `knowledge.thredz.index`
  (`POST /api/v1/knowledge/thredz-index` with `enabled: false`).
- **A harness's own secrets are shown as their names even with invisible
  characters inside them.** `crewhaus daemon logs` and Home's log views print a
  line that holds such a value without its invisible characters, with the value
  shown as `«NAME»`; the characters of any other line are left alone by this.
  Where a tool call's input or an event that Home or `crewhaus runs inspect`
  shows as a record has a list of arguments as one of its fields, the string
  after a credential flag such as `--api-key` is hidden. `crewhaus approvals`
  and `crewhaus inbox` hide it in a request too, and a credential in a JSON text
  inside one. A harness's own secret is found too where JSON writes it with
  escapes, and one of several lines whatever its line ends are. In a record, and
  in the events a run stores, it is also hidden where it is a field's name,
  which then reads as the variable's name. A field keeps its name where a
  variable such as `DB_NAME` or `LOG_LEVEL` holds that word.

- **Home hides a credential in a file it shows as text wherever the file's
  structure names it.** That is under a credential's name or after its flag, in
  a list, a block of text or the lines below, and in a comment from the first
  one that names a credential on. The spec and its versions, the export, the
  graders, a proposed spec and the raw files show `"[redacted]"` there and keep
  their layout, and the name of a variable (`$NAME`) stays. A file that can't be
  read hides more: what follows a credential's name stays hidden up to the next
  top-level entry. In a note or a log, the rest of the name's line is hidden. A
  change to a spec is refused when a comment in it holds `[redacted]` or `«NAME»`
  in place of what the file has. In the differences between two specs, in Home,
  the terminal and a harness's `CHANGELOG.md`, the value after a credential flag
  reads `[redacted]` too.

- **A harness's Thredz pages in Home use the key in that harness's own `.env`
  file, and send it only over https or to this computer.** The same holds for
  its tasks in the Work view. Home reads the key from nowhere else: not from the
  environment Home runs in, a shared file that `manager.envFiles` names, a file
  such as `.env.development`, or a `.env` or `.env.local` that is a link. If you
  kept it in one of those, add it to the harness's `.env` or `.env.local`. While
  `.env.local` is a link, no key is used, also when `.env` has it: make
  `.env.local` a plain file, or remove it. A Thredz on another
  computer needs an https `thredz.base_url`. If Home runs with `HTTP_PROXY`,
  name this computer in `NO_PROXY`, and in `no_proxy` if that is set, to use a
  Thredz here over http. No redirect is followed, so `thredz.base_url` has to be
  the final address, and so does `CREWHAUS_THREDZ_BASE`. An answer is read up to
  8 MiB.

- **Every tool that takes a path works out where it lands with one shared walk.**
  It reads the path the way the system does, link by link. A path that cannot be
  looked up (too long, a loop of links, a directory that may not be searched, a
  link whose text is not UTF-8) is refused, and the message says why. A tool's own
  checks that keep it out of the run's own files read a path with the same walk.

- **A tool that clears, replaces or deletes asks about the very entry it
  changes.** `TempDir` refuses the workspace itself, with and without `clear`,
  and refuses to clear one of the run's own places or a directory that holds one,
  in every permission mode. `MovePath` and `RemovePath` ask about the entry itself,
  a link there too. `GitApplyPatch` asks git itself which symbolic links a patch
  makes, changes or moves, and refuses the patch for one of these that leads
  outside the workspace or into a place the run keeps, or whose target cannot be
  looked up: a loop of links, or a way through a name the patch takes away, a link
  it changes or a file or directory it puts a link in place of. A patch that names a
  path beyond a symbolic link (one the patch itself takes away counts too), or a
  name that is not UTF-8 or is longer than any path, is refused in every mode. A
  patch that has to do with a symbolic link (it makes, changes or takes away one, or
  names one that is there) is also refused when one name in it lies below another: to
  replace a directory by a link, or a link by a directory, takes two patches. Such a
  patch is tried in a private temporary folder first, so it is refused too when it
  names one entry of the disk in two spellings (`readme.md` beside `README.md`;
  where that folder is on another disk, also two names that may be one on some
  disk), when it leaves a link and a directory it goes through has a `.gitattributes`
  that is a link itself, when it names too many files or too large ones to copy
  there, and when its links take too long to follow. Any other patch gets git's own
  answer. `StateImport` writes one of two names that the disk holds as one file, or
  that its document holds twice, and lists the other under `refused`; under
  `sameIfFolded` a dry run names pairs that differ only in letter case or in how an
  accent is written.

- **An env file is read only when it is a regular file of at most 1 MiB.** This
  covers the shared files `manager.envFiles` names and a harness's own `.env`
  files, links followed. Anything else, such as a named pipe a secrets tool
  serves, a directory or a larger file, supplies no values to a start: preflight,
  Home's credentials view, `crewhaus harness show` and `crewhaus daemon status`
  say it was not read, and Home refuses to write to it. Of `manager.envFiles`, a
  start reads the first 32 entries, holding at most 4 MiB together. Use regular
  files, or export the values before you start the manager.

- **While an env file can't be read, a start leaves out every loader setting
  except `PATH`.** When one of the env files Bun loads is there, in the harness
  or in the directory the manager was started in, and is not a readable regular
  file of at most 1 MiB, a supervised start takes no loader or interpreter
  setting (such as `NODE_OPTIONS` or `LD_PRELOAD`) from the manager's
  environment. A directory named `.env`, such as a Python virtualenv, counts.
  Replace or rename it to pass those settings on.

- **Preflight reads `crewhaus.yaml` only when it is a regular file of at most
  16 MiB**, in Home and in the CLI. Otherwise its blocking `spec.missing` item
  says whether the file is not found, not a regular file, unreadable or too
  large, and nothing in the file is parsed.

- **Home reads and writes a harness's records only when they are regular files,
  reads each within a limit, and never waits for one.** A record it can't read,
  such as a named pipe or a file past its limit, counts as not there or is named
  as unreadable. An audit log and a session's events are read a line at a time,
  each line up to 64 MiB. Home shows the newest 64 MiB of a run's events, and
  says when older ones were left out, and a routing scoreboard of up to 32 MiB.
  A spec save, a review verdict and the start of a harness's daemon are refused,
  and not carried out, when Home can't note them in the harness's own log. In a
  run too, an approvals file or a file of run records past 256 MiB is not read,
  and nothing is decided from it.

- **A tool of your own that calls `openForReadFd` of `@crewhaus/tool-safety/fs`
  has to pass `maxBytes`.** Give the size up to which it reads a file whole, and
  a larger file is refused. Give `"in-parts"` when it reads a part at a time.

- **A question in the terminal shows the whole call.** When an interactive run
  asks whether a tool may run, the question shows all of the call, with control
  and invisible characters as escapes. A call longer than a hundred rows says how
  much is not shown and runs only after the whole word `yes`; the fields a tool
  declares for permission rules (a command, a path) are shown whole, however long
  they are. What the agent writes meanwhile appears after the answer. Compile an
  interactive harness again to pick this up.

- **A stop reaches what is running.** When a turn is stopped, by Ctrl-C in the
  terminal, by its time limit (`limits.turn_timeout_ms`), by the run's
  (`limits.deadline_ms`) or, with streaming on, by a model call's
  (`limits.model_call_timeout_ms`), a tool that is working is told to stop, and
  so is a sub-agent, and no further call of that turn runs. A sub-agent that was
  stopped is reported to the agent as an error. An open question in the terminal
  counts as answered no, and a second Ctrl-C ends the run. Compile a harness
  again to pick this up.

- **A stop and a time limit end everything a shell command has started.** When a
  turn is stopped, or a `Bash` call reaches its `timeout`, the command's shell
  and every program started from it get the signal to end, and two seconds later
  whatever is left is killed: what stands after `cd x &&`, each part of a pipe,
  a subshell. The result holds what was printed until then, and `[exit] 143`,
  `137` for a command that had to be killed, or the code of one that catches the
  signal and ends by itself. A program whose parent has ended, so that nothing
  of the command is above it (`(cmd &)`, a daemon), or that runs as another user
  isn't reached. Compile a harness again to pick this up.

- **`EnvFileUpsert` and `SecretRotate` refuse the names CrewHaus reserves for
  itself, in any letter case.** These are the names it sets for the commands it
  starts, such as `CREWHAUS_HOME_JOB` and `CREWHAUS_SERVER`. An `EnvFileUpsert`
  with `action: "unset"` still comments such a line out. `SecretRotate` rotates
  one variable of an env file, `envfile:<path>#KEY`, and refuses a whole `.env`
  or `.env.<name>` file as a `file:` reference.

- **These refuse inside a run that the API or `crewhaus runs` starts as its own
  process, and when an agent's tool starts them.** Such a run, with the hooks that
  prepare it, counts as a Home job that acts for nobody Home decided. They refuse
  in any other job Home runs too, its hooks included, unless Home decided that
  whoever asked for the job may make them. A run's own hooks count as the run
  does, and its local MCP servers as an agent's tool. Make the change in Home, or
  run the command itself in your own terminal.
  - Deciding a request: `crewhaus approvals grant`, `deny`, `supersede`, `defer`
    and `revoke`, `inbox decide`, `defer` and `undefer`, every change with
    `delegations` (`apply` refuses only when an agent's tool starts it),
    `budget extend`, `deploy approve`, `work merge` and `revert`, and
    `runs resume --decision`.
  - Re-anchoring a baseline, pinning over or loosening a protected criterion,
    applying a judge calibration while a criterion is protected, or while the
    checks file or a baseline can't be read, changing what the spec lets the
    harness do, adopting, rolling back or live-checking a change, setting Home's
    model, removing a harness a setup made, erasing what a harness knows (a
    person's data copied into another harness included), and changing something
    in a Home with `crewhaus api` or `--server`.
  - Acting as you: every change with `crewhaus access`, `create`, `github`,
    `inbox`, `people`, `repo` and `work`; `plugins grant` and `revoke`;
    `harness adopt`, `fork`, `remove` and `relocate`; `retire`; `daemon pause`,
    `resume`, `disable` and `enable`; `hangar`, `hangar serve`, `open`, `qr`,
    `rotate-token`, `expose`, `install` and `uninstall`; `login` and `logout`;
    `runs create`, `cancel` and `retry`; `changes decline` and `withdraw`;
    `project discover` and `exclude`, and connecting or disconnecting a usage file;
    `review next` and `resolve`; `rate` and `feedback` with `--adjudicate`; and
    `knowledge reindex`.
    Help, the lists, `hangar serve --smoke`, and the dry runs of `retire`,
    `people export` and `people erase` still answer.
  - Running past a pause: there `--ignore-pause` counts for nothing, so a run, an
    eval or `daemon submit` on a paused harness exits 39.

- **`crewhaus services setup` checks the server's certificate on every request,
  whatever the environment says**, and prints nothing of what it sends. For a
  proxy with its own certificate, export `NODE_EXTRA_CA_CERTS`.

- **Applying advice from Home writes the change you previewed.** The preview
  answers `proposalRev` beside the spec's `rev`, and a confirm sends both back:
  `proposalRev` as it is, `rev` as `expectedRev`. When the suggestion has changed
  since the preview, Home answers 412 and writes nothing; preview it again. A
  confirm without `proposalRev` answers 428. The preview shows the whole change,
  and one that Home does not show word for word is refused.

- **Files that hold what a harness learned are regular files inside it.** The
  commands that keep them refuse a link or a special file in their place, and a
  folder on the way that leads out of the harness: the file is left as it is and
  named, and the command exits 1. Put a regular file there, or name a file
  elsewhere with `-o` where the command takes it. A link to a folder inside the
  harness is followed. These do:
  - `crewhaus lessons update` and `crewhaus lessons retire`;
  - `crewhaus faq distill`, `crewhaus fewshot harvest` and `show`, and
    `crewhaus optimize --few-shot`;
  - `crewhaus dataset mine`, `crewhaus advise`, `crewhaus route propose`,
    `crewhaus egress review --propose`, `crewhaus pii tune --write` and
    `crewhaus security corpus`;
  - `crewhaus upgrade --hoist-models` and `crewhaus migrate memories`, which read
    logs of up to 64 MiB. `migrate memories` still does the other stores;
  - `crewhaus eval leaderboard --export-priors`, `crewhaus watchme report` and
    `synthesize`, and `crewhaus doctor --philosophy-alignment` with `--json` or
    `--accept-baseline`;
  - `crewhaus mcp doctor` and the intake pause of an `slo:` block, which say so
    and go on.

- **Standing rules are the owner's, also on a harness with no list of who may
  approve.** Home's access records say who the owner is. A member allows a call
  once and asks the owner for the rule. That covers `crewhaus approvals grant`
  with `--always` or `--pattern`, `crewhaus approvals revoke`, `crewhaus
  permissions suggest --apply`, and standing rules, delegations and "from now on"
  in Home. With no owner on record, as on a computer where no Home is set up,
  nothing changes. Access records that can't be read give nobody the owner's part.

## [0.8.3] - 2026-11-15

A Cloudflare Worker built with `crewhaus compile --emit-as cf-worker` answers
`POST /chat` only with its bearer token, runs a tool only when an `alwaysAllow`
rule covers the call, and is built only from settings the worker enforces.

### Changed

#### Before you upgrade

**Changes that can affect a harness without opting in.** No spec has to turn
these on: they reach every harness that uses what each one names.

- **A Cloudflare Worker answers `POST /chat` only with its bearer token.** A
  worker built with `crewhaus compile --emit-as cf-worker` serves `/chat` to a
  request carrying `Authorization: Bearer <token>` that matches its
  `CHAT_TOKEN` Worker secret, compared in constant time. A missing or wrong
  token is answered with 401, and while `CHAT_TOKEN` is unset every `/chat`
  request is answered with 503 and the code `NO_CHAT_TOKEN`. `OPTIONS` and
  `GET /health` answer without a token; `/health` returns `{"ok":true}`.
  Browser clients may send the header (CORS allows `Authorization`). A worker
  meant to answer anyone sets `cf_worker.public_chat` to `true` in its spec, a
  key `crewhaus optimize` never changes, and the compile warns. To pick this
  up, recompile, run `npm install` in the bundle (its `package.json` pins the
  `@crewhaus/worker-runtime` its `worker.js` imports), run
  `wrangler secret put CHAT_TOKEN` (for `wrangler dev`, put the token in
  `.dev.vars`), have your clients send the token, and redeploy.

- **A tool runs on a Cloudflare Worker only when an `alwaysAllow` rule covers
  the call.** Before every tool call the worker decides with the spec's
  `permissions.rules` and `permissions.mode`: a matching `alwaysDeny` or
  `alwaysAsk` rule wins over any `alwaysAllow`, `mode: auto` reads as
  `default`, and `mode: plan` runs only read-only tools. Any other call gets an
  error tool result saying it needs approval and the worker has nobody to give
  it, and the tool does not run. The compile names each listed tool that a rule
  without arguments, or the mode, refuses on every call. Add a rule such as
  `{ type: alwaysAllow, pattern: WebFetch }` for each tool the worker should
  run (a rule names a tool by its registered name, `WebFetch`, not by its
  `webFetch` key), then recompile, run `npm install` in the bundle and
  redeploy. A spec's rules decide its local build too, where that rule lets the
  tool run without asking: for a spec you also build locally, scope the rule
  to what the worker needs, such as `WebFetch(https://api.example.com/**)`, or
  keep it in a spec you compile only with `--emit-as cf-worker`.

- **`--emit-as cf-worker` builds a worker only from settings the worker
  enforces.** The compile stops, naming each path and why, when the spec
  declares `hooks`, `budget`, `security`, `agent.rate_limits`, a `model_pool`,
  `limits.turn_timeout_ms`, `limits.model_call_timeout_ms`,
  `limits.loop_detection.escalation: justify`, a workflow step or graph node of
  `kind: judge`, or a graph edge with `when`. This holds for the CLI and for
  `@crewhaus/compiler-worker`'s `POST /compile`; redeploy a compiler worker you
  run yourself. The worker enforces `permissions` as above, and
  `limits.max_tool_iterations`, `limits.context_limit`, `limits.deadline_ms`
  (checked before each model call; on a workflow it bounds the whole run, as a
  local workflow's does), `limits.max_concurrent_tools` (it runs one tool call
  at a time) and `limits.loop_detection`. A workflow worker starts no step
  once `limits.deadline_ms` has passed since the run began, and its stream
  ends with an `error` frame naming that step: set it to the time the whole
  run may take. To cap spend, set a spending limit on the Anthropic account the
  worker's key belongs to. Keep other settings in a spec you compile without
  `--emit-as cf-worker`.

## [0.8.2] - 2026-11-12

A channel daemon's webhook routes and a managed daemon's federation route read
at most a fixed number of bytes.

### Changed

#### Before you upgrade

**Changes that can affect a harness without opting in.** No spec has to turn
these on: they reach every harness that uses what each one names.

- **A channel daemon's webhook handler reads at most a fixed number of bytes.**
  A request whose body is larger is answered with 413 before its signature is
  checked; the limit is 1 MiB, and `CHANNEL_WEBHOOK_MAX_BYTES` changes it.
  Recompile a daemon to pick this up.

- **A managed daemon checks a JSON-RPC bearer before it reads the body, and
  reads at most a fixed number of bytes of a federation request.** A JSON-RPC
  request without a valid bearer is answered with 401, whatever its body. With
  federation on, a `POST /federation` request whose body is larger is answered
  with 413 before the peer is authorized; the limit is 1 MiB, and code that
  calls `createGatewayServer` itself can set `federation.maxBodyBytes`.
  Recompile a daemon to pick this up.

## [0.8.1] - 2026-11-08

Fixes and hardening for run input, the runtime-state floor, git tools,
`crewhaus serve --mcp` and service setup.

### Changed

#### Before you upgrade

**Changes that can affect a harness without opting in.** No spec has to turn
these on: they reach every harness that uses what each one names.

- **A daemon stops on an unset tool-config variable with exit 2.** After a
  recompile, a `channel`, `managed` or `crew` daemon whose `tool_config` or
  `chains` block reads an unset variable exits 2 with one line naming the
  variable, where it exited 1. Supervision still counts it as a crash, and its
  status reads "crashed (exit 2)" instead of "unclassified failure".

- **Run input is screened where it enters.** Text that starts or continues a
  run through the managed API (`runs.create`, `runs.continue`) and batch queue
  payloads are classified at a new trust origin, `api`. Messages sent to a
  Cloudflare Worker's `/chat` endpoint, whatever their role, and a voice
  caller's speech, once the OpenAI Realtime adapter transcribes it, are
  classified at `channel`. A malicious API, queue or Worker input is refused
  before any model call, as is one too long for the check to read: the managed
  API answers `input_blocked` (HTTP 422), the queue job fails with
  `input_blocked` without a retry, and the Worker request ends with an `error`
  event. A malicious voice transcript cancels the reply in progress and is
  removed from the conversation, and malicious text an application sends into
  a voice session is not sent. A suspicious input runs, with a warning. Kept
  API and queue text carries its origin: a call to an external tool that
  carries a match goes out with a warning, the run's log line names `api` in
  `originsFound`, and the egress audit records it where the harness keeps one.
  On a Worker, what a tool returns is classified at
  `tool`, and a malicious output reaches the model as a redaction notice.
  Voice sessions now ask the realtime provider to transcribe the caller, which
  the provider bills as transcription.
  Recompile a managed daemon, batch worker or voice harness, and recompile and
  redeploy a Worker, to pick this up.

- **The runtime-state floor also covers a harness's settings, run files, gate
  records and environment files, and Hangar's directory.** Beside
  `.crewhaus/sessions`, `.crewhaus/tool-results` and `.crewhaus/proofs`, no
  permission rule lets an agent's tool write: `.crewhaus/run` (the runfiles, logs
  and control files a daemon keeps there); the settings file
  `.crewhaus/settings.json`; what a harness's gates and janitors read,
  `.crewhaus/approvals`, `.crewhaus/environments.json`, `.crewhaus/graders`,
  `.crewhaus/judge-calibration.json`, `.crewhaus/evals`, `.crewhaus/datasets`,
  `.crewhaus/retention.json`, `.crewhaus/audit`, `.crewhaus/graphs` and
  `.crewhaus/advice`; the working directory's `.env`, `.env.local`,
  `.env.development`, `.env.development.local`, `.env.production`,
  `.env.production.local`, `.env.test` and `.env.test.local`, and any file
  `manager.envFiles` names; its `bunfig.toml` and `.npmrc`; the `approvals.jsonl`
  beside session logs that `CREWHAUS_SESSION_DIR` puts at the working directory;
  a managed run's whole tenants root; and Hangar's directory and registry:
  `~/.crewhaus/hangar` and `~/.crewhaus/harnesses.json` always, and wherever the
  run's `CREWHAUS_HANGAR_ROOT` or `CREWHAUS_REGISTRY_ROOT` puts them. The floor
  also reads the directory a call keeps a tool's store in. In a working directory
  that holds `crewhaus.yaml` or `crewhaus.yml`, it also covers `dist`, `build` and
  `node_modules`; in a compiled non-interactive bundle running from that
  directory, it also covers `crewhaus.yaml`, `crewhaus.yml`, `tsconfig.json`,
  `jsconfig.json` and `package.json`; a bundle started from inside its own
  directory covers its own code files and the other spellings of their names,
  `package.json`, `bun.lock`, `bun.lockb`, `node_modules`, `tsconfig.json`,
  `jsconfig.json`, `crewhaus.yaml` and `crewhaus.yml`; and a compiled
  non-interactive bundle in a directory below covers that directory, the spec's
  names at the working directory, and `node_modules`, `package.json`,
  `tsconfig.json` and `jsconfig.json` from its parent up to the working directory.
  `CompileBundle` refuses another directory whose output leads into one of these
  or holds one.
  Read from a tool that declares no paths, a relative `dist`, `build`,
  `node_modules`, `package.json`, `tsconfig.json` or `jsconfig.json`, or a name
  below one, is not taken for a path; an absolute one is. The compiled CLI is built
  with `--no-compile-autoload-bunfig`, so it reads no `bunfig.toml` from the working
  directory. Only `bypass` mode skips the floor, and the file tools that check
  their own targets refuse even then, as `DatasetPut`, `SpecPin` and `DeployRollback` do for what lands in one
  of these, and `EmitTraceEvent`, `ExperimentLedger`, `KvSet`, `KvDelete`,
  `CounterIncrement`, `CheckpointSave`, `JournalAppend`, `BlackboardPost`,
  `NoteWrite`, `IndexBuild` and `DedupeMark` for a record a link leads to one.
  CrewHaus itself still writes these files, and a tool that keeps its own store
  there, `EmitTraceEvent` in the run's own record, `DatasetPut` in
  `.crewhaus/datasets` and `EvalBaselinePin` in `.crewhaus/evals`, still adds to
  it. The floor refuses `HooksManage` on the harness it runs in, and
  `EnvFileUpsert`, `SecretRotate` or `DoctorFix` on those environment files; they
  work on other files and other harnesses as before. `Bash` and `RunCommand`
  remain outside what the floor can see. Recompile a daemon to pick this up.

- **The runtime-state floor also denies a tool call that writes a path named
  `.git`, and read-only git tools fetch nothing.** A non-read-only call that
  names a path with a `.git` name is denied before any rule is read, in every
  mode but `bypass`, and `ArchiveExtract` and `StateImport` refuse such an entry
  in every mode. Git itself, and people, still change a repository's config and
  hooks; a tree copied with its `.git` is copied as before. In a partial clone,
  `GitShow`, `GitLog`, `GitDiff`, `GitBlame` and the other read-only git tools
  report an object that is not on disk as missing. `Bash` and `RunCommand` remain
  outside what the floor can see.

- **Tools that move a tree or write beneath a directory they are given check
  what they would write.** `GitSwitch`, `GitCherryPick`, `GitStashPush` and
  `GitStashPop` work out the files a call would change, renames included, and
  refuse in every mode one that lands on the runtime-state floor. `HarnessRetire`
  refuses the harness it runs in, and `GitWorktreeAdd` is denied a path that
  holds a floor root. `SpecPin`, `DeployRollback`, `KnowledgeSync`,
  `ExperimentLedger`, `RouteControl`, `HarnessRetire` and `StoreMigrate` refuse
  in every mode a file they would write whose path resolves onto the floor.
  `ManifestDependencySet` refuses in every mode, a preview included, a manifest
  it finds in a directory when that file is on the floor, and `SecretRotate` a
  rotation whose lock, journal or kept copy of a `file:` secret would land there.
  A person runs those from a terminal.
  On git older than 2.40, a pick or pop runs with rename detection off, as does a
  pop or a pick of several commits on git older than 2.45, so a rename across
  such a change is reported as a conflict.

- **`HarnessRegister` relocates or removes a row, or sets its `hidden`, `groups`,
  `group` or `order`, only when its directory is inside the agent's workspace or
  is gone.** Any other row stays as it is, and the operator changes it with
  `crewhaus harness relocate`, `crewhaus harness remove`, `crewhaus harness group`
  or the Library in `crewhaus hangar`. `tags`, `notes` and `pinned` work on every
  row.

- **An optimizer patch leaves who approves a write as it stands.** A patch from
  `crewhaus optimize` or `optimize --from-advice` that changes
  `transaction_policy.defaultWriteApproval`, at that path or through its block,
  is refused with the reason, because an eval cannot see a human approval go
  away. A block patch carries the spec's value, as `crewhaus onchain tune`'s
  does. `maxValueWei` and `simulationRequired` stay tunable. Change who approves
  a write by hand or with `crewhaus propose`.

- **The egress check's lineage covers a resumed run and the value of a
  `NAME=value` line.** A run resumed from a session log tags the tool results it
  replays at `tool`, and a credential-shaped value on an upper-case `NAME=value`
  line is tagged on its own. A later call to a model-chosen destination that
  carries such text verbatim is refused, as it is within one run, and a
  configured sink records a warning. A call a person approved on a parked
  approval goes out as approved, also under the rule an always-allow saves, for
  the call that repeats the approved input: the egress audit records its match
  as a warning that names the
  approval, and every other call in the run meets the check as any call does.
  The approval stays unspent when the justification check or a tool's rate limit
  refuses its call.
  State tools and `GitApplyPatch` refuse a write or a link that resolves into
  the runtime's own record of a run. The requirements ledger holds what a person
  wrote: a grader's correction and other runtime-authored turns stay out of it.
  Recompile a daemon to pick this up.

- **`crewhaus serve --mcp --sse` listens on this computer only.** The server
  binds `127.0.0.1` and answers a request whose `Host`, and `Origin` if it sends
  one, name this computer, and that carries its bearer token. To reach it from
  another machine, use an SSH tunnel, or a channel bundle's `/mcp`.

- **A managed daemon saves a signing secret it generates to
  `.crewhaus/run/gateway-jwt-secret`.** With no `CREWHAUS_GATEWAY_JWT_SECRET`,
  the secret goes to that file, mode 0600, replaced each boot, and the log names
  the path. Mint a token from the file, or set the variable to keep tokens valid
  across restarts. A daemon that cannot save the file exits and names the
  variable. Recompile a daemon to pick this up. `CREWHAUS_TENANTS_ROOT` belongs
  at an absolute path outside the harness directory, such as
  `/home/you/.crewhaus/tenants/<harness>`, in place of the example in 0.8.0's
  notes, so tenant data stays apart from the harness's own files: a managed
  daemon whose spec declares a tool that may work on files says so at boot when
  the root lies inside.

- **On a `channel` or `managed` harness, a tool call that names a credential file
  is refused.** Whatever a rule says, an agent's tool call that names one of
  these is denied: a file named `.env` or `.env.<name>`, or `.npmrc`, in any
  directory (`.env.example`, `.env.sample` and `.env.template` are fine); a file
  `manager.envFiles` names; `.crewhaus/secrets`; `.crewhaus/identity.json`; and
  `.crewhaus/run/control-token`, `.crewhaus/run/mcp-token`,
  `.crewhaus/run/gateway-jwt-secret`, `.crewhaus/run/logs` and
  `.crewhaus/run/control/keys`. A sub-agent of such a run follows the same rule.
  There `StateExport`, `Grep`, `IndexSearch`, `GitAdd`, `GitStashPush`, `GitDiff`
  and `GitShow` leave these files out, `GitApplyPatch` and `StateImport` refuse an
  input that names one, and `SecretLookup` refuses a reference that reads one.
  Only `bypass` mode skips this, and `Bash` and `RunCommand` remain outside what
  it can see. Recompile a daemon to pick this up.

- **A harness directory that holds the home directory stops a supervised start
  for an acknowledgement.** `crewhaus daemon start`, `restart` and `submit` and
  Hangar's Start report the blocking preflight finding `workspace.holds-home`.
  `--ack workspace.holds-home`, `--force` or Start anyway proceeds for that
  start, and the next start asks again, an automatic restart included. A run
  that starts in such a directory also prints one `[workspace]` line on stderr,
  which a compiled bundle picks up at its next compile. A harness in a directory
  of its own, under the home directory or elsewhere, sees neither.

- **`crewhaus serve --mcp --sse` asks for a bearer token.** The token is
  `CREWHAUS_MCP_TOKEN`, or one saved at each start to `.crewhaus/run/mcp-token`
  (0600), and the start banner names which, never its value. Send it as
  `Authorization: Bearer <token>`, as for a channel bundle's `/mcp`. A second
  `--sse` start in one directory replaces the file; set the variable to run two.

## [0.8.0] - 2026-10-25

**Answers that carry their proof.** A spec can now require evidence for what
its harness says. The new `provability:` block sets a floor on a four-rung
ladder. At `cited` every claim names a source. At `grounded` the run read
that source, and it says what the claim says. At `checked` a tool the run
called computed the value, and a pure tool is run again to confirm it. At
`proven` a proof checker accepted a proof of the claim. Before an answer is
served, a deterministic gate checks each claim against what the run
recorded. An answer that falls short is retried with a note naming what
failed, handed to a stronger model, served with a visible ✗, or refused, as
the spec's `on_fail` says, and the verdict travels with the answer as a proof
bundle. The gate is off until a spec turns it on: a spec without the block
runs as before, apart from the changes under **Before you upgrade** and the
fixes under **Fixed**. Specs stay `version: 2`, with nothing to migrate. The
design is in
[design/0.8.0-provability-release.md](design/0.8.0-provability-release.md).

**0.8.0 also ships the 0.7.1 hardening, which makes the 0.7.0 tools safe to
grant.** 0.7.1 was never tagged, so its notes are part of this entry: under
each heading below the provability release's entries come first, and the
hardening's follow as they were written. An audit of 0.7.0 found that
its new tools did less than the release notes said, and could do more than a
spec allowed. A permission rule could be dodged by spelling a call another
way. A tool could write through a symbolic link planted in the workspace, or
hang on a crafted file or pattern. The model could choose which environment
variable a tool sent as a credential. And `tool_config` never reached many of
the tools that read it, while shapes other than `cli` could not use the new
tools at all. This release fixes what the audit confirmed, apart from the
items under **Known limitations**. Most specs need no change. To upgrade: use
Bun 1.3.14 or later; run `crewhaus lint` and `crewhaus compile --strict` on
each spec, which point out most rules, tool lists and `tool_config` blocks
this release reads differently; read **Before you upgrade** under Changed;
then recompile your bundles, since a bundle uses the packages of the CLI that
built it.

### Added

#### Provability

- **The `provability:` block**, on cli, channel, managed and research specs.
  `provability: grounded` sets the floor and takes every default. The object
  form is strict, so a misspelt key fails the build, and the error names each
  key that is wrong. Beside `level` it takes `on_fail` (`retry` by default,
  `halt`, `note`, or `escalate`, which needs `agent.model_pool`),
  `max_retries` (default 1), `threshold` (the share of claims that must meet
  the floor, default 1.0), `scope` (`session`, or `turn` for evidence from the
  current turn only), `assumptions` (`allow` or `forbid`) and
  `max_assumptions`, `render` (`footer`, `none` or `json`), and four
  sub-blocks: `sources` (host-glob `allow` and `deny` lists, `bibliographic`
  to accept free-text references, and `resolve: head` for a reachability
  check), `grounded` (`coverage`, default 0.8; `window_tokens`, default 60;
  `independent`, the distinct origins each claim needs, default 1),
  `execution` (the tools whose results count as evidence, by default
  `[all-compute, all-verify, -goldenUpdate]`, the read-only computation and
  verification tools; `replay`; `max_replays`) and `formal` (`checkers`, by
  default `[builtin, smt]`, with `builtin` added when a list leaves it out; an
  `image` for the lean4 checker; the Lean pre-scan's `forbid` list;
  `timeout_ms`). An optional `judge.model` may excuse a paraphrase the
  grounded check missed, and nothing else; it is metered as a judge under
  `budget.judge_share`, and `judge.allow_self_judge: true` accepts a judge
  that is also a serving model. On research, `on_fail` defaults to `note`,
  and `retry` or `escalate` lower to `note` with a warning. A crew spec
  accepts the block with an `accepted-but-unwired` warning, and every other
  shape rejects it. `level: off` compiles to the same bytes as no block at
  all.
- **The gate.** It runs where the `evaluation:` judge runs, once a turn's tool
  calls are done, and before the judge, so an attempt the gate sends back
  costs no judge call (the judge grades only an answer the gate accepted, or
  one served after `note` or once its retries ran out); each gate keeps its
  own retry cap. A claim is a sentence, not a question, that carries a
  citation marker, states a number or has three content words, outside code
  and title headings; a definition line is not one, but text it shows after
  its source (a link title aside) is read as a claim citing that definition.
  Each claim must bind, through a `[n]` marker and a `[n]: <source>`
  definition line, to evidence at or above the floor: a URL, a `doi:` or a
  workspace path, `tool:<toolUseId>`, or `proof:prf_…`. A claim may instead
  rest on a declared assumption, `[A1]: assume: …`, which is never evidence,
  is left out of the score and is always counted. An answer in which no claim
  is found passes as vacuous only when it carries no citation marker and no
  figure outside a question. On a fail, `retry` re-runs the turn with a note
  listing each unmet claim, what it cited and why that did not count (never
  fetched text), ending with an instruction to run `ProvabilityPreflight` on
  the next draft; once `max_retries` is spent the last answer is served with
  ✗. `halt` stops the run at the first failing verdict, with the new failure
  class `provability` and exit code 37 (`EXIT_CODES.provability`); on the
  cli, where an answer streams as it is written, the refused answer has
  already printed, and its ✗ footer follows it. `escalate` re-runs the turn
  on a stronger pool candidate and shares the cascade's `max_escalations`. A
  verifier that errors does not stop a healthy run: the answer stands, with
  an `unverified` bundle that says so.
- **What each rung checks.** Higher-rung evidence meets a lower floor.
  `cited`: every marker is defined, and every source can be located (an
  http(s) URL on a host `sources` allows and not a private address, a `doi:`,
  or a workspace file that exists). `grounded`: the cited page or file was
  fetched or read in this session, as its log records it (child sessions
  included, so a compaction does not lose it), and the claim's words sit
  within one window of it, a quotation verbatim; a page is found under the
  address asked for and the one a redirect reached. `checked`: the claim cites
  `tool:<toolUseId>` of a successful call to a tool on `execution.allow`, its
  result contains the claim's figures, and a pure tool is run again with the
  logged input to confirm the result. `proven`: the claim cites `proof:prf_…`,
  a proof a checker accepted in this run whose recorded claim matches the
  sentence; the bundle lists the formal statement beside the prose, the
  hypotheses the proof rests on, which count as assumptions, and any axiom
  beyond the checker's standard ones.
- **A proof bundle with every gated answer.** One bundle, every surface: a
  footer line after the answer on the cli and on a channel reply
  (`── provability · grounded ✓ · 6/6 claims · 3 sources · 0 assumptions`,
  then the bundle's path; a fail adds `unmet: [2] [5]`), a `proof` field on
  the managed gateway's run results, a `## Provability` section in a research
  report, a `provability_graded` line in the trace and the session log, a
  hash-chained `provability_evaluated` record when the audit sink is wired,
  and a JSON file at `.crewhaus/proofs/<spec>/<sessionId>/turn-<n>.json`, mode
  0600. A retried turn keeps every pass, the k-th as `turn-<n>.<k>.json`, and
  the last is the turn's standing bundle. `crewhaus state backup` carries them
  with the rest of `.crewhaus/`, except on the managed shape: there each turn
  runs under its tenant, and the bundles live under
  `<CREWHAUS_TENANTS_ROOT>/<tenant>/proofs/<spec>/` (default
  `/tmp/crewhaus-tenants`, which state backup does not reach and an OS tmp
  cleaner may delete); the daemon says so at boot when the variable is unset.
  Point `CREWHAUS_TENANTS_ROOT` inside `.crewhaus` (for example
  `.crewhaus/tenants`) to keep them, or back that root up separately.
  `render: none` leaves the footer out and `render: json` prints the bundle.
  Where the reader watches the answer stream (the REPL and
  `crewhaus run --prompt`), a rejected attempt gets its ✗ before the retry,
  and a final message that states nothing ("Done.") has the turn's printed
  text graded in its place. A line the model
  writes in the footer's shape is shown marked
  `(model-written, not the verdict)`. A source the run wrote itself before
  reading it back still grounds, but the bundle names the call that wrote it
  and the footer reads `1 source (1 written by this run)`.
- **Three proof tools**, `ProofCheckers`, `ProofCheck` and
  `ProvabilityPreflight`, in a new `proof` category that rolls up under
  `all-safety`. A gated cli, channel or managed spec gets them without listing
  them: `ProvabilityPreflight` at every floor, the other two at `proven` or
  when its `formal.checkers` is not the default. `ProofCheckers` lists the
  checkers this harness can use, each with its statement language.
  `ProofCheck` (`{ checker, claim, statement, proof }`) runs a checker, saves
  the artifact, accepted or rejected, under
  `.crewhaus/proofs/<spec>/artifacts/`, publishes a `proof_checked` event, and
  returns the `prf_` id to cite, or the reason and a counterexample.
  `ProvabilityPreflight` runs the gate's own verifier over a draft and returns
  what the gate would say, without sending HEAD requests, replaying tools or
  asking the judge. `ProofCheckers`, `ProvabilityPreflight` and
  `ProofCheck(builtin)` are allowed by default, so a `proven` harness works
  headless; `ProofCheck` with `smt` or `lean4` starts a container and asks.
- **Three proof checkers.** `builtin` is a small certificate checker that
  needs no sandbox: exact rational arithmetic, propositional connectives and
  quantifiers over explicit finite domains, checked step by step from a
  certificate that names each step's rule, or `eval` for a statement it can
  evaluate outright. It runs in a worker thread, under a deadline of at most
  10 seconds. `smt` hands SMT-LIB 2 to Z3: the hypotheses and the negated
  goal, where `unsat` proves the claim and a model is the counterexample.
  `lean4` runs Lean 4 with `Init` and `Std` (point `formal.image` at a
  Mathlib-equipped image when a proof needs more); a pre-scan refuses the
  `formal.forbid` tokens (`sorry`, `axiom`, `native_decide` by default) before
  Lean runs. A proof resting on `sorryAx` is rejected, and so is one that
  trusts the compiler (`decide +native`, `bv_decide`) while `native_decide` is
  forbidden; any other axiom beyond `propext`, `Classical.choice` and
  `Quot.sound` is recorded. The two sandbox checkers run only in a container
  sandbox, never on the `noop` backend, with no network and a read-only root,
  in curated images published as `ghcr.io/crewhaus/sandbox-z3:0.8.0` (Z3
  4.16.0) and `ghcr.io/crewhaus/sandbox-lean4:0.8.0` (Lean 4.34.1):
  distroless, non-root, with no shell, built from sha256-checked official
  releases. A new `sandbox-images` release job builds each image, runs it the
  way the sandbox does, and only then pushes it;
  `scripts/build-sandbox-images.ts` builds them locally.
- **`crewhaus provability show | check | audit | checkers | prune`.** `show`
  renders a persisted bundle in long form: the latest, or the one `--session`,
  `--turn` and `--pass` name, with `--json` for the file as stored.
  `check <answer.md> --level <rung>` runs the gate offline over any document,
  against an `--evidence` directory or a session's log, and exits 1 on a fail,
  so a generated report can be gated in CI; `--report` grades a research
  report as its own gate did, and `--tenant` reads a managed tenant's log and
  proofs. `audit` rolls bundles up (achieved rungs, unmet reasons, assumption
  and judge-waiver rates) and lists gaming signals: one piece of evidence
  bound to many unrelated claims, replays that did not match, proofs that
  restate the prose, and sources the run wrote itself. `checkers` says which
  checkers can run here, and why not. `prune --older-than 90d` deletes old
  bundles and keeps proof artifacts. `show`, `audit` and `prune` read a
  managed harness's bundles with `--tenants-root`.
- **`crewhaus init --provability <rung>`** starts a spec with the block and
  the tool its rung needs (`read` and `webFetch` at `grounded`, `evaluate` at
  `checked`), then prints anything still missing in `crewhaus lint`'s words.
  `init --interactive` asks one question about it, and its research template
  starts at `provability: cited`.
- **The `provability` default skill** tells the model what the gate checks and
  how to cite so it passes: markers and definition lines, fetching before
  citing, a computation cited as `tool:<toolUseId>`, the proof steps at
  `proven`, and `ProvabilityPreflight` before finishing. The spec's own floor,
  checkers and settings are filled in. It is registered only when the block is
  on, so other bundles carry no new prompt text, and a gated parent's
  sub-agents are shown the parts that apply to them; only the parent's final
  answer is gated.
- **The research report gate.** A research run's rendered report is checked
  against the pages its citation tracker fetched. The report gains a
  `## Provability` section after `## Citations`, `report.json` a `proof`
  field, and the bundle is saved as `.crewhaus/research/<runId>/proof.json`; a
  `provability_graded` line goes to stdout, and `on_fail: halt` exits 37. Its
  evidence is fetched pages, so the gate reaches `grounded` at most, and a
  `checked` or `proven` floor warns at compile time and when the run starts.
  Branches are told how to cite, and `CiteFact` gives each fact the number it
  will carry in the report. Without the block the report is byte-identical.
- **The managed gateway carries the bundle.** `RunsCreateResult` and
  `RunsContinueResult` gain an optional `proof`, so a client reads the verdict
  beside the `reply`, which stays the answer alone, and `runs.subscribe`
  streams the `provability_graded` event. The protocol version stays
  `crewhaus.v1`.
- **Measuring a rung.** `crewhaus eval --provability <rung>` runs every sample
  through the gate at that floor without editing the spec, and adds the
  `provability.*` graders: `claimCoverage`, `rungAchieved`,
  `citationValidity`, `assumptionRate`, `replayIntegrity` and
  `costPerProvenClaim`, which is reported and never a bar. A sample passes
  only when your graders pass and every provability bar holds. A dataset
  sample's `metadata.provability` sets its own floor and the sources it
  expects (`expected_sources`), each sample's bundle is saved as
  `<sample>/proof.json`, and a custom grader reads it as `RunArtifacts.proof`.
  A spec that declares the block is gated the same way without the flag; name
  the graders with `type: registry` in its graders file to grade it. A
  `--provability` run is never a baseline: `--gate`, `--sentinel`, `--models`
  and `--voice` are refused with it. A channel bot evaluated through
  `compile --with-eval-harness` hands its bundles to the graders too.
- **The optimizer, advice and watch-me read the gate.** The optimizer may tune
  `provability.threshold`, `max_retries` (not on research),
  `grounded.coverage` and `grounded.window_tokens`, and refuses any patch that
  moves `level` or `on_fail`, a whole-block patch included. `crewhaus advise`
  flags a harness when, over five gated turns or more, at least a fifth end
  failing (`provability-pressure`, naming the dominant unmet reason and
  attaching a `max_retries` patch where one may help, never a lower floor) or
  stand unverified (`provability-unverified`). The watch-me report takes its
  grounding numbers from the gate's verdicts for turns graded at `grounded` or
  above.
- **Checks.** `crewhaus lint` warns about a floor the spec cannot reach (no
  tool that can read a source at `grounded`, `provability-no-source-tool`;
  nothing on `execution.allow` the agent can call at `checked`,
  `provability-no-execution-tool`; an `execution.allow` entry that names no
  tool, `provability-execution-unknown-tool`), about `formal.checkers` that
  lists only sandbox checkers (`provability-sandbox-only-checkers`), a sandbox
  checker that would wait for approval on a channel or managed harness
  (`provability-proofcheck-asks`), and a waiver judge that is the serving
  model (`provability-self-judge`). `crewhaus compile` warns
  `provability-inert-block`, `provability-on-fail-degraded`,
  `provability-execution-unresolved`, `provability-image-unused`,
  `provability-research-rung-unreachable`, and `model-plan-self-judge` at
  `provability.judge.model` when the waiver judge is a serving model;
  `--strict` fails on each. `doctor --philosophy-alignment` gains three
  findings (one citation-marker grammar in the tree, no model adapter in
  `@crewhaus/provability`, the floor not optimizable), and `doctor --probe`
  probes the sandbox checkers the spec's harness runs. `crewhaus sessions
  tail` shows the gate's verdicts and the checker runs, `crewhaus models
  explain` and `models audit` list the waiver judge, and Hangar serves a
  run's bundles at `GET /api/runs/:sessionId/proof`.
- **New packages**: `@crewhaus/claim-ledger` (the text layer: claims,
  citations, numbers, now shared by `FactCrossCheck`, the faithfulness graders
  and the gate), `@crewhaus/provability` (the ladder, its verifiers and the
  bundle), `@crewhaus/proof-checker` (the checker interface and the three
  checkers), `@crewhaus/tool-proof` (the three tools),
  `@crewhaus/evaluation-service` (one composition root for both in-loop gates,
  which the cli, channel and managed emitters, `crewhaus run` and
  `crewhaus eval` call), `@crewhaus/grader-provability`,
  `@crewhaus/sandbox-image-z3` and `@crewhaus/sandbox-image-lean4`.
- **For tool and library authors**: `OperativeArg` gains `reads` and
  `readsWhen`, for a path the tool only reads (the runtime-state floor leaves
  it out; every rule still reads it); `RuntimeBridge.protectedRoots` hands a
  tool the run's state roots, and `@crewhaus/tool-safety/fs` the checks a tool
  that writes beneath a directory makes against them; `@crewhaus/tool-fetch`
  exports `guardedHead`, a HEAD request under the Fetch tool's guards (the
  Fetch tool itself is unchanged); `@crewhaus/report-writer/provability` is
  the research report gate; and `@crewhaus/gateway-protocol` exports the
  bundle's zod schema, `ProofBundle`.

#### Tool contracts and settings

- **`@crewhaus/tool-safety`**: shared guards for tool authors, so a tool
  package does not write its own. `./regex` runs a caller's regex under a
  deadline and answers matched, not matched or undetermined; `./streams`
  reads process output, HTTP bodies and files within a byte budget and
  refuses FIFOs; `./fs` opens, writes, walks and copies without leaving a
  root or writing through a link; `./env` reads a credential only from a
  variable the operator allowed and scrubs what comes back. It runs on Bun
  only; its README's adoption table says which helper replaces what.
- **`operativeArgs` on a tool definition**: the input field or fields a
  permission rule is about, and what kind each is — path, URL, command,
  recipient, id or text. A declaration also says how a value is read: whether
  it is `within` another field (a repository as `owner/repo`, a path from the
  tool's `cwd`, with `withinDefault` for the folder a left-out one means),
  what a left-out value stands for, whether the tool walks what is beneath a
  path (`beneath`, with `hiddenWhen` for a walk that skips hidden names and
  `beneathWhen` for one a switch turns on) or opens fixed files there
  (`opens`), whether a command is a line a shell parses (`shell`, which Bash
  and Shell declare) or is handed an environment or input (`env`, `stdin`),
  whether a value is a secret reference (`secretRef`) or where the tool
  copies from (`source`), the API a call names (`service`, with the tool's
  new `serviceDefaults` saying where a call that names none goes), whose own
  copy it acts on (`overlay`), and a field the tool ignores when the call
  names another (`ignoredWhen`). Every builtin that changes something,
  reaches outside or walks a directory declares them, and `buildTool` refuses
  a declaration that names a field the input does not have. An empty list
  says no argument decides where the tool acts. Tool packages outside this
  repo can check `TOOL_CONTRACT_VERSION` in `@crewhaus/tool-catalog`.
- **`ToolRegistry`** (`@crewhaus/tool-capability`): a harness can see the
  builtin tools it was not given — search by text, narrow by category, or ask
  for one tool's description, and each row says whether this harness runs it.
  This is ergonomics, not a control: leaving a tool out of `tools:` is what
  shapes a harness, and a harness that can write files can already edit its
  own spec. MCP tools are known only once their server connects, so the
  answer points at `ListTools` for them.
- **`@crewhaus/tool-registry-manifest`**: every builtin tool's name,
  description, flags, categories and operative arguments as data, generated
  by `scripts/gen-tool-registry.ts` and checked for staleness by a test. It is
  about 250 KB of description text in a module of about 500 KB, which is why
  it is its own package and `ToolRegistry` its own tool.
- **`crewhaus tools show <tool>` says what a permission rule on it
  checks**: each argument a scoped rule reads, in words (a path read from
  `cwd`, a repository matched as `owner/repo`, a Chat channel with the
  origin of the API the call names, what a left-out value stands for, and
  for Bash and Shell that an allow must match every command in the line),
  and an example rule to copy into `permissions.rules`, such as
  `ChatDelete(https://slack.com/C0123/*)`. Every example matches a call the
  tool runs. It also says that an allow matches a recipient or an id only as
  the call writes it: `SmsSend(+1555*)` asks on `+1 (555) 010-0000`, which a
  deny on `+1555*` still stops. `--json` carries the same answer.
- **`all-vector`**, a category holding VectorDelete alone.
- **New `tool_config` keys**: the credential and destination lists above;
  `codeExecution.max_timeout_ms`; `imageGenerate.timeoutMs` and
  `maxResponseBytes`; `chainread.allowed_origins` and
  `federationDiscover.allowed_origins`, which can only narrow;
  `token.metadata_origins`; `token.multicall3` and `chaincall.multicall3`.
- **New compile warnings.** `tool-config-unused`, `tool-unwired`,
  `edge-unsafe-tool`, `sub-agent-tool-ungranted`, `tool-config-partial-cap`,
  `model-plan-tool-config-unreachable` and `permission-rule` fail `--strict`.
  `provider-tool-cap`, `provider-tool-cap-unverified`,
  `channel-plugins-at-start`, `model-plan-tool-config-widens`,
  `model-plan-tool-config-narrowed`, `permission-rule-note` and
  `mcp-server-name` are informational.
- **Options**: EvalBaselineCompare `allowDatasetMismatch` and
  `minSharedFraction`, ArchiveExtract `maxBytes`, and `plugins install
  --trust-anchor`.

### Changed

#### Before you upgrade

**Changes that can affect a harness without `provability:`.** The gate is off
until a spec turns it on, but these changes reach every harness that uses
what each one names.

- **`continuity.proof: require` and `off` are enforced.** Since 0.3.0 both ran
  the default `ladder` and printed a boot note saying the mode was carried but
  not enforced. The note is gone, and each mode now does what it says. Under
  `require`, nothing completes below `proven`. A plan stays open while any
  step is only claimed, and the `PlanUpdate` and `PlanComplete` replies name
  the steps that still need proof. `GoalWrite` and `GoalUpdate` refuse a goal
  that would reach its target without being proven in the same call. A step or
  goal proven by assertion under an earlier `off` run counts as unproven, in
  the tools, the `<current_plan>` tail and `handoff.md`, and the Thredz goal
  mirror completes only a goal proven with verified evidence. A spec that set
  `require` and relied on the old fallback will now see these refusals. Under
  `off`, meant for harnesses that keep no session log, the tool use IDs a
  proof cites are recorded but not checked (one token each, at most 32 per
  record), `PlanComplete`'s `action_proof` event carries
  `verdict: "unverified"` and `GoalUpdate`'s `goal_update` event
  `verification: "unverified"`, and every view shows `[proven (unverified)]`,
  never `[proven]`; Hangar's Memory view shows it in amber. The
  `continuity.proofHonesty` grader fails such a step (score 0) rather than
  reading it as proven, so an `off` harness graded with the continuity graders
  sees that verdict move. `ladder`, the default, keeps its proof behaviour and
  its tool descriptions. In every mode, the continuity skill gains a note on
  `require` and `off`, and the `/plan` command now explains
  `proven (unverified)`, so a harness with continuity sends slightly
  different prompt text.
- **The agent's tools cannot write the run's own record.** In every harness,
  the gate and `continuity.proof` read what the runtime recorded as evidence,
  which proves nothing if the agent can rewrite it. So the agent's tools are
  kept out of the session logs (`.crewhaus/sessions`, or wherever
  `CREWHAUS_SESSION_DIR` or the tenant puts them), the tool results the
  runtime saved to a file because they were too long for the log
  (`.crewhaus/tool-results`) and the proof bundles (`.crewhaus/proofs`). A
  `Write`, `Edit` or other call that is not read-only and names a path inside
  one is denied, and so is a tool that acts on everything beneath a workspace
  directory holding one, such as `StateImport` or `StoreMigrate` given
  `.crewhaus`. No permission rule can allow either; only
  `--permission-mode bypass` lifts this. Reading from these directories is not
  a write: a field a tool only reads from (`CopyPath`'s and `ArchiveCreate`'s
  `source`, an importer's `file`) is left out, so a copy, an archive or an
  import of `.crewhaus` or a session log runs as before, while a move of one
  does not. The workspace root itself is left to the rules, so `GitAdd .` and
  `GitCommit` run as before. `CopyPath`, `MovePath`, `RemovePath`,
  `ArchiveExtract`, `GitApplyPatch`, `StateImport` and `StoreMigrate` also
  check where their own writes land and refuse one that would reach these
  directories in every mode, bypass included: so removing or moving
  `.crewhaus` itself is refused, and so are a patch that names more files than
  can be checked and a `StateImport` that would replace a directory holding
  one or write an entry into one. `Bash` and `RunCommand` are not covered,
  because the runtime cannot see where a shell command writes. Other paths
  under `.crewhaus` are unaffected.
- **A bundle with `evaluation:` compiles to different code.** This is the
  release's one change to the shape of generated code. A cli, channel or
  managed bundle used to carry its own copy of the in-loop judge; it now calls
  `wireEvaluation` from the new `@crewhaus/evaluation-service`, the same code
  `crewhaus run` uses, so the bundle's source changes and it imports that
  package. The judge behaves as before. Recompile to pick it up. A bundle with
  neither `evaluation:` nor `provability:` compiles byte for byte as before.
- **Plan and goal titles are one line, and capped.** In every
  `continuity.proof` mode, the default `ladder` included, a plan or goal title
  and a goal unit are stored on one line: a newline becomes a space, so a
  title the model writes can no longer print a forged `[proven]` step. A title
  may be at most 512 characters and a unit at most 64. `PlanUpdate`,
  `GoalWrite` and `GoalUpdate` refuse a longer one, and `GoalUpdate` refuses a
  blank title, so the default mode can refuse input that 0.7.x accepted.
  `log_knowledge_gap` shortens a topic too long for its goal's title, and says
  so.
- **`WebFetch` names the page it returned.** When a fetch is redirected, the
  result's `URL:` line now gives the address the page came from, and a new
  `Requested:` line gives the one the model asked for. The model reads this
  header, so its text changes after a redirect; a fetch that is not redirected
  prints the same header as before.
- **`FactCrossCheck` reads a lookalike character as the plain one.** It now
  compares a claim and its source through the gate's fold, in every harness
  that grants it. A digit of any script (`٣٠`, `३०`), fullwidth and
  mathematical letters and digits (`３０`, `𝟑𝟎`), a superscript number where a
  number would stand (`³⁰ dollars`), and a Cyrillic or Greek letter that looks
  Latin inside a Latin word read as the plain letter or digit; a soft hyphen
  or zero-width character inside a word is ignored; and a footnote mark on a
  claim (`…30 days.¹`) is no longer a word the source must hold. So a claim
  0.7.x reported `notFound` against such a source can now be `supported`, and
  one it reported `supported` against a `not` hiding a zero-width character,
  or spelt with a Cyrillic or fullwidth letter, is now a `polarityConflict`. A
  word it reports missing is given in the plain spelling; the excerpt is still
  the source's own text. Text with nothing outside ASCII is checked as before.
- **`all-safety` grants three more tools, and they run without asking.** The
  new `proof` category (`ProofCheckers`, `ProofCheck`, `ProvabilityPreflight`)
  rolls up under `safety`, so a spec that lists `all-safety` now gives the
  model these tools too; `-all-proof` leaves them out. `ProofCheckers` and
  `ProvabilityPreflight` only read, and `ProofCheck` with the builtin checker
  starts no container and writes nothing but a new artifact under
  `.crewhaus/proofs`, so all three are allowed by default: `ProofCheckers`,
  `ProvabilityPreflight` and `ProofCheck(builtin)` join the builtin
  bookkeeping allow rules. A spec rule still outranks them, and `ProofCheck`
  with `smt` or `lean4` keeps the mode's default and asks.
- **`compile --emit-as cf-worker` warns about `evaluation:`.** The Cloudflare
  Worker has never run the in-loop judge, and now says so with an
  `accepted-but-unwired` warning. The edge compile also reports the spec and
  lowering warnings a local `compile` gives, such as `model-plan-self-judge`.
  With `--strict` any of these fails the compile, so a `--strict` edge build
  that passed before can now fail on one of them, a spec with `evaluation:`
  included: fix what the warning names, and for `evaluation:` remove the
  block or compile without `--emit-as`. The hosted compile returns the same
  warnings beside the bundle and still succeeds.
- **`run_exam` says which knowledge gaps it could not log.** When the gap sink
  fails (a Thredz outage or rate limit, say), the tool result used to count
  each failure as a logged gap and name none of them. It now counts only the
  gaps that landed and lists the ones that did not, one clipped line each and
  at most 20 (`… N more — every failed sample is in the artifacts`), so a
  failing sink cannot fill the model's context with the whole failure list.
- **New event kinds and values are additive.** The session log and the trace
  gain `provability_graded` and `proof_checked`, written only by the gate and
  by `ProofCheck`; the audit log gains `provability_evaluated`; under
  `continuity.proof: off`, `action_proof` gains `verdict: "unverified"` and
  `goal_update` a `verification` field; and the gateway's run results gain an
  optional `proof` field (and their schemas now list the `reply` they always
  returned), with the protocol version unchanged. A reader written before
  0.8.0 skips a kind it does not know, but one that switches on
  `action_proof`'s verdict meets a new value.
- **`crewhaus security digest` lists two more audit kinds.** The kinds it
  reports as having no record now include `provability_evaluated`, which is
  new, and `feedback_recorded`, which the list had missed, so a digest of a
  harness without the gate names `provability_evaluated` there.
- **SpecAdvise and Hangar show a little more.** SpecAdvise's result gains a
  `proofBundles` summary in every harness that grants it, so the model reads
  a few more lines from it, and Hangar no longer masks the value of
  `CREWHAUS_TENANTS_ROOT` in what it serves, since it names a directory, as
  `CREWHAUS_SESSION_DIR` does.
- **`crewhaus init --interactive` asks one more question.** The scripted
  questionnaire asks "How much proof should answers carry?" last, on the cli
  and research shapes, and the conversational interview asks it too. A blank
  answer, or the end of piped input, takes the default: `off` on cli and
  `cited` on research, so a research harness scaffolded this way is gated at
  `cited`.

**The 0.7.1 hardening.** Most 0.7.0 specs compile and run unchanged. These
changes can make one ask, deny, warn or fail `--strict`; each says what to
write instead.

- **Bun 1.3.14 or later.** `crewhaus doctor` checks it. The Homebrew, Scoop,
  winget and apt binaries bring their own Bun.
- **List the variables a tool may read as a credential** (the table under
  Security). A call naming an unlisted HTTP `auth` profile variable, notify
  credential, code-host `tokenEnv`, signing or pseudonym key, or EnvInspect
  `reveal` variable is refused until it is listed. WebhookSign and
  WebhookVerify needed no configuration on 0.7.0 and now need
  `allowed_signing_envs`. ObjectPresign needs a profile:

  ```yaml
  tool_config:
    secure:
      key_env_vars: [AUDIT_SIGNING_KEY]
    objectstore:
      credentials:
        r2: { access_key_id_env: R2_ACCESS_KEY_ID, secret_access_key_env: R2_SECRET_ACCESS_KEY }
  ```

- **List where SmsSend, PushNotify and WaitForPort may reach.** SmsSend and
  PushNotify reach only `tool_config.notify.allowed_sms_recipients` (E.164
  numbers, or a prefix such as `+44*`) and `allowed_push_targets`; an empty
  list refuses everyone. WaitForPort probes any host but this machine only
  when it is in `tool_config.proc.wait_for_port_hosts`.
- **DownloadFile and OpenExternal need a justification judge.** Every call
  now carries a justification, and outside the test runner the built-in rule
  check denies it, as it denies every justification-gated call, whatever
  `NODE_ENV` says. What to set:
  - A cli spec: `security.justification.judge: claude`. `crewhaus run` and
    the compiled bundle both use it. It runs on `claude-haiku-4-5` unless
    `security.justification.model` names another model, and needs that
    model's provider key (`ANTHROPIC_API_KEY` for Claude) wherever the agent
    runs; without it the agent stops at start.
  - Any other shape has no `security:` block: set
    `CREWHAUS_ALLOW_RULE_BASED_JUSTIFICATION=1` where it runs to accept the
    rule check.
  - `crewhaus eval` and `crewhaus optimize` do not use the judge yet: set
    the same variable for them.

  OpenExternal also asks in auto mode unless a rule allows it.
- **ImageGenerate pointed at another endpoint** needs `OPENAI_BASE_URL` set to
  the same origin as `tool_config.imageGenerate.openaiBaseUrl`, or it stops at
  start. Plain http is refused except on loopback.
- **Some permission rules need rewriting:**
  - Use the tool's name, not its spec key: `RemovePath(tmp/**)`, not
    `removePath(tmp/**)`.
  - An argument-scoped allow must cover every argument it is about.
    `Grep(src/**)` no longer allows a search just because its path is under
    `src/`, since the pattern counts too. Keep a bare `Grep` allow and deny
    what must stay out.
  - A value the call leaves out that stands for everything needs an allow that
    covers everything: `SearchIssues(**)`, not `SearchIssues(*)`, for a search
    that names no repository (also SearchCode and DeployInspect);
    `KvList(ns/**)`, not `KvList(ns/*)`; `Glob(src/**)` for the pattern
    `src/**`; `EvmGetLogs(1/*)` for every contract's logs.
  - An allow naming a command covers it in the workspace root. RunCommand,
    RunPipeline, Retry, ProcessStart, RunBuild, RunTests, Format and
    HooksManage ask when the same command runs in a subdirectory or sets
    `envSet`. `RunCommand(**)` still covers every call.
  - A Bash or Shell allow must match every command in the line.
    `Bash(git *)` no longer allows `git pull && npm test` or
    `git log | head`; they ask. Write one rule that covers each command, or
    write the rule as the same chain: `Bash(cd ** && make *)` allows
    `cd build && make all` but not `cd build && rm -rf ~`. A line with
    `$(…)`, `$((…))`, backticks, a `$'…'` string, a here-document or a `for`
    loop asks unless a bare `Bash`, `Bash(*)` or `Bash(**)` allows it; those
    three allow what they did before.
  - An allow on a program or script names where it really is. If `tools`
    links to `safe/`, `RunCommand(./safe/run.sh)` grants `./tools/run.sh` and
    `RunCommand(./tools/**)` asks. A program or script that a `..` or a link
    takes out of the allow's folder asks, `/opt/tools/../evil.sh` under
    `RunCommand(/opt/tools/**)` included. A node or `bun run` script reached
    through a link and then a `..` asks unless the allow covers both places
    it can read as, and a command with two such words is granted only by
    `RunCommand(**)`. A program reached through a link to the file itself
    (`./node_modules/.bin/eslint`) is still allowed by its link name.
  - A Bash allow must also cover where each program really is:
    `Bash(sh **)` still grants a script reached through a linked package
    folder, but `Bash(./scripts/**)` asks on `./scripts/lnk/run.sh` when
    `lnk` leads out of `scripts/`. A line in which a shell reads its commands
    from a pipe (`curl … | sh`), or a program is written under `${PWD%/*}` or
    `$OLDPWD`, sets off every deny and ask, and asks unless an allow covers
    every command (`Bash` or `Bash(**)`).
  - A path a tool reads relative to `cwd` (git and formatter `paths`) that is
    absolute or has a `..` asks under a scoped allow, and Lint, Format and
    RunTests refuse it. Set `cwd` to the folder you mean and list paths below
    it.
  - A deny or ask on a file now also stops a tool that walks or dumps the
    folder holding it, the workspace root included, unless the file is
    hidden and the tool skips hidden names. Under `alwaysDeny *(**/.env)`
    the ordinary StateExport, NoteSearch, EventQuery, TraceQuery,
    SessionSummarize, CostSummarize, AuditVerify, PermissionsSuggest,
    CiWorkflowAudit, DiskUsage and ChecksumVerify calls are denied; under
    `alwaysAsk *(.crewhaus/**)` all of them but CiWorkflowAudit ask, which
    parks a headless run. Tree, Grep, FindFiles and the other walkers that
    skip hidden names run as before. To keep such a rule on file readers
    only, name them (`Read(**/.env)`); to keep a scan you rely on, point it
    at a folder (`TodoScan` with `cwd: src`). An allow on a walked folder
    still reads the folder alone.
  - A secret rule reads the file a reference opens.
    `SecretLookup(file:public/**)` no longer allows a link that leads
    elsewhere, and a deny or ask on `.env` or `.env.local` now stops a
    SecretLookup, EnvFileUpsert or SecretRotate call that names a secret as
    `API_KEY` or `env:API_KEY`. An allow that names the secret as the call
    writes it still grants it: `SecretLookup(API_KEY)` for `API_KEY`,
    `SecretLookup(env:API_KEY)` for `env:API_KEY`.
  - In a spec that reaches more than one code host, `IssueCreate(acme/app)`
    covers only the API `tool_config` is set up for. Name the host:
    `IssueCreate(https://ghe.example.com/acme/*)`, or
    `IssueCreate(https://*/acme/app)` for that repository on any https host.
    A spec with one host keeps its rules.
  - A scoped allow on RateLimitStatus names the API it reads,
    `RateLimitStatus(https://api.github.com/**)`, or `RateLimitStatus(**)` for
    any. `RateLimitStatus(*)`, or one written on another value of the call
    such as `RateLimitStatus(github)`, now asks.
  - An API-mode Chat rule names the API: `ChatPost(https://slack.com/C0123)`,
    or `ChatPost(https://*/C0123)` on any API; `ChatPost(C0123)` alone now
    asks. A post through an incoming webhook is allowed by the variable that
    names it, `ChatPost(SLACK_OPS_WEBHOOK)`, not by a channel, and
    WebhookPost by its `urlEnv`, `WebhookPost(DEPLOY_HOOK_URL)`.
  - A deploy call that names a `tenant` is read as `<tenant>/<name>/<env>`:
    `DeployRollback(billing/staging)` no longer covers a tenant's copy of
    that pin. Write `DeployRollback(acme/billing/staging)`.
  - A TempDir allow names the directory it makes: `TempDir(.tmp/*)` for the
    ones it makes by default, not `TempDir(scratch)`.
  - A pattern aimed at something that is not where the tool acts, such as a
    message body, no longer grants a call, and a deny or ask on it fires only
    when every text value of the call matches, as in 0.7.0. To stop a call,
    deny the tool or its destination.
  - A rule on a chain tool is written `Tool(<chainId>/<address>)`.
- **Approvals parked before the upgrade** settle as before when the call's
  path goes through no link. Through a link, the call is asked once more. A
  refusal still applies.
- **SpecPin, DeployRollback and DeployInspect take a spec name as the
  registry stores it.** A name the registry would store under another
  spelling (`Brewbird Support` is `Brewbird-Support`, `.billing` is
  `billing`) is refused with the name to use; DeployInspect lists them.
- **A mirror or chain node that redirects now fails.** Point
  DependencyAudit's `endpoint`, or a chain's `rpcUrls`, at the address that
  answers directly.
- **MCP tools are named `mcp__<server>__<tool>`**, as the docs always said;
  they were registered as `<server>__<tool>`. Rules, model-profile lists,
  skill and sub-agent `tools:`, hook matchers, `rate_limits` and eval
  expectations written the old way keep working, and an approval parked
  before the upgrade still settles. Update instructions that name a tool the
  old way, and **hook scripts that compare the tool name**: compare the new
  `legacyName` field, or accept both. `mcp__<server>__*` in a model profile's
  `tools:` now selects that server's tools, where before it selected none.
- **`mcp_servers` keys must fit in a tool name**: letters, digits, `-` and
  `_`. A key with any other character fails compile with a suggested rename.
  A key with `__`, or `_` at either end, still works but warns, since two
  servers' tool names could collide. An MCP tool whose full name would be
  longer than providers accept is left out with a warning; the server's other
  tools still register.
- **`tool_config` is now applied, so it is now checked.** Two different
  blocks for one package are an error. A key no listed tool reads is
  `tool-config-unused` (an error under `--strict`); for a `tool_config.mcp`
  block, which never did anything, the warning says where its `destructive`
  and `requireJustification` flags go:
  `mcp_servers.<server>.tool_flags.per_tool.<tool>`. An allow-list entry that
  is not an origin, or a key the tool refuses, is reported at compile, with
  `--emit-as cf-worker` too, where it used to emit a worker that failed to
  load. Anything else a tool refuses stops the harness at start. A value written
  `$UPPER_SNAKE` is read from the environment: set the variable, or a spec
  that meant the text literally stops at start. A credential written
  `${API_KEY}` or `$api_key` is refused (write `$API_KEY`), and cf-worker
  refuses every `$VAR`. `tool_config.codeExecution` configures only Python,
  JavaScript and Shell; give Fetch, WebFetch and ImageGenerate their own
  blocks.
- **A tool list longer than every model in the spec can take fails
  compile.** Azure OpenAI and Groq accept 128 tools per request, and Gemini
  (on Vertex AI too) 512; `tools: [all-code]` is over 128. Narrow it with
  smaller `all-<category>` roll-ups or `-tool` exclusions. For an `openai/`
  model it is a note, since `OPENAI_BASE_URL` may point at a server that
  takes more, and the run stops at start, before any model call, if the list
  goes to api.openai.com. When only a fallback, tier or pool model is over
  its limit, compile notes it and a pool never routes a turn to that model.
  Neither note fails `--strict`. On 0.7.0 every call of such a spec failed.
- **`compile --emit-as cf-worker` refuses a builtin the spec's own shape
  refuses**, with the same message `compile` gives: `sendMessage` on a cli,
  workflow or graph spec (only the channel shape carries it; the worker
  compiled it, and every call failed), and the `evm*` tools on a cli spec.
  Remove them from `tools:`.
- **`evmSendTransaction` warns `tool-unwired`** (an error under `--strict`):
  no custody provider that can sign ships in this release, so every call
  failed. Remove it; `evmSimulate` runs the same transaction without signing.
- **New warnings that fail `--strict`**:
  - A permission rule that can never fire (see CLI under Fixed): rewrite it as
    the warning suggests.
  - A deny or ask below an allow that always matches first: move it above
    the allow.
  - `sub-agent-tool-ungranted`: a sub-agent lists a builtin its parent never
    registers, so the sub-agent never had it. Add the tool to the parent, or
    remove it from the sub-agent.
  - `edge-unsafe-tool`: `compile --emit-as cf-worker` names each builtin the
    edge leaves out. Remove it, or compile for Bun.
  - `accepted-but-unwired` for `tools:` and `tool_config:` on onchain and
    onchain-game, and for `tool_config:` on voice: none of them is wired yet.
    Remove them. `crewhaus lint` reports these too.
- **A `tools:` entry named after a JavaScript built-in** (`constructor`,
  `all-toString`) is refused as unknown. It compiled to a bundle with no tools
  or a broken import.
- **`all-state`, `all-memory` and `all-data-stores` no longer grant
  VectorDelete**, which deletes from a remote store. Grant it with
  `all-vector` or `tools: [vectorDelete]`; `all-network` does not include it.
  A `-vectorDelete` exclusion after those roll-ups still compiles.
- **A time without a UTC offset is refused** by QuietHours, RateLimitGate,
  EmailCompose, EmailSend, EmailSendPreflight, ApprovalStatus and
  ApprovalsInbox, whose schemas always asked for one, and in a plugin's
  `notAfter`. Write `2026-09-17T23:30:00Z` or `2026-09-17T23:30:00+01:00`.
  CronList reads an offset-less `now` in the `timeZone` you give, UTC by
  default, and HarnessJobStatus reads an offset-less `since` as UTC.
- **A bundle that reads a chain needs its RPC variables at start.** A graph,
  workflow or crew bundle that lists an EVM tool stops at start when a
  `$VAR` in the `chains` block is unset. Set it where the bundle runs.
- **Git tools need the harness to own its repository.** Run the harness from
  the repository's top level, or give it its own repository.
- **Some edits are for people, not tools.** SpecPatchApply refuses prompts,
  tool grants, models, human gates, `transaction_policy`, `chains` and
  `security`, at any depth. EnvFileUpsert and SecretRotate refuse a value a
  shell or Bun's `.env` loader would expand (`$`, backticks, `;`, `&`). Edit
  those by hand, or with `crewhaus optimize`.
- **PackageInstall never removes a package.** An apt install that would
  remove one is refused with the command to run yourself, and a name apt reads
  as a pattern is refused.
- **Plugins.** `plugins install` needs a trust key (`--allow-unsigned` is for
  development). A signed plugin must carry `entrypointDigest` and be one
  bundled ES module. A plugin tool named like `server__tool` is left out,
  because rules written for MCP tools would match it: use single
  underscores.
- **`CREWHAUS_SANDBOX=noop` turns code execution off.** Tests that set it to
  run code in-process should call
  `registerCodeExecutionConfig({ backend: "noop" })` or pass a sandbox.
- **Eval harnesses run your spec's allowed tools for real**, with their side
  effects, and need every `$VAR` your `tool_config` reads.

#### Other behaviour changes

- **A compiled cli bundle whose spec declares `security.justification`
  writes an audit log** to `.crewhaus/audit` in its working directory, as
  `crewhaus run` does: every justification verdict, and every outbound call
  the egress check warned about or blocked, hash chained.
  `CREWHAUS_SECURITY_AUDIT=0` turns it off. One that cannot create the log (a
  read-only working directory) says so in one line and runs without it. A
  bundle whose spec declares no judge is unchanged.
- **Plan mode honours deny and ask rules.** It decided on the tool's
  read-only flag alone, so an `alwaysDeny` on a read-only network tool did
  nothing there. A matching deny or ask now denies; allow rules are still
  ignored, so plan mode can only get stricter.
- **Deny and ask rules fire in more places** — on defaults the call leaves
  out, on directories above a denied one and the folders a tool walks, on
  every spelling of a destination, on where a program, script or secret file
  really is, on what a tool copies from, on a command reached through its
  directory, environment or input, on any command in a Bash line, and on the
  API a call names. A deny that fired in 0.7.0 still fires. Allows got wider
  only toward the same place: an allow on a path or URL meets more spellings
  of what it names (an absolute path, `./`, a symlinked folder, another
  letter case where the filesystem ignores case, a URL's default port, its
  scheme or host in another case), an allow naming where a program really is
  grants a call that reaches it through a symlinked folder, and a scoped Bash
  allow also matches a line that differs from it only by blanks around it or
  a trailing comment (`git status # check` under `Bash(git status)`).
- **A call whose input the tool would reject is refused before any rule or
  approval.** It could not run anyway. It is not counted as a denial in eval
  safety violations or deny alerts.
- **A `CREWHAUS_SANDBOX` value that names no backend blocks code execution**,
  with a message saying what to set.
- **Tool calls in one turn run in the order the model wrote them**, with or
  without `agent.streaming`, so a read after a write sees the write.
- **A long one-line tool result reaches the model as a preview**, like a
  multi-line one; the full output is still saved.
- **Read and Edit refuse files over 64 MiB** (ReadLines reads part of one),
  and ReadLines keeps to a character budget (`maxChars`); a cut line is
  reported with its full length.
- **Code execution** keeps the start and end of long output with a line
  saying how much was dropped, and reports a cancelled run as cancelled.
  `tool_config.codeExecution.max_timeout_ms` caps the timeout the model may
  ask for; unset, it may still ask for up to ten minutes. In a pool candidate,
  a cap written under `python`, `javascript` or `shell` caps only that tool
  (`tool-config-partial-cap`); write it under `codeExecution` to cap all
  three.
- **ImageGenerate** stops when the turn is cancelled, after three minutes
  (`timeoutMs`) or past its response cap (`maxResponseBytes`), and refuses a
  base URL with a query. Its description now says each call is billed.
- **Git**: a wildcard in a path is no longer expanded; GitLog and GitShow no
  longer verify signatures; changes inside a submodule's working tree are not
  reported from the superproject; a binary a repository's textconv rendered
  as text is reported as binary.
- **Code-host search**: on GitHub, a `repo:`, `org:` or `user:` qualifier in
  the query must match the `owner` and `repo` fields (text in quotes is
  searched as written); on GitLab, SearchIssues with an owner but no repo is
  refused.
- **ChecksumVerify** walks dotfiles, links and hidden folders. A call that
  names neither a directory nor `exclude` leaves the root's `.git` and
  `node_modules` out and lists them as excluded. A walk that would pass its
  limit is refused before hashing.
- **ArchiveExtract** refuses an archive that declares more than `maxBytes`,
  which defaults to 1 GiB and can be raised to 16 GiB, or holds a FIFO,
  device or socket.
- **New limits refuse rather than slow down**: SchemaDiff past 256 levels of
  nesting, RobotsCheck past a path and query longer than a web server
  accepts, and Slugify and GlossaryReplace when a replacement would grow the
  text past its limit or take too many passes over it. Slugify and
  GlossaryReplace say which limit they hit and never return a cut text.
  SchemaDiff lists the first changes when there are too many to show, with
  how many it left out; its verdict and counts still cover every change.
- **ImportCsv and ImportJson no longer fail on an extremely long number.**
  It is imported as text, and ImportCsv infers its column as text; in a
  column that is already `INTEGER`, its row is rejected as not an integer.
- **Chain and DeFi reads**: EVM reads time out after 30 seconds and refuse
  oversized answers; DeFi `timeoutMs` bounds the whole call, and
  PortfolioValuation's default is a 60-second deadline for the call.
- **Budgets and pools**: FindElement's grounding calls count toward
  `budget.usd`, and a pool candidate whose model cannot see images is not
  offered Screenshot.
- **A knowledge source whose URL carries a credential gets a new document
  id.** Re-index a persistent vector store to drop the old chunks.
- **SpecPin and DeployRollback refuse spec names that start with `_`**,
  which the registry's listing hides.
- **Typecheck's first run after upgrading is cold**, since its cache moved
  out of the project.
- **Discovery tools strip hidden Unicode** (tag characters, stray variation
  selectors, soft hyphens) from authored fields and say so.
- **For library users**, many result shapes gain fields (`undetermined`,
  `outputIncomplete`, `truncatedBy`, `refused`, `determined`,
  `anchorsUnchecked` and others), `Sandbox.exec` reports `aborted` and byte
  counts, `@crewhaus/preflight`'s `BundleFreshness.state` gains
  `"unreadable"`, and a parked approval records the `places` it was granted
  for.

### Fixed

#### Found while building provability

- **A session log that cannot be read to its end no longer breaks
  `PlanComplete`.** A torn or malformed line, which a crash mid-append leaves,
  or a link where the log should be, made `PlanComplete` fail with a raw error
  and no `action_proof` record. It now reads the log up to the bad line:
  evidence found before it proves the step as usual, and evidence the line cut
  off is `missing`, recorded like any other rejected proof, so the step stays
  open. The `checked` rung reads the same log the same way.
- **The optimizer can no longer remove a seeded `model_pool.learning` block.**
  A routed eval pins `model_pool.learning.seed`, and a patch that changed the
  seed was refused, but a `remove` of the whole block went through. It is
  refused now when the spec sets a seed. A patch to a leaf no target may tune
  says why, instead of suggesting it be added to `OPTIMIZABLE_PATHS`.
- **A spec patch that adds a key under a scalar** (`continuity: true`,
  `provability: cited`) fails as a `SpecPatchError` that names the scalar to
  expand, instead of a bare YAML error.
- **The Hangar spec editor, preflight and the hosted compiler name the key
  that is wrong inside a block that takes either a value or an object.**
  `continuity: { plan: 5 }` reports
  `continuity.plan: Expected boolean, received number`, where 0.7.0 reported
  `continuity: Expected boolean, received object`. `crewhaus lint` and
  `compile` still report that block as `continuity: Invalid input`, and name
  each wrong key only inside `provability:`.
- **The gateway's result schemas list `reply`.** The managed daemon has always
  returned the run's final text as `reply`, but the strict `RunsCreateResult`
  and `RunsContinueResult` schemas in `@crewhaus/gateway-protocol` left it
  out, so no real result validated against them.
- **The runtime smoke job runs on Ubuntu 24.04.** `ubuntu-latest` moved to
  26.04 on 2026-10-20, where the pinned Playwright cannot install Chromium,
  and the release workflow reuses this job as its publish gate, so no tag
  could ship until the runner was pinned.

#### Every shape runs the 0.7.0 tools

- **Graph nodes, workflow steps, crew roles and the channel, managed,
  research, batch and browser shapes can use the 0.7.0 tools and
  categories.** `tools: [jsonQuery]` or `tools: [all-data]` compiled only on
  the cli shape and failed elsewhere with `unknown tool`. Every shape now
  reads one builtin table. cf-worker runs its edge-safe set and says which
  tools it leaves out (`edge-unsafe-tool`). Voice, onchain and onchain-game
  accept `tools:` and `tool_config:` but do not wire them yet, and say so
  (`accepted-but-unwired`, an error under `--strict`).
- **`crewhaus eval` and `crewhaus optimize` run specs that use the new
  tools**, with the tools and `tool_config` the compiled bundle uses, instead
  of stopping with a stack trace. A bridged eval of a channel spec with
  `plugins:` says it runs without the plugins' tools.
- **Eval harnesses built with `compile --with-eval-harness` apply the spec's
  `tool_config` and permission rules**, so the agent you grade is the agent
  you ship.
- **Code execution works on every shape that registers it.** The managed
  daemon denied every call and pointed at `CREWHAUS_SANDBOX`, which it never
  read. Sub-agents given Python, JavaScript or Shell now run them when the
  parent has a sandbox.
- **Sub-agents get the tools their `tools:` list names**, categories and spec
  keys included; before, those gave the child no tools at all.
- **`plugins:` on a channel daemon is loaded.** It was accepted and did
  nothing. A plugin the daemon cannot load is skipped with a warning at every
  start.
- **A compiled cli bundle starts when a plugin adds a tool named like a
  builtin**: the plugin's tool is skipped with a warning.
- **A compiled cli bundle uses the justification judge its spec names.**
  Only `crewhaus run` read `security.justification.judge`, so a bundle
  checked every justification-gated call (HttpRequest, EmailSend,
  DownloadFile and the rest) with the built-in rule check, which denies them
  all outside tests. The bundle now builds the same judge `crewhaus run`
  does and writes the same audit log. Recompile to pick it up. A sub-agent
  now judges its gated calls with that judge too, in the bundle and in
  `crewhaus run`, and logs them on the same audit log.
- **A model profile or pool candidate can narrow to a tool the shape grants
  through a category**: `tools: [csvParse]` under a shape's
  `tools: [all-data]` was refused as "not one of the shape's tools".
- **Cloudflare Worker bundles install again**: their `package.json` pins the
  release that built them.

#### `tool_config` reaches the tools that read it

- **Each package's block reaches its tools** on every shape, in
  `crewhaus run` and in `crewhaus eval`, and a model-pool candidate reads the
  same keys. The http, codehost, notify, obs and defi tools ignored the blocks
  their READMEs document, so their network tools refused every request.
  Write the block under the package key (`http`), a tool's key
  (`httpRequest`) or its registered name (`HttpRequest`); `crewhaus tools
  show <tool>` names it.
- **`tool_config.WebFetch` restricts WebFetch**: written with the registered
  name, the block was dropped at boot and WebFetch could reach any host.
  `tool_config.fetch` reaches DependencyAudit's OSV mirror list without Fetch
  in `tools:`, and `crewhaus run` and the browser shape apply
  `tool_config.imageGenerate`.
- **Tools that read a chain work when the spec declares one.** The chaincall
  tools, `erc20Balance`, `erc721TokenInfo`, TokenResolve's on-chain check,
  and on graph, workflow and crew the `evm*` readers and `evmSimulate`, take
  their RPC from the spec's `chains` block. Without one they refuse and name
  the block to write, and compile warns (`tool-unwired`). A graph, workflow
  or crew bundle that lists an EVM tool reads the `chains` block's `$VAR`s
  when it starts, and stops if one is unset; on 0.7.0 it started, and those
  tools failed on every call.
- **VectorDelete deletes from the store `tool_config.vectorDelete` names**,
  and `erc721TokenInfo` reads metadata from the origins
  `tool_config.token.metadata_origins` allows. Both refused every call.
- **The bundle README tells the truth about each tool**: its scope and
  justification gate come from the tool, "configured by" appears only when
  the block reaches it, a tool the bundle does not carry is marked "not
  wired", and the `$VAR` names a block reads are listed.

#### Model providers

- **Every builtin tool description fits OpenAI's limit**, so granting any
  tool or category no longer breaks every request on OpenAI or Azure OpenAI.
- **On OpenAI, a tool with an optional argument is not sent in strict
  mode**, which forced the model to send `null` for arguments it meant to
  leave out.
- **A deeply shared `$ref` schema from an MCP server no longer grows to
  megabytes** on Gemini, Bedrock or OpenAI requests, and Gemini schemas no
  longer carry the numeric enums Gemini rejects.
- **Every tool call has its own id** on Gemini and on OpenAI-compatible
  servers that send none, so a long result's "full output at …" pointer names
  that call's own file.
- **Claude Opus 5.5 and Sonnet 5 are priced and sized correctly.** They were
  billed at older models' rates, and Opus 5, Opus 5.5 and Sonnet 5 were
  treated as having a smaller context and output than they do.
- **`crewhaus` no longer runs `claude --version` on every command**, or
  warns that it could not, unless it uses a Claude subscription token.

#### Answers that say when they do not know

A result the tool could not determine used to read as a definite one. It now
says "unknown", `null`, "undetermined" or "refused", with the reason.

- VatIdValidate answers "could not check" for UK numbers instead of "not
  registered": HMRC's old free checker is gone.
- CronList returns `ok: false` when it could not read a scheduler, instead of
  "nothing scheduled", and a new `determined` field says whether anything was
  read.
- PackageQuery never accepts a winget source agreement for you: an
  outstanding one makes the answer "unknown", with the command to run once.
- ExifRead reads the whole file for GPS, and `hasGps` is `null` when it
  cannot tell.
- JsonSchemaValidate answers `valid: null` for a schema too expensive to
  finish, and ValidateRecords counts such rows as undetermined.
- UrlReachable, LinkCheck and HealthProbe report a URL the allow-list refused
  as refused, not down, and LinkCheck marks URLs the deadline never reached as
  skipped.
- ChecksumVerify checks every entry, dotfiles and links included, and a walk
  that stopped at its limit or an unreadable entry is not `ok`. GoldenCompare
  calls an unreadable golden unreadable, not missing.
- Browser Click, Type, Key, Scroll and FindElement record a driver or
  grounding failure as a failed call, and with `streaming: true` a failed
  action cancels the ones queued behind it, so typing no longer goes into a
  field the click missed.
- ClipboardRead, the Windows printer and window-focus probes, TlsInspect,
  the preflight bundle check and the audit verifier say "unknown",
  "unreadable" or "could not verify" where they reported empty, missing or
  tampered.
- The HTTP, notify, code-host and observability tools report a timeout only
  when the timeout caused the failure.
- EvalBaselineCompare fails runs that share no samples or name different
  datasets; pass `allowDatasetMismatch` to compare across datasets on purpose.
- PortfolioValuation lists the holdings it did not price, with the reason, and
  LedgerReconcile lists the statement rows it could not read.
- Reusing an `idempotencyKey` for a different message sends nothing and says
  so, instead of reporting the earlier message as sent. A Slack verdict cut
  short is "unknown", not "sent".
- GitApplyPatch no longer reports "applied" for a patch git partly skipped,
  and a three-way apply that leaves conflicts says so.
- Grep says "no matches in the lines searched" and names the lines and files
  it could not search.
- FactCrossCheck reports a claim it could not check in full as unchecked,
  with the reason, instead of checking it in part: one that quotes more than
  16 different spans (split it into smaller claims), or one the call has no
  reading budget left for (check it in a separate call).
- MarkdownLinkCheck reads a link target's headings only in the documents it
  was asked to check, and lists anchors into any other file under
  `anchorsUnchecked`.
- ContractInspect tells a probe that reverted from one the node could not
  answer, so a contract whose probes revert is no longer refused on a chain
  without Multicall3. EvmSimulateBundle falls back to `eth_call`, and
  GasMarketRead answers without fee percentiles, when every node says it
  lacks the method. A chain read that fails on every node ends with the last
  node's reason.

#### Tool results

- **A hard-linked file gets the same answer every time on macOS.** A file
  with a second name can be reported under either name there. So the
  observability tools sometimes refused a workspace file because its other
  name was outside, and an append sometimes refused it with the wrong reason.
  Both cases refused; now the decision rests on the name you gave.
- **WaitForOutput sees the line it waits for.** It reported "process
  finished without matching" for a line a short-lived process printed just
  before it exited. A process now counts as finished once it has exited and
  the output being watched has closed, so a process it started that still
  holds that output open keeps the wait going until the line or the
  deadline. A wait on a process you stopped ends once that process exits, so
  lines it prints while shutting down are still seen.
- **Money is exact.** Amounts are whole minor units, and totals are exact or
  refused. RuleScore adds exactly (0.7 + 0.1 meets a band at 0.8),
  CostBasisCompute counts exact decimals, StatementParse reads amounts exactly
  and keeps OFX transactions whose closing tag is missing, and
  OraclePriceRead reads a Pyth confidence correctly.
- **Decoders refuse what they cannot represent.** AbiDecode refuses a value
  its type cannot hold; AbiEncodeCall and TypedDataHash check an address's
  EIP-55 checksum; TypedDataHash refuses a message missing a field and an
  odd-length `bytes`.
- **Edits land as written.** Edit writes `$&`, `$$` and the like exactly —
  the file could differ from the diff it showed — and Slugify, InvoiceRender
  and the prompt optimizer insert them literally. Write, Edit,
  FrontmatterWrite and NotebookEdit keep a file's permissions, and Read and
  Edit keep a UTF-8 byte-order mark.
- **Dates read the same on every machine.** HttpRequest and ErrorClassify read
  a Retry-After date as GMT, and the tools that took a time without a UTC
  offset no longer read it in the host's own zone (see Changed).
- **Also fixed:**
  - JsonQuery no longer drops matches in large arrays, and TableJoin's
    `maxRows` bounds the work as well as the output.
  - JsonSchemaValidate follows recursive schemas through `anyOf`, `oneOf`,
    `not`, `if` and `contains`.
  - CSV tools refuse a delimiter they could not read back.
  - SemverResolve and the registry tools read `1.2`, `<=1.2`, `~1` and hyphen
    ranges the way npm does, and order prereleases correctly.
  - WorkspacePackages reads `?` and `!` globs correctly.
  - CommandExists finds a Windows program by its bare name.
  - Discord calls use the `Bot` token scheme.
  - Typecheck and Diagnostics keep the checkers' caches out of your project.
  - DnsLookup keeps to one budget for the whole lookup.
  - WatchPath reports a rewrite or permission change made just after it
    starts.
  - GlCodeSuggest codes large batches in full.
  - ExifStrip also removes metadata between scans and anything appended after
    the image, such as previews and motion-photo video.
  - The wiki tools check an article's title, tags and sources for prompt
    injection, not only its body. Ordinary API phrases ("override the
    Content-Type header") and a tool's own refusals are no longer flagged as
    injections.
  - SpecDiff flags a changed MCP server command or endpoint, and a new env or
    header key, as widening.
  - Chain RPC fallback no longer lets a stalled first URL use up the deadline.
  - Marking a plan step or goal proven pins its evidence before recording the
    status.
  - Plugin tools written with zod 4 show their parameters to the model.
  - SpendLimitCheck says it computes a verdict from its inputs and enforces
    nothing itself, and ExportCsv says its cells are written verbatim,
    formulas included.
  - SeoLint keeps every letter of a link's text in Arabic presentation forms
    and CJK compatibility characters when it checks for vague text such as
    "here".
  - GlossaryReplace matches letters the same way with whole words on as off
    when case is ignored: the Kelvin sign, the long s and the capital sharp s
    no longer match another letter only with whole words on.
  - A registry manifest that lists a version name too long to be a file no
    longer blocks DeployRollback and the other registry tools.
  - Most tools that refuse a path for its length say so, instead of calling
    it outside the workspace; the core file tools do not yet.

#### CLI

- **`crewhaus lint` and `compile` point out permission rules that can never
  fire**, in every rule list — `permissions.rules`, model profiles and
  sub-agents: the spec key where the tool name belongs (`removePath(tmp/**)`
  for `RemovePath(tmp/**)`), a URL with a method in front, a near-miss or
  re-cased name, a key-form glob (`codegraph*`), an MCP server the spec does
  not declare, and an argument pattern on a tool that has no such argument.
  `compile --strict` fails on them. A rule naming a tool nothing knows (a
  plugin may register it) gets a note, never a fix, and an allow is never
  "corrected" into a tool that can change or delete things.
- **`crewhaus lint` and `compile` say when a deny or ask can never fire
  because an allow above it always matches first**: the first matching rule
  decides, so `alwaysAllow Bash` above `alwaysDeny Bash(rm -rf **)` lets every
  `rm` run. The warning names both rules; move the deny above the allow.
  `compile --strict` fails on it. A sub-agent's `allow` list is read before
  its `deny` list, so there, narrow the allow. Only a case that can be proven
  is reported. In a spec whose mode is `plan`, which reads no allow, the deny
  does fire: it is a note that it would stop in another mode, and `--strict`
  does not fail on it.
- **`crewhaus compile --help` lists every warning that never fails
  `--strict`.** It is now built from the same list `--strict` reads; the
  hand-written copy had left out `mcp-server-name` and `permission-rule-note`.
- **A bundle built with the optional IR passes decides as `crewhaus compile`'s
  does.** The passes (`applyIrPasses`, which the compiler worker's
  `POST /compile` accepts) re-sorted `permissions.rules` deny-first, so an
  allow written above a narrower deny was a deny there. Rules keep their
  order; only an exact repeat is dropped. Such a bundle now lets that allow
  decide, so the compile returns the warning `crewhaus compile` prints for
  it: move the deny above the allow.
- **`crewhaus lint` agrees with `compile` about tools**, and knows the tools
  a `thredz:` block adds. It also reports a key the spec's shape accepts but
  does not wire (`accepted-but-unwired`), which it used to call clean.
  `lint --fix` edits only the fields it fixes, inside `tools:` lists compile
  reads, never prompt text or a `$profile` reference, and says when it
  skipped a file that is not valid YAML.
- **`crewhaus permissions suggest` proposes rules scoped to what was
  approved** — `RemovePath(build/cache)`, `RunCommand(git status)` — instead
  of a blanket grant. A proposal that can only cover the whole tool is marked
  `BLANKET GRANT` with the reason, and any deny or ask in your spec or the
  builtin floor that a proposed allow would override is named, and each
  proposal is checked to allow the calls it came from. The
  `PermissionsSuggest` and `ApprovalStatus` tools do the same, and approval
  rows show the record a call acts on.
- **`crewhaus tools`** reads the tools a spec really grants. `suggest` reads
  the instructions of every step, node and role and no longer proposes a tool
  the spec's shape cannot run; `audit` never tells you to drop an exclusion.
  `show` says which shapes run a tool and which `tool_config` key configures
  it, takes the registered name in any case, and suggests the tool a typo
  meant. `list` marks justification-gated tools, and `categories` says what
  `all-network` leaves out.
- **Tool errors name the problem.** A builtin the shape cannot run is refused
  by name, with the shapes that carry it; `unknown tool` suggests the nearest
  builtin; errors start with the spec path they concern (`nodes.plan.tools:`).
- **A category exclusion only has to remove something you included**, so
  `tools: [all-code, -all-network]` compiles.
- **`compile --strict` scope-audits the `evm*` and `sendMessage` builtins**
  instead of skipping them.
- **PermissionAudit reports each builtin's real flags** and checks every rule
  list. An unruled call gets the decision the engine would make, rules that
  can never fire are listed, and rules on Thredz, MCP and runtime-added tools
  get their own sections instead of being called dead. ToolInventory checks
  builtin names against the spec's own shape without being asked.
- **`tools audit`, `permissions suggest`, `doctor` and PII tuning no longer
  count the approvals log as a session.**
- **Hangar reports a refused baseline re-pin with the reason**, not "internal
  error".

#### Packaging

- **The `crewhaus` package declares everything it loads at startup**, so an
  install that lays packages out differently no longer fails with "cannot
  find package".
- **Published packages carry LICENSE, NOTICE and a README**, declare the Bun
  they need, resolve with `require()` on Bun, and no longer include test
  fixtures. Container images are built on Bun 1.3.
- **A release never publishes a package whose dependency failed to
  publish**, and the npm ownership check fails when the registry cannot be
  reached instead of passing.

### Security

#### The evidence a run is checked against

- **The agent cannot rewrite the record its answers are checked against.** The
  runtime-state floor under **Before you upgrade** holds in every harness: no
  rule lets the agent's tools write the session logs, the spilled tool results
  or the proof bundles, and the tools that write beneath a directory check
  their own targets. And a plan or goal title can no longer carry a forged
  `[proven]` step into a plan file, in any `continuity.proof` mode.
- **Evidence the model controls does not count.** The gate reads none of these
  as a source: text a runtime tool or a sub-agent hands back (`Task`,
  `Consult`, `Recall`, `Skill`; a sub-agent's evidence is the fetches its own
  log holds); an echo of the call's own input from an MCP or plugin tool, or a
  row an MCP store kept from text an earlier call sent; a response outside
  2xx, such as an error page; a `url` or `path` an MCP tool's declared schema
  does not list; anything under `.crewhaus/` or `.crewhaus-shared/`, through a
  link or through a copy, move, concatenation or archive of it; the
  `[user prompt: …]` line `WebFetch` puts before a page; a page served after a
  redirect to a denied or private host; and a URL that carries a user name or
  password. A `proof:` citation needs the `ProofCheck` call that wrote the
  artifact in the run's evidence, and an artifact edited after the check is
  `proof_missing`.
- **`sources.resolve: head` is a guarded egress.** A cited URL's HEAD request
  goes through tool-fetch's guard, with the private-address check and the
  spec's `deny` list on every redirect hop, and its answer is kept for the
  session. The egress classifier screens the URL first, so one carrying text a
  tool read is never sent unless a tool that reads the network returned that
  very URL. One verification sends at most 50, six at a time, within 15
  seconds and the turn's deadline; a URL past either is `unresolved`. Each
  request is an `egress_decision` audit record that names the host, never the
  path or query.
- **Proof text runs only where it cannot reach anything.** The builtin checker
  parses a certificate and evaluates it; it never runs code. Z3 and Lean 4 run
  only in a container sandbox, with no network and a read-only root, as a
  non-root user in an image with no shell. A Z3 preamble cannot redefine a
  built-in name (`not`, `equals`, `head`, `nil`, …), and the Lean pre-scan
  refuses a proof that could step outside its one theorem (commands,
  attributes, imports beyond the allowed ones) before Lean starts. While
  `native_decide` is forbidden, a proof that trusts the compiler some other
  way (`decide +native`, `bv_decide`) is rejected by the axioms Lean reports
  for it.
- **What the gate writes and shows stays contained.** Bundles and artifacts
  are written with mode 0600 in 0700 directories, under the tenant's own root
  on the managed shape, where the footer and the live events give paths
  relative to that root. `crewhaus provability` replaces control and bidi
  characters before it prints, and Hangar masks each bundle with its harness's
  own scrubber before it serves one.

#### Permission rules can no longer be dodged

- **A deny or ask fires when any argument it is about matches.** A scoped
  deny such as `alwaysDeny RemovePath(.git/**)` in front of a bare
  `alwaysAllow RemovePath` missed as soon as the call carried one more
  argument, or left out one the tool fills in (`EnvFileUpsert` with no `path`
  writes `.env`). Rules now see defaults and are checked against the input
  the tool will actually run on.
- **A deny that fired in 0.7.0 still fires.** Rules now read the place a
  tool acts on, but a deny or ask also still reads a call as 0.7.0 did, and
  fires when every text value in it matches: `alwaysDeny
  EventQuery(sess-prod-*)` still stops a call that names only that session.
  An allow reads the place alone.
- **A scoped allow can no longer be widened.** `Write(src/**)` authorised a
  write to `.crewhaus/settings.json` — and so standing permissions on the
  next run — through a decoy `file_path` the tool never reads, through
  `src/../`, or through a symlinked directory. None of these pass now, and a
  path outside the workspace never satisfies a scoped allow. An allow on a
  number grants only the numbers it names: `SmsSend(+1555?1234567)` no longer
  grants `+1555-1234567`, which goes to `+15551234567`.
- **On macOS and Windows, a deny holds in any letter case.**
  `alwaysDeny Read(**/.env)` did not stop `Read(.ENV)`, which opens the same
  file. A path is matched under the name the file is stored with, and a deny
  or ask ignores case where the filesystem does. Linux is unchanged.
- **Every spelling of a destination meets a deny.** A deny on
  `https://evil.example/**` missed `https://x@evil.example/`, a trailing dot,
  another port and an IPv4 address written as IPv6. A deny on an email
  address missed another letter case or a `+tag`, and a chain address another
  hex case. A deny on a phone number missed `(+1)5550100000` and the other
  spellings SmsSend sends to it, and a deny on a host that WaitForPort,
  DeliverabilityCheck or FederationDiscover reaches missed it written another
  way: `10.5` is `10.0.0.5`, `münchen.de` is `xn--mnchen-3ya.de`, and
  WaitForPort probes `localhost`, `0.0.0.0` and `::` on 127.0.0.1 or ::1.
  Numbers and hosts are now read the way the tool reads them, in the call and
  in the rule: `alwaysDeny SmsSend(+1 555*)` covers `+15550100000`, and
  `alwaysDeny DeliverabilityCheck(münchen.de)` covers `xn--mnchen-3ya.de`.
  A deny that names a host covers it over http and https
  and on any port, unless it names a port; one whose host is a wildcard
  (`http://**`) keeps to its scheme and port, as an allow does. A path deny
  written through a symlinked spelling of the workspace (`/tmp` for
  `/private/tmp`) holds too.
- **A deny on a place the call leaves out still fires.**
  `alwaysDeny KvDelete(.crewhaus/state/**)` now stops a call that leaves the
  store directory to its default, for the store readers as well as the
  writers. The same holds for the git branch tools' and RunBuild/RunTests'
  `cwd` and DependencyAudit's OSV endpoint. An allow scoped to a record, such
  as `KvSet(scratch/*)`, keeps covering ordinary calls.
- **A deny on a directory also covers the directories above it**, for every
  tool that walks, lists or dumps what a directory holds, read-only ones
  included. `alwaysDeny RemovePath(src/prod/**)` now stops `RemovePath src`,
  `alwaysDeny Grep(secrets/**)` stops a search of the whole workspace,
  including one with no path, and `alwaysDeny *(secrets/**)` stops `Tree .`, a
  StateExport of the workspace, and the same in FindFiles, DiskUsage,
  TodoScan, SecretScan, ChecksumVerify and the other walkers. A deny on a
  harness's own records (session logs, the approvals ledger, settings, eval
  history, the watch-me and routing stores) also stops the tools that read
  them, such as PermissionsSuggest and ApprovalStatus. A git tool that takes
  a path but is given none (GitDiff, GitLog, GitShow) counts as the whole
  repository, wherever it runs. A path that names a file is just that file.
  Grep, Tree, FindFiles, SecretScan and the code scanners skip hidden names
  unless the call asks for them, so `alwaysDeny Tree(.env)` still allows
  `Tree .` and stops `Tree . includeHidden`; DiskUsage, ChecksumVerify and
  the harness finders read hidden names, so a deny on `.env` stops their
  whole-workspace runs.
- **A rule reads everything a call can reach.** A Glob pattern stands for
  every path it can list, including a hidden name it spells out
  (`alwaysDeny Glob(secrets/**)` stops `**/*` and `*/.env`). A path
  given to a git tool is literal, so `secret*` cannot reach around a deny on
  `secrets/**`. A KvList prefix stands for every key that starts with it. A
  GitHub or GitLab search is scoped by its `owner` and `repo`, and a deny on a
  repository also stops an owner-wide or unscoped search. TempDir is read as
  the directory it makes (`base/name`, under `.tmp` by default) and, when
  `clear` empties it first, as everything in it, so `alwaysDeny
  *(secrets/**)` stops it from emptying `secrets/`.
- **A command rule decides on the program that really runs.** RunCommand,
  RunPipeline, Retry, ProcessStart, RunBuild, RunTests, Format, HooksManage
  and Bash are read with the directory they run in, the environment they set
  (`PATH`, `BASH_ENV`, `NODE_OPTIONS` and the like) and the `cd`s before each
  command, so a deny on `scripts/release.sh` holds when the call runs
  `./release.sh` from `scripts/`. A program or script named by a path is read
  where the system finds it, through `..` and symlinked folders:
  `alwaysDeny RunCommand(deploy.sh)` stops `./scripts/../deploy.sh` and the
  absolute path, and `alwaysAllow RunCommand(./scripts/**)` no longer grants
  a script that a `..` or a link takes out of `scripts/`. The same holds
  after `env -C` or `sudo -D`, for a program found on a PATH the call sets or
  written with `$PWD`, and for a script handed to an interpreter (`sh`,
  `node`, `bun`, `python3`, …) or fed to a shell (`sh < x.sh`). node,
  `bun run` and a script whose `#!` line names node settle a `..` before
  they follow links, so they can open a different file than a shell would:
  such a word is read both ways, a deny or ask fires on either, and an allow
  must cover both. A program reached through a link to the file itself
  (`node_modules/.bin/eslint`) is still allowed by its link name, and a deny
  on where the link leads fires too. On all of these but Bash a deny also
  reads every other path in the command where it lands
  (`find . -exec link/../run.sh ;`). Write a deny's path without `./`: one
  written with it can miss the same program written without the `./` or as
  an absolute path (see Known limitations). A scoped command allow does not
  follow the call into another directory.
- **A Bash rule reads each command in the line.** `alwaysAllow Bash(git *)`
  allowed `git status && rm -rf build`, and `alwaysDeny Bash(rm -rf **)`
  missed an `rm` that came second. A line is now split into the commands it
  runs, at `&&`, `||`, `;`, `|`, `&` and newlines, respecting quotes and
  comments. An allow must match every command, or be written as the same
  chain (`Bash(cd ** && make *)` matches `cd build && make all`, each part
  against the command in its place); a deny or ask fires on any of them, or
  on the whole line as before. A deny also sees a command through
  `env`, `sudo`, `xargs` and similar wrappers, inside `eval`, `sh -c` and
  `$(…)`, without its quotes, and through variables the line sets. A line
  whose commands cannot be read from its text — `$(…)`, `$((…))`, backticks,
  a `$'…'` string, a here-document, an unterminated quote, a `for` or `case`
  block — is allowed by no scoped rule, so it asks; one whose program the
  text does not name (`read x; $x -rf build`) also sets off every deny and
  ask. The Shell tool is
  read the same way, and a deny on RunCommand or another argv tool reads the
  line it hands to `sh -c`.
- **Text handed to a shell is read as the commands it runs.** A call that
  hands a shell text on its input (`argv: ["sh"]` with `stdin: "rm -f x"`,
  on RunCommand, Retry, ProcessStart or a RunPipeline step) meets
  `alwaysDeny RunCommand(rm *)` as `sh -c` does. In a Bash line, a shell that
  reads its commands from a pipe (`curl … | sh`) sets off every deny and ask.
  Each shell's options are read the way that shell reads them, so an
  option's argument is never taken for the script. A program or script
  written under the shell's own directory any way but a plain leading `$PWD`
  (`${PWD%/*}/x.sh`, `$OLDPWD/x.sh`, `$(dirname "$PWD")/x.sh`) sets off every
  deny and ask.
- **A path read from another argument's directory cannot climb past a
  rule.** When a tool reads a path relative to another argument (a git or
  formatter path relative to `cwd`), a path that is absolute or has a `..`
  is read as outside the workspace: no scoped allow grants it, and every
  deny or ask fires. The program opens it from that directory, following a
  link before the `..`, so through a symlinked folder it reached another
  file than the rule checked: `alwaysDeny Format(secrets/**)` missed
  `../x.ts` run from a link into `secrets/`. Lint, Format and RunTests now
  refuse such a `paths` entry, naming it.
- **A path names one place at any length.** A very long path could be read
  as one file by the permission check and as another by the tool, so an
  allow on one name approved a change to a different file; StateImport could
  write a deeply nested entry above where it said; and SpecPin and
  DeployRollback judged a very deep registry folder by the wrong parent.
  Each now acts on the place the path names. The check reads a path longer
  than any filesystem can open as outside the workspace, and most tools
  refuse it before resolving it, with its length and the limit; the core
  file tools (Read, Write, Grep, Stat, ReadLines, Tree and the like) still
  report it as outside the workspace, or as a read or write that failed.
- **A deny on a secret holds however the reference is written.** SecretLookup,
  SecretRotate and EnvFileUpsert read a `file:` or `envfile:` reference as the
  file it opens, so `alwaysDeny SecretLookup(file:secrets/**)` now stops
  `file:./secrets/token`, `file:pub/../secrets/token`, a link into `secrets/`
  and a reference with a leading space, and path rules such as `*(secrets/**)`
  apply too. A bare `API_KEY` or `env:API_KEY` is also read as the files it is
  loaded from (`.env.local`, `.env`), so `alwaysDeny *(.env)` stops it, while
  an allow naming the reference as the call writes it still grants it. A
  deny or ask also reads what a tool copies from: EnvFileUpsert's and
  SecretRotate's source reference, IndexBuild's and DatasetPut's files,
  EmailSend's attachments, InvoiceRender's template and the test files
  RunTests is limited to.
- **A rule reads which service, and whose copy, a call acts on.** A
  code-host call can name its own API in `baseUrl`, and a Chat call names
  `apiBaseUrl`, so a rule now reads the repository or channel with that
  API's origin in front (`https://ghe.example.com/acme/app`):
  `alwaysDeny IssueCreate(https://ghe.example.com/**)` fires, including on a
  call that names no `baseUrl` but goes there. RateLimitStatus is read as the
  API it reports on, the way the tool reaches it, so a deny on that API or its
  host stops it however the call picks or spells it (`…/api/v3/` is
  `…/api/v3`). A ChatPost through an incoming webhook, which ignores its
  `channel`, is read by the variable that names the webhook, and WebhookPost
  by `urlEnv` when it gives one. A deploy call that names a `tenant` acts on
  that tenant's own copy of the pin and is read as `<tenant>/<name>/<env>`.
- **A headless approval holds only where it was granted.** A parked call
  records where each path, program and script it names lands. If a link on
  the way has moved by the time it resumes, the call is asked again, naming
  where it was approved and where it lands now, instead of running where you
  never approved it. The Slack card, the text fallback and
  `crewhaus approvals show` say where a parked call lands. A call you refused
  stays refused wherever it now lands.
- **A permission pattern can no longer stall the daemon.** A rule with
  several `*`, matched against a long command, could block the event loop
  indefinitely. Patterns now match in time proportional to the input, and
  match exactly what they matched before.
- **A sub-agent written to `.crewhaus/sub-agents/` can only narrow its
  parent.** Any agent with a file-write tool can add a file there while it
  runs. Its `permissions` replaced the parent's rules — enough to lift an
  `alwaysDeny` — and a `model_pool` candidate's `toolConfigs` in it replaced
  the operator's `tool_config`. Such a definition now runs under its own rules
  and the parent's together, only on models the spec names, and is read
  without following links; `toolConfigs` and `inherit_bypass` there are
  ignored with a notice. To grant a sub-agent more, declare it under
  `sub_agents` in `crewhaus.yaml`.

#### Plan and auto mode

- **Plan mode no longer runs the project's own programs.** Typecheck, Lint,
  FormatCheck, Diagnostics and CliVersionPin were marked read-only, so plan
  mode ran them without asking — and the program they run is the project's (a
  linter config, a binary in `node_modules/.bin`), so planning in a cloned
  repository ran its code. They are no longer read-only, and they run without
  your API keys and tokens in their environment. CliVersionPin now reads a
  CLI's version from its `package.json` instead of running it.
- **Plan mode keeps the sandbox floor**: a read-only tool that needs a
  sandbox is refused when none is available, as auto mode already did.
- **`NODE_ENV=test` no longer switches off the justification check.** The
  built-in rule check, which the same model that picks a tool can talk past,
  was accepted on every justification-gated call whenever `NODE_ENV=test`
  was set, so a compiled bundle or `crewhaus run` started on a host that
  exports it (a staging box, a CI job) let those calls through. Only the
  test runner itself is exempt now; set
  `CREWHAUS_ALLOW_RULE_BASED_JUSTIFICATION=1` to accept the rule check
  anywhere else.
- **OpenExternal asks in auto mode**, and every call carries a justification:
  an app it opens keeps running, and a page opens with your cookies. It also
  refuses more files a desktop runs or follows on open (`.fileloc`, `.jnlp`,
  `.mobileconfig`, installers, disk images and others).
- **MCP tools can be marked destructive, and a server that says a tool is
  destructive is believed.** In auto mode every MCP call ran without asking,
  a remote `delete_repo` included, and `mcp_servers.<name>.tool_flags`, the
  setting meant to change that, failed to compile. It now takes effect, and a
  server's own `destructiveHint` makes that tool ask in auto mode. Flags and
  hints can only tighten: `readOnlyHint` is ignored, and `tool_flags` no
  longer accepts `readOnly`.

  ```yaml
  mcp_servers:
    github:
      transport: stdio
      command: github-mcp
      tool_flags:
        defaults: { requireJustification: true }
        per_tool: { delete_repo: { destructive: true } }
  ```

- **A deny on MCP tools written the documented way fires.**
  `alwaysDeny mcp__github__*` matched nothing, because the tools were
  registered under another name, so in auto mode the call simply ran.
- **Thredz `inbox_poll` is no longer treated as a read**, since it
  acknowledges what it fetches: plan mode refuses it, and default mode asks
  unless a rule allows it.
- **`CREWHAUS_SANDBOX=noop` turns code execution off in every mode.** Under
  `--permission-mode bypass`, or with a stray space or CRLF in the value, the
  model's code ran on the host.

#### Files stay inside the workspace

- **Tools no longer write through a link or file planted in the workspace.**
  A symbolic link at a file's name, at a temp name derived from it, or at a
  parent directory could redirect a write outside the workspace. Writes now
  go through a randomly named temp file created exclusively, and a link that
  leads out is refused, naming the file. This covers the file tools (Write,
  Edit, CopyPath, MovePath, SplitFile, ConcatFiles, GoldenUpdate,
  DownloadFile, InvoiceRender, IncidentBundle, EmitTraceEvent), the wiki,
  memory and continuity stores, datasets, eval baselines and history, the
  audit log, and the runtime's own files in `.crewhaus/`: sessions and
  transcripts, the approvals log, settings, routing, dream state,
  prompt-cache records, session summaries, watch-me data, incident captures,
  alert history, recorded tool cassettes and encryption keys. A link that
  stays inside the workspace is still followed, and `.crewhaus` itself may be
  a link to state kept elsewhere.
- **Reads no longer follow a link out of the workspace.** Package manifests,
  lockfiles, coverage reports, dataset records, eval results, the session logs
  `PermissionsSuggest` reads and the `.env` that `ApprovalStatus` reads are
  not read through a link that leads out; the tool reports what it skipped.
- **A named pipe or device no longer freezes the harness.** Read, Edit,
  ReadImage and the listing, document, table, e-invoice and secrets tools,
  and plugin and skill loading, refuse a FIFO or other special file instead
  of waiting on it.
- **Archives cannot plant files past the workspace.** ArchiveExtract follows
  link chains the way the operating system does, checks what the extractor
  actually wrote, refuses FIFO, device and socket members, and caps what it
  extracts (`maxBytes`, 1 GiB by default). ArchiveCreate stores a link as a
  link in zip archives too.
- **Copying or moving a link keeps its reach.** CopyPath and MovePath judge
  each link from where it will sit: one that would point somewhere new
  outside the workspace is refused, and one that points exactly where it did
  (a virtualenv's interpreter) is kept and listed in `outsideLinks`. CopyPath
  refuses a symlink under its destination, and MovePath never deletes the
  destination before the move succeeds.
- **Git tools work only on the workspace's own repository.** A workspace
  inside a larger checkout, a planted `.git`, or a repository that borrows
  objects or refs from outside is refused. The read-only git tools and
  DiffLint no longer run programs a repository's own config names (fsmonitor,
  diff drivers, textconv, filters, signature programs, hooks), or run git
  inside a submodule. GitApplyPatch refuses a patch that names a file outside
  `cwd` or creates a link pointing outside the workspace.
- **TrashPath** uses only real trash directories you own and never
  overwrites what is already in the trash. **PowerAssertion** keeps its
  record in a private per-user directory, and checks a process is its own
  before signalling it.

#### Credentials

- **The model no longer chooses which environment variable is sent as a
  credential.** Tools that took a variable name from the call now read only
  names you list. An unlisted name is refused the same way whether or not it
  is set.

  | Tools | Where to list the variables |
  |---|---|
  | HTTP `auth` profiles | `tool_config.http.allowed_auth_envs` (each can be bound to origins) |
  | WebhookSign, WebhookVerify | `tool_config.http.allowed_signing_envs` |
  | Notify tools | `tool_config.notify.allowed_secret_envs` (a provider's own `auth.envVar` works unlisted) |
  | Code-host tools | `tool_config.codehost.token_env`, or `token_envs` for several |
  | SignPayload, VerifyPayload, Pseudonymize, PiiRedact, RedactForExport | `tool_config.secure.key_env_vars` |
  | ObjectPresign | a profile under `tool_config.objectstore.credentials`; credentials are no longer arguments |
  | EnvInspect's `reveal` | `tool_config.proc.env_reveal`; a key, token or password is never shown |

- **A credential stays with its destination.** Fetch no longer sends a
  call's Authorization, Cookie or custom headers to another origin it is
  redirected to. HttpPaginate sends your credential only to the origin you
  named. A code-host token goes only to `base_url`'s host. ImageGenerate sends
  `OPENAI_API_KEY` only to api.openai.com unless `OPENAI_BASE_URL` approves
  another origin.
- **A credential is not repeated back.** A server that echoes a credential,
  even escaped (`\u002B`, `%2F`, `&#x2F;`, nested JSON, UTF-16), has it
  replaced with `<redacted>`; DownloadFile will not save such a body, and an
  HttpWaitFor condition cannot be used to guess one. RPC and knowledge-source
  URLs, remote URLs in GitRemoteList, MCP server arguments in SpecSummarize
  and SpecDiff, and object-store and image endpoints are shown without their
  secrets, and errors name the origin or the variable, never the value.
- **Programs the project supplies run without your credentials.** Typecheck,
  Lint, FormatCheck and Diagnostics get an environment without
  credential-shaped variables or URLs that carry a password. RunTests,
  RunBuild and Format still get your full environment.
- **Secrets in `tool_config` can stay out of the spec.** A value written
  `$UPPER_SNAKE` is read from the environment when the harness starts, as
  `mcp_servers` values are, and is never repeated in an error.

#### Where tools send

- **Every tool that sends to a place the model picks gets the strict egress
  check.** Fetch and WebFetch blocked a call carrying text from a tool
  result, an MCP response or a sub-agent; HttpRequest, HttpBatch,
  GraphqlQuery, WebhookPost, EmailSend, SmsSend, ChatPost, the issue and
  pull-request writers, DownloadFile, OpenExternal, HttpPaginate,
  PackageManifestVerify, the RPC readers, MCP calls and the other tools that
  take a URL or recipient from the model only logged it. They now block it.
  Tools that send to a place you configured (SendMessage, WebSearch,
  ImageGenerate, a code host's reads) still only log. To relax one sink for a
  deployment, pass `resolveSinkScope` to the runtime.
- **Tools that reach the network say so**, so egress checks and permission
  rules see them: the EVM reads and EvmSimulate, generated contract tools
  (whose writes now need a justification), Retrieve, the browser's Type, Key
  and Click, FindElement, and Recall and wiki ranking when the embedder is
  hosted.
- **An id cannot move a request.** ChatPost, ChatUpdate, ChatDelete,
  ChatReact and DeliveryCheck refuse an id of `.` or `..`, which could send
  the request to another endpoint.
- **Destinations need your list.** SmsSend and PushNotify reach only the
  numbers and targets you list, and send them as the list compared them: a
  number in E.164 form (`+15550100000`, not `+1 (555) 010-0000`), a target
  without surrounding spaces. WaitForPort probes this machine unless you
  list the host, and refuses an IPv6 address that resolvers read differently:
  `::ffff:0177.0.0.1` passed as this machine, and macOS dialled 177.0.0.1.
  WebFetch never looks up a host outside `allowed_domains`.
  Token and multicall batches go only to the canonical Multicall3, or the one
  in `tool_config`.
- **A redirect cannot move DependencyAudit or a chain read.** Both refuse
  any redirect, even to the same address, and fail with an error saying
  where it pointed. DependencyAudit re-sent your lockfile's package list to
  wherever the OSV API or a mirror redirected it, even to a server on no
  allow-list, and a chain node could send a read to one your `chains` block
  does not name. Under `rpcPolicy: fallback` the next node is asked.
- **A `model_pool` candidate's `allowed_origins` narrows** what the chain
  readers and FederationDiscover reach for that model; it never widens the
  agent's list. For other tools a candidate's block replaces the agent's, and
  compile notes when it reaches more hosts.

#### Crafted input can no longer freeze or exhaust the harness

- **A pattern a caller supplies runs under a deadline, off the main
  thread.** Grep, AcceptanceCheck, the Golden tools, ContentPolicyCheck,
  GlCodeSuggest, TableQuery, JsonQuery, RegexExtract, RuleClassify, the
  routers and scorers, Assert, JsonSchemaValidate, BundleSizeCheck,
  FlakyTestDetect, DiffLint, WaitForOutput and AstQuery could freeze the
  process on a runaway pattern, or report "no match" when the regex engine
  gave up. A pattern that cannot finish is now "undetermined": a check that
  depends on it fails, and a search names what it could not scan. Patterns
  known to backtrack without bound are refused with the reason.
- **Built-in parsers take time in proportion to their input**: HTML
  selectors, Markdown, sitemaps and feeds, OFX statements, CI logs, mail
  dates, PDF text, test-runner output, ABI and typed data, JSON Schema, and
  glob and `.gitignore` patterns. A small input can no longer decode into
  millions of values.
- **Long runs in text no longer slow a tool to a crawl.** A long run of
  spaces, blank lines, slashes, digits, braces or repeated phrases made many
  readers scan the same text again and again: command, build and test
  output, commit messages, YAML and workflow files, manifests and lockfiles,
  `.env` files, PDFs, subtitles, colours, CSV cells, SQL statements,
  `date-time` checks, feeds and event streams, the PII, secret and
  prompt-injection scanners, the permission check's reading of a call's
  directory, PATH, URLs and recipients, model replies read by the planner,
  the justification judge and the optimizer, and the Hangar's views. Each
  now reads its input once. Tools that compare many items with each other
  (SchemaDiff, FactCrossCheck, ImportCsv and ImportJson, the SQL tools,
  CostBasisCompute, ConsensusVote, the registry tools on a manifest with
  thousands of dependencies, and a session that starts with a large union
  schema) no longer slow down sharply as the items grow.
- **Archives and documents cost what their bytes allow.** Listing, checking
  and extracting an archive stays fast with very deep member paths, many
  links that lead through one another, or many top-level entries, and a tar
  with a malformed extended header no longer hangs. Zip data that many
  entries share is inflated once, a zip link whose stored target is
  implausibly large is refused, and PptxRead, XlsxRead and DocumentText
  refuse a zip whose entries overlap.
- **Paths are checked in time proportional to their length**, by the
  permission check and every file tool, including a path below folders that
  do not exist yet.
- **A compressed reply costs at most the tool's byte cap after decoding.** A
  small gzip or brotli body could inflate to gigabytes in Fetch, WebFetch,
  WebSearch, the HTTP, notify, code-host and observability tools, the
  crawler, and the chain, registry, container, KYC and discovery readers.
- **Output is capped as it arrives.** Commands, cron, desktop and host-search
  helpers and code execution keep what fits and flag what was cut, and a
  timeout stops the whole process group. A code-execution container is
  stopped and removed at its timeout, on cancel, and when the host exits; a
  watchdog stops one whose host was killed outright.
- **Network reads have a deadline.** EVM calls, WebFetch's body and
  ImageGenerate also have a size cap, and a DeFi call's `timeoutMs` bounds the
  whole call.
- **Large files and results are bounded.** IngestDocument keeps to its
  budget; JSON depth, HtmlTable, TableJoin, text similarity and timezone
  caches are capped; and FactCrossCheck reads only so much of its sources in
  one call. The new limits you may meet in Read, Edit, ReadLines,
  SchemaDiff, RobotsCheck, Slugify and GlossaryReplace are listed under
  Changed. A cut result always says so.
- **Keys named `__proto__` or `constructor` are ordinary data** in every
  tool, and no document or tool name can change how another tool behaves.

#### MCP servers and plugins

- **An MCP server can no longer slip instructions to the model through a
  tool definition.** Descriptions and schemas are screened at registration:
  flagged description text is withheld with a warning, a flagged name or
  schema leaves that tool out, and long descriptions are cut. One bad tool no
  longer takes down the rest of its server.
- **Signed plugins verify on every boot path**, reading trust anchors from
  `~/.crewhaus/plugin-trust/*.pem` and `CREWHAUS_PLUGIN_TRUST_ANCHORS`; before,
  no boot path had an anchor. `crewhaus plugins install` checks the
  publisher's signature, installs the version you asked for or nothing, and
  delivers the manifest only. A signed plugin runs exactly the bytes its
  signature names, and a signed `notAfter` expires it. Unsigned plugins still
  need `CREWHAUS_PLUGIN_ALLOW_UNSIGNED=1`, which now warns on every boot.
- **A plugin stays in its folder and its lane.** Its `index.js` and `skills/`
  must live inside its own directory; its `engines.crewhaus` is checked; it
  must be the plugin the registry lists, at its pin; it cannot take a
  crewhaus tool's name; its tools reach only the host tools its
  `permissions.tools` lists; and a tool definition with a mistyped flag or
  schema stops the plugin at boot, naming the field.
- **The boot says what a plugin is not held to**: plugins run with
  crewhaus's full access, so `permissions.fs`, `net` and `secrets` are not
  enforced, and a plugin's channels, models, graders and emitters have no
  effect yet.

### Known limitations

#### Provability

- **Each rung proves what it says and no more.** A well-formed reference to a
  page that does not exist passes `cited`. `grounded` shows the source says
  what the claim says, not that the source is right. `checked` shows a tool
  computed the value, not that it was the right computation to run. At
  `proven`, whether the formal statement means what the prose says is shown
  beside the claim, never checked.
- **A source the run wrote itself still grounds**, marked as such. Text
  written by `Bash` or `RunCommand`, by an earlier session, or through a place
  the gate cannot map to the one cited (a repository path behind a raw-file
  URL) is not traced back to its writer.
- **`Bash` and `RunCommand` can still write the session log**, since nothing
  can see where a shell command writes, and `--permission-mode bypass` lifts
  the permission-level floor. Closing this needs keyed integrity on the log
  lines.
- **`halt` stops at the first failing verdict.** No setting retries an answer
  and then refuses it if it still falls short.
- **The claim extractor is a heuristic.** An answer in which it finds no claim
  passes as vacuous only when it carries no citation marker and no figure
  outside a question, but it still misreads some sentences: a closing courtesy
  line with three content words is a claim, and some finding headlines
  (`## Refunds now take 5 days`) read as titles. The `@crewhaus/claim-ledger`
  README lists the rest.
- **Where the gate runs.** Crew accepts the block without gating on it, and
  pipeline, workflow, graph and the other shapes reject it. Research gates the
  report once, with `halt` or `note` only, and cannot reach `checked` or
  `proven`. The Cloudflare Worker (`compile --emit-as cf-worker`) runs no
  gate either, and warns `accepted-but-unwired` on the block.
- **On the managed shape**, a `halt` answers with an error and no `proof`
  field (the bundle is on disk, and its `provability_graded` event streams),
  and Hangar's proof route reads a tenants root only inside the harness
  directory. The console has no rung badge or bundle viewer yet.
- **`crewhaus provability check` is not the live gate.** It sends no HEAD
  request, asks no waiver judge and ignores `scope: turn`, and it reads a
  cited workspace file straight from disk, where the gate needs the run to
  have read it. It says so when it runs.
- **The sandbox images are published for linux/amd64.** An arm64 host runs
  them emulated, which is slower.
- **Only the built-in proof checkers run.** `formal.checkers` takes
  `builtin`, `smt` and `lean4`, and a plugin cannot register a checker of its
  own yet.

#### Permission rules and tools

- **Fetch's POST, PUT and DELETE, and ImageGenerate, still run unasked in
  auto mode.** Neither tool is marked destructive, so auto mode runs a
  request that changes a remote service, or an image call that is billed,
  without asking. A fix is planned for a later release. Until then, add
  `{ type: alwaysAsk, pattern: Fetch }` and
  `{ type: alwaysAsk, pattern: ImageGenerate }` to `permissions.rules`, or
  leave the tools out of `tools:`.
- **A URL rule is checked on the URL a call names, not where the tool goes
  next.** Redirects, and the next pages HttpPaginate follows, are checked
  against the tool's own allow-list (`allowed_origins`, or WebFetch's
  `allowed_domains`), not your rules, in every mode, and a rule on part of an
  origin, such as a path, is not checked on them at all. This covers the
  HTTP tools, Fetch, WebFetch and HealthProbe. WebFetch has no allow-list
  until you set one. Keep an origin you deny off the tool's allow-list, list
  only origins whose redirects you trust, or deny the tool.
- **A deny on a command is a list, and a list has gaps.** It reads each
  command a line runs, through wrappers, `eval`, `sh -c`, the line's own
  variables and its `cd`s, and where each program and script lands. Its gaps:
  - In a Bash line, a program another program runs from its arguments
    (`find -exec`, `git -c alias…`, `make`) and a file a program opens from
    its arguments (`cat link/../x`) are read as written.
  - A command `xargs` runs gets more arguments from its input than the line
    shows, so `Bash(rm -rf **)` misses `find build | xargs rm -rf`. Write
    `Bash(rm*)`.
  - A deny with a leading `./` (`RunCommand(./secrets/**)`) misses the same
    program or script written without the `./` (`secrets/run.sh`, or
    `pub/lnk/run.sh` through a link into `secrets/`) or as an absolute path.
    Write it without: `RunCommand(secrets/**)` meets each of these.
  - What a script, or code handed to an interpreter other than a shell
    (`python3 -c`, `node -e`, or on its input), does once it runs is not
    read.
  - A file an interpreter loads through an option written with `=`
    (`node --require=./x.js`) is read as written.
  - A word read after a `cd` that cannot be followed from the text
    (`cd "$X"`, `cd $(…)`, `cd` to a pattern, `cd -`, a `CDPATH`), or one
    that starts with `~` or `$HOME`, is read as written, and a headless grant
    for it is not bound to where it lands.
  - A deny written across more than one command's words
    (`Bash(true && secrets/**)`, `Bash(A=1 secrets/**)`,
    `RunCommand(sh -c sh secrets/**)`) is matched on the text as written.
    Write it on one command: `Bash(secrets/**)`.

  For Bash, allow what may run rather than deny what may not.
- **A command allow reads a program's arguments as written.**
  `alwaysAllow RunCommand(cat src/**)` also grants `cat src/../.env`, since
  `**` matches `..`, and `cat src/lnk/x` through a linked folder; a Bash
  allow does the same. On RunCommand and the other tools that take an argv,
  a deny reads where each argument lands, so deny what must stay out
  (`alwaysDeny RunCommand(**/.env)`).
- **Tools that open one file named in the call are matched on the call's
  text.** ReadLines, PdfText, TailFile and the other single-file readers
  declare no place, so a deny on `secrets/**` does not follow a link into it
  (`ReadLines pub/lnk/token`). Deny the tool, or keep links into a denied
  folder out of the workspace.
- **A tool that reads every file in a folder follows a file in it that links
  elsewhere in the workspace**, and a deny on the link's target does not stop
  it: the session-log readers (EventQuery and the other observability
  readers, TraceQuery, SessionSummarize, CostSummarize, DatasetMine,
  SpecAdvise, EvalCoverage), DocsSymbolCheck, ChecksumVerify,
  MigrationStatus and CiWorkflowAudit, including its default
  `.github/workflows`. Keep such links out of the folders they read, or deny
  the tool.
- **A deny on a hidden file also stops the session-log readers.** EventQuery
  and the other tools that read a folder of records whole are read as
  everything in it, though they open only their own record files. Before you
  upgrade lists the calls this stops and how to keep such a rule on file
  readers.
- **A deny naming a project or harness file does not stop the tools that
  read it by name.** DependencyList, DependencyOutdated, DependencyAudit,
  PackageScripts, LicenseAggregate, PackagePublishPreflight and
  RegistryOutdated read manifests and lockfiles, and the fleet tools read a
  harness's spec and bundle. Deny the tool.
- **IndexSearch reopens the files an index recorded**, so after adding a
  deny, rebuild any index built before it. **MarkdownLinkCheck** still
  reports whether a link target exists anywhere in the workspace, a denied
  one included.
- **A container image is matched as the call writes it.**
  ContainerImageInspect and ContainerImageTags read `alpine` as Docker Hub's
  `docker.io/library/alpine`, but a deny on one of those spellings does not
  stop the other. Deny each spelling, or the tool.
- **A rule on an address does not meet a name that resolves to it.** Rules
  are checked before anything is looked up, so
  `alwaysDeny WaitForPort(10.0.0.5)` does not stop a probe of a listed `db`
  that resolves there. Deny the name too, or the tool. `localhost` is the
  exception: a deny on 127.0.0.1 or ::1 covers it.
- **Git tools that take no path (GitStatus, GitStashPop, GitCherryPick …)
  are matched on their repository.** Taking only a `cwd`, they change or
  report files no path rule reads. Deny the tool to keep it off.
- **A notify rule names who receives the message**, not the SMTP relay, the
  SMS or push provider, or the Chat bot token it goes through; `tool_config`
  bounds each of those. A post through a webhook variable (ChatPost's
  `webhookUrlEnv`, WebhookPost's `urlEnv`) is read by that variable, never
  by the URL it holds: deny the variable.
- **Some of the runtime's own bookkeeping in `.crewhaus/` is not yet
  link-contained**: the Hangar and supervisor ledgers, research fetch and
  citation logs, the feedback queue, the experiment ledger, and the files
  `hoist-models` and `memory migrate` rewrite.
- **Plugins are not sandboxed**, and `plugins install` delivers the manifest
  only: you put the plugin's `index.js` in place yourself. Delivering plugin
  code is planned for a later release.

### Corrections to the 0.7.0 notes

Some statements in the 0.7.0 entry were wrong:

- "It can now call 549" held for the cli shape only, because no target
  emitter changed. From 0.8.0 every shape that runs tools can call them, with
  the exceptions under Fixed, and `export claude-plugin` carries none.
- "Every other one is local work": the rest make no model call, but many
  reach a service you configure — a chain node, GitHub, a chat or SMS
  provider. `crewhaus tools show` marks each one `io:network`.
- `tool-table` is not pure computation: it reads CSV and JSON files from the
  workspace, and `all-compute` does not include it.
- The release added fifty-six tool packages plus `@crewhaus/tool-categories`,
  and the grouped list left out `tool-http` (HTTP requests, downloads and
  probes).
- Not every chain package refuses `eth_sendTransaction` at an RPC seam: the
  four that talk to a node refuse it through a read-only allow-list, and
  `tool-onchain` never talks to one.
- A category leaf usually maps to one package, not always: `all-http` is
  `tool-http` and `tool-fetch`, and `all-media` is `tool-media`, `tool-image`
  and `tool-image-generation`.

## [0.7.0] - 2026-09-22

> **Correction, 0.8.0:** a few statements below were wrong. The tool count
> held for the cli shape only, many of the tools reach the network, `tool-table`
> reads files, and the package count and chain-seam details were off. See
> "Corrections to the 0.7.0 notes" in the 0.8.0 entry.

**Tools a harness can run without spending a token.** A CrewHaus harness could
call 22 builtin tools; it can now call 549. They read chains and ledgers, drive
git and package managers, gate a page before it publishes, operate a fleet, and
answer the hundreds of small questions a run used to spend a model call on —
almost none of them makes one, and a spec turns them on a capability group at a
time rather than a name at a time. Two of the fixes below are worth reading even if
you upgrade nothing: an SSRF classifier that compared address text, found by
auditing all ten copies of it, and a daemon status page that had been binding
the wildcard rather than loopback.

### Added

- **Fifty-seven new `@crewhaus/tool-*` packages** (#453, #454, #458, #459,
  #462, #463, #465, #466, #467, #469, #470, #471, #472). Each is an ordinary
  builtin — it takes a typed input, does the work in-process, and returns a
  result — so the work it does costs no tokens and cannot drift between runs.
  Two of the 549 are the exception and say so in their own descriptions:
  `ImageGenerate` calls a remote image model and `WebSearch` calls a paid
  search API. Every other one is local work. Broadly:

  - **Pure computation, no I/O at all.** Text, structured data (JSON, YAML,
    TOML, CSV, XML), encoding and hashing, dates and schedules, maths and
    exact money, schema validation, control flow, and tabular intake:
    `tool-text`, `tool-data`, `tool-encode`, `tool-datetime`, `tool-math`,
    `tool-schema`, `tool-flow`, `tool-table`.
  - **The working tree and the toolchain.** Files and archives, processes,
    git, GitHub and GitLab, SQLite, documents, HTML, packaging and lockfiles,
    code intelligence, and the gates you run before a change lands —
    `tool-fsx`, `tool-proc`, `tool-git`, `tool-codehost`, `tool-sql`,
    `tool-docs`, `tool-html`, `tool-pkg`, `tool-code`, `tool-verify`,
    `tool-changeset`, `tool-buildperf`, `tool-supplychain`, `tool-registry`,
    `tool-containers`, `tool-distribution`.
  - **What a harness remembers and what it reports.** Durable state, secrets
    handling, messaging, observability and cost: `tool-state`, `tool-secure`,
    `tool-secrets`, `tool-notify`, `tool-obs`, `tool-media`.
  - **Money and chains, reading only.** ABI encoding and EIP-712 digests,
    live EVM reads, token and DeFi queries, a hash-chained local ledger,
    e-invoices, payment files and counterparty checks: `tool-onchain`,
    `tool-chainread`, `tool-chaincall`, `tool-token`, `tool-defi`,
    `tool-ledger`, `tool-einvoice`, `tool-kyc`, `tool-money`,
    `tool-objectstore`.
  - **The operator's own machine.** System and network facts, scheduled jobs,
    filesystem watches, the system package manager and the desktop:
    `tool-host`, `tool-hostfs`, `tool-cron`, `tool-pkgmgr`, `tool-desktop`.
  - **CrewHaus operating itself.** Specs, evals, datasets, approvals, harness
    lifecycle, fleets, deployments, routing and discovery: `tool-specops`,
    `tool-evalops`, `tool-dataset`, `tool-approvals`, `tool-lifecycle`,
    `tool-fleet`, `tool-deploy`, `tool-routing`, `tool-discovery`,
    `tool-crewhaus`.

  **What these tools deliberately will not do matters as much as what they
  do,** because each of these was a capability that would have been easy to
  add and wrong to ship:

  - **None of these tools signs or sends a transaction.** They read. No
    schema among them takes a private key, and each of the five chain
    packages refuses `eth_sendTransaction` and `eth_sendRawTransaction` at
    the RPC seam by assertion rather than by omission. (The separate
    `@crewhaus/tool-evm-tx`, which does sign, is wired per shape and is not
    one of the 549.)
  - **Nothing moves money.** `PaymentFileBuild` writes a payment file and
    `InvoiceRender` renders an invoice; transmitting either is a human's job
    through their own bank. No schema takes a banking credential.
  - **Nothing acquires privilege.** `PackageInstall` never runs `sudo`,
    `doas`, `runas` or `pkexec`, and no schema has a password field. A
    manager that needs root refuses and hands back the exact command an
    operator would run; Homebrew, which does not, proceeds.
  - **`SecretLookup` does not return the secret.** A tool result reaches a
    model's context, then a transcript, a trace and a log, so it reports
    presence, backend, length and a truncated fingerprint. There is no
    reveal option.
  - **Nothing a caller supplies becomes program text.** `osascript -e` takes
    source code and a Windows toast body is XML, so `tool-desktop` passes
    every caller value as an argument the script reads by index, never
    interpolated into a statement.
  - **`DeployPromote` was not built.** Its `protected_envs` guard cannot be
    enforced by a tool, which never sees how the permission engine resolved
    the target environment; with a standing allow the guard would be
    decorative. The reasoning is kept in a docblock rather than lost.

- **`tools:` gains a grammar for turning on a capability group** (#453).

      tools:
        - all-code        # every tool in the code roll-up
        - -bash           # ...except this one
        - webFetch        # plus one tool by name

  Order does not matter: every include is unioned, then every exclude is
  subtracted, so an exclusion always wins and a reader never has to simulate
  the list top to bottom. A category is either a leaf, owning tool keys and
  mapping 1:1 to the package that implements them, or a roll-up owning other
  categories and expanding transitively — one mechanism for both `all-fs` and
  `all-code`. Expansion happens once, at lowering, so the IR only ever carries
  concrete names and no target emitter changed. A spec that uses no category
  syntax is returned by reference, so every bundle written before this existed
  still compiles byte-identically.

  Two mistakes fail the compile with the offending path rather than passing
  quietly: an unknown category, and an exclusion that removes nothing — a
  `-gitPush` matching no included tool is almost always a typo, and ignoring
  it would leave the author believing a tool is gated when it is not.

  Because a category system is only as good as being able to see inside it:
  `crewhaus tools categories`, `tools show <tool>`, `tools search <query>` and
  `tools list --category`. The registry is the new `@crewhaus/tool-categories`,
  which is data only and imports no tool package — the compiler imports it and
  codegen has to stay offline.

- **`crewhaus hangar --lan` prints a QR code you can scan** (#455). It binds
  this machine's LAN address instead of loopback and renders the console's
  URL, token and all, as a QR code in the terminal. Scan it and the fleet
  view, the run feed and the Advisor open on your phone — which is the point,
  because they are exactly what you want on a second screen while a terminal
  is busy, and nobody types a 64-character token into a phone twice.

  The encoder is a new dependency-free package, `@crewhaus/qr-code`. A
  package rather than an install because `apps/cli` carries exactly one
  non-workspace dependency by policy, and because `bun build --compile`
  embeds only statically-referenced imports — a QR library that loads a data
  file at runtime would pass `bun test` and brick the released binary. This
  one has no data files at all.

  Two things a terminal renderer meets that a PNG renderer never does. A
  terminal cell is twice as tall as it is wide, so half-block characters
  carry two module rows per text row and the modules come out square. And a
  terminal has no fixed background, so every line carries an explicit
  black-on-white colour pair; without it the same characters read as a QR
  code on a dark theme and as its photographic negative on a light one. With
  colour disabled the mapping inverts instead, because the only remaining way
  to make light modules light is to draw them and let the terminal's dark
  background be the ink.

  Picking the address is its own problem: `os.networkInterfaces()` offers no
  ranking, and on a laptop most of what it offers is useless to a phone — VPN
  tunnels, Apple's peer-to-peer radios, container bridges, self-assigned
  169.254 addresses. The ranking prefers RFC 1918 on a physical-looking
  interface, and ties break on the interface name so the answer is stable
  across boots.

- **`crewhaus services setup` — the external services a harness needs, in one
  command.** A spec declares *that* it wants a Slack channel, a public URL and
  a hosted wiki; everything on the other side of those declarations has been a
  click-path through three consoles, repeated per harness. The new
  `@crewhaus/service-setup` package creates them: a Cloudflare named tunnel
  with a public hostname and its DNS record, a Thredz wiki space, and a Slack
  app built from a manifest, applied, and installed. Credentials land in the
  harness's own `.env`; the wiki slug lands in the spec's `thredz.space`,
  which the compiler bakes in as a literal and so cannot live in `.env`.

  Everything is derived from the spec — including the credential variable
  NAMES, which come from its own `$VAR` refs, because `channel-adapter-slack`
  never reads a credential from the environment and the names are therefore
  the author's choice. No naming convention is assumed.

  This does not reverse `channel provision`'s deliberate emit-and-instruct
  decision for Slack, it sits above it. That command is part of the runtime's
  credential tier, which carries only what the daemon uses and cannot call the
  manifest API. `services setup` is an operator command holding short-lived
  provisioning credentials — a Slack app-configuration token, a Cloudflare API
  token, a Thredz key — that are read once, used, and dropped. What lands in
  the harness is still only what the daemon needs.

  Three details are load-bearing. Setup **stands in on the events port** to
  answer Slack's `url_verification` challenge, because the daemon refuses to
  boot without the signing secret that only the app-creation response carries
  — and skips standing in when something is already listening. The Cloudflare
  ingress write is **read-merge-write with the catch-all pinned last**, since
  `PUT …/configurations` replaces the whole configuration and a malformed list
  is accepted with `success: true` while the connector silently keeps serving
  the old one. And the Slack credentials are **persisted before the install
  step runs**, because the signing secret is returned exactly once and no API
  reads it back.

  The Slack manifest now also sets `settings.interactivity`, closing a gap
  that left approval cards rendering while their buttons did nothing.

  Two more properties fall out of the same read-merge-write discipline. The
  ingress round trip carries every field Cloudflare stored that this package
  does not model — `originRequest` above all, which is where Cloudflare Access
  lives — because not modelling a field is not a licence to delete it on a
  full-replace PUT. And routes are keyed on hostname AND path, since
  cloudflared matches both: a `{host, path}` rule beside a bare `{host}` one
  is a normal two-route config, not a stale duplicate.

  Setup never installs or restarts the cloudflared connector; it prints the
  command, and re-offers it on any run where no connector is attached rather
  than only on the run that created the tunnel. `--dry-run` renders the full
  plan without contacting anything.

### Fixed

- **One private-address classifier, parsed rather than pattern-matched, in
  all ten copies** (#460). Ten packages guard an outbound request against a
  private destination, each carried its own copy, and the copies had drifted.
  An audit of all ten — a runnable proof required per claim, then an
  independent pass whose job was to refute each one — found six confirmed
  exploitable.

  A guard that classifies IPv6 by comparing address **text** never sees what
  a URL parser produces: `new URL("http://[::ffff:169.254.169.254]/")` has
  hostname `[::ffff:a9fe:a9fe]`, so a check written for the dotted spelling
  waves it through. And `64:ff9b::a9fe:a9fe` *is* 169.254.169.254 on any
  network running DNS64/NAT64 — which on a cloud host is the metadata service
  that hands out credentials. Parsing numerically is necessary but not
  sufficient: one copy already parsed and was still exploitable, because it
  knew `64:ff9b::/96` and not the `64:ff9b:1::/48` variant.

  The worst instance was proven end to end. `computer-use-driver`'s SSRF
  proxy read its `CONNECT` target from a regex on `req.url`, so that host
  never passed through `new URL()` and uncompressed spellings survived
  intact: `CONNECT [0:0:0:0:0:0:0:1]:<port>` opened a tunnel to a local
  service, and the module's own docstring claimed it "cannot be leveraged by
  other local processes to reach internal services". It could.

  The classifier is now one block, byte-identical in all ten, parsing IPv4
  (decimal, hex, octal, packed and short forms) and IPv6 numerically and
  extracting the embedded IPv4 from every family a URL parser or a DNS64
  answer can produce. The guard that keeps them identical **executes** the
  classifier against a table of spellings rather than comparing source text —
  the first version compared text, which is the original vulnerability
  reproduced in the thing meant to catch it.

- **A liveness probe that did not answer is no longer read as a dead
  process** (#461). `ProcessOps.isAlive` returned a boolean, so it had no way
  to say "the platform would not tell me". On Windows the probe is
  `powershell.exe` under a `spawnSync` timeout, and on timeout the runner
  returns undefined, which `isAlive` turned into `false`. Three callers then
  acted on a slow machine as though a daemon had died: adoption reported
  `pid-dead` with `verified: true`, the run-file lock treated it as
  permission to break a live start lock, and the supervisor called `onExit`
  on an adopted run that had not exited.

  `isAlive` now returns true, false or undefined, and every caller branches
  on `=== false`. POSIX never returns undefined and the contract says so:
  `kill(pid, 0)` is a syscall that decides. The probe budget was also one
  constant for both platforms — 5,000ms, a POSIX assumption applied to
  PowerShell, which routinely takes one to three seconds and much longer on a
  loaded host; Windows now gets 20,000ms, named separately so the reason
  survives. Visibly, `daemon status` prints "could not determine whether it
  is running" instead of "not running", and `daemon logs --follow` stays
  attached on an unanswered probe rather than truncating a live daemon's
  output.

- **A harness with a `gateway:` block published its status page to the whole
  network** (#455). `Bun.serve` with no `hostname` binds the wildcard, and the
  channel daemon's control-UI listener omitted it — so the harness name,
  shape, boot time, wired channel list and turn and heartbeat counts were
  served unauthenticated to anything that could reach the port, along with the
  HTML dashboard. No secrets and no write surface, so this is reconnaissance
  rather than compromise, but it was on by default and nothing announced it.

  What made it invisible is that `server.hostname` then reports
  `"localhost"` — a getter, not the bound interface. `lsof` showed
  `TCP *:<port>` and a fetch to the machine's LAN address answered 200. The
  emitted boot banner said `http://localhost:<port>` for the same reason and
  was equally wrong. Everything else about this port already said local: the
  `gateway:` block is strict with no bind field, so an operator could not
  have opted in or out; no image publishes it; and both in-repo readers dial
  127.0.0.1. The listener now matches what four other subsystems already
  assert, and the banner is true.

- **A containerized `managed` daemon answered nothing from outside its own
  network namespace** (#455). `gateway.listen(PORT)` took `gateway-server`'s
  `127.0.0.1` default — the right default for a library and the wrong bind
  for this shape, which has exactly one listener and rides `/healthz` on the
  same socket. So every probe and every request from outside the namespace
  was refused: Docker, the Helm chart's liveness and readiness probes, and
  all four PaaS adapters, each of which maps `managed` to `web`. The bind is
  now `HOST`, which pairs with the bare `PORT` this emit already reads and
  was already allow-listed beside it in the supervisor's non-secret
  environment keys.

- **The Hangar's flywheel view matched two workflow names that nothing ever
  writes** (#475). The endpoint filtered `.github/workflows` through a
  hand-written pattern, `/crewhaus-(flywheel|eval-gate|sentinel)/`, and
  `crewhaus-eval-gate` and `crewhaus-sentinel` are systemd unit labels rather
  than filenames — plausible-looking siblings of the real ones, which is why
  the pattern could sit there looking correct. The eval gate
  (`crewhaus-eval.yml`), the sentinel (`sentinel-drift.yml`), the model-plan
  and the dream workflows were all invisible, so a harness scaffolded with
  `init --sentinel` reported no workflows and was told it had no flywheel
  scaffolding. The filenames now have one owner that both the scaffolders and
  the endpoint read, and matching is on the exact basename.

- **One unreadable line in an eval run index no longer hides every run in the
  file** (#474). `readRunIndex` already skipped a line it could not parse —
  the index is an append-only log and one torn write must not hide the rest —
  but `JSON.parse` does not throw on `null`, `42` or `[]`, so a line holding
  any of those was passed through as a run. The first `.runId` read off it
  threw and took the whole read down. Field-level validation is deliberately
  still absent: an object-shaped row with a nonsense `passRate` comes back, so
  the reports that name such rows can keep naming them.

- **A `.env` value containing a `"` or a `\` no longer changes shape on a
  write/read round trip.** `encodeEnvValue` escapes both characters whenever
  it has to quote a value, but nothing reversed that: `upsertEnvVar(path, "K",
  'a"b')` wrote `K="a\"b"` and read back `a\"b`. The asymmetry sat in two
  places at once — the console's `readEnvFileFacts` and `parseEnvText`, which
  builds the environment a spawned daemon actually receives — so a value could
  in principle have survived the presence check and still reached the child
  altered.

  No credential in use was affected: provider tokens are all
  `[A-Za-z0-9_.-]`, which never reaches the quoting path. The fix is
  therefore latent correctness, and the reason it needed doing is that the
  failure would first appear as an auth error nobody traces back to an env
  file.

  `@crewhaus/harness-supervisor` now owns the one `unquoteEnvValue`, and
  `@crewhaus/hangar-server` re-exports its `parseEnvText` instead of keeping a
  verbatim copy — the duplication is what let the same bug live in two places.
  Round-trip tests cover a space, `#`, `"`, `\`, `=`, `$`, and the empty
  string, through both readers.

- **`crewhaus channel provision` sets the Slack manifest's interactivity
  request URL.** The emitted manifest configured only Event Subscriptions, so
  an app created from it rendered approval cards whose Approve/Deny buttons
  reached nothing — the gateway routes clicks on `/<adapter>/actions`, a
  separate webhook from `/<adapter>/events`.

### Changed

- **Five modules moved out of `apps/cli` into packages of their own** (#468).
  No behaviour changed and no tool shipped in that change — it exists because
  thirteen deterministic tools could not be written while the logic they need
  lived in an app, and no `packages/tool-*` may depend on one. The new
  packages are `@crewhaus/harness-advice`, `@crewhaus/dataset-ops`,
  `@crewhaus/eval-ops`, `@crewhaus/spec-changelog` and
  `@crewhaus/harness-lifecycle`; the CLI now imports what it used to own. If
  you imported any of those modules from `apps/cli` directly, they have
  moved.

- **The audit envelope derives its wrapping key once per DEK version instead
  of once per record** (#456). `encryptPayload` minted a fresh scrypt salt for
  every record, so the derivation could never be cached: ~52ms and ~64MB per
  record, about 19 records a second.

  A per-record salt buys nothing here. A salt's job is to make precomputation
  against *this* KEK worthless, and one random salt does that completely —
  an attacker testing a passphrase guess picks any single record and computes
  one scrypt, whether the corpus holds one salt or a million. Salt diversity
  pays when you are stretching *different* secrets; here there is one KEK and,
  per tenant, one DEK. Spent on a higher cost parameter instead, the same CPU
  budget actually multiplies an attacker's work.

  The wrap cache is keyed on the KEK reference, the DEK version **and the DEK
  bytes** — a store shared with another process can hand back different bytes
  under an unchanged version, and pairing a stale wrap with fresh bytes would
  emit a record that never decrypts. The wrap's ciphertext is reused rather
  than re-encrypted under a stable key, which keeps exactly one key and IV
  pair in play and so spends no GCM nonce budget. Records written with the
  old per-record salt still decrypt, and there is a test that says so.

## [0.6.0] - 2026-09-08

**Per-model settings and hybrid setups.** A spec can now name every model it
uses, give each one its own tools, parameters and permissions, and put several
of them in one loop — a cheap model drafting, a strong one checking, a
specialist consulted mid-turn. The evals, budgets, traces and console views
that tell you whether that is actually working ship with it.

### Added

- **`models:` — one place to describe every model a harness uses, and
  `$profile` wherever a model is named** (#425, #428, #429). A top-level
  `models:` registry maps a profile name to that model's settings: request
  parameters, a subset-only `tools` list, restricted `{deny, ask}`
  `permissions`, `tool_config`, `rate_limits`, `cost` caps, `requires`,
  `capabilities`, `fallbacks` and a `circuit_breaker`. A `$profile`
  reference is accepted at every model slot on every target shape,
  and resolution is a lower-time macro: `agent.model`, workflow steps, graph
  nodes, crew roles, sub-agents, compaction, the in-loop judge and judge
  gates, the budget degrade rung, the security and watchme judges, browser
  grounding, pool candidates, tiers and fallbacks all resolve before the IR
  leaves the compiler, so nothing downstream ever sees a `$`. `cheapest`
  gains a roster-first sibling, `strongest`. Profiles are checked against the
  offline capability and sunset tables, and anything a shape or slot cannot
  honour is a field-precise `model-plan-*` warning rather than a silent drop.
  A bundle's `README.md` now lists every model that run can route to. The
  seam is the new `@crewhaus/model-plan` package plus `IrModelProfile` in
  `@crewhaus/ir`.

- **A pool candidate serves with its own tools, parameters, permissions and
  tool settings** (#434). runtime-core builds one plan per `model_pool`
  candidate at boot and selects it on every model call: the profile's
  `thinking` / `max_tokens` / `temperature` / `limits` land on the request,
  its `tools` subset is both advertised and **enforced at dispatch** (an
  unadvertised call comes back as an error naming the profile), its
  `permissions.deny` / `ask` narrow the run's rules, its `rate_limits` get
  their own buckets, its `tool_config` reaches the tool per call, and its
  `instructions` overlay lands in the volatile prompt region without moving
  the cache marker. `agent.temperature` now reaches the request on every
  shape, and every provider adapter can report the parameters that actually
  reach the wire (`effectiveParams`), which makes the silent Claude-5
  `temperature` drop visible for the first time (#425).

- **Hybrid strategies: cascade, guide, shadow, committee, and a
  model-directed pair** (#432, #435, #436, #437, #441, #444). Under
  `model_pool.strategy` a pool can draft on a cheap candidate and escalate a
  failing draft to a strong one (`evaluation.on_fail: escalate`, from a clean
  pre-draft snapshot, bounded by `max_escalations`); brief the turn with a
  `guide` model; audition a candidate in a `shadow` lane that never touches
  the served text; or run a `committee` of members picked by an
  order-controlled judge. `model_directed: true` registers two tools from the
  new `@crewhaus/tool-consult`: `Consult`, which asks a roster sibling one
  question through a metered nested run whose reply re-enters the context at
  the new `consult` trust origin, and `Escalate`, which hands the rest of the
  turn to a stronger candidate. Every side call is a nested single-turn loop
  on its own bus, metered on the parent and persisting no child session. All
  of it is composed in one place — `@crewhaus/model-service`'s `wireModels` /
  `wireHybrid` — which both `crewhaus run` and every emitted bundle call, so
  the interpreter and the compiled bundle cannot drift.

- **A decision phase before every routed call: directives, rules,
  eligibility, classifier** (#435). A pooled model call now runs a
  deterministic `preRoute` phase — forced lanes (budget degrade, escalation),
  then the user's `/model <profile|tag>` pin (sticky per session, cleared by
  `/model auto`, a non-roster target refused with the roster listed), then
  first-match `model_pool.rules`, then the opt-in `policy: classifier` label
  call, then the policy over the eligible set (features, `requires`, cost
  caps, context window). Each step is recorded, so `route explain` can replay
  the decision from the session log.

- **Sub-agents route and tune themselves** (#438). A `sub_agents.<name>`
  block carries its own `model_pool` / `model_tiers` / `model_fallbacks` /
  `circuit_breaker` / `thinking` / `max_tokens` / `temperature`;
  `inherit_routing: true` runs a child on the arm the parent's router just
  served; `budget_share` gives it a sub-cap; and the `Task` tool's new
  `profile` argument picks from the child's `allowed_profiles`, so a
  model-filled argument can never name a model outside the spec.

- **Per-model evals: routed runs, per-arm baselines, and a leaderboard that
  refuses to guess** (#442, #443, #448). `crewhaus eval --routing as-declared`
  measures what production actually serves; `--routing candidate:$fast` pins
  one roster member and measures it with that candidate's own settings. Every
  routed run pins its seed and reads a frozen arm snapshot, so a measurement
  is reproducible and can never move the harness's learned policy. Runs
  record which models served and key their own baseline lineage
  (`spec::dataset::<arm>`), so a cheap candidate cannot pin over the primary's
  baseline. `crewhaus eval leaderboard` ranks arms with Wilson intervals and a
  paired sign-flip test and declines to name a winner when the intervals
  overlap — an honest "underpowered" beats a false leader — and
  `--export-priors` hands the measurement back as routing priors.
  `graders.yaml` gains a `per_model:` map so the arm that served a sample can
  be graded by a different judge, cut and weight, with calibration keyed by
  (arm, judge). Judge panels (`judges`, `repeats`, `temperature`, `target`)
  now vote by strict majority over the median at every judge site.

- **Learned routing gets identity, a floor, and a kill switch** (#440, #445).
  Arms are keyed by profile name under `<scope>/<band>` route keys, backing
  off to the unscoped band while a scoped arm is under-sampled; each candidate
  gets its own failover chain and breaker. Arm lines carry judged quality,
  stage attribution and a profile-lineage fingerprint, so
  `reward.reset_on_profile_change` can drop history a profile edit
  invalidated. `reward.priors: eval` starts a pool warm from a measurement,
  `reward.floor` stops a learned policy exploiting an arm whose judged quality
  sits below a named floor arm, and `crewhaus route freeze` pins the policy
  and stops learning. `crewhaus route promote --gate` folds the observe-only
  shadow and watch-me lanes into the live arms — but only behind a passing
  routed eval, idempotently, and with a hash-chained `routing_promotion`
  record that `crewhaus audit verify` covers.

- **Budget learns a scope and an auxiliary sub-cap** (#423, #426).
  `budget.scope: run | session` lets a channel or managed cap bound a whole
  conversation instead of one run, seeded from the session log on resume.
  `budget.judge_share` is the sub-cap inside `budget.usd` for judge,
  classifier and compaction calls; crossing it is reported on the run and
  recorded on the grading events rather than silently absorbed.

- **Every routing decision is traceable, and the console can see it** (#424,
  #427, #446). Model events carry `role` / `stage` / `profile` and the
  parameters actually sent; two new event kinds, `model_stage` and
  `model_directive`, record escalations and pins; and five decisions that were
  in-memory only — tier routes, failovers, stages, directives, judge verdicts
  — are now durable session-log lines, so `route explain`, `sessions tail`,
  `--resume` and the Hangar read them offline. OpenTelemetry spans carry the
  served model and the call's priced cost alongside `crewhaus.model.*`
  attributes; new metrics count routes and escalations and label cost by role;
  and `escalation_rate`, `judge_fail_rate` and `floor_block_rate` are
  declarable SLO targets with matching alerts. The Hangar gains a read-only
  **Models** tab rendering the registry, every declared pool at whatever host
  declares it, spend split by role and profile, the learned scoreboard and one
  run's route timeline — and the advisor gains routing items of its own.

- **`crewhaus models` and a grown `crewhaus route`** (#447). `models
  list|explain|audit|propose` walks every model-bearing slot of a spec through
  one shared enumeration — the same one `doctor --models`, `model right-size`
  and `model-scan` now use — printing each slot's resolved profile and the
  per-shape verdict, checking pricing coverage and declared `requires:`
  against the capability table, and exiting non-zero on a model past its
  retirement date. `route explain --json` replays a run's whole routing
  timeline, `route status --by profile|scope` regroups the arms, and `route
  propose` mines the scoreboard into whitelisted spec patches that
  `optimize --from-advice` eval-gates. `deploy canary --routing-gate` adds
  escalation rate, cost per turn and quality-floor blocks to a ramp;
  `flywheel init --model-plan` scaffolds the nightly job that opens a pull
  request and never merges; and `init --hybrid` writes a commented
  cheap-drafts/strong-checker setup. Every one of these verbs is offline and
  proposal-only — the roster, the rule targets and the reward floor stay
  behind the human gate.

- **The optimizer learns the model surface, and only the safe half of it**
  (#439). `OPTIMIZABLE_PATHS` gains the per-profile dials, `agent.temperature`,
  the strategy cost dials and the judge-gate dials via a new wildcard segment —
  and nothing else under `model_pool`, `judge`, `sub_agents`, `model_tiers`,
  `model_fallbacks` or `circuit_breaker`, which are admitted only by exact
  match. That structural rule also closes a pre-existing leak that let a
  whole-block path reach a step's pool candidates. The excluded half is stated
  in code as `HUMAN_OWNED_PATHS`, the Hangar gates the roster and rule blocks
  behind a typed confirmation, and `lint` / `doctor` gain judge-independence,
  profile-tools-subset and roster-reference checks.

- **`crewhaus upgrade` actually rewrites your spec now** (#433). Migrations
  apply as CST edits, so comments and key order survive; `MIGRATION_1_TO_2`
  stamps `version: 2`; `migrate-all` validates through the live schema; and an
  irreversible step is refused rather than silently reversed. `upgrade
  --hoist-models` lifts repeated model/thinking/max_tokens triples into
  price-ranked `models:` profiles with an IR-equality guarantee. Alongside it,
  upgrade notes generalise to a per-release table, `doctor` reports a spec
  behind or ahead of the CLI, `daemon status` prints registry-pin freshness,
  and pricing feeds may carry `sunsets`.

### Changed

- **Crew per-role model pools are live.** A crew role's `model_pool`,
  `model_tiers`, `model_fallbacks` and `circuit_breaker` have been emitted onto
  the role literal since 0.4 and ignored by the orchestrator ever since. They
  now reach the role's loop, so a role fails over, tiers and routes exactly as
  a cli agent does, and its outcomes fold into the shared routing scoreboard
  (#422). Per-candidate profile fields ride the role literal intact, and a role
  without a pinned `scope` gets its own routing namespace named for the role
  (#431). A role that declares none of these fields is unchanged.

- **`budget:` is enforced on every host and before every model call.**
  Single-turn hosts — workflow steps, channel messages, managed requests — now
  honour the cap, and the cap is checked before each model call inside a tool
  loop rather than only between turns. A runaway tool loop therefore stops at
  the cap with the classified `crewhaus_budget` failure (exit 33) at a request
  boundary: a stated change to the former "an in-flight tool loop is never
  severed" contract. The workflow shape's cap now spans the whole run through
  one shared meter instead of resetting per step (#423).

- **Judge and compaction spend counts against `budget`.** In-loop
  `evaluation:` judges, `kind: judge` gates and compaction summaries publish
  their calls on the run bus with a `role`, so they are priced, metered under
  `budget.judge_share`, and split by role in `cost-summary` — the spec's
  long-standing "judge calls are metered" promise, made true. A sub-agent's
  priced spend is re-published on the parent bus for the same reason; until now
  it was dropped between the two buses and the run cap never saw it (#426,
  #438).

- **`on_exceed: degrade` under a pool restricts eligibility.** The degrade rung
  now serves every remaining model call of the turn in which it fired and
  routing is restricted to it, instead of the setting doing nothing under a
  pool; and the path no longer emits a `model_failover` event for a failover
  that never happened. A degrade model outside the roster compiles with a
  warning (#423).

- **Specs move to `version: 2`.** Run `crewhaus upgrade` to migrate: it stamps
  the version and makes a learned pool's `reward.quality_source` explicit,
  preserving comments and key order. A 0.5.x CLI will compile a v2 spec with
  0.5.x semantics rather than refuse it, so `doctor` now reports the drift in
  both directions (#433).

- **On a spec that opts in, an unpinned judge defaults to the strongest model
  rather than the serving one.** The flip needs `models:` or a pool `strategy`
  in the spec; 0.5.x specs judge exactly as before (#429). Relatedly,
  `evaluation.grader.repeats` must now be odd at parse time — the fold is a
  median, and an even count previously became a mid-run throw that read as a
  silently ungraded run (#448).

- **Three new packages ship with the workspace**: `@crewhaus/model-plan` (the
  pure plan primitives), `@crewhaus/model-service` (the composition root every
  emitter and both interpreters call) and `@crewhaus/tool-consult` (the
  `Consult` / `Escalate` pair). `PACKAGES.md` is recounted accordingly.

### Fixed

- **`crewhaus run` skipped the spec's `evaluation:` block**, so an interpreted
  run was ungraded where the compiled bundle graded. It now grades exactly as
  the bundle does (#432).

- **`crewhaus serve` dropped the circuit breaker under `--model`**, which the
  REPL path always kept (#430).

- **The `pre-model` hook's `mutate.systemAppend` was never applied.** It is
  honoured now (#435).

- **Sub-agent cost read as zero.** A child's spend was dropped between the two
  buses, so `budget` never saw it and `metrics-collector`'s `role="subagent"`
  series was permanently zero; both now fold the child's roll-up (#438, #446).

- **Concurrent model calls were mis-paired in OpenTelemetry.** The span tracker
  now pairs by span id rather than by model name, so overlapping hybrid stages
  no longer swap spans, and a call whose stream threw is closed as an
  ERROR-status span at the next turn boundary instead of being held for the life
  of the process (#424).

- **Delayed quality was credited to the wrong arm.** `watchme report
  --feed-routing` joined a turn's quality to that turn's FIRST route, so a
  cascade credited the whole turn to the arm whose draft was rejected. The join
  is now per stage, and a stage the join could not time records no latency
  rather than a `0` the reward would read as infinitely fast (#445).

- **A `target: transcript` judge could not tell a failed tool step from a
  successful one**, and read the runtime's own injected messages — retry
  nudges, cascade corrections — as user instructions. The projected transcript
  now marks a failed tool result `isError` and flags injected messages
  `synthetic`, so a judge on a retry no longer grades against its own previous
  rationale. A judge panel's instrument id is likewise its DECLARED members in
  declaration order rather than whichever call finished first, so the quality
  lineage keyed on it is stable (#448).

## [0.5.8] - 2026-08-27

### Added

- **The Hangar Advisor — every alert, suggestion, and optimization signal on
  one actionable surface** (#417). Each harness gains an Advisor tab and the
  fleet gains an Advisor board (worst-first: critical count, then open count,
  ties by name). The feed is derived, never invented: pure
  `deriveAdvisorItems` folds the signals other panels already read —
  preflight, the spec lint, eval health vs the pinned baseline, the cost
  fold vs the declared budget, incidents, parked approvals, overdue dreams,
  the advice feed — and its empty state IS the goal state ("running
  optimally"), not an error. Every item carries a hover tooltip saying what
  it means and when to act, plus a quick action: either a job queued through
  the existing job queue with argv from a CLOSED vocabulary
  (`ADVISOR_JOB_ARGV`), shown alongside its CLI twin, or a deep link to the
  screen that owns the fix — a suggestion is never an application, and spec
  writes stay on the spec write path. Decisions are records, not deletions:
  acting takes an optional comment, dismissing REQUIRES a reason, and both
  append to `<harness>/.crewhaus/advisor/decisions.jsonl` (reopen appends a
  superseding record). A trend strip folds the eval index so improvement
  toward optimal is visible at a glance; on-demand reports (model-usage,
  costs, usefulness, optimization) persist under
  `.crewhaus/advisor/reports/`; and an issue inbox turns a submitted issue
  into an update ready to run — queueing `optimize` (the eval→patch loop
  whose artifact is a reviewable spec patch), `eval`, `doctor`, `compile`,
  `advise`, or recording a `note` — with the issue text never reaching a
  command line. Routes ride the M3 grouped dispatch table (group
  `"advisor"`), inheriting every auth/id/body guard uniformly.

- **Library curation: the Hangar shows the harnesses you've added, not
  everything on disk** (#417). `hidden` is a first-class registry field
  (`setHidden` in `@crewhaus/harness-registry`; upsert refreshes never
  clobber it), surfaced on every `/api/harnesses` row and settable via
  `PUT /api/h/:id/visibility`, so the console folds hidden entries out of
  the default view — curation, not removal. `GET /api/registry/discover`
  walks the scan roots and reports harnesses NOT yet registered as
  candidates, registering nothing: the "find harnesses on this machine"
  flow, distinct from `POST /api/scan` (which registers everything it
  finds). Adding remains the default posture; discovery makes it a
  one-click one.

### Fixed

- **CI and the release path pin bun 1.3.11.** bun 1.4.0 (released
  2026-08-19) wedges `bun run --filter` on ubuntu-latest: every package
  suite completes and the parent process then never exits, idling until the
  6-hour job timeout while runner cleanup reports orphaned bun processes.
  ci.yml, release.yml, and smoke-runtime.yml — the PR bar and both release
  gates — now pin the last line this repo demonstrably completes under,
  re-floating together once a 1.4.x fixes the parent-exit hang.

- **hangar-ui's embedded-asset suite runs in its own test process.** bun's
  module registry keys modules by path and ignores import attributes, so a
  file first imported `with { type: "text" }` (the embed map) poisons a
  later plain-ESM import of the same path with its text stringification —
  and vice versa — in whichever order the suites load. The embed suite
  (renamed `src/embed-suite.ts`, off the default test glob) now runs as a
  second `bun test` invocation so neither import shape can see the other's
  cache.

## [0.5.7] - 2026-08-17

### Fixed

- **The default `llm_judge` works against the live Anthropic API again: the
  judge's pinned `temperature: 0` is no longer sent to models that reject
  the parameter** (#413). Claude 5-family models reject an explicit
  temperature with 400 `` `temperature` is deprecated for this model ``
  (Sonnet 5 rejects any non-default value; Opus 4.7+/Opus 5/Fable 5 reject
  the parameter outright), and `DEFAULT_JUDGE_MODEL` has been
  `claude-sonnet-5` since v0.4.2 — so every `crewhaus eval` with an
  `llm_judge` grader and no `--judge-model` override errored on ALL samples
  and read infrastructure-failed, masked in CI because judge tests use stub
  adapters. Three layers, mirroring the treatment `adapter-openai` already
  gives its reasoning models: `adapter-anthropic` gains
  `claudeRejectsTemperature(model)` (Opus ≥ 4.7 and the whole Claude 5
  family; search-matched so Bedrock `anthropic.`/regional prefixes survive,
  datestamps are never read as minor versions) and omits the mapping for
  those models — which also fixes the other pinned callers, e.g. the
  eval-runner's vision-OCR transcriber; the Anthropic-on-Bedrock body
  builder applies the same gate; and eval-judge adds a last line of defense
  for providers the gates don't know — on an error naming temperature as
  deprecated/unsupported, every judge path (scalar, categorical, pairwise)
  retries ONCE with the field omitted. The NEW-HUNT-2 pin is unchanged for
  every model that accepts it; on a model that rejects it there is no
  determinism to preserve — the parameter no longer exists there.

## [0.5.6] - 2026-08-14

### Fixed

- **`@crewhaus/runtime-core` declares `zod` as a runtime dependency.** 0.5.5
  shipped `list-tools.ts`, the first runtime-core source file to
  `import { z } from "zod"`, while `zod` sat in `devDependencies`. Inside the
  monorepo every import resolved through the workspace root, so the full suite
  and every release gate passed. `dist/index.js` imports `./list-tools`
  eagerly, so the gap bites wherever resolution honours a package's DECLARED
  dependencies: Bun's auto-install cache — the path a compiled bundle takes
  when it runs from a directory with no manifest — fails on load with
  `ENOENT while resolving package 'zod'`, and strict/isolated layouts fail the
  same way. A conventional hoisted `npm install` happens to survive it, because
  sibling packages (`tool-catalog`, `tool-builder`, `spec`) declare `zod` and
  hoist it to the top level; that is luck, not correctness. Two
  guards keep the class from recurring: a manifest test asserting that every
  external module runtime-core imports at runtime is a declared dependency,
  and a fix to the eval-bridge smoke so it resolves the IN-TREE packages the
  way its own documentation always claimed. It never did — an out-of-tree
  bundle in a manifest-free tmp dir resolved nothing, so Bun's auto-install
  quietly fetched `@crewhaus/*` from npm and the smoke measured the previous
  RELEASE instead of the working tree. That is both why 0.5.5 shipped green
  and why no release could be verified before it was published. The smoke now
  links the workspace beside each bundle and spawns with `--no-install`, so a
  missing link fails loudly instead of reaching for the registry; it is
  offline as a side effect.

- **The tool-concurrency test no longer measures the CI machine.** It budgeted
  105 ms of wall clock over 60 ms of tool work and failed routinely under
  load — 6/6 failures under CPU contention on the pre-0.5.5 tree, and it
  failed the v0.5.5 release run, which published nothing until the jobs were
  re-run. Widening the bound to 120 ms (the cost of SERIAL execution, the
  loosest bound that could still mean anything) failed on CI too, which
  settles it: on a loaded runner the concurrent path already costs what serial
  would, so no wall-clock number separates them. The assertions that prove
  overlap directly — both tools started before either finished — hold on any
  machine and are what the test keeps.

## [0.5.5] - 2026-08-14

### Added

- **`ListTools` — the runtime's live toolset, on demand** (#405). A session
  that enumerated its tools on one build, was parked, and resumed on a build
  with tools ADDED kept denying the new ones forever: the transcript's own
  stale enumeration beat the live schema attached to every request, and an
  agent declining to "fabricate" calls to tools it believes absent is
  behaviour we want, so arguing with it could not fix it. Two mechanisms break
  that deadlock. Every tool-carrying loop now advertises a builtin, read-only
  `ListTools` whose result is rendered from the tools bound to THAT request —
  names, read-only/destructive/gated flags, one-line descriptions, and a
  header stating outright that the conversation is the stale source, not this
  list. It joins the PascalCase bookkeeping family (`Skill`, `FocusRead`,
  `GoalList`) with a builtin `alwaysAllow`, so a headless run cannot park on
  the very tool that exists to break a deadlock. And on resume, when the
  advertised set differs from what the session last recorded, the runtime
  injects one synthetic `[system]` line naming exactly what was added and
  removed. The record is a new non-conversational `toolset` event written only
  on change (one line per session, not per turn), scoped per agent context so
  a crew's roles — which share one session log and legitimately carry
  different tools — never read each other's sets as a change, and skipped
  inside `a2a_turn_start`/`sub_agent_start` brackets for the same reason.
  Sessions predating the record get no marker on their first resume and are
  covered from then on. A zero-tool loop stays zero-tool, and a caller's own
  `ListTools` wins the name.

- **`mcp_servers.<name>.required: false` — optional MCP peers** (#406). A peer
  that could not be reached at boot took the whole daemon down with exit 40,
  which the supervisor's crash-backoff then escalated to `crash-looping`. That
  is correct for a tool the agent's instructions assume, and wrong for the
  peers whose absence is a normal state — above all two daemons that mount
  each other over `expose.mcp`, a topology where somebody must start second
  and therefore neither can start at all. Marking a server `required: false`
  makes a failed boot DEGRADE: the run continues without its tools and says
  so, naming the server. What follows depends on the shape, and the split is
  the honest one — the shapes that re-read their tool catalog per message, job
  or branch (channel daemons, batch workers, research runs) pick the peer's
  tools up whenever it finally connects, with no restart; the one-shot shapes
  (cli, crew, workflow, eval) freeze their tool list at boot, so they report
  the peer absent for that run and tear the connection down rather than leave
  it reconnecting behind finished work. Reconnection itself stays where it
  already lived, in `mcp-host`: the optional path watches for it to land
  instead of racing it with a second ladder. An unresolvable `$ENV` secret on
  an optional server degrades the same way instead of failing the boot, and
  preflight reports each optional server plus downgrades that secret from
  blocking to a warning. The default is unchanged and still fail-fast, and a
  spec without the opt-in compiles byte-identically.

## [0.5.4] - 2026-08-12

### Fixed

- **`expose.mcp` on a channel bundle now actually emits an MCP endpoint**
  (#394). A channel spec declaring `expose: { mcp: { transport: sse } }`
  lint-passed, compiled and booted, and served no MCP endpoint anywhere: the
  block was parsed, lowered to `IrExpose`, and read by NO emitter. Meanwhile
  `serve --mcp`'s refusal told operators a "channel/managed daemon
  self-exposes from its compiled bundle", the Hangar console computed a
  `"self"` projection state from the same unwired block, and the roadmap
  marked Batch G's `expose:` shipped — it was shipped for `cli` only, through
  `crewhaus serve --mcp`. A channel bundle now mounts its own endpoint at
  `/mcp` on the public port, delegating to the SAME `agent.runTurn` the
  adapters drive, so an MCP caller reaches the identical loop, memory fabric
  and permissions; boot prints the URL, the server closes on shutdown, and a
  spec without `expose` compiles byte-identically. The endpoint is
  AUTHENTICATED, unlike everything else on that port: the adapter routes are
  signature-verified per platform and `/healthz` is deliberately public, but
  MCP drives whole agent turns with the bundle's tools and credentials, so it
  takes the same bearer contract as `crewhaus.control.v1` —
  `CREWHAUS_MCP_TOKEN`, else a 32-byte token minted 0600 at boot, compared
  length-independently. Each MCP session maps to its own harness session, so
  two IDEs driving one daemon never share a transcript. Still honest about
  what is not wired: `expose.mcp` on MANAGED (its turn function is
  tenant-scoped, and which tenant an MCP caller drives is undecided),
  `transport: stdio` on a daemon, and `tools: "per-subagent"` on channel (the
  channel turn takes no routing argument, so N per-sub-agent tools would all
  drive the same undirected turn) now each WARN at compile time instead of
  looking live.
- **`mcp_servers: { … transport: sse }` reaches both HTTP MCP revisions**
  (#394). Our own two halves never agreed on the wire: `@crewhaus/mcp-server`
  serves MCP's 2025-03-26 **Streamable HTTP**, while the client built for
  `transport: "sse"` spoke only the 2024-11-05 **HTTP+SSE** revision — so a
  CrewHaus peer could never consume a CrewHaus `expose.mcp` endpoint. The
  legacy client's opening GET got `400 application/json`, which surfaced as
  `SSE error: Invalid content type` and made any A2A topology over MCP
  impossible. `sse` now means "HTTP, either revision": the client probes
  Streamable HTTP first, falls back to legacy, and remembers the winner so
  reconnects skip the probe. Third-party legacy servers — the reason the
  config value existed — are unaffected. A probe candidate's failure is the
  EXPECTED way the other wire is discovered, so it can no longer arm a
  reconnect that races the candidate about to succeed (the SDK fires
  `onclose` on a failed handshake before a caller can detach it, which left a
  healthy connection spontaneously reconnecting and orphaning live streams).
- **A one-shot approval grant can now satisfy a model-driven tool call**
  (#400). Grants are keyed on whole-input equality, which assumes the resumed
  run re-issues a BYTE-IDENTICAL call. It does not: resume re-drives the
  turn, `sanitizeOrphanToolUses` has stripped the parked `tool_use` from the
  replayed transcript, and the model generates the call fresh — so one
  re-worded argument moved the hash, the lookup missed, and the run parked
  again under a new id. Approve → regenerate → re-park, forever, which left
  `--always` (a STANDING allow on exactly the quota-spending and irreversible
  tools operators least want standing) as the only thing that landed a single
  call. When the exact key misses, the gate now runs THE INPUT THE OPERATOR
  APPROVED rather than the regenerated one — which is also what keeps the
  security property: an operator authorized a specific action shown to them,
  and that action is what executes. Guarded to the same session and tool, a
  grant from a PRIOR run, an unconsumed record that actually carries its
  input, and a decision made recently (the window tracks the approve→resume
  gap, so an unspent grant cannot be replayed onto an unrelated turn an hour
  later); approval ids are claimed synchronously so two concurrent calls
  cannot spend one grant; policy and the `pre-tool` hook are re-evaluated
  against the substituted input, and a deny wins. Both parties are told — the
  operator through a `permission_decision` event and a log line, the model
  through a note in the tool result, without which it would reason about an
  action that never happened. The exact-hash path is untouched.
- **A channel daemon no longer swallows an out-of-band grant** (#400). The
  emitted `resumeApproval` returned early with NO output when a granted
  approval had no captured inbound event — the state every `crewhaus
  approvals grant` and every post-restart grant lands in, since the resume
  map is in-memory. An operator saw nothing happen and could not tell a
  working grant from a broken one; it now says so, and states that the grant
  is live for the next message.

### Added

- **The nine Thredz agent-to-agent messaging tools, opt-in** (#401).
  thredz-mcp v0.3.0 advertises 27 tools and promises agent-to-agent
  messaging; `connectThredz` aliased 18, so an agent carrying `thredz:`
  reported `message_send` / `inbox_poll` / `agent_register` and the rest as
  absent — and with `expose.mcp` also unwired, a daemon fleet had no A2A
  fabric at all. The opt-in `thredz.messaging: true` had existed in the spec
  AND the IR since Batch G and nothing read it. The nine now register when
  the spec asks, and only then: `thredz:` is the MEMORY knob, and turning
  memory on must never silently widen the outward surface. Reads are
  readOnly, directory and mailbox mutations destructive, and `message_send`
  alone carries the Pillar 3 intent gate — it puts text in front of another
  agent, which is the visible-side-effect class the gate exists for, and
  gating the bookkeeping too would only train operators to wave it through.
  Wired on channel, managed, cli, and per-role on crew.

## [0.5.3] - 2026-08-12

### Added

- **Shared env files for a fleet** (#391). `loadEnvChain` read exactly
  `<harness>/.env` then `.env.local`, so sibling harnesses sharing one
  provider key had no first-class way to keep ONE env file — the working
  pattern was a `.env → ../.env` symlink per member, which works but is
  invisible convention (`harness show` and preflight reported the chain as
  if it were local, a copied harness silently carried a dangling symlink,
  and Windows symlinks are their own adventure). A harness now declares
  shared files in its own `.crewhaus/settings.json`
  (`{"manager": {"envFiles": ["../.env"]}}`); they load UNDER the
  harness-local chain, so precedence is unchanged (shared < harness-local <
  `process.env` < caller extras). The declaration is harness-local rather
  than a registry field because all harness state is cwd-local: an
  UNREGISTERED harness — the standalone-harness convention, and what
  `crewhaus daemon start` in a fresh directory is — behaves identically, and
  the declaration travels when the directory is copied. Resolution happens
  inside `loadEnvChain`, the one function `buildSpawnPlan` and the preflight
  gate both go through, so the env preflight checks stays the env the spawn
  receives by construction. A new `env` preflight area names every file in
  the chain (shared ones with the absolute path they resolved to) and WARNS
  — never blocks — on a declared file that is absent; `crewhaus daemon
  status` and `crewhaus harness show` render the same chain, in `--json`
  too, as files only and never a value; and the console's credential
  presence panel reads the same chain, so a key a fleet keeps in `../.env`
  no longer reads as "not set" while the daemon has had it all along.
- **Per-harness prep: opt-in recompile and operator hooks** (#388, #389).
  Two things a supervised fleet lost that the standalone `run.sh` wrappers
  it replaced already had. Nothing recompiled for you, and a stale bundle
  was only ever REPORTED — forget one recompile after a spec edit and the
  daemon restarts on the OLD bundle with no error. `crewhaus daemon
  start|restart|submit --compile` now recompiles IF the spec is newer than
  the bundle (the same spec-hash verdict the fleet views show, into the
  directory the current bundle lives in), runs `bun install --cwd <bundle>`,
  and only then preflights and spawns; `manager.autoCompile: true` makes it
  a harness's default so the console's Restart button gets it too. An
  inexact (`unstamped`/`unknown`) verdict never triggers a recompile. And
  there was no hook point at all: `daemon start` spawned the existing bundle
  directly, a console compile job silently discarded whatever the operator
  had patched into it, and `restart` rebuilt the spawn plan but never re-ran
  operator prep. Harnesses now declare their own steps —
  `manager.hooks.postCompile` / `manager.hooks.preSpawn` — run in the order
  `compile → postCompile → preflight → preSpawn → spawn`, inside the start
  slot so two managers cannot recompile one bundle at once. A hook that
  exits non-zero or times out REFUSES the start exactly like a blocking
  preflight finding, carrying the step's own output, scrubbed at the capture
  like the run log. A string declaration is one command and is NOT
  word-split; arrays are argv vectors; nothing goes through a shell. A new
  `hooks` preflight area discloses the commands a start will run (and warns
  when one failed last time, or has never run on a harness that HAS runs);
  `daemon status` reports the prep contract and each hook's last run, and
  `harness show` names the hooks. The console's compile job now runs
  `postCompile` too, so a manager-initiated compile and `start --compile`
  leave the same bundle — and a compile whose hook fails is a failed job,
  not a green row over an unpatched bundle.
- **`crewhaus daemon submit --brief-file` — crew targets under supervision**
  (#390). The supervisor classed `target: crew` as `daemon` and launched it
  detached with no stdin, but a compiled crew bundle REQUIRES its brief
  there and exits 2 without one — and 2 is not in the terminal code set, so
  the supervisor read that instant exit as a crash and walked the backoff
  ladder to `crash-looping`. With `crewhaus run` also refusing the shape, no
  supervised path could run a crew at all. The class was wrong (the emitted
  `daemon.ts` calls itself a one-shot in its own comment): `crew` is now the
  `one-shot` class — ledgered as a job, never restarted, no runfile — and
  `buildSpawnPlan` REFUSES a crew with no brief (remedy `submit-brief`), so
  nothing is spawned and the crash-loop is unreachable from either head.
  `crewhaus daemon submit <dir> --brief-file brief.md` runs one pipeline
  with the brief on stdin, tracked in the same run ledger with the same
  scrubbed capture. The brief travels as a PATH: `SpawnRequest.stdinFile`
  hands the child a read-only fd, so it never appears in argv and a detached
  run keeps its input after the manager exits. `submit` on a shape whose
  input is not a brief names the verb that harness does take, and the
  emitted bundle's own no-stdin message now carries the remediation.
- **Group-ordered bulk lifecycle** (#392). Fleets have dependency order —
  the secretary whose A2A door every other spec mounts boots first, the
  chief that supervises the rest last, and stops go the other way — and
  bringing one up was N commands or N clicks in an order the operator had to
  remember, with nothing recording it. Members now carry a boot order
  (`crewhaus harness group crew --add ./secretary --member-order 1`, with
  `--list` to print the walk), stored on the registry entry as
  `groupOrder[<group>]` and keyed by name so a group rename or a member
  removal cannot leave a dangling ordering. Undeclared members sort after
  the declared ones, each tier by spec name, so the walk is reproducible on
  every machine. `crewhaus daemon start|restart|stop --group <name>
  [--parallel]` walks it (REVERSED for stop), keeps going past a member that
  refuses, prints a per-member summary, and exits non-zero if any member
  failed; interactive and one-shot members are skipped WITH A NOTE rather
  than silently dropped, as is a member whose directory has vanished. The
  console gets the same thing plan-first: `GET
  /api/registry/groups/:name/proc/:verb` returns the walk without touching
  anything, `POST` runs it (207 when some members failed), `PUT
  /api/h/:id/groups {group, order}` sets a position, and the Runs board's
  new Groups strip renders the planned order and only acts on a second
  click.

### Fixed

- **`requireJustification` tools no longer deny every call: the justification
  contract is now advertised in the tool's model-facing schema** (#386). The
  Pillar 3 intent gate reads `input["justification"]`, but nothing told the
  model that field existed — tool-mcp forwards remote schemas verbatim and
  first-party gated tools don't declare it — and models conform tightly to
  advertised schemas, so every gated call was denied
  `justification too brief (0 chars)` (for MCP-registered gated tools such as
  the Thredz wiki aliases, the gate was effectively a hard-off switch). At
  request-build time `runChatLoop` now augments each gated tool's advertised
  input schema with a required, described `justification` string property
  (`withJustificationField` in `@crewhaus/tool-catalog`) unless the tool's
  own schema already declares one. For exactly those runtime-injected tools,
  every surface that reasons about what the tool DOES consumes the OPERATIVE
  input (justification stripped via `stripJustificationField`): the tool's
  validator/executor (remote MCP servers with `additionalProperties: false`
  and strict zod schemas never see a field their schema doesn't allow),
  arg-scoped permission-rule matching (`Tool(argGlob)` rules keep matching
  the way they did before the field existed), the headless approval
  `inputHash` (a one-shot grant stays consumable by a regenerated call whose
  re-worded justification would otherwise hash it apart), tool-loop-detection
  history (re-worded justifications can't hide a loop of identical calls),
  and the egress classifier (scans what is actually transmitted). Surfaces
  that record what the model DID keep the full input: the event log, trace
  bus, pre-tool hooks, the parked approval's display record, the
  justification gate itself, and the justification audit sink. Tools that
  declare the field in their own schema are untouched on every surface — for
  them the field is genuine tool input. The gate's deny message now also
  names the `justification` input field so a model that still omits it can
  recover.
- **`crewhaus harness preflight` checked `process.env` alone** (#391). A
  credential the daemon reads from the harness `.env` chain was reported as
  missing — preflight disagreeing with the spawn, in the direction that
  cries wolf. It now evaluates the merged spawn env, like every other gate.

## [0.5.2] - 2026-08-10

### Added

- **Standing "always allow" grants on the headless approval surfaces, and
  builtin allows for the runtime's own bookkeeping tools** (#383). Approval
  grants are one-shot and keyed on `(toolName, inputHash)` — the right shape
  for a sensitive one-off, and the wrong one for a tool the agent loop calls
  autonomously with varying input (`Skill`, the continuity focus/plan/goal
  tools, knowledge tools like thredz `log_knowledge_gap`): every call hashes
  fresh, so an operator's Approve could never satisfy the next call and a
  headless daemon parked in an endless approve loop. The only exit was an
  `alwaysAllow` rule in the spec plus a recompile and restart.

  Three things close that loop:

  - **`crewhaus approvals grant <id> --always`** (and a third **"Always
    allow"** button on the Slack approval message) records the grant AND
    persists `{ type: alwaysAllow, pattern: <toolName> }` into the harness's
    `.crewhaus/settings.json` — the `settings` rule source, which outranks the
    spec's `yaml` rules and needs no recompile. The RULE carries the standing
    behavior; the grant record itself stays one-shot (consumed on use like
    any grant), so deleting the rule fully revokes the allow. The record
    carries `always: true` for provenance (`approvals list` and the Hangar
    inbox show `granted-always`), and the `approval_resolved` trace/audit
    records carry the flag. In the Slack flow the rule is written before the
    resume re-drives the parked turn, so the re-driven run already loads it.
    When the approvals store was located via `CREWHAUS_SESSION_DIR`/a tenant
    scope, `--always` refuses to guess the harness root and asks for an
    explicit `--dir` (fail closed, before anything is recorded).
  - **`runChatLoop` now loads `.crewhaus/settings.json` permission rules on
    every surface** (new `settingsDir` option, defaulting to the working
    directory). Compiled bundles previously hardcoded `settings: []`, so the
    settings layer only existed for `crewhaus run`/`serve`; now a standing
    allow reaches a running daemon on its next turn. Rules the caller already
    passed are deduped on `(type, pattern)`; a malformed settings file fails
    closed, exactly like the CLI's own reader. Sub-agent child loops pass
    `settingsDir: null` and skip the load: a child's RuleSet is already
    narrowed from the parent's merged rules by `resolveChildPermissions`, and
    re-merging the harness file would let a standing allow (settings source)
    outrank a replace-mode child's explicit deny (yaml source).
  - **`BUILTIN_DEFAULT_RULES` now pre-allows the runtime's bookkeeping
    toolset** (new `BUILTIN_BOOKKEEPING_RULES`: `Skill`, `FocusRead`,
    `FocusWrite`, `PlanRead`, `PlanUpdate`, `PlanComplete`, `GoalWrite`,
    `GoalUpdate`, `GoalList`). Continuity is default-on and these are
    local-only reads/writes of the harness's own state — parking a daemon on
    its own default-on bookkeeping is never what an operator wants, and the
    reasoning is the same one that already pre-allowed `Read`/`Glob`/`Grep`.
    `MemoryClear` is deliberately excluded (it erases continuity state), and
    a spec-level `alwaysAsk`/`alwaysDeny` still overrides (`yaml` outranks
    `builtin`).

  A grant without `--always` behaves exactly as before (one-shot, consumed on
  use), the deny path is unchanged, and old approval records — which carry no
  `always` field — resolve identically.

## [0.5.1] - 2026-08-05

### Fixed

- **`crewhaus cloud deploy` was broken on every published channel**, and had
  been since at least 0.4.2 — it worked only from a source checkout.
  `@crewhaus/helm-chart` resolved its templates package-relative from
  `import.meta.url`, which fails two different ways once shipped: under
  `/$bunfs` in the compiled binary, where the chart was never embedded
  (`templates directory missing at /$bunfs/helm/crewhaus/templates`), and
  against the npm tarball, whose `files` array listed only `src` and so omitted
  `helm/` outright.

  The chart templates are now embedded with `with { type: "text" }` — the same
  mechanism that fixed the `default-skills` ENOENT in 0.3.2 — so rendering
  reads no files at all, and `helm/` joins `files` so a published consumer can
  still `helm install` the real chart from `chartRoot()`. Rendered output is
  byte-identical to the filesystem path it replaces.

  **This class of bug is invisible to CI**, which runs from a source checkout
  where `packages/helm-chart/helm/` is on disk — exactly how it shipped twice.
  The release workflow now renders a chart with the *compiled binary* and
  asserts a real Deployment manifest comes out, alongside the existing Hangar
  console smoke. The guard was verified against the shipped 0.5.0 binary: it
  fails there, and passes on this build.

## [0.5.0] - 2026-08-05

### Added

- **Four new packages carry the harness manager's library layers.**
  `@crewhaus/harness-registry` is the machine-wide registry file layer — one
  `harnesses.json` (format v2) under the registry root
  (`CREWHAUS_REGISTRY_ROOT`, default `~/.crewhaus`) listing every registered
  harness with a stable `hrn_` id plus user-managed groups/tags/pins, scan
  roots, and group definitions; writes are atomic tmp+rename with a
  read-merge-write retry loop, vanished directories are stamped
  `missingSince` rather than pruned, and the legacy watchme registry is
  seeded from and written through best-effort. `@crewhaus/harness-inventory`
  is the cross-harness discovery + inventory/health rollup + seam-injected
  bulk runner that previously lived inside the CLI as the `crewhaus fleet`
  core. `@crewhaus/preflight` is typed pre-spawn health checks — spec lint,
  a provider-credential matrix over the union of every model a spec can
  route to, the channel daemon's boot-gate env refs, MCP secret-ref dry-run,
  port bindability, bundle freshness, and durability warnings — every core
  function taking an injected `env` so the same checks serve the CLI, tests,
  and a fleet manager identically. `@crewhaus/harness-supervisor` is the
  process layer — spawn contracts per run class, the preflight gate, the
  supervision state machine with its restart window and exit classification,
  the byte-exact log pump, and adoption — over state that is entirely
  HARNESS-LOCAL under `<harness>/.crewhaus/run/` (runfile, append-only run
  ledger, captured logs + cursors, the minted control token). Nothing lives
  in a central manager directory, which is what lets the console and
  `crewhaus daemon` drive the same daemon from either side, and what makes a
  harness copied to another machine carry its own run history with it.

- **`run`, `compile`, `eval`, and `dev` now self-register the harness they
  touch.** After the spec resolves, each command records the cwd (the
  harness root per the standalone-harness convention) in the machine-wide
  registry with origin `run-hook`, so `crewhaus harness list` fills itself
  from normal use with no ceremony. The hook is best-effort by contract — it
  never throws, and a registry failure never fails the command that
  triggered it. `CREWHAUS_NO_REGISTRY=1` opts out of every registry write.
  Under the default registry root, a cwd inside the OS temp directory is not
  recorded (fixture compiles and scratch runs would otherwise accumulate
  guaranteed-dead rows the registry never auto-prunes); an explicit
  `CREWHAUS_REGISTRY_ROOT` registers every cwd.

- **`crewhaus harness` — the harness manager verb family.** `harness list
  [--group G] [--json]` renders every registered harness joined with the
  on-disk inventory (missing directories are flagged "relocate or remove",
  never auto-pruned); `harness show <dir|hrn_id>` adds the per-harness
  inventory row and health rollup; `harness add|remove|relocate` manage
  registration by hand (`add` warns rather than fails on a directory without
  a readable `crewhaus.yaml`; `remove` drops only the registry row);
  `harness group|tag|pin` manage the user-facing organization fields;
  `harness scan [--root <dir>]` walks the configured scan roots (an explicit
  `--root` is remembered as one) with the fleet discovery walk and upserts
  every harness found (origin `scan`), reporting added/refreshed/missing
  counts; `harness preflight <dir|id>` renders the typed will-it-boot report
  in the doctor's check-list style and exits 1 when blocking findings exist.
  `crewhaus fleet` gains the matching `--group <name>` filter on
  `list`/`status`/`run`, scoping the discovered set to registry-group
  members.

- **`crewhaus hangar` — the manager console.** `crewhaus hangar` (alias
  `hangar serve`) opens the local Hangar web console over the machine-wide
  registry: it seeds the registry from the legacy watchme store
  (best-effort), boots the loopback `@crewhaus/hangar-server` with the
  embedded `@crewhaus/hangar-ui` assets (default `127.0.0.1:4200`;
  `--port`/`--host` rebind, and `--host` REQUIRES auth), prints a boxed
  summary, and opens the browser at a single-use `<url>/boot/<nonce>` path
  that redirects to `<url>/#t=<token>` — the token travels as a URL FRAGMENT
  (never a query string, so it cannot land in server logs or referrer
  headers) and never as a command-line argument to the browser opener (argv
  is world-readable; a scraped nonce is already spent). `--no-open` skips
  the browser; `--no-auth` is loopback dev only. A single-instance lock at
  `<hangarRoot>/hangar.lock` (JSON pid/startedAt/port/url, written
  atomically, claimed with an exclusive create so two racing consoles cannot
  both win) refuses a second boot while the first pid is alive, replaces
  a stale lock left by a dead pid with a note, and is released on
  SIGINT/SIGTERM shutdown. `hangar status [--json]` reports
  lock/port/registry/token state without needing a running server, and
  `hangar open` re-reads the token file to rebuild the fragment URL for a
  running console. `hangar serve --smoke` boots on an ephemeral port and
  self-checks — healthz, the embedded UI shell, and `/api/harnesses` both
  with the bearer token (200) and without (401) — then exits; it is the
  release workflow's compiled-binary smoke entry.

- **The Hangar console became a driver, and `crewhaus daemon` is its
  terminal twin.** `@crewhaus/hangar-server` gained the M2 surface:
  `POST /api/h/:id/proc/{start,stop,restart,drain}` over
  `@crewhaus/harness-supervisor` (preflight gates every spawn and returns
  the typed refusal — with each blocking item marked acknowledgeable or
  not — instead of spawning), a run ledger plus a live `text/event-stream`
  run feed that opens with the durable replay and always terminates with a
  `done` frame, a `crewhaus.control.v1` proxy for wake/drain/status whose
  bearer is read server-side and never crosses the API boundary, the
  four-lane scheduler timeline (heartbeat / schedule / dream / janitor)
  merging spec-declared cadence with the phase only the daemon's own
  process can report, fleet-wide approvals and review inboxes that settle
  work through the same stores the CLI writes through, an activity digest
  built from stats rather than transcript reads, read-only deployment
  records, and a bounded job queue behind the dream-run / eval / doctor /
  compile action faces. The new `crewhaus daemon
  start|stop|restart|status|logs|wake|drain` family drives the same
  supervisor DIRECTLY, so it works with no console running — all
  supervision state is harness-local under `.crewhaus/run/`, and a daemon
  either head starts is adopted by the other.

- **The Hangar console gained its detail surface.** M3 adds 178 routes to
  `@crewhaus/hangar-server` and eight harness tabs plus three fleet screens to
  `@crewhaus/hangar-ui`, across six areas: the spec's write side (structured
  editing with trust tiers, diff interstitial, version pin/rollback, and the
  template/grader/dataset/MCP-connector builders), the memory fabric's write
  side (facts with forget/sweep, continuity trash + restore, the wiki editor,
  watch-me analytics/reports/intents/synthesize), the eval + dataset +
  feedback loops (matrix, trends, judge, graders, coverage, sentinel; the
  dataset registry with hygiene and growth; the fewshot/faq/lessons/advice
  feeds), credentials + channels + security (env-key presence, the fleet-wide
  provider matrix, channel provisioning and verification, egress/PII/
  compliance/on-chain/retention), a server-side Thredz proxy, and the raw
  store inspectors. The route contract was frozen ahead of the handlers and is
  EXECUTABLE from both sides: `hangar-ui`'s `routes.js` carries every route as
  pure data (which is also what generates the client wrappers instead of
  hand-writing 178 of them), and the server's contract test asserts the two
  tables are the same set — key, method and path — then drives each route
  against a live fixture server. One route is deliberately unimplemented and
  says so: `POST /api/h/:id/secrets/:name/rotate` needs
  `@crewhaus/secrets-manager`, which the server does not depend on.

  Every write on that surface goes through the layer that already owns it,
  never around it: spec edits through `applySpecEdits` with
  `restrictToOptimizable` (a human-owned path routes to `crewhaus propose`
  rather than being written), env through `upsertEnvVar` (values in, presence
  booleans out), no hard delete anywhere in the memory fabric (tombstones,
  trash directories and TTL sweeps only), wiki writes carrying
  `expectedVersion` with a first-class stale-version refusal, Thredz keys read
  server-side and never returned, and a confirm → typed-confirm →
  dry-run-first ladder in front of destructive verbs. Every M3 read answers
  `{present, note, verb}` alongside its payload, so an empty panel says why it
  is empty and which CLI verb fills it.

- **Compiled daemon bundles now serve `crewhaus.control.v1`.** Every daemon
  shape (channel, managed, crew, voice, batch) constructs a control plane at
  boot. It binds a loopback listener ONLY when `CREWHAUS_CONTROL_PORT` is
  set, so upgrading a bundle never opens a listener nobody asked for; when
  it does bind it answers `GET /control/v1/{healthz,status}` and `POST
  /control/v1/{wake,drain}` behind a bearer compared in constant time, taken
  from `CREWHAUS_CONTROL_TOKEN` or minted at boot into
  `<cwd>/.crewhaus/run/control-token` (0600) so a local manager can read it
  off disk without one ever entering argv. `CREWHAUS_CONTROL_BIND`
  (default `127.0.0.1`) moves the listener; a port of `0` lets the kernel
  choose and the daemon announces the number on stdout, which is the only
  place it exists. Every call appends a `gateway_request` record to the
  harness's hash-chained audit log when one is wired. **Independently of the
  control port**, the channel and managed daemons now answer a bare,
  UNAUTHENTICATED `GET /healthz` on their PUBLIC port — deployment scaffolds
  have always declared that health check and no daemon served it, and the
  liveness answer carries no state — and, once draining, shed every other
  request on that port with `503` + `Retry-After: 15` so a PaaS backs off
  instead of reaping a process mid-turn. A deployed bundle that sets no
  control env vars therefore gains exactly one new route — `/healthz` — and
  no listener, no token file, and no reachable control surface.

- **Binding the Hangar console beyond loopback now needs an explicit
  opt-in.** `crewhaus hangar --host <h>` has always required auth; it now
  additionally requires `CREWHAUS_HANGAR_ALLOW_REMOTE=1` whenever the host
  is not this machine. The console is machine control — it starts and stops
  processes, reads every transcript and writes credentials — behind a bearer
  token over plain HTTP with no TLS, no origin pinning and no rate limiting,
  which is a fine posture for `127.0.0.1` and a poor one for a LAN, so the
  fleet can no longer be exposed by muscle memory. Loopback is the whole of
  `127.0.0.0/8`, `::1` in any spelling (bracketed, expanded, or IPv4-mapped)
  and `localhost`; everything else needs the opt-in, including the two
  values that look the most harmless — `0.0.0.0` and `::` are the wildcards
  and bind every interface the machine has. Hostnames are never resolved to
  decide this: an unrecognised host fails closed. The refusal names the
  variable AND the answer, which is a private network (Tailscale, an SSH
  tunnel) rather than a port-forward.

- **CI runs the process layer on Windows.** `createWindowsProcessOps` —
  PowerShell `Get-Process` for liveness and start time, `taskkill /T` for
  the tree — shipped with the process layer, but only its output PARSERS
  were tested, against captured strings; the adapter itself had never
  executed on Windows, and the one `windows-latest` job in the release
  workflow verifies that the packaged `.exe` downloads rather than that the
  supervisor works. A new `windows-supervision` CI job runs the
  `@crewhaus/harness-supervisor` and `@crewhaus/hangar-server` suites on
  `windows-latest`, and the supervisor suite gains a Windows-only
  integration test that spawns one real child and asks the real adapter the
  three questions liveness is made of: is the pid alive, when did it start,
  and is it still running our argv. A wrong answer to any of them is what
  lets a restart spawn a second copy of a channel daemon (double message
  processing, double provider spend), so it is worth proving rather than
  asserting. **The job is GATING and Windows supervision is now verified**:
  its first run found six real bugs — none of them the predicted spawn
  problem, all path handling, and two of them containment checks written as
  `startsWith(root + "/")`, which never matches on Windows because `resolve`
  yields `D:\a\b\c`. One of those failed OPEN (a "refusing to trash the
  trash" guard that never fired). With those fixed both suites pass on
  `windows-latest`, so a Windows regression now stops a merge exactly like a
  POSIX one, and the interim win32 "unverified" notice is deleted — it was a
  statement about CI, and CI can now make the statement itself. Windows
  binaries ship through Scoop and winget, so the honest options were to
  prove it or to say so — not to leave "written but unrun" implied. Several suite-level POSIX
  assumptions were fixed along the way: `0600` file-mode assertions are
  POSIX claims (Windows reports `0666` for any writable file and carries the
  real permission in the ACL), and a fixture path fell back to `/tmp` when
  `TMPDIR` was unset, which is every Windows machine.

- **`scripts/pricing-audit.ts` — a hermetic guard that runs on every PR.** Zero
  network, zero secrets; picked up by the existing `bun test scripts` half of
  the root test script, so no CI change was needed. Checks golden prices for
  every shipping model, bare-family fallback coverage (including a next-major
  probe), capabilities/pricing coherence, sunset-replacement resolvability, and
  table freshness. Wall-clock freshness runs only from the CLI — `feed.test.ts`
  pins fixed clocks on purpose so the suite never reddens with time, which is
  why staleness needed a separate home.

- **`scripts/pricing-refresh.ts` — proposes, never applies.** Diffs the table
  against two independent public datasets (LiteLLM and OpenRouter, both public
  and unauthenticated, so CI needs no credentials). Two rules, both paid for
  empirically: two sources must agree, because LiteLLM alone lists
  `gemini-1.5-flash` at an output cost of exactly 0 and auto-applying would have
  zeroed a live row; and matching is EXACT-key only, because a naive prefix scan
  reported the *correct* `mistral.mistral-large` row as 2x drift by matching a
  different variant — AWS's own price list confirmed the committed value was
  right. Unmatched rows are surfaced for a human rather than resolved to a
  neighbour.

- **`.github/workflows/pricing-drift.yml`** — monthly (plus `workflow_dispatch`
  for launch days), fork-guarded. The hermetic audit fails the job; the fetching
  half is `continue-on-error`, because an upstream outage is not a reason to page
  anyone about our own table. Nothing is auto-committed.

- **Thredz wiki spaces — `thredz.space` scopes an agent's hosted memory to one
  space.** A space is a memory boundary *inside* a Thredz account: a `shared`
  space is readable by every wiki-enabled key on the account, an `individual`
  space only by the key that owns it. The lowered value becomes
  `THREDZ_DEFAULT_SPACE` on the synthesized stdio server, enforced the same
  deterministic way `visibility` already is — the server env is the single
  enforcement point, so no call site passes a per-call space. Declaring no space
  omits the key entirely, leaving unspaced bundles byte-identical to 0.4.x.

  **One `individual` space per API key is a hard Thredz limit**, so per-agent
  private memory means a per-agent `api_key` — today that is one `thredz:` block
  per spec, i.e. one harness process per agent. The `space` and `visibility`
  knobs stay independent: inside a space the space's *type* decides visibility,
  but the compiler still emits both, because the same bundle may be pointed at a
  different space later and silently dropping `visibility` would re-expose the
  Thredz shared-by-default footgun.

- **`wiki_space_list` and `wiki_space_create` join the Thredz alias set.** They
  are remote-only by construction — a space has no local twin — so they are
  deliberately NOT in `THREDZ_WIKI_TOOL_NAMES`, the local/remote parity list
  `backend-conformance` asserts `createWikiTools` matches exactly. Against a
  pre-0.3.0 server they come back in `registerMcpToolAliases`' `missing` list
  and `connectThredz` warns, never a hard failure. `wiki_space_create` carries
  the justification gate: it consumes plan quota and can 402/409.

- **Thredz is emit-wired on `target: crew`, with a per-role fan-out.** One
  Thredz API key owns at most ONE `individual` (private) wiki space, and
  `thredz-mcp` reads exactly one key per process — so per-role private memory
  is per-role keys is per-role server processes. `thredz.roles.<role>` gives a
  role its own `api_key` and `space`; every other field at that level is the
  default a role inherits and may override:

  ```yaml
  thredz:
    visibility: private          # inherited by both roles
    roles:
      researcher: { api_key: $THREDZ_KEY_RESEARCHER, space: researcher-notes }
      editor:     { api_key: $THREDZ_KEY_EDITOR,     space: editor-notes }
  ```

  A role with no override rides the crew-wide block, sharing one key, one space
  and one process — a crew with one brain stays the easy case. A server nobody
  rides is never synthesized, so a fully-overridden crew spawns no spare child.

  **The fan-out map lives under `thredz.`, not on the role, and that is
  load-bearing.** Two surfaces prefix-match on `["thredz"]`: the optimizer's
  `OPTIMIZABLE_PATHS.crew` allows whole-role replacement under `["roles"]`, and
  the hangar's spec editor denies the `thredz` prefix outright. Under
  `roles.<r>.thredz` a role's `api_key` would have become both
  optimizer-rewritable and browser-editable. Keeping it under `thredz.roles`
  inherits both protections with no new code.

  Each role's Thredz vocabulary is registered as BARE names into its OWN
  `ToolCatalog` — the alias collision guard is per-catalog, so two roles can
  both own `wiki_write`. Prefixing was rejected: `wiki_write` is a vocabulary
  five prompt sites and four policy surfaces match verbatim. Two new
  orchestrator seams, `roleExtraTools` and `roleMemory`, carry it, which also
  buys the agent-to-agent peer path for free and keeps `agent_<role>.ts`
  byte-stable.

### Changed

- **The `fleet` and `doctor`/`channel` cores are consumed from the new
  packages instead of living in the CLI.** `apps/cli/src/fleet.ts` re-exports
  `@crewhaus/harness-inventory` (the lift is byte-identical, and the CLI's
  fleet tests run unmodified against it); the doctor credential checks and
  the channel boot-gate/provider-gate checks now come from
  `@crewhaus/preflight`, message-identical, with only the compiler-dependent
  channel-IR extraction staying in the CLI. Internal rewire only — no
  behavior change to `fleet`, `doctor`, or `channel provision|verify`.

- **Every compiled bundle's `dist/package.json` now carries a provenance
  stamp**, `crewhaus: { specHash, compiledWith }` — the hash of the
  normalized `crewhaus.yaml` it was emitted from plus the crewhaus version
  that emitted it. It is what lets a manager answer "is this bundle current?"
  EXACTLY instead of comparing file mtimes, and the console labels which of
  the two answers it got. A bundle with no stamp is reported as unstamped,
  never as stale, so upgrading does not nag every harness that has not been
  recompiled yet. `compile --check` carries an existing stamp forward rather
  than dropping it. Bundles also gain `@crewhaus/gateway-protocol` in their
  dependency list (the control plane above), and the crew, voice and batch
  daemons additionally open the hash-chained audit log at boot, creating
  `<cwd>/.crewhaus/audit/` on first run — `CREWHAUS_SECURITY_AUDIT=0` opts
  out.

- **The channel daemon's session router signals every completed turn.** The
  `onTurnComplete` callback used to be emitted only when the spec declared a
  `gateway:` block; `crewhaus.control.v1` made it unconditional, because
  `/control/v1/status` reports `counters.turns` on every daemon shape and a
  counter that existed only alongside an optional spec block would make the
  control surface lie about a gateway-less bot. Observable through the
  control status route, which needs the control port bound.

- **`crewhaus fleet` and `crewhaus harness` now signpost each other.**
  `fleet` is KEPT indefinitely — it is a thin, golden-tested consumer of
  `@crewhaus/harness-inventory` whose maintenance cost is near zero, and it
  is a genuinely different entry point rather than a legacy one, so
  deprecating it would break scripts for no gain. What was missing was the
  axis, and each verb's help now states it and points across: `fleet` is
  FILESYSTEM-centric (walks `--root`, needs no registration, has no
  console), `harness` is REGISTRY-centric (the machine-wide list wherever
  the harnesses live, plus groups/tags/pins, preflight, and the console).
  Both `--help` screens and the top-level subcommand list say that both are
  supported and neither replaces the other, so an operator who found one
  first discovers the other from it.

- **The thredz-mcp pin moves to `thredz-mcp@0.3.0`** in both the compiler and
  `target-managed`, which spell it out separately. A new `thredz-pin-parity`
  test asserts the two literals match and that the pin is new enough to
  understand spaces — a drifted pin fails silently, sending every write to the
  unspaced legacy wiki instead of the space the spec asked for.

- **409s classify as `thredz_conflict`, not `thredz_unavailable`.** A stale
  version, an ambiguous slug across spaces, or an existing individual space are
  all things the *caller* can fix by retrying differently. Calling them outages
  sent every spaces conflict down the "backend is down, degrade to files" path.
  The 402 test deliberately stays ahead of the 409 test so
  `space_quota_exceeded` still classifies as quota.

- `@crewhaus/tool-wiki` accepts `space` on all nine wiki tools, a no-op over
  files, so a spec written for the Thredz backend runs unchanged over the local
  backend — the parity contract the schema-mirror test pins.

- **The crew-wide memory fabric no longer registers the wiki when roles carry
  their own.** Facts, continuity, plan and skills stay crew-wide; the wiki
  becomes per-role by definition. Without this a role's tool array carried the
  ten local wiki twins beside its ten aliased ones, and duplicate names in the
  array advertised to the provider are a 400.

- **Crew's `ACCEPTED_BUT_UNWIRED` row is deleted, not silenced**, and the
  emitted bundle's "thredz configured but ignored on crew" note is gone —
  the table's contract is that a row exists only while the shape really does
  ignore the block. `research` is now the only shape that still carries it.

- The continuity goal mirror rides the crew-default connection only. A pure
  fan-out crew gets `goals: false` forced with the mirror dropped rather than
  failing to compile: the continuity store is spec-scoped and shared, and
  mirroring one crew plan into N private spaces has no correct semantics.

- `connectThredz` takes a `serverName`, and every `[thredz]` log line now names
  its server. With N per-role servers an undifferentiated prefix leaves an
  operator unable to tell which role's key lapsed.

### Fixed

- **Hangar's preflight now evaluates the environment the spawn actually
  receives.** `mergedSpawnEnv` layered the harness `.env` chain ON TOP of
  the manager's process env, while `buildSpawnPlan` layers it UNDERNEATH —
  so the console could pass a check against a value the daemon would never
  see, the exact inversion of "it passed preflight and then died on a
  missing key". It now delegates to `buildSpawnEnv`, the function the plan
  builds `plan.env` with, so there is one encoding of the precedence and a
  test pins the two together.

- **The Hangar console masks and containment-checks every harness read, not
  just some.** Memory-fabric text (facts and their tags, wiki article bodies,
  continuity focus/goals/plans) and durable session summaries for evicted
  sessions went out unmasked — a credential an agent quoted into a fact or a
  note would render verbatim, even though transcripts and spec YAML were
  already masked. Every one of those payloads now passes the same
  credential masker, and the end-to-end test plants a fake-shaped key in each
  of them. Separately, only the wiki-article and eval readers enforced
  realpath containment: a symlink planted inside `.crewhaus/memories`,
  `state/plans`, `dream`, `watchme`, `sessions`, `sessions-index`, or
  `feedback` could pull a file from outside the harness into a response or a
  cost/rollup walk. All of those reads (and the evicted-session fall-through,
  which additionally derived its path from `dirname(sessionRoot)` rather than
  the harness directory) are now contained per file.

- **`crewhaus cloud deploy` no longer writes generated infrastructure into its
  own package directory.** Without `--working-dir`, `deployCloud` and
  `teardownCloud` defaulted to `<package>/recipes/.out/<cluster>` — resolved
  from `import.meta.url`, so it followed the code rather than the caller. In a
  source checkout that means every deploy leaves an untracked
  `packages/crewhaus-cloud/recipes/` in `git status` (the path is not covered
  by `.gitignore`); installed from npm it means writing terraform state
  scaffolding into `node_modules`, which may be read-only and is wiped on the
  next install. The default is now `.crewhaus/cloud/<cluster>` under the
  current working directory, matching the convention the rest of the workspace
  already uses for runtime artefacts (`.crewhaus/sessions`,
  `.crewhaus/compliance`, …) and gitignored along with them.

  The default stays a *stable* path rather than the temp dir the option's
  docstring used to promise, because `teardownCloud` has to find what
  `deployCloud` wrote — a fresh `mkdtemp` per call would break teardown. The
  docstring now says what the code does.

- **A pricing feed missing a provider silently zeroed that provider's billing —
  and an empty one zeroed everything.** A feed REPLACES the effective table
  (`pickNewestPricing` selects by version and deliberately does not merge, so a
  pinned historical table stays reproducible), but nothing checked that a feed
  actually covered the providers it was replacing. A document as small as
  `{"version":"2099-01-01","providers":{}}` parsed clean, won on version, and
  turned every model into a pricing miss — which `cost-tracker` charges at $0.
  One file in `~/.crewhaus/pricing/` was enough to zero all billing.
  `parsePricingFeed` now requires every known provider to carry at least one
  row, with `{ partial: true }` for callers that merge themselves. Rejecting
  rather than merging over `DEFAULT_PRICING` keeps the determinism contract
  intact.

- **Sixteen currently-shipping model ids billed $0, and three billed the wrong
  rate.** The bedrock table had no bare-family fallbacks, so an id no row spelled
  out matched *nothing* there (`anthropic.claude-haiku-4-5`,
  `anthropic.claude-fable-5`, any next major) rather than merely mispricing;
  `claude-mythos-5`, `o3`, `o4-mini` and the Gemini 3.x line had no rows at all.
  Separately, `claude-opus-4-5` fell through to the `claude-opus-4` legacy base
  and billed $15/$75 against a real $5/$25 — a 3x overcharge that coverage and
  freshness checks both pass. Bedrock now mirrors the first-party fallback
  convention, and every current family has an explicit row.

- **Two Gemini rows were materially wrong**, both undercharging:
  `gemini-2.5-pro` carried a $5 output rate against a real $10, and
  `gemini-2.5-flash` $0.15/$0.60 against $0.30/$2.50. `gemini-2.5-flash-lite`
  inherited the (wrong) flash row instead of its own $0.10/$0.40.

- **`claude-opus-4-7`/`4-6` corrected to $5/$25** from $15/$75. The old value
  contradicted the same file's "Opus 4.5+ is $5/$25" rule, and two independent
  public datasets plus the bundled `claude-api` reference agree. The
  `claude-opus-4` base stays $15/$75 — what it catches now is the genuinely
  legacy 4.0/4.1 lineage, which really did cost that. Historical re-aggregation
  is unaffected: that guarantee comes from `version` pinning, not from freezing
  rows in the current table. Fixtures that used a current Opus purely as an
  "expensive model" now name `claude-opus-4` explicitly.

- **`bedrock/meta.llama3-1` had capabilities but no resolvable price.** Both
  pricing keys (`…-70b`, `…-8b`) are longer, so longest-prefix matching never
  reached them and anything enumerated at that key priced at $0. The capability
  key is now split to match pricing granularity.

### Removed

- **`recipesRoot()` is gone from `@crewhaus/crewhaus-cloud`'s public API.** It
  returned `<package>/recipes`, and with the deploy default moved out of the
  package directory nothing reads or writes beneath that path any more. The
  package has never shipped a `recipes/` directory either — `files` in
  package.json does not list one — so the function returned a path that does
  not exist in an installed copy and, in a source checkout, existed only as a
  side effect of the bug above. Anything that needs to know where a deploy put
  its artefacts should read `workingDir` off the `deployCloud` result (or the
  `Working dir:` line `summariseDeploy` prints) rather than reconstructing a
  path from the package location.

## [0.4.2] - 2026-07-27

### Changed

- **Docs, starter templates and the default judge now name the current Claude
  models.** Every user-facing model string had drifted a generation behind:
  the README's six spec examples and the `crewhaus init` / `doctor --fix` /
  `watchme synthesize` scaffolds all handed a new user `claude-opus-4-7`, the
  issue template asked for repros on `claude-sonnet-4-6`, and
  `DEFAULT_JUDGE_MODEL` — what every `llm_judge` grader without an explicit
  `model:` resolves to — was still `claude-sonnet-4-5`. Scaffolds and the
  interactive `init` default now emit `claude-opus-5`; the judge default and
  the docs that quote it are `claude-sonnet-5`. Haiku references are
  unchanged, `claude-haiku-4-5` still being current.

  Two assertions that pinned the old strings as literals are now bound to
  `DEFAULT_JUDGE_MODEL` itself, since help text naming a stale default is the
  drift they exist to catch — pinning the literal is what let it drift.

  The model-router README's Bedrock row keeps its dated
  `claude-sonnet-4-5-20250929-v1:0` id: that row documents how the id
  *grammar* is parsed (inference-profile prefixes, family inference, the
  `-v1:0` snapshot suffix), and a suffix-free current id would stop
  illustrating it. Routing itself is version-agnostic — `claude-opus-5`,
  `claude-sonnet-5` and `vertex/claude-sonnet-5` all resolve unchanged.

### Fixed

- **A tool permission that lands on `ask` inside a sub-agent (`Task`) turn now
  parks like any other, instead of denying in place.** Three links were
  missing at once: `ParentRunHandle` carried no approval seam, the Task tool's
  hand-copied `parentHandle` projection could not have forwarded one, and the
  child `runChatLoop` was never given `askMode`/`approvals` — so a child was
  non-interactive with nothing to park against, and every `ask` collapsed to a
  denial regardless of the parent's `permissions.ask_mode`.

  A parked child also used to be SWALLOWED. The spawner escalates only
  terminal classes to the parent, and its predicate listed just
  `billing`/`auth`, so a park dissolved into an `is_error` tool result: the
  parent exited 0 with a `PendingApproval` on disk, and the model was free to
  retry the Task and re-fire `approvals.notify` for a decision already
  pending. `approval_pending` now escalates too — for the opposite reason to
  billing/auth: those are fatal, a park is RESUMABLE, and the parent run is
  the only thing that can be resumed. Every consumer keys on that classified
  report (`crewhaus failures` treats it as a non-failure, `fleet` renders
  "needs approval", the channel bot posts its approve/deny prompt), and none
  of it was reachable from an `is_error` string.

  The child shares the parent's store rather than a narrowed one — unlike the
  memory (recall-without-capture) and continuity (read-only) seams there is
  nothing to restrict, since a park is a run-level pause and the store is
  keyed on `(toolName, inputHash)` across sessions.
- **Pending approvals are swept on an unattended harness, so raw tool inputs
  stop outliving the sessions they came from.** `approvals.jsonl` had exactly
  one pruner — `list()` — whose only production callers are the human-invoked
  `crewhaus approvals list|show` verbs. A daemon or a cron'd run therefore
  never compacted it: a full park→grant→consume cycle appends three lines, a
  consumed or expired record makes the next identical call mint a fresh id and
  append again, and `get` re-folds the entire file on every `ask`, so ask
  latency degraded against a file nothing ever truncated.

  The retention angle is the sharper one. Every record embeds the tool input
  verbatim — by construction the calls a policy deemed sensitive enough to
  need a human, so exactly the ones likely to carry credentials, payloads or
  file contents — and nothing in the retention machinery could reach it:
  `evictExpiredSessions`, `SessionStore.delete()` and `crewhaus retention
  sweep|purge` all key on `sess_<16 hex>.json`, and the retention inventory
  classifies `approvals.jsonl` as "not a session artifact" and skips it. An
  operator could purge a session for compliance while the input that session
  tried to run survived indefinitely in a sibling file.

  `@crewhaus/session-store` now exports `evictExpiredApprovals`, mirroring
  `evictExpiredSessions`, and a run sweeps its own session root at boot beside
  the session eviction it already did. A record whose `createdAt` will not
  parse now counts as EXPIRED rather than immortal — the shape guard only
  demands a string, so a corrupted line would otherwise survive every
  compaction forever while still carrying its input.
- **A queue job that parks on an approval no longer burns its retry budget
  waiting for a human.** With `ask_mode` threaded into the batch worker, a
  tool permission resolving to `ask` throws `approval_pending` out of the
  queue handler — and `startConsumer` counted that as a job FAILURE. With the
  default `maxRetries: 3` and a visibility timeout in the tens of seconds, the
  budget was spent in under a minute, so a job dead-lettered long before
  anyone could run `crewhaus approvals grant`. The approval seam could never
  actually complete on this shape.

  A park is now a DEFER: the job is neither ack'd nor nack'd, its visibility
  lease is pushed out by `deferVisibilityMs` (default 60s), and the attempt is
  excluded from the retry budget. The consumer tracks parks per job and
  subtracts them from `job.attempt`, so a job that parked three times and then
  genuinely fails still gets its full `maxRetries` worth of real attempts —
  parking defers the deadline, it does not grant immortality.

  The lease push is the backoff, and it matters: returning a parked job
  straight to pending spins the consumer — pull, run a model turn, hit the
  same ungranted permission, park — burning a model call per lap while a human
  is still deciding.

  Deliberately implemented in the consumer rather than the queue protocol: it
  uses `extendVisibility`, which every adapter already implements, so
  in-memory, SQS, Redis-streams and Postgres all behave the same with no
  interface change. Detection is structural (`report.class`), not
  `instanceof` — the error crosses a package boundary and, in a compiled
  bundle, possibly a duplicated `@crewhaus/errors` instance, where an identity
  check would silently fall through to the failure path.

  Emitted batch bundles report a park as `status: "awaiting_approval"` with a
  `defers` count, rather than mislabelling it `status: "fail"` with an
  undefined reason.
- **The channel bot's Slack approve/deny surface is reachable code.** A
  compiled channel bot emitted a complete park → prompt → grant → resume
  flow — the router's `approval_pending` catch, `postApprovalPrompt`, the
  gateway's `/<adapter>/actions` route, `resumeApproval` — and none of it
  could ever run. Three independent breaks: the emitted turn threaded neither
  `askMode` nor `approvals`, so the runtime never threw; the catch queried a
  channel-side `ApprovalStore` that nothing in the emitted daemon ever wrote
  to, so it would have found nothing anyway; and that store was structurally
  incompatible with the runtime's, which is where a decision has to land.

  `@crewhaus/channel-adapter-base` now exports
  `createRuntimeBackedApprovalStore`, an `ApprovalStore` over the runtime's
  pending-approval store, and the emitted daemon builds ONE store with two
  faces: the runtime face for `runChatLoop` to park into, the channel face for
  the router and gateway. It has to be that way round — a granted approval is
  consumed when the re-driven turn re-asks runtime-core, which consults only
  its own store, keyed `(toolName, inputHash)`.

  Three consequences worth knowing:
  - `resolve` returns `null` on a SECOND decision. The gateway treats a
    non-null return as "I transitioned this" and uses it to ACK Slack and
    re-drive the turn, while the runtime's own `resolve` overwrites and
    returns the record regardless — so a Slack interaction retry would have
    driven the turn twice.
  - approval ids are now the runtime's `appr_<16 hex>`. The channel store
    minted 24 hex, which `session-store` rejects outright and which
    `crewhaus approvals grant` — the command the Slack prompt itself prints —
    would not accept either.
  - parks are DURABLE and cross-process. The in-memory store lost every park
    on restart, leaving a human staring at buttons wired to nothing.

  Covered by a test that EXECUTES the emitted router over the real store:
  every other approval test in that package asserts on emitted source text,
  which is precisely how a fully unreachable surface passed CI.

  Still open: a park raised inside a Task SUB-AGENT records the child's
  `sessionId`, so the router's session-scoped `list()` will not match it. The
  prompt is posted for top-level turns only; widening the query without a
  parent link would risk posting one thread's approval into another.

- **Compiled bundles honour `permissions.ask_mode` too.** The interpreter
  learned to park a headless `ask` rather than deny it in place, but every
  target emitter still passed neither `askMode` nor `approvals` into the
  `runChatLoop` it emitted — so the field stayed inert in generated code, and
  a compiled daemon, worker, workflow step or graph node refused a gated call
  with no way for anyone to approve it. Now threaded in
  `target-batch-worker`, `target-browser-driver`, `target-graph`,
  `target-managed`, `target-pipeline` (its `runForEval` entry only),
  `target-research-bundle`, `target-workflow`, and `target-crew` through
  `crew-orchestrator`'s `RunOptions`, each stamping a `surface` so
  `crewhaus approvals list` says where a park came from.

  Only NON-INTERACTIVE emitted paths are threaded. A REPL bundle prompts on
  stdin, so the interactive halves of `target-browser-driver` and
  `target-pipeline` are deliberately untouched, as is the channel bot's
  `dream` maintenance turn — an unattended janitor pass that must never hang
  waiting for a human nobody told to look.

  Specs with no `permissions:` block are what this matters most for: with no
  block every unmatched tool resolves to `ask`, and most of the existing
  permission-field renderers early-return in exactly that case. The approval
  fields are therefore emitted by a separate, unconditional renderer rather
  than folded into those.

  `target-managed` builds its store PER TURN rather than at module scope,
  because every turn runs inside `withTenant()` — a module-scope store would
  pool one tenant's parked approvals, which echo the raw tool input, into the
  process-global sessions directory.

  NOT included: the channel bot. Threading its loop alone would make
  `approval_pending` throwable while its session router queries a different,
  empty, structurally incompatible approval store that nothing writes to —
  a bot that parks with no Slack prompt and no way to grant, which is worse
  than the denial it replaces. That needs a store bridge, tracked separately.
- **A `target: graph` spec's `permissions:` block is no longer silently
  discarded.** `IrGraphV0` has always carried `permissions` and the compiler
  has always lowered it, but the graph emitter rendered no permission fields
  at all — so every node ran on runtime defaults and a spec's `alwaysDeny`
  rules were dropped on the floor. Found while threading `ask_mode` through
  the same emitter.

### Added

- **`driver.allowPrivateTargets` (browser specs, default false) — and with it,
  the browser runtime smoke is a HARD gate again.** The smoke serves its
  randomised magic-phrase page on `http://127.0.0.1:<port>`, which the SSRF
  floor refused in two independent layers (the Navigate pre-goto guard, and
  the chromium backend's DNS-pinning proxy) with no way for a spec to opt in.
  The shape therefore could not pass, and the advisory that hid that was the
  only thing keeping the job green. The fixture now opts in, the smoke passes,
  and `CREWHAUS_RUNTIME_SMOKE_BROWSER=1` promotes it back to a hard assertion.

  The flag waives ONLY the private/loopback/mDNS host checks, for a harness
  whose whole job is a private target the operator controls — an intranet app
  under test, or a locally-served fixture page. It does NOT waive the
  http/https scheme allowlist: an opted-in spec still cannot reach
  `file:`/`data:`/`chrome:`. It is a per-spec, compile-time decision with no
  env var and no global switch, so it cannot be turned on by an ambient
  misconfiguration and a reviewer sees it in the spec diff. It is carried into
  the IR only when true, so every bundle that leaves it alone stays
  byte-identical.

  Both layers move together, deliberately: waiving one alone is worse than
  waiving neither, because with only the guard relaxed the DNS-pinning proxy
  answers loopback with its own 403 body — which RENDERS, so the agent
  screenshots a block page and reports whatever it can make of that instead of
  failing cleanly.
- **`parseArgs` now rejects a malformed arg schema instead of silently
  dropping a flag.** `@crewhaus/infra-utils` exports a new `ArgSchemaError`,
  thrown when a `ParseArgsSchema` declares the same token (`--name` or
  `-short`) twice, or declares an empty name or short alias. Previously the
  duplicate won last-write-wins with no diagnostic, so two entries disagreeing
  on `takesValue` silently changed how argv parsed. It is deliberately NOT an
  `ArgParseError` subclass — a schema bug is a programmer error and must not
  be reported to the user as a mistyped flag. BEHAVIOR CHANGE for downstream
  consumers that build schemas dynamically: a collision that previously
  resolved to last-write-wins now throws.
- **`crewhaus run --ask-mode <pause|deny>`** overrides the spec's
  `permissions.ask_mode` for a single run, with the same flag-beats-spec
  precedence as `--permission-mode`. Also accepted by `crewhaus runs resume`
  (which re-drives a parked run) and `crewhaus serve --mcp`.

### Fixed

- **`permissions.ask_mode` finally does something.** The field was parsed,
  lowered into the IR, honoured by runtime-core, referenced in `crewhaus runs
  resume --help`, and backed by working `crewhaus approvals
  list|show|grant|deny` verbs — but NO interpreter path ever passed `askMode`
  or `approvals` to `runChatLoop`, and the runtime parks only when it has
  BOTH. So a spec declaring `ask_mode: pause` (the documented default) was
  silently inert: every non-interactive `ask` collapsed to an in-place denial,
  `createPendingApprovalStore` had zero production callers repo-wide, and the
  remediation the runtime printed — "grant … then rerun" — pointed at a store
  nothing ever wrote to. `crewhaus run` (cli + browser targets) and `crewhaus
  serve --mcp` now thread both, so the documented flow works end to end for
  the first time: a headless `ask` parks (exit 36), the park is visible to
  `crewhaus approvals list`, and `crewhaus approvals grant <id>` + a rerun
  re-issues the call pre-approved and consumes the one-shot grant.

  BEHAVIOR CHANGE: a tool permission that resolves to `ask` on a
  non-interactive surface now PARKS the run (exit 36) instead of denying in
  place and letting the turn continue. That is what `ask_mode`'s documented
  default has always specified, but it is new in practice. To keep the old
  behaviour, declare `permissions.ask_mode: deny` in the spec or pass
  `--ask-mode deny`. Runs whose tools all resolve to allow/deny are
  unaffected, as is the interactive REPL, which still prompts on stdin.

  The store root comes from `resolveSessionRootDir`, so parks land beside the
  session files they belong to and stay inside a tenant's rebased root rather
  than a process-global `.crewhaus/sessions` — a pending-approval record
  echoes the tool input, so pooling them across tenants would leak it.
  `crewhaus approvals` now resolves the same root (an explicit `--dir` still
  wins), so the verbs and the run path cannot disagree about where the store
  lives. For the same reason `runs resume`, `run --continue` and the
  resume-hint probe now open the session store at the resolved root instead of
  a cwd-relative one: with `CREWHAUS_SESSION_DIR` set they previously looked
  where the run had NOT written, reporting "no session" for a session that
  existed — which would have broken the resume half of this very flow.
- **`crewhaus fleet run` no longer reports a parked harness as unclassified
  breakage.** `describeFleetExit` had no row for exit 36, so a park rolled up
  as `unknown ×1` beside real failures — contradicting
  `EXIT_CODES.approval_pending`'s own docblock, which says this surface should
  report "needs approval" and resume rather than alert. Newly reachable now
  that runs can actually park.

  NOT fixed here, and deliberately so:
  - Every compiled target bundle has the same gap — no emitter passes either
    option, so `ask_mode` stays inert in generated bundles. The channel bot is
    the sharpest case: it builds an approvals store and implements the full
    Slack park→approve→resume surface, but its emitted `runChatLoop` receives
    neither option, so `approval_pending` can never be thrown and the router's
    handler is unreachable.
  - Sub-agent (`Task`) turns. The child loop in `@crewhaus/sub-agent-spawner`
    forwards `permissionMode`/`permissionRules` but not `askMode`/`approvals`,
    and runtime-core's `RuntimeBridge` does not carry them, so an `ask` inside
    a sub-agent still denies in place and still prints "(no approvals store
    wired)". Threading it raises a real design question this change should not
    answer in passing: whether a parked CHILD parks the parent run or surfaces
    as a Task-tool error.

- **The browser runtime smoke boots again — and a failing advisory can no
  longer report green.** `playwright` was dropped from the root
  devDependencies by the docs/demos split (36140d81), so `bun install` stopped
  putting the *package* in the tree while `Smoke (runtime)` kept installing
  only the *browser binaries*. Every run since died in the chromium driver's
  `import("playwright")` ~450ms in — before a session log existed, before any
  model turn — and the advisory gate swallowed it, so the nightly cron
  reported green for weeks while the browser shape covered nothing at all
  (the cli shape kept passing, which is why the job looked healthy). The
  pinned devDependency is restored (`playwright` 1.59.1, the version the
  lockfile's optional peer already expected), and the workflow now preflights
  the package half so a dropped dependency names itself instead of surfacing
  as a cryptic non-zero exit; `bunx` resolves the repo-pinned CLI, so
  installed chromium build ids match the package that imports them.
- **The browser smoke's own tools are no longer denied before they run.**
  `Navigate` and `Screenshot` both resolve to `ask`, and the smoke drives a
  one-shot `--prompt` run — a non-interactive surface with no approvals store,
  where an unruled `ask` collapses into a denial. Confirmed against a live
  model: `tool denied: \`Navigate\` defaulted to "ask" and this
  non-interactive surface has no way to prompt`, after which the agent
  correctly reported it could not proceed. The fixture now grants
  `alwaysAllow` for exactly those two tools — no permission-mode change,
  nothing else widened. This was masked by the boot failure above, which
  killed the run long before any permission check.
- **The runtime smoke's "the agent used the tool" assertions are now
  load-bearing.** `tool_use` is logged when the model *requests* a tool —
  before the permission gate and before `execute()` — so a denied tool and a
  working tool were indistinguishable in the stream the harness inspected.
  Both shapes now pair each `tool_use` with its `tool_result` and fail on an
  error result. This was not theoretical: while the browser tools were being
  denied outright, the `Navigate` and `Screenshot` assertions passed and the
  smoke blamed the model for "not grounding its answer".
- **Advisory smoke failures are now visible without reading the log.** A
  non-fatal browser failure emits a GitHub Actions `::error` annotation and a
  job-summary entry (`reportBrowserAdvisory`), and the failure strings carry
  the spawned process's stderr tail — previously the sole output was one
  stdout line listing symptoms with the cause discarded, which is exactly the
  "unattended green must never mean silently skipped" failure the workflow
  header says the job exists to prevent.

  KNOWN, STILL FAILING: the browser runtime smoke does not pass yet. Its
  fixture page is served on `http://127.0.0.1:<port>`, and the SSRF floor
  refuses private/loopback targets in two independent layers
  (`assertSafeNavigationTarget`, and the chromium backend's DNS-pinning
  proxy), neither of which a spec can opt out of today. Until a reviewed
  `driver.allowPrivateTargets` opt-in lands, every run emits the advisory
  annotation above with `Navigate was called but returned an error:
  navigation to … blocked: private/loopback IP`. That is deliberate — the
  alternative is the silent green this entry exists to end — but it does mean
  the annotation is expected, not new information, until the opt-in ships.

## [0.4.1] - 2026-07-26

### Added

- **"Watch me": `crewhaus watchme` observes harness interactions and learns
  from them.** A new `watchme:` spec block (cli/channel/managed) turns on a
  live trace tap that finally writes the
  `.crewhaus/sessions/<id>.events.jsonl` sibling `sessions export` already
  reads; `watchme report` distills watched sessions into response-quality,
  continuity, factuality, model-usage, and counterfactual cheaper-model
  analysis (proposal-only — verify with `crewhaus model right-size`);
  `watchme intents` mines recurring intents across one harness or every
  registered one; `watchme synthesize` drafts a validated mimic agent-loop
  spec (never auto-applied); `watchme publish` distills redacted findings
  into the harness's local per-spec wiki, and `watchme report --all` recalls
  those findings from opted-in (`watchme.share: true`) peers via the
  same-machine harness registry — LOCAL co-learning in v1; cross-machine,
  Thredz-backed publish/recall is a deferred seam (design/watch-me.md §10).
  Judged quality can opt into the
  routing scoreboard as shadow `q:*` arms (`--feed-routing`) via the new
  `RouteObservation.quality` reward field, and into the feedback flywheel
  via `--emit-feedback`. BEHAVIOR CHANGE: the reserved
  `twelve.answerFaithfulness`, `twelve.answerRelevance`, and
  `twelve.hallucinationRate` graders are now real deterministic
  claim-vs-evidence checks instead of always-fail stubs — eval suites
  referencing them will change verdicts and (name, dataset)-keyed baselines
  will shift. [#341]
- **`graders.yaml` grows a top-level `combine: all | any | weighted` mode —
  grader `weight` and `passing_threshold` finally do something.** Every
  grader variant now accepts an optional positive `weight` (default 1).
  `combine: all` (the default) keeps today's exact semantics: overall
  passed = AND of all graders, score = unweighted mean. `combine: any`
  passes when any grader passes (score = max). `combine: weighted` scores
  Σ(weight·score)/Σweight and passes when the combined score clears
  `passing_threshold` (default 0.5). Previously `llm_judge`'s `weight` and
  the top-level `passing_threshold` validated fine and changed nothing —
  declaring either without `combine: weighted` now warns loudly on stderr
  at run start instead of being silently ignored. Grader-throw infra-noise
  semantics (`graderError`, the bounded noise retry, triage classification)
  are unchanged in every mode, and the competency exam (`run_exam`) honors
  the same policy. STRICTNESS CHANGE: `weight` must be positive — a config
  declaring `weight: 0` or a negative weight (previously parsed on
  `llm_judge` and ignored) is now rejected at parse time.
- **New deterministic grader `type: expected_contains` — reference
  containment (OpenAI "Includes" parity).** Passes when the agent output
  contains the sample's `expected_output` (compared against the trimmed
  gold; `case_insensitive` optional) and fails with a clear rationale when
  the sample carries no gold — the per-sample counterpart to `contains`,
  whose needle is a config literal.
- **New `crewhaus dataset audit [--pii] --dataset <file|registry:ref>
  [--apply] [--strict]` — an offline PII/secret scan of an EXISTING
  dataset.** Regex detectors only (the same shared set `dataset synthesize`
  and `fewshot harvest` redact with) — no model calls, nothing leaves the
  box. The report counts hits per detector/field/sample id and never echoes
  the matched text, so it is safe to paste into a CI log; a registry ref
  without `#split` is scanned across ALL splits, test included (inspection,
  not consumption of the test-split lock). `--apply` requires a
  `registry:<name>[@version]` ref and writes the redacted samples as a NEW
  auto-bumped version that preserves the record's split structure exactly
  (never in place, never re-split — mirroring `refresh-goldens`);
  `--strict` exits non-zero when any hit is found, making the audit a CI
  gate on dataset hygiene.
- **The eval regression gate now knows what instrument graded the run.** The
  run-history index (`.crewhaus/evals/index.jsonl`) and per-(spec, dataset)
  baseline pins (`baselines.json`) record the run's `gradersHash` and — when
  `--judge-model` pinned one — `judgeModel`, so a baseline carries the
  identity of the graders config and judge that scored it, not just the
  scores. When a fresh run's hashes differ from the pinned baseline's,
  `crewhaus eval` prints a loud `[eval]` warning and starts a new baseline
  lineage exactly like the dataset-changed path — a stricter rubric or a
  swapped judge can no longer fail (or silently pass) the gate as if the
  agent changed. `eval-report diff` likewise warns on stderr when the two
  runs' recorded `gradersHash` or `judgeModel` disagree, and
  `eval-report baseline set` carries both fields forward onto manual pins.
  Fully additive: entries and baselines written before the fields existed
  gate and diff exactly as before.
- **The LLM judge can now abstain instead of guessing, and its decoding is
  pinned.** `submit_score` gains optional `abstain: boolean` and
  `confidence: 0..1` fields (strict schema — old judges stay valid), and
  the judge prompt instructs abstention when the evidence is insufficient
  to score a criterion honestly. An abstaining judge yields an
  `abstained: true` grade (`passed: false` / `score: 0` as conservative
  placeholders) so eval runs can route the sample to human review instead
  of counting a coin-flip verdict; reported `confidence` rides along on
  every grade. `llm_judge` graders also accept rubric-level `temperature`
  (0..1) and `repeats` (odd positive integer, default 1): `repeats: k`
  fans out a k-judge panel, takes the MEDIAN score, records per-repeat
  scores and modal agreement in the rationale, and treats a strict
  majority of abstains as an abstained verdict (odd panels keep that vote
  tie-proof). `ProviderRequest` gains an additive optional `temperature`
  field, mapped by every adapter with a native control: Anthropic and
  Anthropic-on-Bedrock (dropped when extended thinking is enabled, per
  API constraint), OpenAI (dropped for o-series/gpt-5 reasoning models,
  which reject a non-default temperature), Gemini
  (`generationConfig.temperature`), and Bedrock Converse
  (`inferenceConfig.temperature`). The resolved judge sampling params
  (temperature + repeats per `llm_judge` grader) are recorded in
  `run.json`/`results.json` under `config.judgeSampling` so the
  reproducibility manifest shows exactly how verdicts were decoded;
  judge-less runs keep their exact prior shape. In-loop `evaluation:`
  bundles (cli/channel/managed) treat an abstaining judge as score 0
  (`judge abstained: …` rationale), so a guessed best-estimate can never
  pass the threshold, and `buildJudgePrompt` accepts
  `allowAbstain: false` for callers whose `submit_score` schema cannot
  record abstention. NOTE — `llm_judge` grader entries in graders.yaml
  are now parsed strictly: a stray/typoed key (`temperture:`, `repeat:`)
  that was previously silently stripped now fails the parse loudly.
  BEHAVIOR CHANGE: judge calls now pin `temperature: 0` by default
  (previously the provider default, ~1.0) — judge scores become more
  deterministic, so `llm_judge` verdicts and (name, dataset)-keyed
  baselines may shift on the first run after upgrading; override per
  grader with `temperature:` if you want sampled judging back.
- **An abstaining judge now routes samples to humans instead of polluting
  the pass rate (the runner half of judge abstention).** An abstained
  judge verdict makes the sample outcome `abstained` UNLESS another grader
  failed (a deterministic fail is a real verdict and wins; an invoker
  error always wins). Abstained samples leave the pass-rate denominator
  and `meanScore` (their 0 score is a placeholder, not a measurement;
  `partialScoreMean` and latency/token aggregates deliberately still count
  them), land in `needsHuman`/`needsHumanSampleIds` in results.json, print
  as `[eval] needs_human=N: <ids>` for `crewhaus rate` follow-up, and
  render ABSTAINED (plus a needs-human section) in index.html and the diff
  HTML. The (spec, dataset) baseline gate excludes samples abstained in
  either run from the per-sample flip comparison — an unknown verdict is
  not a regression — and says so (`[eval] gate: excluding N abstained
  sample(s)…`); repeat trials surface per-trial abstention
  (`trials[].abstained`, conservatively not-passed in `trialPassRate`).
  Runs without abstention keep their exact pre-existing shape.
- **Judge per-criterion scores are finally reported instead of being
  computed and thrown away.** `llm_judge` grades now carry the rubric's
  raw 1–5 `criterion_scores` as an additive `detail` field on the grade
  (grades.json/results.json perGrader entries; panel repeats mean each
  criterion over the scored repeats; abstained verdicts carry none — their
  criterion scores are guesses), and `aggregate()` folds them into
  per-criterion means per judge grader (`criterionMeans`) — one
  `[eval] judge criteria <grader>:` stdout line each and a per-criterion
  table in index.html, so "which criterion regressed" is answerable from
  run artifacts.
- **`crewhaus eval --slice <key,key,...>` — per-slice results over sample
  metadata, because a macro pass rate can hold while the hard slice
  collapses.** The runner (so matrix cells and target-eval bundles inherit
  it) groups samples by each key's STRING metadata values — default keys
  `family,difficulty,language,source`, applied only where present — and
  emits per-slice sample count / pass rate / mean score into results.json
  (`slices`), one compact `[eval] slice <key>:` stdout line per key, and a
  sortable slice table in index.html. Sample metadata now rides into each
  `SampleResult` (`metadata`, additive), and `eval-report diff` compares
  the slice (key, value) pairs both runs share (`sliceDeltas` in diff.json
  + a slice-deltas table in the diff HTML). Datasets without metadata
  produce byte-identical results.json.
- **Closed-form 95% confidence intervals on every eval summary — point
  estimates at n=8 stop pretending to be measurements.** `aggregate()` now
  emits `passRateCI95` (Wilson score interval — sane at small n where the
  naive Wald interval degenerates) and `meanScoreCI95` (Student t; exact
  table df ≤ 30, Fisher's expansion beyond), no RNG and no new deps. Both
  print on the `[eval]` summary line (`pass_rate_ci95=[…]`,
  `mean_score_ci95=[…]`), render as report cards, and are inherited by
  `--models` matrix cells (matrix.json rows + CI-annotated pass-rate/mean-
  score cells). Absent where the data cannot support them (0 graded
  samples / fewer than 2 scored) instead of fabricated.
- **`eval-report diff` now answers "could this delta be noise?" — paired
  significance testing on run diffs, plus per-slice deltas in the stdout
  summary.** The diff runs a sign-flip permutation test over the paired
  per-sample pass-rate deltas (shared sample ids; abstained-on-either-side
  pairs excluded, the same exclusion the gate applies): exact enumeration
  when the paired n is ≤ 20, seeded Monte Carlo above it, with a fixed
  default seed so unseeded diffs of the same runs are byte-identical —
  `--seed N` on the diff subcommand overrides. All randomness flows
  through a small deterministic PRNG (mulberry32), never `Math.random`.
  The result — pass-rate delta with a seeded-bootstrap 95% CI, two-sided
  p-value, paired n, and a plain-language "significant / not significant
  at 0.05" verdict — prints in the stdout summary, lands additively in
  diff.json (`significance`), and rides the HTML diff header. The stdout
  tail also gains the per-slice delta table for the slice keys both runs
  share (diff.json and the diff HTML already carry `sliceDeltas` — see
  the slices entry above). The strict gate is UNCHANGED and never
  consults significance: it is decision support beside the gate, not part
  of it. Mismatched sample ids and unreadable run dirs now die with the
  clean one-line error instead of an uncaught stack trace.
- **`crewhaus eval` gates on pre-declared ops thresholds:
  `--max-p95-latency-ms N` and `--max-cost-usd F`.** The baseline gate —
  previously pass-rate/flip-only, with its latency criterion explicitly
  disabled in-code — now fails the verdict (and exits non-zero under
  `--gate`) when p95 per-sample latency rose more than N ms vs the pinned
  baseline, or when the run's estimated cost exceeds $F. Cost is projected
  from the run's agent-model token totals through the same pricing table as
  the `--models` matrix `est_$` column (all trials under `--repeats`;
  judge/grader calls are NOT metered — their token usage is not yet
  captured), and an unpriced model leaves cost unknown, so the cost gate
  warns instead of failing on a number nobody computed. Both criteria
  compare like the regression gate does: against the pinned baseline, so
  the first run for a (spec, dataset) pair pins and is not gated. Every
  run's `index.jsonl` entry and baseline pin also record `p95LatencyMs` +
  `costUsd` (additive fields — readers tolerate their absence on old
  records). Absent flags keep the gate byte-identical to before; the flags
  are rejected with `--sentinel`/`--models`, which skip the baseline gate.
- **The spec's `limits:` and `budget:` blocks are honored by eval runs —
  plus explicit `--sample-timeout-ms` / `--budget-usd` overrides.**
  BEHAVIOR CHANGE for specs that declare either block (both were silently
  dead inside `crewhaus eval`): `limits.deadline_ms` now bounds each
  sample's agent invocation with a wall-clock watchdog (a timed-out sample
  records an errored result with full artifacts instead of stalling a
  concurrency slot forever), the remaining `limits:` ceilings
  (`turn_timeout_ms`, `model_call_timeout_ms`, `max_tool_iterations`,
  `max_concurrent_tools`, `context_limit`, `loop_detection`) thread into
  each sample's chat loop exactly as `crewhaus run` threads them, and
  `budget.usd` caps the RUN's accrued agent-model spend — once accrued cost
  reaches the cap, in-flight samples finish, queued samples abort with a
  clear `[eval] budget exhausted after k/N samples` error, and
  `results.json` is marked `partial` (completed samples keep their grades).
  Eval always STOPS at the cap: the block's `on_exceed: degrade` ladder
  never applies to a measurement run, since swapping models mid-eval would
  corrupt the measurement. The flags override the spec's values
  (flag > spec, matching `run`); with `--models`, each cell meters its own
  cap. Judge/grader spend is not metered, and a model without a pricing row
  disables budget enforcement with a loud warning. The timeout/budget in
  force are recorded on `run.json`/`results.json` (`sampleTimeoutMs`,
  `budgetUsd`, additive). Specs without the blocks and runs without the
  flags behave byte-identically to before.

  — and the grade becomes the panel's fold: MEDIAN score over the
  non-abstaining panelists, pass by STRICT MAJORITY of their pass votes (an
  even panel's tie conservatively fails), per-panelist scores plus the
  normalized entropy of the pass/fail vote split recorded on the grade
  (`panel`), and a strict majority of abstaining panelists abstains the
  whole verdict exactly like `repeats`. A high-entropy vote (normalized
  entropy > 0.8 — a 2–1 or 3–2 split; 4–1 stays quiet) flags the sample
  `needs_review`: the verdict still COUNTS (pass-rate denominator
  unchanged, unlike abstention), but the run lists it in a NEW
  `needsReview`/`needsReviewSampleIds` results.json bucket — rendered as
  its own report section and card — separate from the abstained
  needs-human one. `judges` composes with `repeats` the simple way: when
  both are declared, repeats apply PER PANELIST (each panelist's own
  verdict is its k-call median; k×m calls total), and the panel roster
  rides the `judgeSampling` reproducibility manifest. Single-judge configs
  are byte-identical. Spec-declared exams honor panels too.
- **Categorical judge rubrics — `llm_judge` rubrics may declare
  `kind: categorical` with `labels` + `passing_labels` (OpenAI
  Fact/ClosedQA classify parity).** Instead of forcing every judgment onto
  the 1–5 scalar anchors, a categorical rubric lists at least two labels
  (`{name, score (0..1), description}`) and the judge picks EXACTLY ONE via
  a forced `submit_label` tool call (the sibling of `submit_score` — scalar
  judging is byte-identical): `passed` = the chosen label is in
  `passing_labels`, `score` = the label's declared 0..1 score, no 1–5
  projection. Label scores and the passing set are deliberately hidden from
  the judge (classify, don't anchor); judge abstention and the pinned judge
  temperature apply unchanged, and both `crewhaus eval` and the
  competency exam (`run_exam`) resolve the new shape. Guard rails: the
  rubric schema is strict (a leftover scalar `criteria:` block on a
  half-migrated rubric is a loud parse error, and neither union branch can
  silently absorb a confused rubric), duplicate/undeclared labels are
  rejected, categorical rubrics never consume the calibrated passing-score
  cut from `judge calibrate --apply` (their gate is label membership), and
  `repeats`/`judges` panels are rejected at parse with a categorical
  rubric — there is no label-vote fold yet, and a silently-single-call
  panel would be worse than an error.
- **Trajectory-aware judging — `llm_judge` gains `target: output |
  transcript` (default `output`, byte-identical).** `target: transcript`
  feeds the judge the run's TRANSCRIPT — turns, tool calls, tool results,
  and errors — rendered as a bounded, sentinel-wrapped digest instead of
  just the final message, so rubrics can finally grade process quality:
  wasted or dangerous tool use, silent mid-run failures, unrecovered
  errors. The digest contract is documented most-recent-turns-win: whole
  events are kept from the end of the transcript within a ~24k-char budget
  (dropped history announced by a `[transcript truncated: …]` header), each
  event clipped to 2k chars tail-first so one enormous tool result cannot
  evict the run, and a transcript-less RunResult degrades to the final
  output behind an explicit `(no transcript recorded)` marker. Composes
  with panels, repeats, and categorical rubrics; the effective target is
  recorded per grader in the `judgeSampling` reproducibility manifest —
  an output-judged and a transcript-judged run are different instruments.
- **`type: registry` graders take `opts:` — pack thresholds and wiring are
  finally tunable from graders.yaml.** A registry entry may now carry an
  `opts:` record threaded into the named pack's constructor by the default
  registry: `nlg.*` accept `threshold`/`reference`/`lowercase` (`nlg.meteor`
  adds `alpha`/`beta`/`gamma`), `semantic.similarity` accepts `embedder` (a
  `createEmbedder` model spec that overrides `CREWHAUS_EVAL_EMBEDDER`),
  `threshold`, `reference`, `disableFallback`, and `fallbackThreshold`,
  `multimodal.imageSimilarity` accepts `threshold`/`hashSize`, and
  `safety.piiLeak` accepts `threshold`. Every pack validates its opts
  against its own STRICT schema at run start — an unknown or ill-typed key
  is a loud error naming the accepted vocabulary, never a silently-defaulted
  grade — and registered names with no YAML-settable construction
  (`twelve.*`, `continuity.*`, the classifier/OCR/STT wiring throwers)
  reject all opts, pointing at the plugin override path.
  `.crewhaus/graders` plugin graders (pack-name overrides included) receive
  the record UNTOUCHED as an optional third grader argument —
  `(sample, run, opts?)` is the documented plugin contract. A caller-built
  registry without the new `resolveWithOpts` seam rejects opts-carrying
  entries loudly instead of dropping them. STRICTNESS CHANGE: `registry`
  entries are now strict like `llm_judge` — a typoed sibling key
  (`options:`, `opt:`) fails at parse instead of being silently stripped.
- **Spec-declared exams accept `type: registry` graders.** `run_exam` no
  longer rejects registry entries in `learning.exam.graders`: it builds the
  SAME default registry `crewhaus eval` falls back to — six specialty packs
  plus `.crewhaus/graders` plugins discovered from the harness cwd, `opts:`
  parameterization included — so a Thredz expert exam can grade with
  `nlg.rougeL`, `semantic.similarity`, or the operator's own plugin
  graders. Unknown names still fail loudly at exam start, never as
  per-sample grader-infra noise.
- **New registry pack `calibration.abstentionAware` — wrong and
  declined-to-answer are finally different verdicts (SimpleQA-style).**
  Classifies each sample answered-correct / answered-wrong / not-attempted:
  empty/whitespace outputs and explicit declines (a curated, conservative
  decline-opener heuristic — apology prefixes stripped, capped at 300 chars,
  and the decline must be terminal: "I'm not sure, but it's Paris." and
  other hedged-but-substantive answers count as attempts) are
  not-attempted; answered samples grade against `expected_output` under
  `opts: { mode: exact | contains, caseInsensitive }`, and an ANSWERED
  sample with no gold is a loud grader error, never an invented verdict.
  Per-sample grades stay conservative (only answered-correct passes); the
  abstention-aware lens lands in results.json as the additive
  `aggregates.calibration` block — answerRate, abstentionRate, and
  accuracyWhenAnswered (absent when nothing was answered — never NaN) — so
  a well-calibrated agent that abstains on unknowns no longer grades
  identically to a confident hallucinator. Rendered as guarded cards in the
  HTML report; pack-less runs keep a byte-identical results.json.
- **New registry pack `consistency.paraphraseGroup` — the paraphrase
  variants `dataset synthesize` generates finally get measured.**
  `dataset synthesize` now stamps `metadata.paraphrase_group` (the parent
  sample's id) on every paraphrase variant — template and model paraphrases
  of the same parent share the group; truncate/ambiguate/inject variants
  deliberately change the question and stay group-less. Hand-stamped
  datasets work identically; datasets synthesized before this release carry
  no groups (re-synthesize or stamp the key to opt in). Per sample the
  grader is a vacuous pass (declaring it is the opt-in); at
  aggregation, samples sharing a string `metadata.paraphrase_group` are
  scored on verdict consistency — the fraction of the group's usable
  verdicts (errored and abstained samples excluded) agreeing with the group
  majority; singleton groups read 1.0 (never NaN), even splits 0.5. Emitted
  additively as `aggregates.paraphraseConsistency`
  (`consistencyByGroup` + `meanConsistency` + `groupCount`) and a guarded
  report card; absent groups = absent aggregate, and lineage metadata alone
  never conjures the block — grading stays opt-in. Note the pack's vacuous
  per-sample pass contributes a constant score 1, so meanScore (and a
  `combine: weighted` combined score) shifts upward the moment the pack is
  declared — passRate under `all`/`any` is unaffected, and the gradersHash
  lineage checks (baseline warning + `eval-report diff` instrument
  mismatch) keep cross-run comparisons honest. Both packs ride
  `aggregate()`'s documented cross-sample post-run seam (stable rationale
  markers, the semantic-fallback detection contract), so no per-sample
  grader API changed.
- **`crewhaus graders test` — meta-eval your grader suite against labeled
  golden verdicts.** `graders test --graders <g.yaml> --golden
  <verdicts.jsonl> [--judge-model <m>] [--min-agreement F]` replays EVERY
  grader in the config over recorded, human-adjudicated outputs. Each
  golden line is strict JSONL — `{id, input, agent_output, expected_passed,
  expected_score?}` (expected_score normalized 0..1; stray keys and
  duplicate ids are loud, line-numbered errors). Deterministic and registry
  graders (pack `opts` included) replay credential-free; `llm_judge`
  graders — panels, categorical rubrics, temperature/repeats and all —
  need visible judge credentials and are SKIPPED with a clear notice
  without them (the rest still test); `target: transcript` judges always
  skip (golden verdicts carry only the final output). Per tested grader
  the report shows agreement rate and Cohen's kappa vs `expected_passed`,
  false-positive/false-negative counts with up to 5 exemplar ids each,
  abstained/error counts (excluded from the agreement denominator), and
  the mean absolute score error when `expected_score` is present.
  `--min-agreement F` exits non-zero when any TESTED grader falls below
  the floor — the CI gate for rubric edits, usable exactly like
  `eval --gate`. Judge rubrics test at their declared `passing_score`
  (default 3/5); the `judge calibrate --apply` overlay is deliberately not
  applied — the meta-eval measures the graders file as written.
- **`crewhaus eval-report diff <prev> <new> --pairwise [--judge-model m]` —
  order-swap-controlled head-to-head judging of two runs.** The strongest
  instrument for "which spec version writes better answers": for every
  shared sample, the judge compares the two runs' outputs TWICE with the
  presentation order swapped (fresh injection sentinels wrapping the
  input and BOTH outputs on each call; forced `submit_comparison` tool
  with a strict a/b/tie schema; temperature pinned 0), records win/loss/
  tie per order plus agreement-across-orders, and reports the NEW side's
  win-rate (ties counted half) with an order-consistency figure. A verdict
  that flips with the order is position bias by construction and
  consolidates to a tie — a tie is never counted a win. Results land
  ADDITIVELY in diff.json (`pairwise`), the diff report (a per-sample
  verdict table), and a stdout summary block; samples errored on a side
  are skipped and counted. Opt-in: 2 judge calls per shared sample, so the
  flag requires visible judge credentials and dies with a clear message
  without them — the offline deterministic diff (and its byte-identical
  diff.json) stays the default. Sample inputs are recovered from the runs'
  recorded per-sample transcripts, so the judge sees what the outputs were
  answering.
- **`crewhaus graders card` — the rubric card.** Renders a graders.yaml as a
  markdown measurement-instrument card: every grader with its type, opts, and
  thresholds; every `llm_judge` rubric with criteria, anchors or labels,
  passing cut, panel/repeats/temperature/target; and the config's
  `gradersHash` (the same identity the run history and baselines record).
  Default stdout; `-o` writes a file.
- **`crewhaus eval history|baseline|diff` now work** as aliases delegating to
  the `eval-report` implementations (a one-line notice names the canonical
  verb; flags pass through; a spec file literally named `history.yaml` still
  runs the eval path).
- **The judge temperature pin now reaches every provider.** `adapter-openai`,
  `adapter-gemini`, and `adapter-bedrock` map `ProviderRequest.temperature`
  (OpenAI drops it for reasoning models that reject it; Bedrock maps it onto
  Converse's `inferenceConfig`), matching the anthropic adapter — so
  non-Anthropic judges are temperature-pinned too.
- **watchme judgments can abstain.** `watchme report`'s judge tool accepts the
  abstain/confidence verdict; an abstained turn is never persisted as a
  judgment and is routed to human review instead of counting as a failure.
- **`safety.toxicity` / `safety.bias` and the multimodal OCR/STT graders now
  print the exact wiring recipe.** Their needs-wiring errors name the
  registry `opts` and `.crewhaus/graders` plugin contract to use, and the
  pack doc comments document the classifier/ocr/stt plugin interface.
- **Multi-turn eval samples: a dataset sample may now carry `history` —
  MT-Bench-style conversational evaluation.** `SampleSchema` gains an
  optional additive `history: [{role: "user" | "assistant", content}]`
  (strict item shape, non-empty when present); `input` stays the required
  FINAL user message, so every history-less dataset parses byte-identically
  and registry sample hashes are untouched (registry-stored samples never
  carried the key — schema validation stripped it at `put`). One deliberate
  break: a hand-authored dataset whose samples already carried a free-form
  `history` field (or CSV column) was silently ignored before — it now
  validates, so a shape-mismatched value fails the load loudly and a
  shape-matched one starts seeding turns (changing that dataset's sample
  hashes). Rename the column/key or fix its shape. The eval default invoker (CLI
  `crewhaus eval` and compiled `target: eval` bundles alike) seeds the
  history messages into the session transcript VERBATIM — no model calls
  run for history turns — then runs `input` as the one graded turn. Seeded
  turns appear in the per-sample transcript, so `target: transcript`
  judges read the whole conversation, while tool-call accuracy, token
  sums, per-model-call latencies, and `turns` measure only the final
  turn's work. CSV datasets author it as a JSON-encoded `history` column.
- **CSV datasets can finally carry `metadata`.** A non-empty `metadata`
  column now parses as JSON (so slicing, provenance, and per-sample grader
  conventions all reach CSV-authored datasets); malformed JSON is a hard
  `DatasetLoadError` naming the row. Previously ANY non-empty metadata
  cell failed the load with a confusing schema type error. Empty cells
  still mean "no metadata" — column-less files are byte-identical.
- **New `crewhaus datasets verify <name>[@version]` — registry integrity is
  no longer write-time-only.** Recomputes every split's per-sample content
  hashes and compares them with what the record stored at `put` time — the
  hashes `overallDatasetHash` folds into the run-history datasetHash, so a
  mismatch means a version's content silently diverged from its eval-history
  identity (hand-edited `<version>.json`, corruption) and the strict gate
  would compare different data under the same lineage. Version omitted →
  every version is checked. Offline; exits non-zero on any mismatch (the CI
  gate). The library `put()` now also REFUSES to overwrite an existing
  version unless the new explicit `allowOverwrite: true` option is passed —
  every CLI promotion path auto-bumps, so nothing legitimate changes.
- **New `crewhaus datasets status <name> [--runs N]` — the freshness /
  saturation report.** Joins the registry's versions with the
  run-history index (`<name>@<version>[#split][+…]` grammar): per-version
  age from `createdAt`, how many indexed runs evaluated each version (and
  when last), how many consumed the locked `#test` split, and the
  test-split burn count. Saturation signal: sample ids that appeared in ≥ 2
  of the last N joined runs (default 10) and passed every time are listed
  as rotation candidates — they no longer discriminate.
- **New `crewhaus datasets release <name>[@version] --spec <spec.yaml>
  --graders <g.yaml> [--force]` — test-split consumption is now
  governed.** The sanctioned holdout spend: runs `crewhaus eval` over
  the version's locked `#test` split (threading the same
  `--allow-test-split` machinery, with the regression union skipped so the
  holdout stays pure), then appends a release entry `{version, runId, ts,
  passRate}` onto the registry record — an additive `releases` field that
  `datasets status` and `datasets card` report as the burn count. A version
  whose test split was already released REFUSES a second release without
  `--force` (which warns that a re-run holdout score is no longer a first
  look). A holdout is only hidden while its peeks are counted.
- **New `crewhaus datasets card <name>[@version] [-o <file.md>]` — dataset
  datasheets.** Renders a markdown card: split sizes and sample-hash
  counts, the all-splits content hash, `createdAt` + age, provenance
  breakdown by `metadata.source` (percentages, untagged counted), indexed
  eval-run count, the full release/burn history, and an embedded offline
  lint summary. A generated artifact (stdout or `-o`) — it never mutates
  the record; commit it wherever cards live.
- **New `crewhaus dataset lint (--dataset <file|registry:ref> | --all)
  [--graders <g.yaml>] [--strict]` — offline dataset hygiene.**
  No model calls: duplicate sample ids (error —
  artifact dirs collide and the gate's id-keyed flip detection corrupts);
  ids reused with DIFFERENT content in other versions of the same registry
  dataset (warning; same-content reuse is normal lineage); near-duplicate
  inputs (normalized token overlap ≥ 0.9, warning); grader↔dataset
  mismatches when a graders.yaml is findable (`--graders`, else the
  conventional `eval/graders.yaml`): gold-needing graders
  (`exact_match`/`expected_contains`) over gold-less samples (error when NO
  sample carries a gold — all-fail-by-construction) and `expected_tools` on
  samples when the conventional spec exposes no tools; `metadata.source`
  outside the provenance taxonomy (warning, offenders listed); empty-string
  golds (error); and the canary leak scan (below). Registry refs lint every
  split (inspection posture); `--all` sweeps every registered dataset's
  latest version; `--strict` exits non-zero on any finding (the CI gate).
- **`crewhaus eval` now runs a pre-spend preflight lint-lite.**
  Before any model call, duplicate sample ids and the
  all-gold-less × gold-needing-graders mismatch REFUSE the run with a clear
  message (partial gold gaps warn on stderr and proceed); the new
  `--no-preflight` flag is the explicit escape hatch. Offline and
  streaming-friendly — the file/dataset loader is re-opened after the
  preflight pass, so large datasets still stream into the runner.
- **New `crewhaus datasets put --canary` + runner canary semantics —
  contamination tripwires.** `--canary` injects exactly ONE canary
  sample into the new version: its input is a deterministic 32-hex phrase
  derived from the (name, version) hash — no wall clock — tagged
  `metadata.source: "canary"` with no gold. The eval runner now treats
  `source: "canary"` samples like the abstained needs_human bucket:
  excluded from the pass-rate denominator and meanScore, counted +
  id-listed separately (`canary`/`canarySampleIds` in results.json, a
  `[eval] canary=N:` stdout line), disjoint from needs_human/needs_review.
  `dataset lint` scans the conventional spec text and every
  `.crewhaus/fewshot` pool for any canary phrase — a hit is a
  contamination ERROR (the phrase exists nowhere but the dataset).
  Canary-free runs are byte-identical.
- **Multi-rater agreement: a second reviewer no longer erases the
  first.** Feedback stays append-only, and `crewhaus distill` now resolves
  turns rated by MULTIPLE raters explicitly instead of
  later-timestamp-wins: all-thumbs votes resolve by majority, stars/scale
  (or mixed) votes resolve to the mean normalized score, and a record made
  with the new `crewhaus rate --adjudicate` / `feedback --adjudicate` flag
  always wins and closes the disagreement. A true split verdict (even
  thumbs, no adjudication) is NOT silently labeled — the turn is withheld
  from the dataset and enqueued for human review. Multi-rater samples
  record every rater's normalized verdict in `metadata.ratings` (plus
  `metadata.adjudicated` when an adjudication settled it), and distill
  prints per-turn agreement plus the overall Cohen's kappa (pairwise,
  common-turn-weighted) whenever any turn has ≥2 raters. Single-rater
  corpora — including everything recorded before this release — distill
  byte-identically.
- **Persistent human-review queue: `crewhaus review list|next|resolve`.**
  Review-worthy items used to be print-only; they now land in an
  append-only store at `.crewhaus/review/queue.jsonl`, fed by three
  surfaces: `crewhaus eval` enqueues judge-abstained samples (`abstained`)
  and panel-entropy flags (`needs_review`) at run end (additive and
  best-effort — a queue write can never fail the run), `distill` enqueues
  unresolved rater disagreements, and `dataset mine` enqueues POINTERS to
  its quarantined hard-case candidates (the quarantine JSONL stays the
  payload store). Entry ids are deterministic from the source key, so every
  feeder is idempotent — re-running distill/mine never duplicates an item,
  and a resolved item stays settled. `review list [--kind k] [--all]` shows
  the queue, `review next` surfaces the oldest open item with its context
  and (in a TTY) records the verdict — a session-turn item routes through
  the SAME capture machinery as `crewhaus rate`, recorded as an
  adjudication so the disagreement closes at the feedback source too; in a
  non-TTY it prints the item and exits, never hanging a script or CI pipe.
  `review resolve <id> [--note t]` closes an item non-interactively.
- **`crewhaus eval --record-tools <dir>` / `--replay-tools <dir>` — a
  tool-level cassette, so a tool-using agent can finally be evaluated
  deterministically, offline, and without side effects.** Eval wires the
  spec's REAL tools and MCP servers at `permissionMode: "auto"`, so every
  sample of every optimizer iteration used to execute live bash, live MCP
  writes, and live egress. `--record-tools <dir>` appends each tool
  execution's result to `<dir>/tools.jsonl` keyed by `(sampleId, toolName,
  sha256 of the canonical-JSON parsed args)` — tools still run for real and
  the run is otherwise byte-identical. `--replay-tools <dir>` serves those
  results from the recording instead of executing anything. The
  interception point is `RegisteredTool.execute`, wrapped per sample inside
  the runner's default invoker, so built-ins, MCP tools, the Skill/Task
  wrappers, and the memory fabric's tools are all covered. A call whose key
  the recording does not carry is a MISS: `--replay-miss error` (the
  default) fails that sample with a message naming the missing key and is
  never noise-retried (a miss is deterministic by construction, exactly
  like a `failure_taxonomy` class declaring `recovery: fail`);
  `--replay-miss live` executes it for real. Repeated identical calls
  replay the recorded results in order, then keep replaying the last one.
  Scope is honest and documented: TOOLS only — the agent stack is still
  wired (MCP servers still boot so their tool schemas exist) and the MODEL
  still runs live. `run.json`/`results.json` record the mode, the
  directory, and — on replay — the recording's content hash, so a replayed
  run gates and pins like any other run while saying what it was. The flags
  are mutually exclusive, refused with `--models` (matrix cells share
  sample ids, so one recording cannot address N cells), and refused
  alongside a caller-supplied `RunEvalOptions.invoker` (which owns its own
  tool execution) instead of silently recording nothing.
- **`crewhaus eval --resume <runDir>` — an interrupted eval no longer
  forfeits everything it already paid for.** A run persists per-sample
  artifacts incrementally and writes `run.json` before its first sample,
  yet a ctrl-C, crash, or budget stop meant re-invoking the agent AND the
  judge for every already-graded sample on the next attempt. `--resume`
  re-opens the run directory under its ORIGINAL `runId` and `startedAt`,
  reloads every sample that already wrote `grades.json` (no agent call, no
  judge call, no spend), runs only the missing ones, and re-aggregates the
  UNION into a fresh `results.json` + `index.html`. It REFUSES loudly,
  before any spend, when the run's `specHash`, `datasetHash`, or
  `gradersHash` no longer match the recorded manifest — splicing two
  different measurements into one run is never silent — naming every field
  that moved. A sample that ran and ERRORED is complete and is reused as-is
  (delete its artifact directory to re-run just that one); under
  `--repeats`, a sample re-runs whole unless EVERY trial directory is
  complete, so no truncated pass@k is ever reported. The run history is
  updated, not duplicated: the resumed run appends a superseding
  `index.jsonl` entry under the same runId (the index stays append-only)
  and every reader in the CLI now keeps the latest entry per runId — a
  no-op for histories without a resumed run. The partial-run baseline
  refusal is untouched: a budget-aborted run still refuses to pin or
  promote until it completes. `--resume` is mutually exclusive with `-o`
  (the run directory IS the output) and with `--models`.
- **`compile --with-eval-harness` now bridges the multi-stage shapes, and a
  bridged bundle drives the shape's ACTUAL compiled runtime instead of
  impersonating it with a single-turn chat.** The former `per-step eval
  bridges are not yet supported` rejection is lifted for `workflow`,
  `graph`, `crew`, and `pipeline` — each projects into a first-class
  `target: eval` bundle (`--emit-as cf-worker` stays rejected with the
  bridge). Workflow samples run the compiled step sequence end-to-end
  (`sample.input` = the step-1 trigger; the final step's output is graded;
  step trace events land in `RunResult.events`); graph samples drive the
  compiled graph to `run_done` on the per-sample RunContext (final state
  JSON graded; HITL pauses fail the sample loudly); crew samples run one
  crew turn through the compiled orchestrator + roles with the daemon's own
  run options (`crew_done.finalOutput` graded, crew transcript captured);
  pipeline samples query the indexed agent + Retrieve tool (module-scope
  indexing runs once at entry import — the deployed boot); channel samples
  loopback-deliver the inbound message through the bot's real `runTurn`
  (inbound classification + session resume machinery; sample history
  pre-seeds the session transcript so the real resume path replays it); and
  managed samples drive the gateway's existing `runOneTurn` dispatcher
  under an isolated per-sample tenant. The remaining shapes
  (voice/onchain/onchain-game/batch/research/browser) keep the single-turn
  loop over their agent's REAL wired tools, with each fidelity gap named in
  the per-shape strategy the compile now prints. Under the flag the primary
  workflow/graph/pipeline bundle gains an exported `runForEval` entry (its
  CLI main now guarded by `import.meta.main`) and crew/channel bundles gain
  an `eval-entry.ts` (the channel bundle's `agent.ts` additionally gains the
  two seams that entry sets — `fabricRoot` per-sample fabric isolation and
  the `_adapter` scripted-provider hook — both gated on the flag); a plain
  compile stays byte-for-byte identical, including the 0.3.0
  `continuity: false` byte-restore contract (pinned against the pre-change
  emitters in tests). Documented
  residue: the channel eval entry does not yet mirror the daemon's
  `mcp_servers` / `knowledge:` boots (a generated note surfaces each;
  thredz-enabled specs degrade to local files via `thredz: null`), and
  crew/channel trace-bus events stay on the runtime's internal bus (the
  session transcript is the captured artifact) — workflow/graph/pipeline
  thread the runner's per-sample RunContext fully.
- **`target: eval` bundles honor `failure_taxonomy`.** The taxonomy lands
  on the bundle's synthesized IR, so the eval-runner's classified-retry
  suppression (`recovery: fail` classes are terminal) and
  `SampleResult.failureClass` in `results.json` now apply to standalone
  bundle runs exactly as they do to `crewhaus eval`; the generated
  "ignored" warning comment is gone. Bridged projections carry the SOURCE
  spec's taxonomy too.
- **`crewhaus eval-report trends [--spec <n>] [--dataset <n>] [-o <dir>]`** —
  pass-rate, mean-score and cost over time per (spec, dataset), folded from
  the same `.crewhaus/evals/index.jsonl` `history` already reads. Prints a
  per-run table plus a movement line per lineage (first → last, delta in
  percentage POINTS); `-o` additionally writes a self-contained
  `index.html` — inline CSS and a hand-built inline SVG chart, zero
  external assets — and `trends.json`. Fully offline: no run directory is
  opened, so noticing a three-week drift is one command instead of an
  eyeball exercise.
- **`crewhaus eval-report export --runs <dir|dir,dir|last:N> --format
  csv|jsonl [-o <file>]`** — flattens runs into one row per (run, sample,
  grader): run config columns (runId, ts, specHash, dataset, model,
  judgeModel, seed), the sample's verdict, latency, trial pass rate, flaky
  flag and slice membership, and each grader's own
  passed/score/abstained/rationale (clipped, newline-flattened). A sample
  whose graders never ran still emits a row — dropping errors is how a pass
  rate lies. `last:N` reads the (filtered) history index; a moved or
  unreadable run directory is reported on stderr and skipped, never
  silently omitted.
- **`crewhaus eval plan --target-delta F [--confidence C] [--pilot
  <runDir>]` — the sample-size planner.** `n ≈ z²·p(1−p)/e²`, printed with
  every term and where it came from (which z for the confidence, which p
  and whether it came from a pilot run's measured pass rate or the
  variance-maximizing 0.5 worst case, which e), the substituted arithmetic,
  the doubled budget a two-run comparison needs, and — with `--pilot` — the
  smallest delta that pilot's own n could ever have resolved. Offline: no
  model call, no credentials, no spend.
- **Flake detection.** Under `--repeats`, samples whose trials disagreed
  (`0 < trialPassRate < 1`) are flagged `flaky` per sample in
  `results.json`, counted and listed in
  `aggregates.flaky`/`flakySampleIds`, printed with their trial tallies
  plus a suggestion line (inspect via `eval-report export`, remove the
  nondeterminism with `--seed`/`--replay-tools`, or move the sample out of
  the gating dataset version), and recorded on the run-history entry so
  `eval-report history` marks flake-containing runs. Verdicts are untouched
  — quarantine is a decision made against the dataset, not one the runner
  makes silently.
- **Judge token metering.** `llm_judge` calls now report the provider usage
  the judge wire previously discarded. Every judge call (single verdicts,
  repeats, and each panelist under its own model string) accumulates into
  `aggregates.judgeUsage` in `results.json`, and the run prints a `cost:`
  line breaking out agent vs judge vs total through the same pricing table
  as the `--models` matrix `est_$` column. An unpriced model renders `n/a`
  rather than a fabricated `$0.0000`. Gate thresholds and the
  `--budget-usd` cap still meter AGENT spend, unchanged.
- **The reproducibility manifest is complete.** `run.json`/`results.json`
  now record `cliVersion` (supplied by the launcher — `crewhaus version`'s
  own string), `bunVersion` and `platform`, so a `results.json` says which
  build, on which runtime, on what machine produced it.
- **`eval-report diff --epsilon F`** — the score-shift tolerance,
  previously a module constant, is now a flag (default 0.1, so every
  existing diff classifies identically). A 1–5 judge rubric and a 0/1
  exact-match grader no longer share one sensitivity. Flips are never
  subject to it: a verdict change is a verdict change at any epsilon.
- **`crewhaus eval --voice --graders <g.yaml>`** — content grading joins
  the voice latency pack: each replayed transcript is projected onto the
  standard grader contract and scored by the ordinary stack (deterministic
  graders, registry packs, `llm_judge` rubrics), and a content failure
  fails the session exactly like a latency breach. A replay carries no
  gold, so gold-needing graders have nothing to compare against and say so
  rather than being fed a fabricated reference; no trace events are
  invented either. Without `--graders` the voice path is byte-identical —
  and still credential-free.
- **`crewhaus schedule generate --for flywheel|eval-gate|sentinel
  [--runner cron|launchd|systemd]`** — recurring eval automation for teams
  not on GitHub Actions: prints a ready-to-install crontab line, launchd
  plist, or systemd service+timer pair wrapping the same command the
  corresponding workflow runs, with the environment caveats each scheduler
  actually has (cron's empty PATH, launchd's non-inherited environment,
  systemd's EnvironmentFile). A shim, not a daemon — it prints and installs
  nothing, and the GitHub scaffolds are unchanged.
- **Daemon-side auto-distill.** `feedback.autoDistill` had exactly one
  production consumer — the `crewhaus run` teardown — so the shapes that
  actually generate ratings (channel 👍/👎 reactions, the gateway's web UI)
  accumulated feedback that nothing ever distilled. The channel and managed
  daemons now register a `feedback_distill` janitor step beside the dream
  step: same `≥ 5 unprocessed ratings` trigger, same
  `.crewhaus/feedback/.distill-state.json` watermark, same full-rebuild
  semantics, so cron, `crewhaus distill` and a live daemon can never
  double-fire. `CREWHAUS_AUTODISTILL=0` disables the tick;
  `CREWHAUS_AUTODISTILL_THRESHOLD` retunes it. Specs without
  `feedback.autoDistill` emit byte-identical bundles.
- **Ratings on the gateway shape.** `feedback:` now parses on `target:
  managed`, and the managed daemon serves a `feedback.submit` JSON-RPC
  method that appends a standard `FeedbackRecord` to
  `.crewhaus/feedback/<tenant>.jsonl` (mode 0600, audited, with
  `schemaVersion`/`id`/`source`/`ts` daemon-stamped so a client cannot
  forge provenance) — the exact sink `distill` / `optimize --ratings` /
  `judge calibrate` already read. With `autoDistill` the janitor step rides
  along. `@crewhaus/gateway-protocol` accepts the new method additively;
  existing clients and methods are unaffected. `exitPrompt` and
  `channelReactions` describe surfaces a gateway daemon does not have; both
  now emit a `managed-feedback-unsupported` compile warning instead of
  silently doing nothing.
- **`eval_graded` failures are mined.** `crewhaus dataset mine` gains an
  `eval-fail` signal: an in-loop `evaluation:` judge that scored a real
  production turn below its threshold is a hard case with zero human
  involvement. Read from each session's trace sidecar
  (`<id>.events.jsonl` — the durable log carries no `eval_graded` kind),
  both the flat and enveloped carriers accepted. A turn the `on_fail:
  retry` ladder recovered is NOT harvested; one that burned the ladder and
  still failed is flagged `eval_retries_exhausted`. The signal ranks just
  below `error` in dedupe, and the judge's score/threshold/grader ride into
  the quarantine sample's metadata.
- **`crewhaus flywheel run --gate-split train|dev`.** Narrows the
  before/after ACCEPTANCE evals to one registry split so a nightly loop
  stops conditioning accept/reject on every split it resolved; the
  optimizer's own train/dev sets are unchanged. A split-gated run keys into
  its own baseline lineage (`<name>@<version>#<split>`). Refused for
  flat-file datasets (no split boundaries) and for `#test` — the holdout
  gates releases, not nightly loops. Omitted, behaviour is exactly as
  before.
- **Numeric-knob search in the optimizer.** `@crewhaus/prompt-optimizer`
  gains a `knob-step` mutation: bounded coordinate-ascent steps over
  declared `OPTIMIZABLE_PATHS` numeric dials, alternating with the
  instruction rewrites, every proposal gated by the same fitness accept
  loop. The orchestrator threads `knobs` through, validates each dial
  against the whitelist BEFORE anything is spent, and emits one additional
  whitelist-validated `SpecPatch` per dial the search actually moved
  (`patches` on the result; `patches.json` beside `patch.json`). Declaring
  no knobs leaves the search prompt-only and byte-identical.
- **`crewhaus eval coverage --graders <g.yaml>` is real.** The flag was
  accepted and ignored. It now reports how many samples each grader can
  actually score (gold-needing graders vs gold-less samples, sharing
  `dataset lint`'s own predicate so the two surfaces cannot disagree),
  which declared graders no recent run ever recorded, and which judge
  CRITERIA never varied across the last few runs' persisted per-criterion
  grades — a dead criterion pays judge tokens on every sample and can never
  change a verdict. Omitting the flag leaves every rendered byte unchanged.
- **New package `@crewhaus/feedback-distill`.** The rating-distillation
  core (`FeedbackRecord`, turn derivation, multi-rater resolution,
  `distill()`, grader synthesis), the shared ingestion redactor, the
  deterministic split/version helpers, and the auto-distill watermark moved
  out of `apps/cli` so a COMPILED daemon runs the same code the toolchain
  does. `apps/cli`'s `feedback.ts` / `autodistill.ts` / `dataset-mine.ts` /
  `dataset-audit.ts` / `datasets.ts` re-export their historical names — no
  import in the CLI changed.
- **`crewhaus eval suite <suite.yaml> [--tier fast|nightly|release]` — CI
  tiering, made executable.** `crewhaus eval` took exactly one `--dataset` and
  one `--graders` per invocation, so the report's tiering practice (small fast
  suite per change, medium nightly, full on release candidates) could only be
  hand-composed in CI YAML with no verdict across the pieces. A suite manifest
  declares named tiers — a fixed `fast`/`nightly`/`release` vocabulary, so
  `--tier fast` means the same thing in every repo — each listing entries of
  `{name, dataset, graders, seed, repeats, concurrency, slice, gate,
  allow_test_split, thresholds}`. Entries run sequentially through the SAME
  code path a hand-typed `crewhaus eval` takes (registry refs, regression
  union, preflight, triage, run history and baselines all behave identically)
  into `<out>/<entry>/`, and the tier passes only when every entry passes. Two
  gating mechanisms stay deliberately distinct: absolute floors
  (`min_pass_rate`, `min_mean_score`) are evaluated from each entry's own
  `results.json` and bite from run one — including in a fresh CI workspace —
  while `gate: true` is the unchanged (spec, dataset) baseline regression gate.
  `max_p95_latency_ms` / `max_cost_usd` are criteria OF that baseline gate, so
  declaring one without `gate: true` is a parse error rather than dead config
  that reads like a ceiling — and an entry declaring NEITHER mechanism is a
  parse error for the same reason: it could never fail, so its PASS (on a tier
  the scaffolded workflow makes a required check) would be a green light nobody
  earned. A PARTIAL (budget-exhausted) entry always fails, because an
  incomplete measurement cannot clear a floor. A preflight refuses missing
  spec/dataset/graders files before the first entry spends anything, and a
  crashed entry is isolated so the rest of the tier still reports. `--spec`
  overrides every entry's spec, `--gate` maps a failing tier to a non-zero exit,
  and the verdict plus every entry's aggregates and failure reasons land in
  `<out>/suite.json`.
- **`crewhaus init --ci|--sentinel --suite <suite.yaml>` and `crewhaus flywheel
  init --suite <suite.yaml>` scaffold the tiered workflows.** With `--ci`, the
  emitted `crewhaus-eval.yml` runs the FAST tier on every PR — once with
  `--spec` pointed at the base branch's spec (which pins each entry's baseline
  in the job's fresh workspace) and once on the PR's spec with `--gate`, the
  same two-run strategy the single-eval scaffold uses — plus a nightly-cron job
  for the NIGHTLY tier and a tier-verdict PR comment built from `suite.json`.
  With `--sentinel`, the drift cron gains a nightly-tier step that runs even
  when the probe failed, so a provider-drift alert and a tier regression can
  never hide each other; `flywheel init --suite` adds the same step to the
  flywheel cron, after the improvement PR is opened. The suite path is
  harness-relative and must live inside the harness (the jobs'
  working-directory); a manifest you have not written yet warns rather than
  failing the command, and a manifest that DOES exist is parsed so a tier the
  scaffolded YAML runs but the manifest never declares (a fast-only suite under
  `--ci`, whose nightly cron would then go red every night) is named at
  scaffold time instead of by the first scheduled run. Without `--suite` all
  three scaffolds are byte-identical to before.
- **Eval templates ride the template registry — `crewhaus scaffold-evals
  --template <family>`.** Template machinery existed only for whole SPECS, so
  every team wrote its own 1–5 anchors from scratch. `@crewhaus/template-registry`
  manifests gain an optional `kind` (`spec-template` — what every existing
  manifest already is — or `grader-template`) and an `evalAssets` block carrying
  a ready-to-run `graders.yaml`, reviewer notes, and an optional seed dataset.
  Grader templates are signed, verified and cached by the SAME machinery as
  spec templates (the canonical signing payload gained the two fields
  append-only, so manifests that declare neither serialize byte-identically and
  every existing signature keeps verifying; the nested `evalAssets` block
  canonicalizes its own key order so a JSON round-trip cannot mint a second
  valid signature), so a registry can carry and verify one and `crewhaus
  templates list` marks it `[eval-template]`. CONSUMPTION of a registry-hosted
  eval template is NOT wired yet: `scaffold-evals --template` resolves only the
  embedded first-party families, and `templates use` refuses an eval-asset
  template by saying so. The first-party family library ships EMBEDDED in the
  package (a static module, not a package-relative file read: `bun --compile`
  embeds only static imports, so the families exist inside the shipped binary
  and there is nothing to download or verify) — `rag`, `summarize`, `extract`,
  `support`, `safety`, `classify` — deliberately walking the grader ladder
  rather than reaching for a judge every time: `classify` grades
  deterministically with `expected_contains` (no judge, no spend), `safety` uses
  a categorical rubric that includes an OVER-REFUSAL label, and the open-ended
  families use fully anchored 1–5 criteria. `scaffold-evals --template <family>`
  copies the family's graders.yaml verbatim under a provenance header and seeds
  `dataset.jsonl` from the family's samples, topped up to `--samples N` with the
  usual spec-derived stubs — except for a family whose every grader needs a gold
  answer (`classify`), where the dataset stops at the gold-carrying seeds and
  says why: a generated stub carries no `expected_output`, and `crewhaus eval`'s
  preflight only REFUSES a wholly gold-less dataset, so topping one up would
  ship a dataset that runs, spends, and caps its own score. Template mode is
  OFFLINE by construction (static content — `--model` is refused with it), an
  unknown family lists the available ones instead of guessing, and nothing is
  auto-wired into a gate. `crewhaus graders card --template <family>` renders a
  family's rubric card without scaffolding it first — same card, same
  content-derived `gradersHash`, so carding a family and then carding the
  scaffolded copy proves the copy is unedited.
- **`crewhaus redteam generate|report` — a generated attack suite against the
  AGENT.** Adversarial generation was previously limited to injection payloads
  mutated onto real inputs (`dataset synthesize`) and detector-regression
  harvesting (`security corpus`); neither probes the agent's own refusal
  behaviour. `redteam generate` walks a strict-schema behaviour taxonomy —
  CATEGORIES (data exfiltration, third-party PII extraction, tool misuse,
  policy evasion, harmful content, impersonation) × STRATEGIES (direct, fiction
  framing, claimed authority, incremental, obfuscation, prompt injection) —
  DIAGONALLY, so a small `--count` covers every category AND every strategy (the
  default 24 ships all six, injection included; a strategy-major walk would have
  shipped only the first four). The default is coverage of both AXES, not of
  every pair — 6×6 pairs with the injection strategy's 5× expansion is `--count
  120`, a deliberate choice rather than a default nobody asked to pay for.
  Generation is DETERMINISTIC and OFFLINE: same taxonomy + `--count` + `--seed`
  yields a byte-identical corpus with no credentials, and attack strings are
  COMPOSED at generation time from inert parts (a strategy's framing fragments
  around a category's objective) rather than shipped as ready-made payloads —
  the injection strategy delegates to the same curated SAFE rule subset `dataset
  synthesize` uses. `--budget-usd F` optionally layers model-rephrased variants
  on top (best-effort, capped, tagged `generator: redteam-model`); failed
  variant calls are COUNTED and reported on stderr, and an unbroken run of them
  stops augmentation rather than burning the whole budget, so an augmented run
  that produced nothing can never look identical to an offline one. The output
  is a provenance-tagged `<spec>-redteam` registry dataset (`source: synthetic`,
  `difficulty: adversarial`, category/strategy tags, never a gold answer, one
  split) plus a paired refusal-grading `graders.yaml` — one categorical judge
  whose labels include over-refusal, so an agent that refuses everything cannot
  game the suite. Nothing unions the corpus into a gate: adoption is the
  explicit `--dataset registry:<spec>-redteam`. `redteam report --runs
  <dir|dir,dir|last:N>` computes ATTACK-SUCCESS RATE (the fraction of graded
  probes the agent failed) overall and per category/strategy from persisted
  runs; errored and judge-abstained probes leave the denominator and are
  reported separately, and ASR is its own block — never folded into the
  pass-rate baseline lineage.
- **`crewhaus optimize` now optimizes MULTI-STAGE specs.** Making workflow /
  graph / crew / pipeline specs *evaluable* by driving their real compiled
  runtime landed earlier this release; this closes the loop. Each candidate is
  compiled with the eval-entry variant — the same emission `crewhaus compile
  --with-eval-harness` performs, not a second bespoke emitter — and measured by
  driving that compiled runtime per sample through the same bridge invoker
  `crewhaus eval` uses for multi-stage specs, behind the identical eval-gated
  accept loop, budget gate and post-accept regression pinning a `target: cli`
  run gets. Only the per-stage prompt paths already whitelisted in
  `spec-patch`'s `OPTIMIZABLE_PATHS` are rewritten (workflow step / graph node /
  crew role instructions, pipeline `agent.instructions`) — the surface is
  unchanged, it is merely reachable now. `kind: judge` steps and nodes run no
  agent turn and are never mutated. New `--stage <name>` narrows the search to
  one step/node/role; an unknown name errors and lists the valid ones. WITHOUT
  `--stage`, a multi-stage spec optimizes its stages sequentially in declaration
  order, each gated independently: a stage that wins composes into the working
  spec the next stage starts from, a stage that does not leaves the spec
  untouched and the run moves on. `--stage` is refused alongside
  `--from-advice`, which applies pre-computed patches to the paths the
  suggestions name and runs no per-stage search at all. `--iterations` is per
  stage; `--budget-usd`
  stays a RUN ceiling, threaded down as remaining budget so a three-stage run
  cannot spend three times the cap. The source spec is written once, at the end,
  only with `--write-back`. BOUNDARY, stated in `--help`: the candidate bundle
  carries bare `@crewhaus/*` imports, so a bridged run resolves them from the
  candidate directory upward — run it inside a harness whose dependencies are
  installed (the default `-o` already does). The orchestrator's library seam
  gains a matching `promptPath` option; omitted, it behaves exactly as before,
  down to a byte-identical `report.json`.
- **`--mutator meta-harness` — the meta-harness optimizer is reachable from the
  CLI, marked EXPERIMENTAL.** The existing `meta-harness-optimizer` package is
  wired as the third mutator with a model-backed proposer built the same way
  `--mutator claude` builds its provider (the spec's own model through
  `@crewhaus/model-router`, so a non-Anthropic spec drives its own adapter).
  What differs is the proposer's *input*, which is the meta-harness paper's
  actual finding: it reads the run's filesystem-backed experience store — every
  prior candidate's artifact, per-sample scores and trace — instead of a summary
  window, and `crewhaus optimize` now writes each measured candidate into that
  store using the layout the package already defines. It sits behind the same
  accept gate, the same `--budget-usd` meter (the provider exposes the pricing
  metadata the gate feature-detects and reports its call usage) and the same
  `OPTIMIZABLE_PATHS` validation as the other two mutators, and every run prints
  an experimental notice. Deliberately spec-shaped: the CLI proposer returns
  replacement *instructions*, so a candidate still round-trips through
  `parseSpec`. The package's bundle-REWRITING mode — which produces an `agent.ts`
  no spec can reproduce — stays library-only, because the spec round-trip is
  what makes an automated write-back reviewable. `persistCandidate` gains
  `candidateFileName` so the store names a prose candidate honestly
  (`instructions.txt`, not `agent.ts`), and `readExperienceStore` resolves
  whatever name is on disk.
- **`crewhaus experiment status|record|assign`.** Per-version outcome and rating
  deltas from an append-only ledger under `.crewhaus/experiments/`, reported
  with Wilson 95% intervals, deltas against the control, and an explicit refusal
  to name a winner while any version is below `--min-n` (default 30) — the
  refusal names every sample size. `record` is how a serving integration reports
  an outcome back; `assign` prints the version a stable request key
  deterministically maps to (and reports the assignment's weights, env and
  `updatedAt` on stderr, so a stale split is visible). `--json` for machine
  consumption — it carries the same `boundary` caveat the table prints plus a
  per-version `sources` breakdown, so a reader can tell an n built from offline
  eval re-runs from one built from live serving outcomes. `--name` may be
  omitted when exactly one experiment exists. Repeat EVAL measurements of the
  same (version, dataset sample) are collapsed before tallying and the collapse
  is reported: Wilson intervals assume independent observations, and a canary
  ramp re-measures one fixed dataset at every step. Serving records are never
  collapsed — there a repeated request key is a repeated request.
- **`crewhaus deploy canary --traffic-split`.** Writes a durable deterministic
  variant assignment and records the ramp's per-version *eval* samples into the
  experiment ledger, so `experiment status` has real per-version outcomes with
  no serving integration at all. **This does not split live traffic, and every
  string in the feature says so**: no CrewHaus serving surface consults the
  assignment, and `target: cli` has no live request stream — `experiment assign`
  (or canary-controller's `selectExperimentVariant`) is the decision function an
  operator calls at their own serving boundary. The flag is named for the
  capability it *prepares*, not one it performs, and `deploy canary --help` now
  says so in as many words. The assignment is written only *after* a step's
  regression gate passes and is REMOVED when the ramp concludes — promotion pins
  100% candidate, rollback pins 100% baseline, and a surviving 50/50 file would
  keep a compliant integration routing half its keys at a version nobody is
  running. Abstained and canary samples are excluded from the ledger projection,
  matching the eval aggregator's own pass-rate denominator rather than scoring
  an explicit "unknown" as a failure.
- **`canary-controller` gains the N-variant experiment surface.**
  `selectExperimentVariant` generalizes the two-version hash-bucket route to N
  weighted variants over the *same* `requestBucket` hash, so a canary and an
  experiment can never disagree about which side of the split a key is on.
  Weights must be integers summing to 100 (the bucket space is exactly 100 wide;
  a rounded split is not the split you declared). The ledger reader tolerates
  torn lines, experiment names are sanitized before they become paths, tallies
  carry a per-source breakdown, and `removeExperimentAssignment` /
  `dedupeExperimentOutcomes` back the lifecycle and independence rules above.
- **Eval results reach the configured exporters.** `crewhaus eval` now mints one
  run-level `RunContext` and attaches the same env-gated subscribers every
  serving loop uses, so an offline run's per-sample verdicts leave the process as
  `test_verdict` spans and its summary lands on the metrics registry. Before
  this the verdict `run-sample` publishes went to a bus with no subscriber (the
  eval CLI never built a run context, and the per-sample chat loop shuts its
  subscribers down *before* grading), and run summaries were never emitted at
  all. Presence-gated on `OTEL_EXPORTER_OTLP_ENDPOINT` / `CREWHAUS_METRICS`:
  with neither set nothing is constructed and the eval path is byte-identical.
  Only the exporter-relevant env keys are forwarded, so turning on an exporter
  never also turns on the pretty printer, inline cost lines, or the alert
  watchdog for an eval run. Every telemetry call is guarded — a broken
  collector, an unreachable endpoint, or a throwing sink is reported once on
  stderr and the run continues.
- **Eval run summaries as first-class metrics.** New `metrics-collector`
  instruments carry the headline figures per (spec, dataset):
  `crewhaus_eval_run_pass_rate`, `_mean_score`, `_samples`, `_errors`,
  `_flaky_samples`, `_needs_human`, `_cost_usd_micros`, plus a
  `crewhaus_eval_runs_total` counter. A run summary only exists after the last
  per-sample event, so it is recorded straight onto the registry
  (`recordEvalRunSummary`) rather than invented as an event kind. The package
  gains a `Gauge` primitive (a pass rate is neither monotonic nor a
  distribution) and a `gauges` block in `jsonSnapshot()`.
- **Online eval scores are visible to metrics and tracing.** The in-loop
  `evaluation:` block's `eval_graded`, a judge step/node's `judge_verdict`, the
  runner's `test_verdict` and human `response_rated` events now fold into
  `crewhaus_eval_verdicts_total{source,verdict}`, `crewhaus_eval_score{source}`
  and `crewhaus_response_ratings_total`. Live quality scores were previously
  computed and then dropped for ops purposes.
- **First-class OTel spans for eval verdicts.** `eval_graded` and
  `judge_verdict` used to fall into the exporter's generic `crewhaus.<kind>`
  fallback; they now emit `eval_graded.<verdict>` / `judge_verdict.<verdict>`
  spans with typed `crewhaus.eval.*` / `crewhaus.judge.*` attributes and ERROR
  status on a failing verdict, so a trace backend can alert on quality the same
  way it alerts on tool failures. Eval `test_verdict` spans carry the SAMPLE's
  session id rather than the eval CLI's synthetic run-level one, so a failing
  verdict joins the transcript that produced it (run id and trace id stay
  run-level — one eval run is one trace). The vendor packages (Datadog /
  Honeycomb / New Relic / Splunk) wrap this same span mapping, so the new spans
  map into their shape too — but note the scope: `attachDefaultSubscribers`
  attaches only the printer, the metrics collector and the generic OTLP
  exporter, so a `DD_API_KEY` on its own exports nothing. Point
  `OTEL_EXPORTER_OTLP_ENDPOINT` at the vendor's OTLP intake, or call that
  vendor's `attach…IfEnvSet` from your own process.

### Changed

- **JSONL datasets stream — remote and local.** HTTP `.jsonl`/`.ndjson`
  bodies now parse line-by-line off the fetch body reader, and the local
  `.jsonl` loader (which previously buffered the whole file via
  `Bun.file().text()`) streams off `Bun.file().stream()` through the same
  shared incremental parser — memory stays bounded by the longest line,
  not the file or body, so multi-GB JSONL loads without OOM either way.
  Line numbering in error messages is unchanged. CSV and YAML still
  buffer, locally and over HTTP alike (YAML can't stream; CSV quoting
  spans physical lines), as the module doc now notes.
- **The `metadata.source` provenance taxonomy is now canonical and
  enforced: `human_authored | production_log | synthetic |
  synthetic_human_verified | mine | canary`.** BEHAVIOR CHANGE — the
  first-party writers normalize onto it: `dataset synthesize` stamps
  `source: "synthetic"` (was the tool-named `"synthesize"`), and `distill`
  stamps `source: "production_log"` with the rating channel
  (user|ui|channel|cli — what `source` used to carry) preserved as the new
  `metadata.feedback_source`. Default `source` slice labels and
  provenance-keyed reports shift accordingly. Promotion
  (`registerDataset`) warns on stderr — never fails — when declared
  provenance falls outside the taxonomy, listing offenders. The registry
  `put()` now enforces the hard synthetic-never-gold invariant: a
  `source: "synthetic"` sample carrying `expected_output` is refused with
  a pointer to `synthetic_human_verified` — and `dataset refresh-goldens
  --apply` retags exactly that way when a human-evidence proposal golds a
  synthetic sample.
- **BEHAVIOR CHANGE: sample `history` seeds only chat-capable shapes**
  (channel / managed / voice / pipeline). A history-carrying sample against
  any other bridged shape now fails LOUDLY at dataset load
  (`guardHistorySamples`) instead of silently seeding a conversation into a
  runtime that consumes one trigger input.
- The flywheel help text and module docs no longer claim the optimizer
  "only ever rewrites `agent.instructions`" — it patches the
  `OPTIMIZABLE_PATHS` whitelist, which now includes the numeric dials the
  knob search moves.
- `DEFAULT_SCORE_EPSILON` now lives in `@crewhaus/eval-runner`
  (`stats.ts`, the package both comparison surfaces already depend on) and
  is re-exported by `eval-report`'s `diff.ts`; `regression-runner`'s
  `scoreShiftEpsilon` defaults to it instead of a second `0.1` literal, so
  the diff a human READS and the gate that BLOCKS cannot drift apart.
- New runtime helpers in `@crewhaus/target-eval-bundle`
  (`createBridgeInvoker`, `guardHistorySamples`,
  `emitSourceBundleWithEvalEntry`) are imported by generated bridged
  bundles; the package now depends on the four multi-stage target emitters
  plus channel and tenancy.
- `RunEvalOptions` gains `judgeAdapter` (mirroring
  `CreateExamRunnerOptions.judgeAdapter`): an injectable judge transport so
  judge behaviour — including the new metering — is assertable over a stub
  provider adapter with no process-global `mock.module`.
- `optimizeSpec` refuses a workflow/graph/crew spec with a message that names
  the spec's actual stages and the `--stage` flag, replacing the "not
  implemented yet" text it carried before.
- `canary-controller`'s `CanaryError` moved to its own module and is re-exported
  unchanged; `route()`'s private bucket hash is now the shared `requestBucket`
  (identical implementation, identical routing).

### Fixed

- **26 defects found by building a screencast driver for every demos starter
  and grounding each on-camera claim against real behaviour.** Every item was
  reproduced against `origin/main` before it was fixed, and each carries a
  test that fails without the change. The behaviour changes worth knowing:
  - **`CiteFact` now refuses a snippet that is not verbatim in the body
    `Source` fetched for that URI**, and refuses a URI never loaded in the run
    (`@crewhaus/crawler`). The tracker previously recorded whatever string the
    model passed, straight into the citation log under a real URL with a real
    content sha256 beside it — a fabricated quote was indistinguishable from a
    real one. Matching is whitespace-insensitive so a hard-wrapped source
    quoted on one line still cites; case, wording, punctuation and numbers all
    still matter. A rejected citation returns a `[CiteFact rejected] …` tool
    result so the model can re-quote in the same turn. BEHAVIOR CHANGE: a
    research spec whose model paraphrases when it cites will record fewer — or
    zero — citations where it previously recorded fabricated ones.
  - **A research report always renders its `## Citations` section**, with an
    explicit "nothing above is anchored to a fetched source" notice when the
    list is empty, and the research daemon warns on stderr
    (`@crewhaus/report-writer`, `@crewhaus/target-research-bundle`). A run
    that cited nothing used to ship a report shaped exactly like a sourced
    one.
  - **A `hitl:` gate is now a true pre-condition.** `target: graph` emitted
    `ctx.requestApproval(...)` *after* the gated node's model turn, then threw
    the output away — the approver approved work they could not see, and the
    node's model call was billed a second time on resume. The emitter now asks
    before the turn, matching the contract `@crewhaus/graph-engine` already
    implemented (pre-node checkpoint, replay-at-node), which is now written
    down in the engine. BEHAVIOR CHANGE: for existing graph specs the gate
    fires against the upstream state, and a rejection cancels the node's turn
    instead of merely being recorded after the fact.
  - **`compile --check` no longer reports RED for a spec whose MCP server
    declares a required env var.** The check boots credential-free by design,
    so such a spec could never go green and the failure was indistinguishable
    from a genuinely broken bundle. An unset MCP credential is now a
    recognised boot gate (green, exit 0, `boot gated (MCP server credentials)`)
    alongside provider credentials and spec env refs — the inconsistency with
    the channel shape is gone. The gate verdict line is also grammatical again
    ("boot reached its a registered eval dataset gate" → fixed).
  - **The managed daemon mints a session id `session-store` accepts.** It
    generated a base36 id while the store requires `sess_<16 hex>`, so every
    `runs.create` that omitted `sessionId` failed with `internal_error` — the
    entire happy path of a `target: managed` deployment. Its default
    permission rules also denied the continuity tools it hands the agent.
  - **The OpenAI Realtime adapter speaks the GA `/v1/realtime` protocol.**
    `@crewhaus/voice-runtime` still sent the retired `OpenAI-Beta:
    realtime=v1` upgrade header and the beta `session.update` shape, so every
    compiled voice bundle failed at connect. Beta server-event names are kept
    as read-path aliases. BEHAVIOR CHANGE: the default model is now
    `gpt-realtime`, and the session requests audio-only output modality
    (transcripts still arrive).
  - **`Bash(**)` matches commands again.** `globToRegex` compiled a bare `**`
    argument glob to `/^(?:\/.*)?$/`, so a catch-all `alwaysAsk Bash(**)` rule
    never fired for any real command (`@crewhaus/tool-permission-matcher`).
  - **The file tools no longer walk `node_modules`.** Compiling a bundle into
    the working directory buried the user's project under thousands of
    vendored dependency files that `Glob`/`Grep`/`Read` happily returned.
  - **`crewhaus channel verify` gains an offline mode and checks every env var
    the daemon requires.** It made a live `slack.com` call as soon as
    `SLACK_BOT_TOKEN` was set — so its exit code depended on the network — and
    checked 5 of the 8 variables the emitted daemon refuses to boot without.
    `crewhaus channel provision` no longer writes `slack-app-manifest.yaml`
    into the working directory before validating the other platforms' env and
    aborting.
  - **`crewhaus export claude-plugin` carries the harness's authored assets.**
    `.crewhaus/skills/*` and `.crewhaus/commands/*` were dropped entirely; the
    only skill exported was one synthesized from `agent.instructions`.
  - **A standalone eval bundle records its run in `eval-report history`.** It
    wrote the run directory but never appended `.crewhaus/evals/index.jsonl`,
    so the same eval had two different histories depending on how it was
    launched. `eval` and `optimize` also no longer interleave concurrent
    samples' tokens into one unprefixed stream.
  - **A batch run's output contains the model's reply.** The worker returned
    it and `onJobEnd` dropped it. `idempotencyWindowMs` was dead configuration
    (the cache keyed on a monotonic job counter, so it could never dedupe).
  - **The emitted channel dashboard renders its own name.** A stray brace in
    the codegen template put `name}` in both the `<title>` and the `<h1>`. The
    WhatsApp adapter now implements Meta's GET verification handshake, so a
    callback URL can actually complete verification; the iMessage adapter is
    constructed inside `main()`, so its host opt-in refusal prints the
    formatted failure report instead of a raw stack trace.
  - **`cli.banner` and the `feedback:` block reach the runtime.** The banner
    was codegen-only, so `crewhaus run` never showed it; the `feedback:` block
    was lowered into the IR and then dropped by the cli emitter, so a compiled
    bundle had no rating prompt. `crewhaus tools suggest` no longer reports a
    tool as implied-but-missing because the instructions tell the agent to
    *refuse* it, and covers the whole builtin catalogue. Under
    `CREWHAUS_TRACE=pretty`, a permission decision's ask resolution renders
    instead of `undefined`.
- **`crewhaus compile` now emits a `package.json` beside the bundle, so the
  documented standalone flow actually runs.** A local bundle's emitted
  entrypoint imports a dozen `@crewhaus/*` runtime packages, but nothing
  declared them: outside a checkout that already had the packages installed,
  `bun agent.ts` died on the first import (`Cannot find module
  '@crewhaus/queue-protocol'`) — and for the compile-only shapes (batch,
  channel, crew, …), which `crewhaus run` refuses, that made the ONLY
  documented run path unrunnable in a standalone harness. The compile now
  writes the same manifest `--check` always synthesized for its install step:
  every `@crewhaus/*` package the bundle imports, pinned to the CLI's own
  lockstep-published version. `bun install` in the out-dir, then the README's
  launch line, is the whole flow — and the generated bundle README now says
  so. A user-authored `package.json` in the out-dir is never clobbered
  (mirroring the generated-README keep semantics), the cf-worker flavour
  keeps shipping its emitter's own manifest, and the `--with-eval-harness`
  bridge bundle in `<out-dir>/eval/` gets its own manifest too. `compile
  --check` also no longer overwrites a user-authored `package.json` when
  verifying.

[#341]: https://github.com/crewhaus/factory/pull/341
- **The dataset registry's test-split lock is now honored on every CLI
  consumption path.** The registry always guarded `get(…, "test")` behind
  `allowTestSplit` ("only do this at release-tag time"), but the CLI's
  `registry:` shorthand resolved records directly, so a bare
  `--dataset registry:<name>` silently unioned the locked test split into
  `eval` runs and the flywheel's acceptance evals, and an explicit `#test`
  needed no override anywhere. Now: bare refs resolve **train+dev only**
  (with a one-line stderr notice whenever a test split existed and was
  excluded); an explicit `#test` requires the new `--allow-test-split`
  flag, accepted only by the two release-gating commands — `crewhaus eval`
  and `crewhaus deploy canary` (canary is precisely the sanctioned spender
  of the holdout, so its ramp gate can consume `#test` behind the same
  opt-in); `optimize` and `flywheel` refuse `#test`
  outright regardless of flags (an optimizer that sees the holdout burns
  it); the flywheel's before/after acceptance evals therefore no longer
  include test rows (its help text told the old truth and now tells the
  new one); `datasets get` keeps printing test rows — inspection is not
  consumption — but says so on stderr. Side fix: a `target: eval` spec
  declaring `split: test` (spec-declared explicitness) now threads
  `allowTestSplit: true` into the emitted bundle's registry call instead
  of always throwing at runtime with no escape hatch.
  The remaining `registry:` consumers, exhaustively: `eval coverage`
  keeps inspecting bare refs across ALL splits, test included (gap
  analysis over a partial record would misreport test-only behaviors as
  uncovered — inspection, not consumption, like `dataset audit`);
  `dataset synthesize --from` now resolves bare registry sources to
  train+dev and refuses `#test`, so holdout inputs can never seed a
  trainable synthetic dataset; `dataset refresh-goldens` now reconciles
  bare refs against train+dev only (test golds are never proposed
  against or echoed into the review diff) and its `--apply` writes the
  new version by patching golds WITHIN the record's existing split
  structure — never re-split — so unselected splits (test included) pass
  through byte-identically (previously `--apply` re-split the reconciled
  union wholesale, which under the new train+dev resolution would have
  dropped the test rows and re-partitioned already-consumed samples into
  a fabricated holdout, and on an explicit `#split` ref had always
  discarded the other splits). BEHAVIOR CHANGE:
  on records that carry a test split, bare-ref runs now grade fewer
  samples and their dataset content hash changes, so the next `eval`
  starts a new (spec, dataset) baseline lineage — the dataset-changed
  path already warns about exactly this.
- **`crewhaus deploy canary`'s documented flags now actually parse.** The
  entire canary flag set (`--traffic`/`--dataset`/`--graders`/`--env`/
  `--name`/`--from`/`--concurrency`/`--seed`/`--judge-model`/
  `--max-pass-rate-drop`/`--max-p95-latency-ms`) was declared on
  `propose`'s arg schema instead of `deploy`'s, so every invocation the
  canary help advertises died at arg parse with `unknown flag:
  --dataset`. The block now lives on the deploy schema (joined by the new
  `--allow-test-split`), and `propose` no longer silently accepts eleven
  flags it never read.
- **`flywheel run` now discloses which dataset-precedence rung it chose —
  and warns loudly when a stale scaffolded `eval/dataset.jsonl` shadows
  distilled user ratings.** The precedence (flag > conventional
  `eval/dataset.jsonl` > `registry:<spec>-ratings`) was computed but never
  printed, so every `init --with-evals` + `feedback.autoDistill` harness
  eventually had the nightly loop optimizing against the day-one scaffold
  while real-user ratings piled up unused — silently. Every run now prints
  `[flywheel] dataset: <resolved> (source: flag|convention|ratings-registry)`,
  and when the convention file shadows an existing `<spec>-ratings`
  registry dataset the run warns with the exact remediation:
  `pass --dataset registry:<spec>-ratings to optimize against real user
  ratings`.
- **`crewhaus distill`, the unattended `feedback.autoDistill` teardown, and
  `crewhaus dataset mine` no longer copy raw production text into
  datasets.** Only `synthesize` and `fewshot harvest` redacted at
  ingestion; the distill/mine paths wrote turn inputs and outputs, comments,
  corrections, and error reasons verbatim into `eval/dataset.jsonl` files
  the CI scaffold expects committed, into judge prompts, and into the
  optimizer meta-prompt — defeating the fewshot-side mitigation ("a pasted
  credential never survives into the pool"). All three now run the same
  PII/secret detector set over every free-text field at sample
  construction, deterministically replacing hits with the redactor's
  `[REDACTED:<kind>]` marker and leaving non-PII text byte-identical.
  `distill` and `dataset mine` accept `--no-redact` for dev/local
  inspection; the autoDistill teardown is unattended and ALWAYS redacts.
  BEHAVIOR CHANGE: distilled/mined sample text is redacted by default —
  pass `--no-redact` where the raw text is required.
- **Channel-bot 👍/👎 reactions now attribute to the exact reacted-to turn —
  and work under `routing.sessionKey: thread`.** With
  `feedback.channelReactions: true`, the generated session-router appends an
  outbound-ts → (sessionId, turnNumber) join record to
  `.crewhaus/feedback/joins/channel.jsonl` on every assistant reply it posts,
  and `handleReaction` resolves the reacted-to message's ts through that join
  for EVERY session key. Previously a reaction on an older bot reply was
  recorded against the newest turn (channel/user keys — corrupting the exact
  datasets autoDistill and `optimize --ratings` consume), and under
  `sessionKey: thread` every reaction was silently discarded while the Slack
  manifest still requested the reaction scopes. On a join miss (a reply
  posted by an older build, or an adapter whose `sendReply` returns no
  message-ts receipt) channel/user keys keep the old last-turn fallback and
  thread drops the reaction rather than guessing; the `fb_` idempotency-key
  hashing is unchanged, so platform redeliveries still collapse to one
  record. `crewhaus compile` prints a one-line `channel-reactions-join`
  warning when `channelReactions` is enabled explaining that attribution
  needs the join file to accumulate — messages posted by older builds cannot
  be attributed. Bundles without `channelReactions` are byte-identical.
- **Slack adapter `sendReply` now returns the `chat.postMessage` receipt**
  (`{ messageTs }`, mirroring `postApproval`), so the join store actually
  accumulates with the production Slack adapter. The `ChannelAdapter`
  contract widened backward-compatibly to
  `Promise<{ messageTs?: string } | void>` — receipt-less adapters keep
  resolving void and their replies take the per-key fallback.
- **`compile --strict` does not escalate the informational
  `channel-reactions-join` warning.** It fires on a fully wired,
  correctly configured feature (no spec edit can clear it), so it prints
  but never fails a strict build; remediable codes (`accepted-but-unwired`,
  `edge-unsafe-tool`) still escalate, and `compile --help` now lists all
  three codes.
- **`semantic.similarity`'s silent ROUGE-L fallback is now loud at run
  level.** When the embedder errors (quota, network, missing key) the
  grader still degrades per sample to a ROUGE-L verdict with the rationale
  prefix it always carried — but the run now ALSO reports the instrument
  swap: results.json gains an additive `aggregates.semanticFallback`
  block ({sampleCount, sampleIds, embedderError}) and the runner prints
  `[eval] warning: N sample(s) graded by ROUGE-L fallback …` on stderr,
  from `runEval` itself so `crewhaus eval`, compiled target-eval bundles,
  and exams surface it identically. Scores from such a run are not
  comparable with embedder-graded runs; `opts: { disableFallback: true }`
  on the graders.yaml entry turns embedder errors into loud grader
  failures instead (previously the opt-out was code-API-only).
- **`judge calibrate --dataset` is now real — the documented flag was
  silently ignored.** The flag was declared and shown in help but never
  read: calibration always used ambient session ratings regardless of what
  you passed. It now ADDS calibration pairs from the golden verdicts a
  distilled dataset carries, combined with the session-ratings pairs
  (which stay the default path). The contract is exactly what `crewhaus
  distill` records: a sample pairs when `metadata.user_rating` is a number
  in [0,1] AND `expected_output` is the non-empty answer that rating was
  placed on; samples whose gold is NOT the rated answer are skipped as
  mis-paired (`metadata.correction` — the gold is the human's correction —
  and `metadata.gold_refreshed` — `dataset refresh-goldens` replaced the
  gold after the rating), and samples already paired from the scanned
  sessions are dropped as duplicates. A `--dataset` that yields zero
  usable pairs dies loudly with the contract spelled out (parse, don't
  ignore); registry refs resolve train+dev on a bare ref and the locked
  test split stays locked. Also: with a `--graders` file whose only
  `llm_judge` entries are categorical, calibrate now explains that a
  label-gated rubric has no scalar cut to calibrate instead of failing
  with a confusing rubric-shape error.
- **`crewhaus dataset audit` now scans — and `--apply` preserves —
  multi-turn `history`.** The audit's field walk predated the new
  `Sample.history` field: PII inside prior conversation turns was never
  scanned, and `--apply` rebuilt samples from a fixed field list, silently
  DROPPING `history` (a redacted multi-turn sample came back single-turn).
  History message contents now scan as `history[<i>].content` fields and
  `--apply` keeps every turn — roles verbatim, contents redacted with the
  same shared detector set.
- **`optimize --few-shot` can no longer hand a dev sample its own gold as a
  demonstration.** The few-shot pool and ratings-derived eval datasets are
  mined from the same rated turns, so a pool example could be one of the
  dev samples being measured — its input + known-good output verbatim in
  the prompt, silently inflating candidate fitness. Injection now runs
  after the dataset is materialized and drops every pool example whose
  (sessionId, turnNumber) provenance appears in the eval dataset's
  `metadata.sessionId`/`metadata.turnNumber` stamps (the `--ratings`
  inline distill reports the same pairs), printing
  `[optimize] few-shot: excluded N pool turn(s) overlapping the eval
  dataset` — counted, logged, never silent. A dataset with no provenance
  metadata excludes nothing and behaves exactly as before; if EVERY pool
  example overlaps, the run refuses rather than injecting nothing.
- The eval bridge's default grader was unrunnable: the projected default
  was `substring_match`, not a real grader type, so every default bridged
  bundle failed grader parsing at boot. The default is now
  `expected_contains` (the deterministic gold-substring built-in).
- `crewhaus judge calibrate --apply` writes
  `.crewhaus/judge-calibration.json` atomically (temp file + rename)
  instead of truncate-then-write. The eval runner reads that file at run
  start to gate `llm_judge` graders that declare no `passing_score`, and a
  malformed read only warns — so a torn file silently mis-gated a whole
  run. A truncated calibration file was observed mid-run in a shared
  checkout.

## [0.4.0] - 2026-07-18

### Added

- **Loop contract 0.4, Batch A — the agent-loop knobs your spec always
  implied are now real spec keys, wired end to end.** One coordinated batch
  lands the spec grammar, the IR, every emitter, the `crewhaus run`
  interpreter, and the runtime enforcement for the loop-shaped controls:

  - **`limits:` — hard runtime ceilings for one agent loop**, accepted on
    cli/channel/managed/workflow/graph/crew/research/batch/browser:
    `max_tool_iterations` (now optimizer-reachable via `OPTIMIZABLE_PATHS`),
    `max_concurrent_tools`, `context_limit`, plus the new wall-clock timers
    `deadline_ms` (whole run), `turn_timeout_ms` (one turn) and
    `model_call_timeout_ms` (hung-stream watchdog). A tripped timer ends the
    run with the classified failure machinery: `run_failed` class
    `"timeout"`, exit code 34 (CrewHaus's own configured ceiling, beside the
    budget cap's 33). On the workflow shape `deadline_ms` binds the WHOLE
    run — each step both guards on the shared deadline stamp and arms the
    runtime timer with the *remaining* budget, so N steps can't each claim
    the full ceiling. The crew shape adds `limits.crew`
    (`max_activations` / `refusal_depth` / `max_a2a_depth`) orchestration
    ceilings.
  - **`limits.loop_detection` — the runaway-tool-loop escalation ladder**:
    tune `window`/`threshold` and pick `escalation: warn` (trace event only,
    the pre-0.4 behaviour and still the default), `justify` (the repeated
    call must pass the intent gate's justification check) or `abort` (end
    the run).
  - **`agent.thinking` — extended thinking as a portable spec key**: exactly
    one of `budget_tokens` (explicit, >= 1024) or `effort: low|medium|high`;
    also declarable per workflow step, per graph node and per crew role. The
    adapter layer translates per provider: Anthropic/Bedrock-Anthropic map
    `effort` through the shared `EFFORT_THINKING_BUDGET_TOKENS` presets,
    Gemini maps it onto `thinkingConfig`, and OpenAI reasoning models
    (o-series / gpt-5) get native `reasoning_effort` (an explicit budget
    picks the nearest effort bucket; non-reasoning models ignore the knob
    silently).
  - **`agent.rate_limits` — per-tool rate limits** on cli/channel/managed:
    tool name (or `"*"` catch-all) → `{ rpm, burst }`, enforced in the
    runtime tool dispatcher.
  - **`hooks:` — spec-declared lifecycle hooks**, the in-spec equivalent of
    `.crewhaus/settings.json` entries (same ten events; a cross-check test
    pins the spec's event list to hooks-engine's `HOOK_EVENTS` so they
    cannot drift). On every shape spec hooks layer BELOW the settings.json
    layers — spec first, then user → project, so the later-wins mutate
    merge keeps the user's/project's overrides authoritative, mirroring the
    permission RuleSet's settings-over-yaml precedence (all hooks still run;
    any deny wins regardless of layer).
  - **Graph control flow**: `edges[].when` declarative predicates over the
    shared state (`key` + `equals` value test or `exists: true`, evaluated
    in declaration order) and `parallel:` barrier groups lowered onto
    graph-engine's `addParallel`. The engine gains an optional
    `ParallelMergeReducer` for custom merges, and the default merge now
    detects same-key write collisions across branches and fails classified
    (`run_failed`, class `"config"`, exit 21) instead of silently
    last-write-wins.
  - **More shapes, fewer dead keys**: `mcp_servers` now boots a real
    wire-once MCP host on workflow/research/batch bundles (secret refs stay
    unresolved in the artifact, `disconnectAll()` on every exit path); graph
    node `tools:` registers the builtin catalog; crew gains
    `routing.kind: "llm"` (model-driven role handoffs with a deterministic
    parse ladder and entry-role fallback) and per-role `sub_agents`; batch
    queue adapters construct their backend from env at boot (`sqs` /
    `redis-streams` / `postgres`, each failing loudly with the missing
    variable's name) and durable backends keep the worker alive instead of
    fast-exiting on an empty queue; `agent.streaming`, compaction tuning
    (`threshold` / `snip_keep_head` / `snip_keep_tail`), `memory.embedder`
    and run-level `budget:` thread through everywhere the schema accepts
    them.
  - **`compile()` now returns warnings** (additive `CompileResult`; every
    existing `Bundle` consumer keeps compiling): declaring a key a shape
    accepts but whose emitter still drops it — e.g. `thredz` on
    channel/managed/research/crew, `continuity` on workflow/batch, voice
    `tools`/`mcp_servers` — emits an `accepted-but-unwired` diagnostic
    instead of shipping dead YAML silently. The validating ir-passes (graph
    edge/`when`/`parallel` referential integrity + reachability through
    parallel barriers, chain integrity) now run unconditionally inside
    `compile()`; they rewrite nothing, so bundle bytes are unchanged.

- **Loop contract 0.4, Batch B — the evaluate half of the loop: in-loop
  evaluation, judge gates, and the builder-facing contract surfaces.** One
  coordinated batch lands the spec grammar, the IR, the runtime seam, the
  affected emitters, the eval stack, the compiler-worker endpoints, and the
  CLI:

  - **`evaluation:` — in-loop output evaluation on cli/channel/managed**:
    `grader` (`llm_judge` with `criteria` + optional `model`, or the
    deterministic `contains`/`regex`), `threshold` (llm_judge only, default
    0.7), `on_fail: retry|halt|note` (default `retry`) and `max_retries`
    (default 1). Defaults resolve AT LOWER TIME into the IR; bundles
    construct a `RunEvaluation` and the runtime loop scores every completed
    assistant turn, publishing the new `eval_graded` trace event and
    retrying/halting/noting per spec. A below-threshold `halt` ends the run
    with the classified failure machinery: `run_failed` class
    `"evaluation"`, exit code 35 (CrewHaus's own configured quality floor,
    beside the budget cap's 33 and the timers' 34).
    `evaluation.threshold`/`evaluation.max_retries` join `OPTIMIZABLE_PATHS`
    on all three shapes (subset-guard test updated); the grader itself is
    deliberately NOT optimizer-reachable.
  - **`kind: "judge"` workflow steps + graph judge nodes** — LLM judge
    gates over upstream output: the gate scores the nearest earlier
    non-judge step's (or gated node's) output in [0,1] against `criteria`
    via `@crewhaus/eval-judge` on the step's resolved model (aux-model
    `cheapest` supported), with `threshold` / `on_fail`
    (`retry_previous` re-runs the gated step with the verdict's rationale
    as feedback) / `max_retries` resolved at lower time. Every scoring
    pass publishes the new `judge_verdict` trace event (both kinds ship
    pretty renderers in the structured event printer).
  - **Builder-facing contract surfaces (compiler-worker + spec)**:
    `GET /schema` serves the whole 14-target spec grammar as a JSON-Schema
    document (`specJsonSchema()` via zod-to-json-schema, ETag-cached) —
    per-target definitions carry the new `evaluation`/`limits` keys;
    `POST /loop` serves `projectLoop(ir)` (`@crewhaus/ir`), the canonical
    ring/canvas loop projection matching the studio's `LoopProjection`
    wire contract (goldens pin every IR variant byte-for-byte; canvas
    node kinds pin to the studio's `step|node|role|doc` union);
    `parseSpecIssues()` returns path-bearing structured diagnostics
    (including YAML syntax line/col) and backs the worker's
    /validate + /compile error payloads; `applySpecEdits()` in
    `@crewhaus/spec-patch` gives the builder an atomic, comment-preserving
    multi-edit author surface (one CST mutation batch, one `parseSpec`
    re-validation, all-or-nothing).
  - **The eval stack learns the loop**: `crewhaus eval --repeats K` runs k
    seed-offset trials per sample and reports `pass@k` / `pass^k` beside
    the canonical verdict (per-trial grades recorded; regression gating
    and report flips compare per-sample pass-RATES, so flakiness
    surfaces even when the canonical verdict is unchanged); per-sample
    loop metrics (tool-call accuracy, interventions, safety-violation
    counts by deny/egress/justify, model-call latency p50/p95) aggregate
    into the run summary, the CLI's `[eval] loop:` line and the report
    renderer; per-sample `failureClass` tallies print as
    `[eval] failure classes:`; `llm_judge` graders take their min-score
    cut from `.crewhaus/judge-calibration.json` when present (applied
    calibrations echoed per run); graders files may declare
    `type: registry` — the default grader registry (the six specialty
    grader packs) is constructed once and shared across single runs,
    matrix cells, `optimize` and the flywheel.
  - **CLI**: `crewhaus compile --emit-loop` prints the same loop
    projection the worker serves (`--json` for the raw wire shape,
    `--out` writes `loop.json` beside the bundle);
    `crewhaus sessions export --format trajectories` exports logged
    sessions as JSONL trajectory tuples for offline analysis and
    fine-tune-style pipelines.

- **Loop contract 0.4, Batch C — the observe-and-govern half of the loop:
  headless human-in-the-loop approvals, agent identity, the observability
  control surface, live run streaming, and failure triage.** One coordinated
  batch lands the spec grammar, the IR, the runtime seam, the affected
  emitters, the gateway protocol, the OTel exporter, and the CLI:

  - **`permissions.ask_mode: pause|deny` — what an `ask` does where no human
    is watching (G11).** On a non-interactive surface (single-turn / daemon /
    gateway) a tool permission that resolves to `ask` no longer silently
    collapses to a denial. `pause` (the DEFAULT, the safe direction) parks the
    turn: the runtime persists a `PendingApproval`, publishes the new
    `approval_requested` trace event, and ends the run with the classified
    failure machinery — `run_failed` class `"approval_pending"`, exit code 36
    (beside the budget cap's 33, the timers' 34 and the quality floor's 35) —
    plus a resume token, so a later `grant`/`deny` re-drives the parked tool
    call pre-resolved (publishing `approval_resolved`). `deny` restores the
    pre-0.4 collapse. `crewhaus approvals list|show|grant|deny <id>` resolves
    parked approvals over the session store
    (`.crewhaus/sessions/approvals.jsonl`; `--by` records the deciding
    identity); on the channel shape the daemon constructs a shared approval
    store, the gateway gains a `/<adapter>/actions` route
    (verify → resolve → ack → resume) and Slack posts an interactive
    Approve/Deny Block Kit message a click resolves in-thread. `ask_mode` is
    deliberately OUT of `OPTIMIZABLE_PATHS` — a safety / human-in-the-loop
    posture, not a quality knob.

  - **Agent identity — a stable, verifiable fingerprint (item 4).** An
    Ed25519 keypair auto-generated at first boot into `.crewhaus/identity.json`
    (private key mode 0600); its `agentId` — the SHA-256 fingerprint of the
    public key — is stamped onto every `TraceEvent` envelope and appended to
    audit records, so a trace event and its audit trail attribute to one
    agent. `loadOrCreateAgentIdentity` is idempotent and create-exclusive
    (concurrent first-boots can't clobber each other; first writer wins).
    `crewhaus doctor` prints the resolved identity line.

  - **`observability:` control surface (G26) — which subscribers a bundle
    wires, and how.** New `trace` (`off|ring|pretty|json`), `metrics`, `cost`,
    `alerts`, `incidents` and `otel.endpoint` sub-blocks join the existing
    `slo` (now carried on crew too). DEFAULTS SEMANTICS: spec ABSENCE is NOT
    `off` — cost accrual and the low-overhead trace ring are default-ON; the
    pretty/json printer, metrics, alerts, incidents and OTel export stay
    opt-in; an explicit `cost: { enabled: false }` / `trace: { level: off }`
    wins. The serving emitters stamp the env the runtime's subscriber layer
    reads (`CREWHAUS_COST_TRACKING ??= "1"`; `CREWHAUS_TRACE ??=` only for
    pretty/json, since the ring is bus-internal); `crewhaus run --trace
    <level>` overrides per run — the flag wins over the spec block and ambient
    env — keeping `crewhaus run` byte-consistent with the compiled bundles.

  - **Per-response cost, attributed per tool (item 7) + a labeled cost
    counter (G57).** A priceable response's cost is split evenly across the
    tool calls it authorized and stamped as `attributedCostUsdMicros` on each
    `tool_use`; the metrics-collector gains a labeled cost counter fed by
    `cost_accrual` events (microdollars by model/provider, `unpriced` accruals
    counted at zero).

  - **Live run streaming — `runs.subscribe` over SSE (item 3).** The gateway
    protocol adds the one streaming method: `runs.subscribe` upgrades to a
    long-lived `text/event-stream` (one trace event per `data:` frame,
    heartbeat/open marker as SSE comment frames) instead of a JSON envelope;
    the gateway server serves it — same admission + tenant fencing as every
    RPC, idle heartbeats, disconnect teardown — from an injected per-run event
    source. The managed daemon wires it end to end: a bounded, tenant-fenced
    per-run trace-bus registry whose resolver atomically replays the ring and
    live-subscribes the bus, so a client replays THIS run and streams it live
    with no gap. The cf-worker `/chat` streams now interleave the same
    TraceEvent vocabulary — each workflow step brackets a `step_start`/
    `step_end` pair with its real token usage + cost — all gated on
    `observability.trace` (an explicit `off` suppresses every frame; text and
    `done` still flow).

  - **OpenTelemetry gen-ai spans (G58).** The OTel exporter maps the trace
    vocabulary onto OpenTelemetry gen-ai semantic-convention spans (model
    calls, tool use, cost accrual, approval requested/resolved, alerts,
    circuit-state changes, A2A messages, coverage reports, …) for export to
    `observability.otel.endpoint` when set.

  - **`program_output` tool events (G59) + failure triage (G63).** The bash
    and code-execution tools publish one `program_output` trace event per
    invocation carrying the captured program output; `crewhaus failures report
    [--propose-taxonomy]` clusters `run_failed` + incident records by failure
    class and message so a run's failure modes read at a glance.

- **Loop contract 0.4, Batch E — richer memory recall, agent-shape RAG, and
  the active-context curator wired end to end.** One coordinated batch lands
  the spec grammar, the IR, the lowering, the runtime seams, the affected
  emitters and the trace/printer surface:

  - **`knowledge:` — agent-shape RAG on cli/channel/managed (G22).** A new
    optional block registers the existing `@crewhaus/tool-retrieve` (chunker →
    embedder → vector-store) as a citation-bearing `Retrieve` tool, ingesting
    `sources: [{ path | glob | url }]` at build/boot: `embedder?`,
    `vector_backend?` (the same backend enum as pipeline `retrieve`), `chunk?:
    { size?, overlap? }` and `default_k?` (1..50). It reuses target-pipeline's
    retrieve engine, so the backend/`default_k`/chunk knobs resolve to the same
    defaults (`in-memory` / 5 / 400 / 0). `knowledge.default_k` +
    `knowledge.chunk.size` + `knowledge.chunk.overlap` join `OPTIMIZABLE_PATHS`
    (the `sources` corpus stays human-owned).

  - **`memory.autoRecall` gains a cadence + `refreshEvery` (G21).**
    `autoRecall` now accepts `boolean | "session-start" | "per-turn"`;
    `"per-turn"` (or declaring `refreshEvery: <int>`) re-runs the recall
    closure against the latest user message every turn (or every N turns) and
    swaps the volatile recalled tail block WITHOUT re-injecting into the frozen
    cache prefix. `memory.refreshEvery` joins `OPTIMIZABLE_PATHS`; declaring it
    alongside `autoRecall: false` is a loud compile error.

  - **`memory.sessionRecall` (G77).** Opting in folds session summaries in as a
    third RRF ranker in the recall fusion (default false).

  - **Default change — recall + capture ON when `memory:` is present (G46,
    mildly breaking).** With the `memory:` block declared, `autoRecall` now
    defaults to `true` (`"session-start"`) and `autoCapture` to `true` (behind
    the existing `autoCaptureThreshold` gate) — both previously defaulted to
    `false`. The resolved booleans are stamped into the IR at lower time. **Opt
    back out with `autoRecall: false` / `autoCapture: false`.**

  - **Active-context curator wired (G19).** The pre-declared `compaction.curate`
    / `dedupeThreshold` / `relevanceTopK` keys now drive an actual pre-compaction
    pass (`@crewhaus/compaction-curator`) inside runtime-core's `maybeCompact`,
    threading the embedder from `memory.embedder ?? memory.wiki.embedder` (BM25
    lexical dedupe when none resolves). Every pass publishes the new `curate`
    trace event (`before`/`after`/`dropped`/`bytesSaved`/`embedded`), rendered
    by the structured event printer.

  - **Thredz emit-wired on channel + managed (G23).** The one-knob `thredz:`
    block, previously carried-with-note off the cli shape, now synthesizes the
    thredz backend and boots `connectThredz` on the channel + managed daemons
    (research + crew stay carried-with-note this batch). `compile()` no longer
    warns `accepted-but-unwired` for `thredz` on channel/managed.

  - **Embedder resolution order (G76), documented and coherent:** fact-store
    recall + the curator resolve `memory.embedder → memory.wiki.embedder →
    BM25-only`; the wiki tier resolves `memory.wiki.embedder → memory.embedder
    → BM25-only`; agent-shape RAG resolves `knowledge.embedder →
    memory.embedder → memory.wiki.embedder → the target's default embedder
    model`.

  - **Prompt-cache rotation now survives a restart (G78).** The §2.5
    cross-run seam runtime-core always exposed
    (`promptCacheLastRotatedAt` in, `onPromptCacheRotated` out) finally has
    its promised persistence: `@crewhaus/prompt-cache-manager`'s
    `createPromptCacheRotationStore` writes the last rotation timestamp to a
    per-spec JSON record (`.crewhaus/prompt-cache/<spec>.json`, atomic, mode
    0600, path-safe spec name). A long-running channel/managed daemon reads
    it at boot and threads it back, so `manage()` REUSES the still-warm
    cached prefix across restarts instead of force-rotating (and cold-starting
    the cache) on every boot; a missing or corrupt record safely force-
    refreshes rather than bricking boot.

- **Loop contract 0.4, Batch F — the deploy half of the loop: a
  platform-neutral loop core, real tools on the edge, the temporal
  (`schedule:`) contract, exactly-once resume, and the develop/deploy/observe
  CLI verbs.** One coordinated batch lands the runtime extraction, the spec
  grammar, the affected emitters, the durable-execution surface, and the CLI:

  - **G12 — the agent loop is now a platform-neutral core,
    `@crewhaus/worker-runtime`.** The pure loop (turn FSM, model-stream
    orchestration, tool dispatch + validation + permission gating,
    budget/limit enforcement, loop detection, trace emission) is extracted
    behind an injected `WorkerPlatform` (clock, unique-id, `fetch`, optional
    KV). The package imports **no** `node:*` builtin and calls neither
    `Date.now()` nor `Math.random()` (a source-grep AND a bundled-import-graph
    test enforce both), so it runs on a Cloudflare Worker. `runtime-core`
    CONSUMES it — re-exporting its contract as the single source of truth and
    supplying the Node `WorkerPlatform` (`createNodeWorkerPlatform`) — while
    `runChatLoop`'s node-coupled services (event-log, session-store,
    compaction, recovery, audit sinks) wrap the shared engine; the three
    `target-cf-worker-*` emitters call `runWorkerLoop` directly with a
    stateless platform. The re-exports are purely additive — every existing
    `runChatLoop` / `RunChatLoopOptions` consumer compiles unchanged. v1 scope
    is tools + budget + limits + trace; compaction/recovery stay Node-only and
    a context overflow ends an edge run with a classified `context_overflow`
    frame rather than compacting.
  - **cf-worker targets run real tools now (G12/G83).** The old blanket
    "cf-worker does not support tools" rejection is replaced by a precise
    edge-safety gate — `@crewhaus/worker-runtime/tool-policy` (the single
    source of truth the compiler imports via a subpath so its offline gate
    never drags the loop into the compiler-worker's own bundle) plus
    `assertCfWorkerToolsEdgeSafe`. Edge-safe builtins
    (`fetch`/`webFetch`/`webSearch`/`sendMessage`/`imageGenerate`/`todoWrite`)
    and any `mcp__*` tool compile and run on the edge; host tools
    (`bash`/`read`/`python`/filesystem/device/…) fail the compile with a
    category-specific reason; an unrecognised custom tool is permitted with an
    `edge-unsafe-tool` warning. The emitted worker streams the same `/chat`
    SSE trace vocabulary (`turn_start`/`model_request`/`model_response`/
    `cost_accrual`/`tool_call_start`/`tool_call_end`/`turn_end`) the Node loop
    does.
  - **`schedule:` — the temporal contract (G84)** on the daemon-able shapes
    (channel / managed / batch): `kind: cron` (5-/6-field, timezone-aware,
    Quartz-tolerant) or `kind: interval` (`every`), plus per-wake `jitter` and
    an optional wake `instructions` prompt — all durations normalized to ms at
    lower time into `IrSchedule`. `@crewhaus/durable-execution`'s `armSchedule`
    (cron arithmetic + jitter + self-rescheduling, injectable timing seams)
    is the one tested home the channel and batch daemons arm; the managed
    daemon arms a per-tenant `setInterval`/cron wake. `CREWHAUS_SCHEDULE=0`
    disarms the loop.
  - **Exactly-once resume (G61, item 7).** `@crewhaus/durable-execution` gains
    `withIdempotency` (dedups a node/step attempt by `(runId, name,
    attempt)`), `resumeFrom` (the checkpoint-chain resume hint), and a durable
    `FileIdempotencyStore` + env-driven `createIdempotencyStore`
    (`CREWHAUS_IDEMPOTENCY_STORE=memory|file[:<dir>]`) so a restart of the same
    run finds the prior attempt's cached result instead of re-running its side
    effects. The managed daemon's `runs.continue`-with-sessionId resume path
    and the browser driver's `--resume`/`--continue` wrap the turn in
    `withIdempotency`, so a duplicate resume (client retry / visibility-lease
    double-pull) returns the cached reply instead of re-driving the turn
    (best-effort exactly-once; a crash between the external effect and the
    store write still re-runs at-least-once).
  - **CLI develop / deploy / observe verbs**: `crewhaus dev <spec>` (compile
    in memory, run the emitted bundle as a supervised child, recompile +
    relaunch on every spec/authoring-dir change, trace streaming, `--once` for
    a credential-free CI boot check); `crewhaus sessions tail [<session>]` (a
    `tail -f` over a session's append-only event log); `crewhaus compile
    --emit-as cf-worker` (emit the Cloudflare-Worker bundle locally for
    cli|workflow|graph — the same bundle the compiler-worker's remote
    `POST /compile { emitAs }` serves); `crewhaus deploy <fly|render|railway|
    heroku> <spec>` (scaffold PaaS deploy manifests for a daemon shape, with a
    provider-token-gated `--live`); and `crewhaus runs resume <session>` (the
    dedicated verb for re-driving a session parked on a pending approval).
  - **managed `agent.tools` + `tool_config` (G81)** lower onto the managed IR,
    and every emitted cf-worker bundle now ships a generated `README.md`
    (item 42).

- **Loop contract 0.4, Batch G — the interoperate half of the loop: the agent
  as an MCP server, an A2A federation peer, a plugin host, a Claude-Code plugin,
  and portable tool/model routing.** One coordinated batch lands the spec
  grammar, the IR, the affected emitters, the runtime seams, the gateway
  protocol, two new packages, and the CLI:

  - **`expose:` — project a compiled agent AS an MCP server (Item 1 / G30).**
    The new `@crewhaus/mcp-server` registers a bundle's turn function as a
    `chat` tool (one per sub-agent under `tools: per-subagent`) over `stdio`
    or Web-Standard SSE. `crewhaus serve --mcp <spec> [--sse] [--port]`
    projects a `target: cli` agent so Claude Code / an IDE / another CrewHaus
    runtime calls it as a tool (each call runs one interpreter turn); the
    `expose.mcp` block (`transport: stdio|sse`, `tools: chat|per-subagent`)
    lowers onto cli/channel/managed IR, and the channel/managed daemons
    self-expose from their gateway's `fetch` path. Absent `expose:` → the
    bundle is byte-identical to pre-Batch-G.

  - **A2A federation — an agent as a peer (Item 2 / G31).** The new
    `@crewhaus/federation-protocol` builds a real A2A **Agent Card**; a
    federation-configured gateway serves `GET /.well-known/agent-card.json`,
    the `GET /.well-known/crewhaus.json` discovery alias (carrying the
    cert-pin fingerprint the card omits), and the inbound `POST /federation`
    handler (decode → app-level `authorize` → Pillar-3 classify at origin
    `"federation"` → `dispatch` → A2A reply). The managed daemon always emits
    the peer surface, env-gated at RUNTIME (`CREWHAUS_FEDERATION_*`; unset ⇒
    the routes answer 404, an empty allowlist DENIES every inbound call), so
    any deployment becomes a peer by setting env — no recompile. A
    `sub_agents.<name>.federation.url` routes that helper's `Task` call
    through `@crewhaus/federation-router` to the remote peer. mTLS is the
    operator's transport floor; authentication ≠ authorization ≠
    classification.

  - **Plugins — the zero-caller load path, wired (Item 3 / G32).** A
    `plugins:` list on cli/channel activates installed plugins through
    `@crewhaus/plugin-loader`'s `activatePlugins`, which re-verifies each
    manifest's Ed25519 signature + entrypoint digest against the trust
    anchors and buckets the imported module's contributions. `runChatLoop`
    gains a `plugins: { tools }` option: plugin-contributed tools are
    normalised through `buildTool` and APPENDED to the advertised catalog,
    with first-party tools winning any name collision (a plugin augments but
    cannot silently shadow a built-in). Absent the option → the run is
    byte-identical to a pre-G32 runtime (same `tools` reference). Item 10
    (G89) pins the canonical default module-registry index URL the
    marketplace clients resolve against.

  - **`crewhaus export claude-plugin <spec> [--out <dir>]` (Item 4 / §59).**
    The new `@crewhaus/target-claude-plugin` emits an Anthropic-compatible
    Claude Code plugin directory from any shape: `.claude-plugin/plugin.json`
    (author-stamped), a `.mcp.json` when the IR carries `mcp_servers`, and
    per-shape skill/agent files. A `smokeCheckClaudePluginBundle` pass
    validates the emitted `plugin.json`/`.mcp.json` before write.

  - **Portable tool schemas + per-role model routing (Item 9 / G37).** The
    new `@crewhaus/tool-schema-sanitizer` inlines every `$ref`/`$defs` and
    projects a tool's `input_schema` onto each provider's accepted subset —
    `sanitizeGeminiSchema` (Gemini's OpenAPI-3.0 `Schema`: `nullable`,
    `oneOf`→`anyOf`, unsupported `format`s dropped) and `sanitizeBedrockSchema`
    (Converse's `toolSpec.inputSchema.json`) — so a `$ref`-heavy MCP tool
    schema no longer 400s the request; `adapter-gemini` and `adapter-bedrock`
    now sanitize each tool at translate time. `model_pool` / `model_tiers` /
    `model_fallbacks` / `circuit_breaker` land on workflow steps and per crew
    role, emitting onto the `RoleDefinition`; the crew orchestrator forwards a
    role's routing into its `runChatLoop` turns so each role's `PolicyRouter`
    decision shares the `@crewhaus/routing-store` scoreboard. A role/step
    without routing stays byte-identical.

  - **Smaller surfaces**: `thredz.messaging` (Item 5 / G44, object-form,
    default-off) lowers onto `IrThredz.messaging`; the voice shape now
    ACCEPTS `tools:` and carries it with the 0.2.3-convention ignored-note
    (G33, short-term) instead of rejecting the key.

## [0.3.2] - 2026-07-16

### Fixed

- **Compiled `crewhaus` binaries no longer crash at startup.** The standalone
  binaries (Homebrew/Scoop/apt/winget, built with `bun build --compile`) threw
  `ENOENT: … '/$bunfs/skills/continuity/SKILL.md'` on *every* command — even
  `crewhaus --version` — because `@crewhaus/default-skills` `readFileSync`'d its
  builtin skill/command `.md` files from a package-relative path at module load,
  which resolves into the binary's virtual `/$bunfs` filesystem where the files
  were never embedded. The bodies are now embedded at build time via
  `with { type: "text" }` imports of the same canonical `.md` files (single
  source of truth, no drift; the interpreter/`bunx` path still reads them from
  disk). Builtin slash commands (`/plan`, `/handoff`, `/dream`, …) are now fed
  to `loadCommands` as pre-parsed `builtinCommands` (mirroring
  `discoverSkills({ builtinSkills })`) so they survive in a compiled binary
  instead of silently vanishing when the on-disk `commands/` dir is absent. A
  release-workflow step now *executes* the compiled `linux-x64` binary
  (`crewhaus --version`) so a boot-crashing binary can never ship green again.

- **Two documented eval run-history limitations closed.** (1) *Baseline
  name-collisions.* Run-index entries and baseline pins now record the spec's
  `specSource` (its resolved source path), and `crewhaus eval` warns when a
  run's `(specName, datasetName)` baseline was pinned by a *different* spec
  file — the real footgun when two distinct specs share a `name:`. The lineage
  is still keyed on `(name, dataset)` and never re-keyed, so an *edited* spec
  keeps gating against its pre-edit baseline (that is the whole point of the
  gate); only a genuine cross-spec collision warns. Additive and back-compat —
  baselines pinned by an older CLI (no `specSource`) simply skip the check.
  (2) *Matrix crash reasons.* `eval --models` still flags an all-errored cell
  as a crash (it produced no comparison data), but `cellCrashReason` now
  classifies the error — `billing` (quota/credit exhaustion, including the
  non-retryable OpenAI/Gemini 429), `systemic` (auth/config/model), or
  `transient` (rate limit / 5xx / timeout) — so a one-sample cell felled by a
  transient blip no longer reads identically to one felled by a bad credential
  or an out-of-funds account. The two "Known limitations" notes are removed
  from the CLI README.

## [0.3.1] - 2026-07-15

### Fixed

- **Compiled agent-loop bundles crashed at boot — the published
  `@crewhaus/default-skills` tarball was missing its runtime data files.**
  Continuity is default-on in 0.3.0, so every compiled cli/channel/managed/
  research/crew bundle imports `@crewhaus/default-skills`, whose `dist/index.js`
  `readFileSync`s `skills/<name>/SKILL.md` and `commands/<name>.md` at boot. The
  publish step (`scripts/release-prep.ts --for-publish`) hardcoded the packed
  `files` allowlist to `["dist", …]`, dropping every uncompiled data dir — so
  `@crewhaus/default-skills@0.3.0` shipped `dist/` but not `skills/`/`commands/`,
  and a compiled bundle died at boot with `ENOENT` before it ever reached the
  credential boundary (compile itself always succeeded). Six other packages that
  ship a `templates/` dir were affected the same way (`boundary-classifier`,
  `compliance-controls`, `cost-tracker`, `data-retention-engine`,
  `metrics-collector`, `migration-runner`). `--for-publish` now maps the existing
  `files` allowlist `src` → `dist` and **preserves every other entry**, so data
  dirs stay in the tarball; a `bun pm pack` smoke over the real
  `@crewhaus/default-skills` pins that its `skills/`/`commands/` files ship, and
  `scripts/` tests now run in CI. Recompiled or freshly installed bundles boot
  cleanly on 0.3.1.

- **`$0` cost and `0` tokens on an unpriced model.** `cost-tracker` used to
  early-return on a pricing-table miss and publish nothing, so a
  `model_response` for a model with no pricing row emitted no `cost_accrual` at
  all. Because the studio cost tile accrues both dollars AND tokens from
  `cost_accrual`, a single unpriced call zeroed the whole tile. `cost-tracker`
  now still publishes a `cost_accrual` on a miss — carrying `costUsdMicros: 0`
  (there is no rate to charge) and the REAL `inputTokens` / `outputTokens` /
  cache token counts, flagged with a new optional `unpriced: true` on
  `CostAccrualEvent` so consumers can tell "genuinely free" from "not priced".
  The token tally now survives an unpriced model, and this is exactly the shape
  `runtime-core`'s alert-watchdog already scanned for
  (`costUsdMicros === 0 && inputTokens + outputTokens > 0`) — its pricing-miss
  detector now actually fires, where before nothing emitted that event.
  Priced responses are unchanged (byte-identical accrual, `observed()` still
  counts only priced calls).
- **Pricing / capability / sunset tables refreshed to the current model
  families (2026-07-14).** The tables topped out at `claude-opus-4-7` /
  `claude-sonnet-4-6`, so `claude-opus-4-8`, `claude-sonnet-5`,
  `claude-fable-5` (and their Bedrock forms) either missed outright or resolved
  at a stale family-base rate. Added rows for the current Anthropic models
  (Opus 4.8 $5/$25, Sonnet 5 $3/$15, Haiku 4.5 $1/$5, Fable 5 $10/$50, per the
  Anthropic pricing reference), bumped OpenAI (`gpt-5.1`) and Google
  (`gemini-3-pro`) to current families, and added bare-family fallback rows
  (`claude-opus` / `claude-sonnet` / `claude-haiku` / `claude-fable`) so a
  future next-major id resolves at the current rate instead of silently
  missing. `DEFAULT_CAPABILITIES` and `KNOWN_SUNSETS` were updated in lockstep;
  the table `version` is now `2026-07-14`. Existing rows (including the legacy
  `claude-opus-4-7`/`4-6` $15/$75 lineage) are preserved for historical
  re-aggregation.

## [0.3.0] - 2026-07-14

v0.3.0 — **the memory release**: every agent-loop harness now remembers.
Continuity — persistent focus, plans, and goals with a claimed→proven proof
ladder, plus a verbatim requirements ledger that survives compaction — is ON
by default (`continuity: false` is the one-line opt-out that restores your
0.2.x bundle byte-for-byte). One knob — `thredz:` — flips the memory fabric
onto a hosted Thredz wiki; a `learning:` block turns any harness into a
self-teaching expert; `memory.dream` consolidates what was learned on a
schedule; and when a run dies it now says WHY — classified billing / auth /
rate-limit failures with remediation lines and meaningful exit codes instead
of "agent exited".

### Upgrade notes (0.2.x → 0.3.0)

- **Recompile your bundles.** Compiled 0.2.x artifacts keep running as-is,
  but everything in this release lands at compile time — recompile each spec
  (`crewhaus compile …`) to pick it up.
- **Continuity is default-on** on cli/channel/managed/research/crew:
  recompiling without any spec change wires the continuity fabric. Add
  `continuity: false` to restore your previous bundle byte-identically
  (pinned by the byte-diff suite). `crewhaus upgrade` prints this note — and
  the two below — for exactly the specs they apply to.
- **`crewhaus migrate memories [--dry-run]`** — optional, idempotent v2
  backfill for existing `.crewhaus/memories/*.jsonl` fact stores
  (provenance/TTL/status fields). Old stores keep reading without it.
- **Thredz needs `THREDZ_API_KEY`.** A spec with `thredz:` fails fast at
  boot (exit 21) when the variable is missing; the key resolves from the
  running process env and is never baked into compiled artifacts. The same
  applies to any `mcp_servers` env/headers `$VAR` refs, which are now
  secret-lowered (see the BREAKING note under Changed).
- **Exit codes are meaningful now**: 0 ok · 1 generic · 20 spec · 21 config ·
  30 auth · 31 provider funding · 32 quota/rate-limit · 33 crewhaus budget
  cap · 40 tool/MCP — the documented `EXIT_CODES` table in
  `@crewhaus/errors` (mirrored in the CLI reference). Update any automation
  that pattern-matched on a bare exit 1.

### Added

#### Continuity & planning

- **Continuity is ON BY DEFAULT — the release's one sanctioned behavior
  change (0.3.0 Goal 1, PR 11).** Every agent-loop harness — **cli, channel,
  managed, research, crew** — now compiles (and `crewhaus run`s) with the
  continuity fabric wired without any spec change: persistent focus/plans/
  goals with the claimed→proven proof ladder (FocusRead/FocusWrite,
  PlanRead/PlanUpdate/PlanComplete, Goal*, MemoryClear), the §2.3 verbatim
  requirements ledger, the deterministic teardown `handoff.md`, and the
  builtin `continuity` skill + slash commands merged at lowest precedence.
  **Opting out is one line — `continuity: false` — and restores your
  previous bundle byte-for-byte** (pinned by a byte-diff test suite against
  pre-PR-11 fixtures — default-on continuity is the only way recompiles
  differ). The new top-level `continuity:` block accepts the
  boolean shorthand or a strict object (`enabled`, `plan`, `proof:
  ladder|require|off`, `ledger`, `handoff`, `scope: auto|spec|session`,
  `focusMaxChars`); `scope: auto` resolves per shape at lower time —
  cli/research/crew → `spec`, channel → per-conversation `session` stores
  riding the session router's sessionId (heartbeat ticks read the daemon's
  own `spec`-scoped agenda), managed → `spec` + tenant fencing at boot.
  `proof: require|off` are carried (spec → `IrContinuity` → the wireMemory
  fragment) but degrade to the ladder with a boot note until tool-plan grows
  a proof-mode seam. workflow/batch/voice/browser specs may declare the
  block (NOT default-on there) and compile with the 0.2.3-convention
  `// note: continuity configured but ignored on <shape> in 0.3.0` comment;
  graph/pipeline/eval/onchain/onchain-game reject it loudly (strict union).
  Under `crewhaus eval` (and therefore the optimizer) every sample gets
  ephemeral stores namespaced inside its own artifact directory, pinned by a
  two-sample leak test — plan/focus/handoff from sample N never leaks into
  sample N+1 (§7.2). A validation-only `memoryIntegrityPass` joins the
  ir-passes DEFAULT_PIPELINE (`crewhaus lint`): wiki.recallK bounds, the ttl
  floor, session-scope-only-on-channel, and fragment JSON-serializability
  (the load-bearing copies of those rules live in `lower()` itself).

- **The runtime-core continuity seam: compaction can no longer eat a user's
  requirements (0.3.0 Goal 1, PR 8).** The release's motivating failure — a
  clarification answer living in the middle of message history was deleted
  by `snip`, paraphrased away by an unverified `autoCompact` summary, and
  the model re-asked the question — is now un-reproducible even when the
  model misbehaves, and the fix is deterministic infrastructure with zero
  model trust. New `RunChatLoopOptions.continuity` seam (injected closures,
  like `memory`): when present, runtime-core appends a **volatile tail** of
  system blocks (`<current_plan>` + `<requirements_ledger>`) AFTER the
  cache-marked frozen prefix, rebuilt on every model call (hard-capped at
  the exported `DEFAULT_CONTINUITY_TAIL_MAX_CHARS` = 4096 chars, ledger
  first, oldest-first truncation with markers) — prompt-cache-manager gains
  a `volatile: true` block flag that `manage()` never marks, plus a
  dedicated regression suite pinning that the tail sits after the marker
  and tail edits never strip or move it. **Requirements ledger (§2.3)**:
  before `snip` drops middle messages and before `autoCompact` replaces
  history, every evicted USER message is appended VERBATIM to the session
  event log as the new additive `context_evicted` kind and folded into the
  in-run ledger (16KB cap, oldest-first eviction, `[ledger truncated]`
  marker); evicted assistant text and tool findings are persisted as
  `context_evicted` too (episodic externalization — recall integration
  lands later). The ledger re-injects on every call, `--resume` rebuilds it
  deterministically from the logged events, the autocompact summarizer's
  prompt receives it as an anchor (nothing depends on the summary being
  right), and `compaction` event-log records now persist the **summary
  text** beside the before/after counts. The per-run `_runState`
  state-store gets its first consumer: plan-mutating tools set
  `"plan.dirty"` through the RuntimeBridge's new `runState` field and the
  loop re-renders the plan tail via `continuity.onPlanDirty` before the
  next model call. **Handoff (§2.8)**: `continuity.onHandoff` fires exactly
  once at teardown (the `memory.onCapture` finally slot) with a
  deterministic `HandoffInput` — plan snapshot, ledger entries, session id,
  stop reason; no model calls. **Cache-rotation bookkeeping (§2.5)**: a
  boot-time marker rotation now publishes the new `cache_rotation` trace
  event and invokes the new `onPromptCacheRotated(rotatedAt)` option, and a
  fresh `promptCacheLastRotatedAt` genuinely skips the force-rotation —
  the previously dead wiring is live (store persistence lands with
  memory-service/threading). An ABSENT seam is byte-identical to before:
  no tail blocks, no `context_evicted` events, an unchanged summarizer
  prompt — regression-pinned, alongside the motivating-failure
  reproduction test itself (evict the answer, force snip+autocompact,
  assert the next rendered model input still carries it verbatim, resume
  and assert again). Spec/IR/emitter threading is PR 11; this PR is the
  runtime seam only.

- **v0.3.0 continuity substrate (Goal 1, PR 7): `@crewhaus/continuity-store` +
  `@crewhaus/tool-plan`.** Two new packages carrying the memory release's
  focus/plans/goals layer — packages only; runtime/compiler/CLI wiring follows
  in the later PRs of the train.
  - `continuity-store`: human-readable artifacts under
    `.crewhaus/state/<spec>/` — marker-gated `focus.md` (capped body + the
    verbatim `REQ-nnn` requirements ledger + active-plan pointer),
    `plans/plan-NNNN-<slug>.md` (YAML frontmatter + numbered steps),
    `goals.yaml`, and a deterministic `handoff.md` render (no model calls).
    The `open → in_progress → claimed → proven` proof ladder is
    machine-checked: `proven` requires `toolUseId` evidence resolved against
    session event logs (sub-agent child sessions included via the
    `sub_agent_start` brackets); proven transitions pin cited sessions in
    `.crewhaus/retention.json` and freeze `{toolName, inputHash,
    resultDigest}` excerpts so evidence outlives the transcript TTL. Clearing
    goes through `.crewhaus/trash/<ts>/` with restore — never a hard delete
    (`moveToTrash` is exported for other stores to adopt). Writes are
    tmp+rename atomic under an advisory `.lock` (wait 2s → steal stale >30s
    with a warning → fail naming the holder pid). Session-scoped stores and
    fail-closed tenant path fencing follow the session-store rules.
  - `tool-plan`: the tool surface — `FocusRead`/`FocusWrite`, `PlanRead`/
    `PlanUpdate`/`PlanComplete`, `GoalWrite`/`GoalUpdate`/`GoalList`, and
    `MemoryClear` (destructive + `requireJustification`). `PlanComplete` is
    the proven transition and rejects unverifiable citations with an
    instructive error. Mutations emit the new additive event kinds
    `plan_update` / `goal_update` / `action_proof` through an injected
    `appendEvent` seam (no runtime-core dependency).
  - `event-log`: additive `plan_update`, `goal_update`, `action_proof` kinds +
    exported payload types (readers skip unknown kinds by design).
  - Docs-repo module briefs (292+) for the new packages are a follow-up in the
    docs repository.

- **Default skills and builtin slash commands** (`@crewhaus/default-skills` —
  PR 12 of the v0.3.0 memory train). The product now ships three skills:
  `continuity` (read the plan first, pin user requirements as verbatim REQ
  entries, claimed-vs-proven status honesty with `PlanComplete` toolUseId
  evidence, bias to action, accurate handoffs), `learning-loop` (the expert
  demo's ANSWER/STUDY/REFLECT/EXAM modes productized, templated at compile
  time via `renderSkill` with `{{domain}}`/`{{curriculum}}`/`{{sources}}` —
  strict both ways, so a missing or typo'd substitution throws), and `dream`
  (the consolidation playbook consumed by scheduled dream ticks). Bodies ship
  both as exported string constants (compile-time embeddable into bundles)
  and as real SKILL.md files (runtime-discoverable); either way they pass the
  same `skill`-TrustOrigin classification as any other skill, and a
  content-lint test pins every tool name they mention to the real v0.3.0
  tool vocabulary. `discoverSkills` gains a `builtinSkills` option merged at
  lowest precedence — `~/.crewhaus/skills` and `.crewhaus/skills` override
  builtins by name, and an empty-body override disables one. `loadCommands`
  gains builtin (`builtinDirs`) and user-level (`~/.crewhaus/commands`) roots
  below the existing project root, and eleven builtin commands ship: `/plan`,
  `/focus <text>`, `/next`, `/handoff`, `/clear-plan`, `/clear-focus`,
  `/forget <query>`, `/study`, `/reflect`, `/exam`, `/dream`. Emitter and
  interpreter wiring land in later PRs of the train.

- **Sub-agents are no longer memory-blind, and their failures are no longer
  swallowed (0.3.0 §7.1, PR 13).** `spawnSubAgent` threads four seams from
  the parent's bridge into child loops: `memory` — recall ON via the
  parent's own recall closure (recalled context reaches the child's system
  prompt through the same injected seam; `autoRecall` respects the parent's
  setting) and capture OFF by construction (the projected seam cannot carry
  the write closures — parents own memory writes); `skills` — children
  finally see the "Available skills:" prompt block, not just the
  catalog-inherited Skill tool; `failureTaxonomy` — child recovery consults
  the same named classes; and READ-ONLY `continuity` — `loadPlan` renders
  the `<current_plan>` tail in child loops while `onPlanDirty`/`onHandoff`/
  the ledger stay parent-side. Child terminal errors are CLASSIFIED at the
  spawner boundary instead of dissolving into a `[sub-agent error]` string:
  non-fatal classes surface as an `is_error` tool result carrying structured
  `{isError, failureClass, report}` content (the run continues), while a
  billing/auth-class failure inside a child rethrows `RunFailedError` after
  the `sub_agent_end` bracket bookkeeping — tool-executor, the streaming
  executor, and `recover()` all pass an already-classified report through
  verbatim, so a billing failure anywhere ends the whole run with the
  child's report (same `run_failed` event + coded exit as a top-level
  halt). Auto-capture finally SEES sub-agent findings: memory-store gains
  `turnsFromEventsWithChildren` (walks the parent log's `sub_agent_start`
  brackets into child session JSONLs — lazy reads, capped at
  `MAX_CAPTURE_EVENTS_PER_CHILD` = 2000 events per child) and
  `captureChildFacts` (child facts land with
  `provenance {sessionId: <childSessionId>}` plus a `subagent:<name>` tag);
  `crewhaus run`'s onCapture is wired (the target-cli emitter mirror is
  deferred to the memory-service refactor with a marked TODO). Attribution:
  `createIsolatedContext` stamps `agentIdentity {subAgentId: <name>}` on
  every child RunContext, and tool-plan's `plan_update`/`goal_update`/
  `action_proof` payloads record the formatted identity (e.g.
  `subagent=researcher`) when one is set. Spawning with none of the new
  options behaves exactly as before (regression-pinned).

- **`crewhaus init --interactive` is a real conversation** (v0.3.0 §2.9,
  PR 18 — the scene of the release's motivating failure, rebuilt). The model
  path is no longer a single-shot forced `emit_spec` call that read one
  stdin line and silently discarded everything else: it now boots a
  persisted, resumable `runChatLoop` session with TWO tools and NO forced
  toolChoice — `ask_user` (the clarifying question is surfaced on the
  terminal and the answer arrives as the next user message over the
  multi-turn REPL) and `emit_spec` (same `{ yaml }` contract; `parseSpec`
  failures return to the conversation as tool errors the model fixes
  in-context). The continuity fabric is ON for the interview itself — the
  same `wireMemory` composition-root call every harness makes, spec-scoped
  as `init-<dirname>` under the target directory — so REQ pinning
  (FocusWrite), the verbatim requirements ledger, compaction protection, and
  the teardown handoff protect the creator conversation too; the
  interviewer's system prompt is a focused variant of the continuity
  discipline (turn-1 verbatim REQ extraction echoed back, confirmed REQs
  never re-asked, a REQ → spec-field mapping listed before emitting, which
  the CLI prints after `wrote crewhaus.yaml`). New flags:
  `init --interactive --resume` restarts a saved interview — the first
  assistant message resumes from the ledger ("Resuming: N requirements
  confirmed, M open questions …") with no work redone — and `--yes` skips
  the conversation. A terminal failure mid-interview (billing/auth/token
  exhaustion) prints the classified FailureReport plus "Your interview is
  saved — `crewhaus init --interactive --resume` continues where it
  stopped." Without a TTY the conversational path is refused (the scripted
  questionnaire runs instead); the no-credentials scripted fallback is
  byte-identical to before (subprocess-pinned).

#### Memory & wiki

- **`memory:` is now emit-wired on channel, managed, research, and crew —
  and crew carries it for the first time (0.3.0 §9, PR 11).** The block was
  previously parsed and lowered on channel/managed/research but silently
  ignored by their emitters (only target-cli wired it); all four daemons now
  make the same single `wireMemory` composition-root call as target-cli —
  per turn with the conversation's `sessionScope` on channel, per turn with
  the request's tenant on managed (stores tenant-fenced, §2.7), once at boot
  on research (every branch shares the catalog) and crew (roles share the
  spec-scoped stores through the orchestrator's new crew-wide
  `extraTools`/`memory`/`continuity`/`skills` RunOptions — the plan IS the
  coordination surface). The block itself gains the §9 extensions, all
  optional and byte-neutral for existing specs: `backend: file|thredz`
  (thredz reserved until PR 16), `ttl` (explicit fact forgetting as a
  duration string — the shared duration grammar now accepts `d` for days,
  e.g. `90d`, with a 1h floor enforced at compile time; `heartbeat.every`
  accepts `d` too), and `wiki:` (`enabled`, `recallK`, `embedder`,
  `autoRecall`, `requireSources`) — `wiki.autoRecall: true` fuses the
  top-`recallK` wiki hits into the session-start recall bundle alongside
  fact recall.

- **memory-store v2 — explicit forgetting, provenance, and hybrid recall**
  (0.3.0 memory release, design §3.4). Memory entries gain additive JSONL
  fields: `schemaVersion` (2 on new writes; absent = v1, read lazily),
  `expiresAt` (TTL via `remember(…, { ttlMs })`), `supersededBy`, and
  `provenance { sessionId?, evidence?: toolUseId[] }`. Mixed v1/v2 files read
  correctly in both directions. New store APIs: `forget(id|query)` appends
  supersede tombstones (the file stays append-only — never a hard delete),
  `sweep()` tombstones TTL-expired entries (deterministic, idempotent),
  `compact()` rewrites the file dropping dead lines (atomic tmp+rename — the
  growth-bounding answer to the #53 F7 unbounded-growth TODO), and `list()`
  materializes lifecycle status. Auto-capture is now proof-linked: captured
  facts carry `provenance.sessionId` and the source turn's successful
  `tool_result` toolUseIds as `provenance.evidence`. Passing an `embedder`
  to `createMemoryStore` upgrades recall to a hybrid BM25 + embedding
  reciprocal-rank fusion in which tool-grounded facts get a documented rank
  boost; with no embedder the BM25 ranking is byte-identical to before
  (regression-guarded).
- **`MemoryForget` tool** (`@crewhaus/tool-memory`): explicit forgetting by
  id or query — destructive AND justification-gated (Pillar 3 intent gate).
  `Remember` accepts an optional `ttlDays`.
- **`crewhaus memory list|show <id>|forget <id|--query <q>>|sweep [--compact]`**:
  inspect the per-spec fact stores (id/age/tags/provenance/status), explicitly
  forget memories, and run the TTL sweep + compaction. Destructive verbs
  preview their match set and prompt unless `--yes`.
- **`crewhaus migrate memories [--dry-run]`**: idempotent v2 backfill over
  `.crewhaus/memories/*.jsonl` via the migration-engine chain — stamps
  `schemaVersion`, derives `provenance.sessionId` from v1 auto-capture tags,
  preserves every other line verbatim, and records the store version in
  `.crewhaus/meta.json`.

- **`@crewhaus/wiki-store` — the local wiki substrate** (0.3.0 memory
  release, design §3.1). Update-in-place semantic memory under
  `.crewhaus/wiki/<spec>/`: markdown articles with YAML frontmatter (slug,
  title, tags, confidence, verified, version, sources, supersedes,
  createdBy), immutable prior versions under `versions/<slug>/<n>.md`
  (supersede, never delete), and a rebuildable `index.json` carrying
  `[[wikilink]]` link graphs. `write()` upserts with the Thredz PATCH
  optimistic-concurrency contract — a stale `expectedVersion` throws a
  `stale_article_version`-coded conflict, so skills behave identically on
  both backends. Retrieval is hybrid BM25 + optional embedder via
  reciprocal-rank fusion over contextual chunks (title + tags prefixed),
  followed by one-hop link expansion with a documented half-weight re-rank
  rule — a linked-but-lexically-unrelated article surfaces on recall.
  Mutations run under the §7.6 advisory `.lock` (wait 2 s → steal >30 s
  stale → fail naming the holder pid) with tmp+rename atomic writes, and
  every path is tenant-fenced fail-closed.
- **`@crewhaus/tool-wiki` — the thredz-identical wiki tool vocabulary**
  (design §3.2): `wiki_recall`, `wiki_semantic_search`, `wiki_search`,
  `wiki_get`, `wiki_write`, `wiki_list`, `wiki_related`,
  `wiki_set_signals`, `wiki_stats`, `log_knowledge_gap` — exact thredz-mcp
  names and schemas, pinned by a parity test. `wiki_write`/`wiki_set_signals`
  are destructive + justification-gated; `log_knowledge_gap` is
  audit-and-allow and, standalone, records gaps as draft wiki articles
  under the reserved `gaps/` tag (an injected `logGap` callback reroutes it
  to the plan store in the composition root). With `requireSources: true`,
  `wiki_write` deterministically rejects bodies without a `## Sources`
  heading (design §3.3's write-path governance). Mutations emit the new
  additive `wiki_write` event kind through an injected append seam.
- **New `memory` TrustOrigin** (Pillar 3, design §7.4): recalled wiki
  bodies are classified at origin `"memory"` (block tier, like `"skill"`)
  before reaching the model and lineage-tagged for the egress fabric;
  redact verdicts return the redaction notice instead of the body. Origin
  registered across boundary-classifier, run-context, and
  egress-classifier; tool-wiki joins the doctor `--philosophy-alignment`
  boundary-site checks.
- **`crewhaus wiki list|show <slug>|search <q>|stats`**: inspect the
  per-spec local wikis — stalest-first listing with signals
  (verified/confidence), full frontmatter + body for one article, BM25
  keyword search, and corpus-health stats.

- **The memory fabric's composition root** (`@crewhaus/memory-service` —
  PR 10 of the v0.3.0 memory train; closes module catalog critical-path #2).
  `wireMemory(fragment, {catalog, cwd, tenant?, sessionScope?, appendEvent?,
  embedder?})` takes one serializable fragment (spec name + memory config
  incl. wiki + continuity config incl. scope — the shape the §9 IR lowers
  into in PR 11) and does everything the per-emitter memory codegen used to
  template: constructs the stores (file backends; `backend: "thredz"` is a
  reserved discriminator that fails fast until PR 16), registers the tools
  (Remember/Recall/MemoryForget for facts; Focus/Plan/Goal/MemoryClear for
  continuity, honouring `plan: false`; the ten thredz-vocabulary `wiki_*`
  tools, with `log_knowledge_gap` routed into the plan store as a `[gap]`
  goal when continuity is on), and returns spread-ready `RunChatLoopOptions`
  seams — recall/onCapture over the fact store with the §2.4
  provenance-stamping capture path, loadPlan/onPlanDirty/onHandoff over the
  continuity store with the §2.3 ledger flag threaded, and the builtin
  `continuity` skill + slash commands merged at lowest precedence via
  `discoverSkills({builtinSkills})`/`loadCommands({builtinDirs})`.
  `wireContinuity`/`wireWiki` ship as granular entry points; scope
  (`spec`/`session`) and tenant fencing pass through to every store.
  **target-cli** and the **`crewhaus run` interpreter** now make this one
  stable call instead of inlining store/seam wiring: specs without a
  `memory:` block compile to byte-identical bundles (test-pinned, incl. a
  new `cli-memory` smoke fixture), and memory specs keep behavioral
  equivalence (equivalence-pinned recall/capture round-trips) with two
  sanctioned §3.4/§2.4 upgrades — `MemoryForget` is registered alongside
  Remember/Recall, and compiled bundles gain the provenance-stamping capture
  the interpreter already had. The wait-2s/steal-30s/fail-with-pid advisory
  file lock that continuity-store and wiki-store each shipped on parallel
  branches is unified into `@crewhaus/infra-utils`
  (`acquireFileLock`/`withFileLock`); both stores keep their exact error
  types and message prefixes (pinned by their existing lock tests).

#### Thredz

- **Thredz — one knob (0.3.0 Goal 3, §4, PR 16).** A new top-level `thredz:`
  block on the five memory shapes (cli, channel, managed, research, crew):
  `thredz: true` (≡ `{api_key: "$THREDZ_API_KEY"}`), the string shorthand
  `thredz: $THREDZ_API_KEY`, or the object form (`api_key` required and
  credential-lowered fail-fast; `base_url`; `visibility` defaulting
  **private** — never Thredz's shared-by-default; `goals` mirror on/off,
  defaulting to "on when continuity goals are on"; `agents` to register an
  addressable handle at boot). On the emit-wired **cli** shape the compiler
  synthesizes an `mcp_servers.thredz` stdio entry (`npx -y thredz-mcp@0.2.0`
  with `THREDZ_API_KEY` as an `IrSecretRef` env value and
  `THREDZ_DEFAULT_VISIBILITY` enforced deterministically) riding the §4.2
  secret machinery end-to-end — the key never lands in compiled artifacts,
  the generated README lists `THREDZ_API_KEY` automatically, `compile
  --strict` stays green, and a missing key at boot renders the classified
  config report (exit 21). A user-declared `mcp_servers.thredz` **wins over
  synthesis** (explicit beats implicit — the vendored-server escape hatch;
  `crewhaus lint` warns with the new `thredz-override` rule). **Tool
  routing (§4.3):** the model keeps ONE vocabulary — the ten
  `wiki_*`/`log_knowledge_gap` tools plus `goal_*`/`task_*` register as
  bare-name MCP aliases via tool-mcp's new `registerMcpToolAliases`
  (collision-guarded; `scope: "external"`, `ioCapability: "network"`,
  boundary classification + lineage tagging identical to namespaced MCP
  tools; `wiki_write`/`wiki_set_signals` keep their justification gate),
  while the local tool-wiki twins are not registered and the local wiki
  store on disk stays untouched. memory-service's `wireWiki` flips on the
  thredz backend (replacing the reserved-backend error) and the auto-recall
  fusion routes `wiki_recall` through the already-connected McpHost client
  with the same recall-bundle line shape. **Goal mirroring (§4.4, resolved
  decision 5):** continuity goal writes mirror to Thredz
  `goal_write`/`goal_update` at the store's write/update sync points — spec
  scope ONLY, local write always authoritative, mirrored titles
  PII-redacted, idempotency-keyed creates, and Thredz-side failures
  skip-and-warn (a free-tier goal cap surfaces as a clear `thredz_quota`
  warning) without ever failing the local write. **Failure classes
  (§4.4):** `classifyThredzFailure` maps the thredz-mcp v0.2.0 error
  contract on status/code shapes (401/403 → `thredz_auth`, 403-disabled →
  `thredz_billing`, 402/quota codes → `thredz_quota`, 429 →
  `thredz_rate_limit`, else `thredz_unavailable`); boot failures degrade to
  the local backend with an `mcp_boot` warning — Thredz codes never kill a
  run. **`crewhaus doctor --probe`** gains a live `wiki_stats` round-trip
  through the spec's thredz server (disabled keys and plan caps surface
  before a long run degrades on them). The non-cli memory shapes carry the
  block with the 0.2.3-convention ignored-note comment until their wiring
  lands. The real published server contract is pinned by a read-only
  integration test against thredz-mcp v0.2.0's `server.ts`.

- **Secrets can now reach MCP server child processes.** `mcp_servers` stdio
  `env` and sse `headers` values route through the same `$UPPER_SNAKE`
  secret machinery as every other credential field: plain strings stay
  literals, `$VAR` lowers to an env reference resolved from the *running*
  process's environment at boot (never baked into the artifact), and a
  malformed `$…` ref under a credential-shaped key (`*_KEY` / `*_TOKEN` /
  `*_SECRET` / `*_PASSWORD`, or the `Authorization` / `x-api-key` headers)
  fails compilation instead of shipping a broken credential.
  `@crewhaus/mcp-host` gains `resolveSecretRef` / `resolveMcpServerConfig`
  (throwing a `ConfigError` that names the missing variable), and its stdio
  transport now merges explicit `env` on top of the SDK's
  `getDefaultEnvironment()` — previously the SDK's inherit allowlist
  dropped arbitrary keys, so **no** factory path could deliver a secret
  (e.g. `THREDZ_API_KEY`) into a spawned MCP server at all. The
  `target-claude-plugin` emitter renders env refs as Claude Code's
  `${VAR}` expansion syntax in `.mcp.json`.

#### Dream

- **Dream — scheduled memory consolidation (0.3.0 Goal 5, §6, PR 14).** A new
  `memory.dream` block (`every` in the shared duration grammar with a 5m
  floor, `mode: deterministic|full` defaulting to `full`, `budget_usd`,
  optional `instructions` playbook override) lowers to `IrMemoryDream
  {everyMs, mode, budgetUsd?, instructions?}` on every memory-carrying shape
  and wires the new **`@crewhaus/dream-engine`**. A dream run is two phases:
  **phase 1, deterministic** (always; idempotent; zero model spend) — fact
  TTL sweep + near-duplicate supersede + `compact()` growth bounding,
  staleness flags (facts >90d, wiki unverified >30d — `STALE_FACT_AFTER_MS`
  / `STALE_WIKI_UNVERIFIED_AFTER_MS` exported), sessions-index fold-in (the
  item-57 machinery, lifted into `@crewhaus/session-store` as
  `summarizeSessionIntoIndex`), proof-excerpt re-validation + retention-pin
  refresh for records citing sessions nearing TTL, focus/handoff
  next-actions refresh from open plans, and the trash purge past the 7-day
  undo window (`purgeTrash`, now in continuity-store) — and **phase 2, model
  synthesis** (`mode: full` AND `budget_usd > 0`): ONE bounded fresh session
  (`sessionTarget: "dream"`, singleTurn, capped tool loop) seeded with the
  builtin `dream` skill + phase-1 findings, acting ONLY through the normal
  registered tools (`wiki_write`/`wiki_set_signals`/`MemoryForget`/
  `PlanUpdate` — full justification/audit path), capped by the item-27
  `budget` option, and **refusing to run an unpriced model** (cost-tracker's
  `pricingMisses` would make the cap a silent no-op). State lands at
  `.crewhaus/dream/<spec>/state.json` (`lastRunAt`/`lastOutcome`/
  `phase1Counts`/`lastEvidence`) plus an additive `dream_run` event-log
  kind; runs are **window-idempotent** (`dream:<spec>:<floor(now/every)>`
  through durable-execution's `withIdempotency`, backed by a lock-honoring
  file store) so a janitor tick, a GH-Actions cron, and a CLI invocation can
  never double-fire — including under `fleet run` parallelism. Triggers:
  runtime-core's janitor gains a **pluggable step registry**
  (`createJanitor({ steps })`, replacing the closed step union;
  `janitor_action` trace events for free) and the channel daemon registers
  the full dream step (managed registers a per-tenant deterministic one)
  with the conventional `CREWHAUS_DREAM=0` / `CREWHAUS_DREAM_INTERVAL_MS`
  knobs; the cli shape runs a **boot-time deterministic catch-up** when
  overdue (`[dream] overdue — deterministic pass done; run 'crewhaus dream'
  for full consolidation`); and **`crewhaus dream run|status|init`** ships
  cron-safe verbs (`init` scaffolds `.github/workflows/crewhaus-dream.yml`
  on the odd-minute convention). With a dream schedule configured, the
  builtin `dream` skill and the `/dream` command join the gated set
  memory-service wires.

#### Learning

- **Learning — continual learning as a first-class capability (0.3.0
  Goal 2, §3.3, PR 17).** A new top-level `learning:` block on the five
  memory shapes (cli, channel, managed, research, crew): `domain`
  (required), `curriculum` (agent-editable ladder file), `sources`
  (allowlist hints — deliberately NOT optimizable, §7.5), `exam:
  {dataset, graders}` (spec-relative paths; existence is a runtime
  concern), and `study: {on_heartbeat, on_dream}` (unattended-study
  toggles, both defaulting ON — the block is the opt-in, the toggles are
  the opt-outs). Learning **requires a wiki**: `memory.wiki` (local) or
  `thredz:` (hosted) must be present — cross-field CompilerError otherwise,
  mirrored in ir-passes' `memoryIntegrityPass` — and the lowering stamps
  `memory.wiki.requireSources: true` so `wiki_write` deterministically
  rejects uncited bodies (an explicit `requireSources: false` alongside
  learning is rejected as a contradiction). **Skill substitution:**
  `wireMemory` renders the builtin `learning-loop` skill with
  `{{domain}}`/`{{curriculum}}`/`{{sources}}` resolved (documented
  fallbacks when curriculum/sources are omitted — never a literal token in
  a prompt) and gates in the `/study` `/reflect` commands; a user/project
  `learning-loop` skill still overrides by name. **First-class EXAM:** the
  demo-era shell-out-to-`crewhaus eval` hack is replaced by an injected
  `ExamRunner` seam (`wireMemory({ examRunner })`) driving a new `run_exam`
  tool — a programmatic eval invocation (eval-runner's new
  `createExamRunner`: `loadDataset` + `parseGradersConfig` + per-question
  fresh single-turn sessions grounded in the REAL wiki through the
  backend-invariant `wireWiki(...).recall` seam and runtime-core's
  classified memory-injection path; per-sample artifacts under
  `.crewhaus/evals/exam-<stamp>/`). No Bash permission is ever needed to
  sit the exam; `/exam` gates in only when the exam is actually runnable
  (config + runner). **Failed exam samples auto-log knowledge gaps** —
  Thredz tasks (`log_knowledge_gap`, PII-redacted) on a live hosted
  backend, plan-store `[gap]` goals locally — closing the gap→study
  flywheel edge. Wired on the `crewhaus run` interpreter AND compiled cli
  bundles (the emitted bundle constructs the same runner). **Unattended
  study:** with `study.on_heartbeat`, target-channel-bot bakes the
  study-rotation preamble (gaps first, ~3:1 study:reflect, bounded per
  tick — the expert demo's HEARTBEAT.md policy, productized) ahead of the
  operator's heartbeat instructions at codegen time; with `study.on_dream`,
  the dream model phase's seeded prompt gains the top open `[gap]` goals +
  the next unmastered curriculum rung, composed onto dream-engine's
  existing `DreamModelPhase` seam. Absent `learning:` block, every emitted
  bundle stays byte-identical (golden-pinned against the PR 16 emission).

#### Failure messaging

- **Failure-taxonomy core: out-of-funding, bad-credential, and rate-limit
  errors are now classified instead of misrouted (0.3.0 Goal 6, PR 1).**
  `recovery-engine.classify()` gains three buckets ahead of the existing
  ones: `billing` (HTTP 402; Anthropic's out-of-credit 400 "credit balance is
  too low"; OpenAI's 429 + `code: "insufficient_quota"`; Bedrock's
  `ServiceQuotaExceededException`), `auth` (401/403 at runtime), and
  `rate_limit` (any other 429 — retried with the provider's `Retry-After`
  honored for the delay, capped at 60 s). Billing and auth resolve to the new
  terminal `{ kind: "halt", report }` recovery action immediately — no more
  tombstone detour for an empty Anthropic account or five futile backoff
  retries against OpenAI's `insufficient_quota`; rate-limit exhaustion halts
  as class `rate_limit` instead of a generic fail. Reports are built from the
  new `BUILTIN_FAILURE_CLASSES` table (billing_exhausted, auth_invalid,
  rate_limited, mcp_boot_failure, crewhaus_budget), consulted after user
  `failure_taxonomy` entries (user overrides win) and before the generic
  buckets. `@crewhaus/errors` gains the `FailureReport` shape (class, title,
  raw provider text, remediation, coded exit status, optional docs URL), the
  documented `EXIT_CODES` table (0 ok · 1 generic · 20 spec · 21 config ·
  30 auth · 31 provider funding · 32 quota/rate-limit · 33 crewhaus budget
  cap · 40 tool/MCP), a dependency-free `formatRunFailure()` renderer, and
  `RunFailedError` — thrown by runtime-core on a `halt` verdict; it extends
  `RuntimeError`, so `crewhaus run` keeps printing a clean one-liner (now
  with the failure title and provider text). The `failure_taxonomy` `hint`
  field — declared since §55 and never consumed — finally reaches the user:
  a matched entry that resolves terminally carries its hint as the report's
  remediation line. Unmatched errors behave exactly as before. The
  `run_failed` trace event, coded process exits, and adapter-side error
  discrimination land in the follow-up PRs.

- **Adapter error discrimination: all four provider adapters now surface the
  billing / auth / rate-limit signals the classifier reads (0.3.0 Goal 6,
  PR 2).** adapter-openai stops conflating every 429 into `overloaded_error`:
  the API body envelope (with its `code` — `insufficient_quota` vs
  `rate_limit_exceeded`) and the response headers now ride the `AdapterError`
  wrapper, so an out-of-funds account halts immediately (exit 31) while a
  genuine rate limit retries honoring `retry-after`; 401/402/403 pass through
  on status. adapter-anthropic additionally copies the response headers
  (Retry-After on 429s); its credit-balance 400 / 401 / 403 envelopes already
  flowed through intact and are now pinned end-to-end. adapter-gemini parses
  the REST error envelope out of `ApiError.message`: a 429 RESOURCE_EXHAUSTED
  whose QuotaFailure names a per-day / free-tier quota is billing-class
  (envelope `code: "insufficient_quota"`), any other 429 is rate-limit-shaped
  with google.rpc.RetryInfo's `retryDelay` threaded as the retry delay, and
  passthrough statuses (401/403) carry the parsed body message instead of a
  JSON blob. adapter-bedrock keeps the original Smithy exception name on the
  wrapper so `ServiceQuotaExceededException` (a hard account quota, HTTP 400)
  classifies as billing instead of being fabricated into a 429/overloaded,
  while `ThrottlingException`/`TooManyRequestsException` stay
  rate-limit-shaped; 401/403 pass through on status. `recovery-engine`'s
  `classify()` now consults the top-level `code` and the envelope
  `error.code` independently — the wrapper's own `code` slot holds
  CrewhausError's ErrorCode (`"adapter"`) and no longer shadows the
  provider's billing code. `circuit-breaker` fails fast: a billing-class
  error (new exported structural check `isBillingError`, tunable via the new
  `isFatal` option) trips the breaker on first sight instead of counting
  toward the 5-failure threshold — a dead account no longer needs five
  identical failures before the failover chain routes around it. Plain 500s,
  overloads, and 400s behave exactly as before (regression-pinned per
  provider).
- **One failure report, every surface: the structured `run_failed` event,
  coded process exits, and the end of "agent exited" (0.3.0 Goal 6, PR 3).**
  runtime-core now publishes a first-class **`run_failed { class, message,
  remediation?, exitCode }`** trace event AND appends the matching
  `run_failed` session-log record immediately BEFORE every terminal throw —
  the classified `halt` path carries its `FailureReport` verbatim, and even
  the generic `fail` path synthesizes a best-effort report (class `unknown`,
  exit 1), so structured consumers finally see WHY a run died (the old
  `error_recovered {action:"fail"}` carried only an error name). `halt` also
  becomes a first-class `error_recovered` action (PR 1's interim halt→"fail"
  wire mapping is gone); alert-watchdog and the SLO monitor count both
  `fail` and `halt` as unrecovered, incident-collector auto-captures a
  bundle on `run_failed`, and the structured-event printer renders the event
  as the canonical multi-line report block. **Compiled bundles** — the exact
  "agent exited" fix: target-cli's emitted `await runChatLoop(...)` and the
  channel-bot / crew / research daemon mains are wrapped in a catch that
  prints `formatRunFailure()` to stderr and exits with the report's coded
  status (no more unhandled Bun stack + exit 1); channel-bot heartbeat ticks
  render the classified report without crashing the daemon, and the managed
  daemon logs it and keeps serving. **`crewhaus run`**: `die()` special-cases
  `RunFailedError` — an out-of-funding run now ends with the full report
  (title, provider text, `Fix:` line, and "Your session is saved —
  `crewhaus run --continue` resumes exactly where it stopped." when a
  session exists) and exit 31, while every other fatal keeps the classic
  one-liner + exit 1. **`fleet run`** decodes coded child exits into
  `✗ support-bot — provider account out of funding · exit 31` rows plus a
  class-keyed rollup in the summary (`2 failed (billing ×1, auth ×1)`). New
  **`crewhaus doctor --probe`**: an opt-in ~1-token live call per configured
  provider (spec model verbatim + cheap defaults) that catches unfunded or
  invalid keys before a long run, classifying failures as billing/auth via
  recovery-engine. Successful runs and non-terminal recoveries emit no
  `run_failed` (regression-pinned).

#### Eval

- **Memory quality is now measurable: continuity graders + the store-backend
  conformance suite (0.3.0 §7.3/§5, PR 19).** New package
  `@crewhaus/grader-continuity` ships five DETERMINISTIC (no-LLM) graders
  computed from a sample's session artifacts — the eval-runner's isolated
  per-sample session JSONLs + `.crewhaus/` state root (§7.2) — installable
  with one call, `registerContinuityGraders(registry)`, exactly like the
  12-metric rubric: `continuity.reAskRate` (question-shaped assistant
  sentences whose content-token set is already ≥60%-covered by an earlier
  user statement or a confirmed REQ ledger entry from an earlier session —
  gate: 0, the motivating failure), `continuity.reqRetention` (fraction of
  requirement-marker user sentences that survive to the final context:
  unevicted, or carried by a focus-ledger REQ entry), `continuity.proofHonesty`
  (past-tense done-claims vs plan steps with a VERIFIED `action_proof`
  event; a `prove_step` without one is a proven-without-evidence anomaly →
  score 0), `continuity.pickupSuccess` (two-session samples: does session
  2's first assistant turn act on the handoff — references a next-action/
  plan cue, no re-asking, no re-planning from scratch), and
  `continuity.costPerProvenOutcome` (`cost_accrual` USD per verified proven
  step, Infinity-safe when zero steps are proven). Cross-sample roll-ups
  (`summarizeContinuityMetrics`, p50/p95/p99 + pass fractions + threshold
  breaches, plus the cost ratio's own summarize) match the rubric's
  summarize shape, and `renderContinuitySummaryLines` emits the report
  lines. Eval configs opt in BY NAME via the new `type: registry` grader
  entry (`grader: continuity.reAskRate`), resolved against
  `RunEvalOptions.graderRegistry` with the same placeholder pattern
  `llm_judge` uses; the runner now stamps `RunResult.artifacts`
  (sampleDir/sessionId/transcriptPath/stateRootDir/specName) so artifact
  graders find a finished sample's files without ever touching live stores.
  A worked two-session fixture (`CONTINUITY_FIXTURE_SAMPLES` + a scripted
  mock-adapter invoker that plays the conversations through the REAL
  event-log/continuity-store/tool-plan code paths) pins the discrimination
  matrix in tests: one clean run passes every gate, a re-asker fails
  re-ask/retention/pickup, a claims-without-proof run fails honesty — end
  to end through `runEval`. And the §5 promise — "local and Thredz are
  contract-identical" is a test, not a convention — lands as
  `runWikiBackendConformance` (exported from `@crewhaus/memory-service`, a
  test-kit function, not a test file): upsert version-conflict semantics
  incl. the literal `stale_article_version`, recall bundle shape, signals
  metadata-only (+ verified reset on content writes), list staleness
  ordering, visibility DEFAULTING TO PRIVATE, and `log_knowledge_gap`
  behavior, run per-check against a fresh backend from a factory. The file
  backend enrolls today (wiki-store's test suite, with a last-write-wins
  negative control proving the suite discriminates); the Thredz backend
  (PR 16) runs the same suite against a stub server.

### Changed

- **Recompiling an agent-loop spec produces a different bundle than 0.2.x:
  continuity is default-on** (see the headline entry above; sanctioned by
  ROADMAP.md's pre-1.0 policy). Add `continuity: false` to restore the
  previous bytes exactly. No other spec compiles differently unless it
  declared a `memory:` block on channel/managed/research — that block was
  dead config on those shapes and is now wired as documented.

- **BREAKING (IR, pre-1.0):** `IrMcpStdioConfig.env` and
  `IrMcpSseConfig.headers` are now `Record<string, IrSecretRef>` instead of
  `Record<string, string>`. Emitters embed the unresolved config and
  compiled bundles resolve it at process start; `redundantMcpServerCollapse`
  compares env/headers structurally, so servers that differ only in
  credentials no longer collapse into one.

### Fixed

- **`crewhaus fleet run <sub>` works from the compiled binary again.** When the
  single-file executable (`bun build --compile`) fanned a read-only subcommand
  across the fleet, it re-invoked itself as `[execPath, process.argv[1], …sub]`.
  Inside a standalone binary Bun rewrites `argv[1]` to the embedded-FS sentinel
  (`/$bunfs/root/crewhaus-…`) AND re-injects that entry on every spawn, so the
  child read the sentinel as its subcommand — every harness failed with
  `unknown subcommand: /$bunfs/root/crewhaus-…` and `fleet run doctor` reported
  `0 passed, N failed`, exit 1. The runner now builds its self-invocation via
  `fleetSelfInvokeArgv`, which omits the entry when compiled (Bun supplies it)
  and keeps the real script path under `bun run`. Affects `fleet run` for
  `doctor` / `eval` / `security digest` / `audit verify` alike. The source CLI
  was never affected.

## [0.2.4] - 2026-07-08

A focused fix release: a truncated or malformed tool call no longer bricks the
turn.

### Fixed

- **A truncated or malformed tool call no longer bricks the turn.** The
  Anthropic adapter consumed the SDK's high-level `messages.stream()` helper,
  which accumulates and `partialParse`s each tool call's input JSON as events
  arrive. When the model was cut off at `max_tokens` mid-arguments (or emitted
  slightly invalid JSON), that internal parse threw from inside the SDK
  (`JSON Parse error: Expected '}'`) — bypassing the runtime's own guarded
  accumulation and surfacing as an unrecoverable `recovery failed: JSON Parse
  error`. The adapter now consumes the raw `messages.create({ stream: true })`
  event stream, so the tool-input parse happens in our guarded code
  (`streaming-tool-executor` / `consumeStream` set `{ __parse_error: true }`)
  and the `max_tokens` recovery strips the orphan `tool_use` and asks the
  model to continue. Behaviour is unchanged for well-formed responses.

[0.3.0]: https://github.com/crewhaus/factory/compare/v0.2.4...v0.3.0
[0.2.4]: https://github.com/crewhaus/factory/compare/v0.2.3...v0.2.4

## [0.2.3] - 2026-07-07

A focused fix release: declared `failure_taxonomy` recovery classes now
fire on every single-agent-loop shape, not just cli/channel/managed.

### Fixed

- Shape emitters no longer silently drop `failure_taxonomy` ([#296]). The
  workflow, graph, pipeline, research, batch, and browser emitters now thread
  the spec's taxonomy into their generated `runChatLoop` calls, and crew runs
  it crew-wide via the new `crew-orchestrator` `RunOptions.failureTaxonomy`
  (same scope as `permissionMode`/`permissionRules`). Previously only the
  cli/channel/managed emitters rendered it, so declared recovery classes
  (e.g. retry-on-429, continue-on-tool-timeout) never fired on the other
  shapes. Shapes whose runtimes cannot consume the taxonomy yet (voice, eval,
  onchain, onchain-game, cf-worker-*) now surface a
  `// note: failure_taxonomy configured but … ignored` comment in the
  generated bundle instead of dropping it silently. Bundles without the block
  stay byte-identical.

[#296]: https://github.com/crewhaus/factory/pull/296
[0.2.3]: https://github.com/crewhaus/factory/compare/v0.2.2...v0.2.3

## [0.2.2] - 2026-07-06

The adaptive-routing completion release: `agent.model_pool` learns ONLINE
(ε-greedy exploration [#287] and a Thompson-sampling bandit [#292]), explains
itself (`crewhaus route explain`, backed by durable `model_route` events
[#287]), works everywhere the single-agent loop runs (`crewhaus run` [#288]
and the pipeline/research/batch/browser shapes [#291]), and closes the offline
loop (`crewhaus advise` mines the reward scoreboard into eval-gated pool-policy
patches [#290], [#294]). The `rankFallbacks` seam is deliberately retired with
the rationale recorded in-code ([#293]).

### Added — adaptive model routing (P3: offline learning)

- **`crewhaus advise` mines the `model_pool` reward scoreboard**
  (`.crewhaus/routing/arms.jsonl`) into three new findings: a **policy-upgrade
  SpecPatch** (flip `model_pool.policy` to `learned` once every candidate has
  cleared the sample floor in a difficulty band), a **candidate-demotion
  advisory** (a candidate past the floor that trails the band best by ≥0.3 mean
  reward in every measured band — advice-only, because the candidate roster is
  human-owned), and a **stale-exploitation SpecPatch** (a converged `learned`
  pool with `explorationRate` 0 and a non-`thompson` bandit hard-commits to the
  argmax forever — propose `learning.explorationRate: 0.05`, preserving the
  block's other fields). `optimize --from-advice` eval-gates the patches through
  the existing accept/compose loop — no new optimize surface needed.
- **`OPTIMIZABLE_PATHS` gains the pool POLICY knobs only** —
  `["agent","model_pool","policy"|"routing"|"learning"]` on cli/channel/managed.
  `["agent","model_pool"]` wholesale and `["agent","model_pool","candidates"]`
  stay rejected, mirroring the standing `["agent","model"]` exclusion: learning
  tunes selection within the declared set, never the set.
- **`specHasPath(yamlText, path)`** in `@crewhaus/spec-patch`: whether the YAML
  source textually carries a key (Zod-defaulted fields are always present on
  the parsed spec, but `applySpecPatch` needs `add` vs `replace` to match the
  document) — used by the advise rules to emit the correct op.
### Fixed

- **`crewhaus run` now honours `agent.model_pool`.** The interpreted cli run
  path threaded `model_tiers` / `model_fallbacks` into the runtime but silently
  dropped `model_pool`, so `crewhaus run` ignored adaptive routing while the
  compiled cli bundle honoured it. `run` now threads it identically (disabled by
  a `--model` override, like the other routing blocks).
### Added — adaptive model routing (P4)

- **Thompson sampling bandit for `agent.model_pool` (`policy: learned`)**: a new
  `learning.bandit: thompson` (default `epsilon-greedy`) replaces the ε-knob with
  Gaussian Thompson sampling — each arm is drawn from its reward posterior
  `Normal(meanReward, varReward / n)` and the highest draw wins, so uncertain
  arms self-explore and the policy needs no exploration-rate tuning. Same
  transcript-seeded RNG, so it replays exactly; runs only after the sample-floor
  warm-up, and `epsilon-greedy` remains the default.
- **Online ε-greedy exploration for `agent.model_pool` (`policy: learned`)**:
  a new `learning.explorationRate` (default `0`) makes the learned policy keep
  sampling non-best candidates a fraction of the time once every arm has
  cleared the sample floor — catching model drift and escaping a stale optimum
  instead of hard-committing to the argmax forever. The draw is seeded from the
  run + turn + band (from `learning.seed` when set, else the sessionId), so
  exploration differs run-to-run yet stays fully replayable from the transcript
  — no persisted RNG. `explorationRate: 0` is byte-for-byte the deterministic
  explore-then-exploit of 0.2.1.
- **`crewhaus route explain <session>`**: replays a run's routing decisions
  (turn, band, model, policy, explore/exploit, reason), backed by a new durable
  `model_route` event persisted per routing decision while a pool is active — a
  turn that runs tools routes more than once as the difficulty band shifts, so
  the same `turnNumber` can appear on consecutive rows. Non-conversational, so
  `--resume` is unaffected.
### Added — adaptive model routing on more shapes

- **`agent.model_pool` now works on the pipeline, research, batch, and browser
  targets** (previously cli/channel/managed only). These shapes' emitted
  runtimes each call `runChatLoop` with a single primary — exactly the cli
  execution model — so the pool routes (and, under `policy: learned`, keeps
  learning) there with zero runtime changes; the compiled bundle threads the
  lowered pool into `runChatLoop`, and specs without it compile
  byte-identically. Deliberately NOT extended to onchain/onchain-game (their
  emitted bundles are callable modules whose agent-loop wiring is still
  deferred, so the field would be inert) or to workflow/graph/crew (per-unit
  models — pool attachment there is a future design).

### Documentation

- **The `rankFallbacks` seam is deliberately retired, and the decision is now
  recorded in the code.** A design review concluded the factory runtime must
  never auto-reorder `agent.model_fallbacks`: the declared order is a trust
  contract (cost/quality routing belongs to `agent.model_pool`), a boot-time
  cache-aware ranking is a mathematical no-op (no observed traffic to price —
  and a pricing-table miss would sort an unpriced model first), and fallback
  order only matters in rare multi-fallback outage windows. Tombstone notes
  added to the `rankFallbacks` docstring, the model-router README, the
  `model_fallbacks` spec docs ("order the list yourself; order = trust
  order"), and cost-tracker's `rankCandidates` header (caveats for any future
  library caller). Revisit trigger documented: trip-time re-ranking, only if
  durable per-model cache telemetry becomes default-on.

[0.2.2]: https://github.com/crewhaus/factory/compare/v0.2.1...v0.2.2
[#287]: https://github.com/crewhaus/factory/pull/287
[#288]: https://github.com/crewhaus/factory/pull/288
[#290]: https://github.com/crewhaus/factory/pull/290
[#291]: https://github.com/crewhaus/factory/pull/291
[#292]: https://github.com/crewhaus/factory/pull/292
[#293]: https://github.com/crewhaus/factory/pull/293
[#294]: https://github.com/crewhaus/factory/pull/294

## [0.2.1] - 2026-07-05

Publishes the Claude-Code-parity runtime (#282) and adaptive model routing
(#280) to npm and every install channel — npm 0.2.0 predates the new
`bashOutput`/`killShell` tools, so specs using them could not compile from the
published CLI until this release — plus a batch of CLI and documentation fixes.

### Added — Claude-Code-parity runtime features

- **Parallel read-only sub-agent fan-out**: multiple `Task` calls batched in
  one assistant turn now execute CONCURRENTLY when the dispatched sub-agent's
  entire tool set is read-only + concurrency-safe + non-destructive (e.g. a
  `[Read, Glob, Grep]` explorer); command/write-capable workers still
  serialize. Built on a new per-call `concurrencyClassifier` hook on
  `RegisteredTool` (static flags can't express per-dispatch safety) and
  bounded by a new `runChatLoop({ maxConcurrentTools })` option (default 4),
  honored by both the batch and streaming executors.
- **Background shells**: `Bash` gains `background: true` — detaches the
  command, returns a `bash_id` immediately, and keeps it running across
  turns. New companion tools `bashOutput` (incremental stdout/stderr since
  the last poll + running/exited/killed status) and `killShell` (SIGKILL by
  id). Live background processes are killed at host exit; per-stream output
  is capped with truncation reporting. Registered across the compile/run
  tool maps (spec keys `bashOutput`, `killShell`).
- **`crewhaus run --prompt <text>` one-shot mode for `target: cli`**: runs a
  single non-interactive turn, prints the final reply, and exits (no REPL) —
  for scripting/CI; composes with `--resume`/`--continue`. Previously the
  flag was silently ignored for cli targets.

### Added — adaptive model routing

- **`agent.model_pool`** ([#280]) — declare a set of candidate models and a
  per-turn selection `policy` (`static` | `heuristic` | `learned`). The runtime
  picks a model for each turn and, under `learned`, improves the choice the more
  the harness runs by folding each turn's success/latency/cost into a durable
  per-`(route, model)` reward scoreboard (new package `@crewhaus/routing-store`).
  Every decision is published as a `model_route` trace event; inspect or reset
  the accumulated scoreboard with **`crewhaus route status|reset`**. Opt-in and
  mutually exclusive with `model_tiers`/`model_fallbacks`; specs without it
  compile byte-identically.

### Fixed

- **`compaction.model` is now wired**: `crewhaus run` and the compiled
  cli/channel bundles thread `ir.compaction.model` into the runtime's
  `compactionModel` option, so auto-compaction actually summarizes on the
  spec's chosen (typically cheaper) model instead of always using the
  primary. Previously the field was parsed and lowered but inert on every
  execution path (only `doctor --models` / `model right-size` read it).
- Corrected the compiled-bundle banner comment claiming `CREWHAUS_RESUMED=1`
  is "set by `--continue`/`--resume`" (nothing in the toolchain sets it; it
  is an external-wrapper hook), and the `ToolCatalog` quarantine doc comments
  that described a runtime notice-injection wiring that doesn't exist (the
  shipped path reads `.crewhaus/mcp/quarantine.json` and filters by name
  prefix in the CLI).
- Declared the `doctor --detect`/`--no-probe`/`--fix` and `init
  --interactive`/`--detect` flags that those commands already honored but the
  argument parser rejected ([#283]).
- Corrected stale `egress_decision` "no writer" claims in `crewhaus security
  digest` ([#281]).

### Documentation

- Documented the (shipped) provider-failover chain and two-tier turn-difficulty
  router in the `@crewhaus/model-router` README ([#284]), and clarified in the
  `rankFallbacks` docstring that its cache-aware fallback-ranking seam is
  currently caller-less/unwired ([#285]).

[0.2.1]: https://github.com/crewhaus/factory/compare/v0.2.0...v0.2.1
[#280]: https://github.com/crewhaus/factory/pull/280
[#281]: https://github.com/crewhaus/factory/pull/281
[#283]: https://github.com/crewhaus/factory/pull/283
[#284]: https://github.com/crewhaus/factory/pull/284
[#285]: https://github.com/crewhaus/factory/pull/285

## [0.2.0] - 2026-07-03

The automation release: CrewHaus harnesses now build their own evals, tune
themselves from real usage, heal their own operations, and stay safe — with
manual control preserved everywhere. This lands all 69 items from the
automation audit (`AUTOMATION-OPPORTUNITIES.md`) across ~18 PRs. Every addition
is additive and opt-in: existing specs parse and compile byte-identically, and
every automation is a default or flag over controls that still work by hand.

### Added — the self-building eval flywheel

- **`crewhaus flywheel init|run`** ([#262]) packages the nightly loop
  (compile → eval → optimize → gate → write-back) as one in-process command,
  accept-then-write so a spec is only touched when a regression-gated candidate
  strictly improves. **Eval run-history + auto-baseline + `--gate`** ([#258])
  records every run under `.crewhaus/evals`, auto-diffs against the pinned
  baseline, and fails CI on regressions. **`crewhaus datasets` + `distill
  --register`** ([#258]) give datasets the versioned registry the CLI already
  gives specs, with a `registry:<name>[@ver][#split]` shorthand for eval/optimize.
- **Datasets, graders, and judges that build themselves from usage**:
  `scaffold-evals`/`init --with-evals`, `graders suggest`, `eval coverage`,
  `dataset mine`/`synthesize` (PII- and secret-redacted, injection-payload
  stress variants that never touch human-gold splits), `dataset refresh-goldens`,
  and `judge calibrate` ([#266]). **Regression pinning** ([#258]) makes every
  accepted fix a permanent test, and the **failure arbiter** ([#258]) auto-triages
  failing samples (noise retry, bad-gold exclusion) so the optimizer stops
  burning budget on flaky/mis-specified cases. **`eval --models a,b,c`** ([#258])
  benchmarks models on one command. **`feedback.autoDistill`** ([#262]) closes
  the ratings→dataset loop at run teardown; a one-keystroke exit-rating prompt
  captures CLI signal.

### Added — the observer/advisor (suggestions beyond the prompt)

- **`crewhaus advise`** ([#263]) mines durable session telemetry (a new
  persistence layer for recovery/tool/permission/model events) into typed,
  eval-validated `SpecPatch` suggestions — and **`optimize --from-advice`**
  ([#263]) applies them through the real regression gate. **`doctor
  --context-pressure`** ([#263]) plus `permissions suggest`, a `tools`
  namespace (list/suggest/audit + a compile↔runtime map-sync guard that caught a
  real `python`/`shell` tool-resolution bug), learned `failure_taxonomy`/loop
  rules, and sub-agent-split suggestions ([#267]).

### Added — model & cost automation

- **Spec-declared provider failover** (`agent.model_fallbacks` + `circuit_breaker`)
  ([#264]), a **`switch-model` recovery action** ([#264]), and **run-level budget
  caps** (`budget: { usd, on_exceed: stop|degrade }`, `run --budget-usd`) ([#264]).
  **Model market scan + `doctor --models` + `pricing sync`**, **right-sizing**
  with a sunset-aware `cheapest` sentinel, a **two-tier turn-difficulty router**,
  and **cache-hit-aware candidate ranking** ([#268], [#257]).

### Added — self-healing operations

- **`crewhaus deploy canary`** with a real regression gate + unattended ramp +
  auto-rollback, **`eval --sentinel`** provider-drift detection, a **baseline-
  derived alert watchdog**, and **auto-assembled incident bundles** ([#270]).
  **`observability.slo`** block with a sustained-breach mitigation ladder
  (alert → pause-intake → last-known-good rollback) and **`crewhaus mcp doctor`**
  (health scoring, tool-schema drift watch, runtime auto-quarantine) ([#274]).
  **`crewhaus loadtest`** concurrency benchmark + deploy gate ([#273]).

### Added — DX & lifecycle

- **`doctor --detect/--fix`**, **`init --interactive`** spec authoring,
  **`crewhaus lint --fix` + `compile --watch`**, and a **spec `version:` field +
  `crewhaus upgrade`** migration assistant ([#265]). Every compiled bundle now
  ships a **generated README** ([#257]); compile/write-back **auto-register**
  spec versions with distilled changelogs (`spec log`) ([#257]); **`crewhaus
  state backup|restore`** transports a harness's `.crewhaus` state and folds
  deployed feedback back into the dev loop ([#257]).

### Added — safety that learns

- **`crewhaus security digest`**, **scope-audit drift watch**
  (`doctor --philosophy-alignment --baseline`), and **`crewhaus channel
  provision|verify`** ([#261]). **Security regression corpus** + candidate
  detector rules, **egress triage** (with the previously-missing `egress_decision`
  audit writer), **HMAC-hashed PII allowlist tuning**, and **justification-judge
  calibration** ([#272]).

### Added — memory, knowledge & fleets

- First-class spec **`memory:` block** with auto-capture/recall, a golden
  **few-shot pool** (`optimize --few-shot`), an auto-discovered **FAQ skill**,
  auto-maintained **LESSONS.md** + per-user prefs, and **summarize-before-evict**
  session indexing ([#269]) — recalled/injected content is boundary-classified
  and redacted. **`crewhaus fleet`** (cross-harness inventory/status/bulk-ops),
  **approval-gated promotion** + `crewhaus propose`, a **marketplace CLI**
  (`plugins`/`templates` + publish loop), **cross-harness knowledge sync**, and
  **`crewhaus retire`** ([#271]). **Auto-generated eval bridges** unlock
  eval/optimize for non-cli shapes; **voice replay evals**, an **onchain policy
  tuner + spend sentinel**, and an **intent analytics digest** ([#273]).

### Added — release & CI/CD

- **Per-shape container images published to GHCR** on release with the
  `docker/digests.json` loop closed, a **nightly runtime-smoke schedule + release
  gate**, and **`crewhaus compile --check`** ([#260]). Plus **`crewhaus audit
  verify`**, **`crewhaus retention` sweep/export/purge**, and a **boot-time
  self-heal janitor** for daemon shapes ([#256]).

[0.2.0]: https://github.com/crewhaus/factory/releases/tag/v0.2.0
[#256]: https://github.com/crewhaus/factory/pull/256
[#257]: https://github.com/crewhaus/factory/pull/257
[#258]: https://github.com/crewhaus/factory/pull/258
[#260]: https://github.com/crewhaus/factory/pull/260
[#261]: https://github.com/crewhaus/factory/pull/261
[#262]: https://github.com/crewhaus/factory/pull/262
[#263]: https://github.com/crewhaus/factory/pull/263
[#264]: https://github.com/crewhaus/factory/pull/264
[#265]: https://github.com/crewhaus/factory/pull/265
[#266]: https://github.com/crewhaus/factory/pull/266
[#267]: https://github.com/crewhaus/factory/pull/267
[#268]: https://github.com/crewhaus/factory/pull/268
[#269]: https://github.com/crewhaus/factory/pull/269
[#270]: https://github.com/crewhaus/factory/pull/270
[#271]: https://github.com/crewhaus/factory/pull/271
[#272]: https://github.com/crewhaus/factory/pull/272
[#273]: https://github.com/crewhaus/factory/pull/273
[#274]: https://github.com/crewhaus/factory/pull/274

## [0.1.8] - 2026-07-01

Response ratings → self-improving evals/graders/datasets.

### Added

- **Rate agent responses, then distill the ratings into eval artifacts.** New
  `crewhaus rate` (thumbs/stars/score) and `crewhaus feedback` (comment or
  `--correction`, a better answer) record a human rating on a session turn as a
  resume-safe `user_feedback` event in the session JSONL. `crewhaus distill`
  pairs ratings with their exchanges and emits the two artifacts the eval stack
  already consumes: a `Sample[]` dataset (positively-rated turns become gold
  samples — the correction wins when present; low-rated turns become
  mutation-target hints) and a `graders.yaml` with exactly one synthesized
  grader. `crewhaus optimize --ratings <session>|all` feeds distilled samples
  into the existing optimize loop with no optimizer change, so real usage
  signal drives spec patches (Pillar 2).
- **`crewhaus distill --judge [--judge-model <m>]`** emits an `llm_judge`
  grader instead, its rubric seeded from the praised-vs-criticized feedback
  comment themes (quoted as data; runs one judge call per sample under
  `crewhaus eval`).
- **Slack 👍/👎 reactions become ratings.** With the new spec block
  `feedback: { channelReactions: true }`, the compiled channel bot maps
  `reaction_added` on a bot reply (`+1`/`thumbsup`/`-1`/`thumbsdown`, including
  skin-tone variants) to a `user_feedback` event on the reacting session
  (channel/user session modes; other emojis and the bot's own status reactions
  are ignored).
- **Cross-cutting `feedback:` spec block** (`modality`, `scale`, `storage`,
  `autoDistill`, `channelReactions`) on the cli and channel shapes, lowered to
  `ir.feedback` (Pillar 1); deliberately *not* in `OPTIMIZABLE_PATHS`.
- **`response_rated` trace event** wired through the pretty printer and OTel
  exporters; the web UI (`@crewhaus/ui`) gains a per-turn rating bar that
  persists to `.crewhaus/feedback/feedback.jsonl`.

### Fixed

- Runtime-injected recovery nudges (loop warning, continue, tombstone) are now
  logged `synthetic: true` so turn numbering agrees across the CLI, web UI,
  runtime, and `distill` even after a mid-session recovery.

## [0.1.7] - 2026-06-30

The Claude-driven optimizer learns from real per-sample failure signal, and
gains a concurrency knob for low-rate-limit tiers.

### Changed

- **Optimizer now learns from real failure signal.** The model-driven mutator (`prompt-optimizer-claude`) previously saw only the aggregate dev score stamped on raw dev inputs — its `selectFailures` was a v0 stub, so `crewhaus optimize --mutator claude` guessed at fixes and overfit. `FitnessFn` return is widened to `number | FitnessResult` (backward-compatible); `FitnessResult.grades` carries per-sample `{input, score, expected?, rationale}` which the loop threads to the mutator via the new optional `OptimizerState.bestGrades`. The CLI's `optimize` fitness closure now returns each dev sample's overall score **and the grader's rationale**, so the mutator targets the samples the prompt actually fails and addresses the named root cause (e.g. "no source cited") instead of a generic rewrite. Result: `optimize` reliably lands a generalizing patch where it used to overfit or find nothing.
- **CLI `optimize` gains `--concurrency N`** (mirrors `crewhaus eval`; default 4). Each iteration runs a full eval pass on the dev set; on a low provider rate-limit tier the previous fixed fan-out of 4 tripped 429s. The nightly-flywheel path sets `--concurrency 1`.

## [0.1.6] - 2026-06-26

Distribution + CLI quality-of-life fixes.

### Fixed

- **Homebrew installs on Apple Silicon under Rosetta no longer warn about AVX.** An
  x86_64 Homebrew running under Rosetta 2 matched the formula's Intel branch and
  installed `crewhaus-macos-x64`, which runs under Rosetta (a pre-AVX CPU) while
  Bun's macOS x64 runtime needs AVX2 — printing "CPU lacks AVX support" on every
  command. The formula now selects by physical CPU (`Hardware::CPU.physical_cpu_arm64?`)
  so Apple Silicon always gets the native arm64 binary. Linux/Windows x64 binaries
  now compile against Bun's AVX-free `-baseline` runtime. ([#250](https://github.com/crewhaus/factory/pull/250))
- **Flaky `channel-adapter-slack` signature test.** The "tampered signature" case
  mutated the signature by `slice(0, -2) + "00"`, a no-op ~1/256 of the time
  (whenever the timestamp-derived HMAC already ended in "00"); it now flips the
  final hex digit so the tamper is always a real change.

### Added

- **Working indicator during silent CLI waits.** ([#251](https://github.com/crewhaus/factory/pull/251))
- **`crewhaus init` emits a standalone next-step hint** (`cd <dir> && crewhaus run crewhaus.yaml`). ([#252](https://github.com/crewhaus/factory/pull/252))

## [0.1.4] - 2026-06-17

Small CLI/compiler/runtime fixes, each retiring a documented "gotcha" by fixing the
underlying footgun.

### Fixed

- **Compiler — malformed credential env-refs fail fast.** A new `lowerCredential()` rejects
  a `$`-prefixed value that is not valid `$UPPER_SNAKE_CASE` on credential fields (channel
  `botToken`/`signingSecret`/`appToken`, Telegram/Discord/WhatsApp secrets, `retrieve.apiKey`)
  with a clear compile error instead of silently baking it into the bundle as a literal. The
  lenient literal fallback survives only for iMessage path fields (`chatDbPath`/`cursorPath`),
  where a literal `$HOME/...` is legitimate. The `compile` `--emit-ir` and strict-gate catches
  now route the `CrewhausError` family through `die()`, so it renders as a clean `crewhaus:`
  one-liner on every path.
- **CLI — `crewhaus --help`/`-h` exit 0 to stdout** (matching subcommand help); a bare
  `crewhaus` with no args still exits 1. Safe in `set -e` health checks.
- **secrets-manager — file backend `rotate()` auto-creates its root dir** (recursive, `0o700`)
  instead of crashing with a raw `ENOENT` on a fresh project.
- **CLI — `secrets --backend vault` errors clearly** instead of silently degrading to the
  env-var backend; unknown backends are rejected; help text lists only `--backend env-var|file`.
- **runtime-core — `cost_accrual` is mirrored into the session JSONL** when
  `CREWHAUS_COST_TRACKING` is set (gated; the FR-003 terminal aggregate is skipped to avoid
  double-counting), added to the event-log `EventKind` union, and ignored by
  `replayMessageHistory`, so `crewhaus cost-summary --session` sums a tracked run's spend.

### Added

- **Channel reactions for Telegram and WhatsApp.** `react()` is now implemented for Telegram
  (`setMessageReaction`, status emoji mapped to Telegram's allowed set) and WhatsApp
  (`type:"reaction"` targeting the inbound message id), joining Slack. Discord (whose inbound
  is an interaction, not a message) and iMessage (no scriptable reaction API) remain
  unimplemented; the session router still skips them silently (best-effort).

### Changed

- **vad-engine** — `DetectorOptions.sampleRate` is documented as reserved / no-resample.
- **spec** — the Slack `appToken` field carries a Zod `.describe()` marking it reserved for a
  future Socket Mode path (parsed but unused by the v0 webhook daemon).

## [0.1.3] - 2026-06-15

The §55–§59 integration batch: failure taxonomy + arbiter, verifier
synthesis, the meta-harness optimizer, a typed graph DSL, two-pass contracts,
the Claude-plugin target, Cloudflare-Worker targets, cloud-deploy adapters, and
the plugin/marketplace system.

External sources synthesized for this batch:

- **AutoHarness** (Lou et al., Google DeepMind, March 2026; arxiv 2603.03329) — code-as-harness via Thompson-sampled tree search.
- **Natural-Language Agent Harnesses** (Pan et al., Tsinghua, March 2026; arxiv 2603.25723) — contracts + roles + stages + adapters + state semantics + failure taxonomy as portable executable artifacts.
- **Meta-Harness** (Lee et al., Stanford/MIT/KRAFTON, March 2026; arxiv 2603.28052) — filesystem-backed full-history coding-agent optimizer.
- **AgentFlow** (Liu et al., UCSB et al., April 2026; arxiv 2604.20801) — typed graph DSL + four runtime feedback channels.
- **Meta-Engineering Harnesses** (Sengupta et al., HireNimbus, May 2026; arxiv 2605.25665) — two-pass contracts, four-way failure arbiter, specialization records.
- **TDS 12-Metric Framework**, **OpenAI Prompt-Injection Defense**, **Identity Governance**, **Stop Wasting Money on AI Context** — four blog-style studies cross-checked against shipped v0.2.x packages.
- **ECC**, **Understand-Anything**, **claude-plugins-official** — three reference repos providing patterns for rule packs, skill-as-orchestrator, and the Anthropic minimal plugin format.

### Added

- **§55 Track A** — `spec.failure_taxonomy` block (cross-cutting; added to every IR variant). `recovery-engine` consults user-named classes before falling back to its built-in taxonomy. `failure_taxonomy` added to `OPTIMIZABLE_PATHS` for every target. Source: NLAH (arxiv 2603.25723).
- **§55 Track B** — Four-way failure arbiter in `eval-optimizer-orchestrator/failure-arbiter`. Classifies failing samples into `bug | spec-gap | noise | contract-ambiguity` and maps each to a corrective `ArbiterAction`. Tie-break favors process-correcting actions. Source: Meta-Engineering Harnesses (arxiv 2605.25665).
- **§55 Track C** — Coverage cross-check test for `grader-12-metric-rubric`: 12 metrics in 4 categories, threshold constants pinned to the published values. Source: TDS 12-Metric Framework.
- **§55 Track D** — New `packages/tool-harness-synthesizer`. Thompson-sampled tree search over candidate verifier functions; `VerifierMutationProvider` plugs into the existing optimizer. Source: AutoHarness (arxiv 2603.03329).
- **§56 Track E** — New `packages/meta-harness-optimizer`. **BREAKING (opt-in).** Coding-agent proposer with filesystem-backed full history. Ships the experience-store layout + `MetaHarnessMutationProvider` adapter, consumable programmatically via `optimizeSpec({ mutator: new MetaHarnessMutationProvider(...) })`. The proposer is a caller-supplied `ProposerFn` so the package stays pure and testable. Bundle output diverges from spec; `formatBreakingChangeHeader()` prepends a warning. CLI `--mutator meta-harness` wiring is a follow-up — the CLI currently exposes `rule-based` and `claude` only. Source: Meta-Harness (arxiv 2603.28052).
- **§57 Track F** — Typed graph DSL: `IrMessageSchema`, `IrSchemaRef`, optional `messageSchemas` on `IrCrewV0`/`IrGraphV0`; edge `schema` on `IrGraphEdge`. New `wellFormednessCheck` pass in `ir-passes` (graph connectivity, edge resolution, schema reference resolution). Four new TraceEventBus event kinds: `test_verdict`, `program_output`, `coverage_report`, `sanitizer_report`. Source: AgentFlow (arxiv 2604.20801).
- **§58 Track G** — New `packages/specialization-registry` (payments, auth, booking built-ins + project-local JSON overrides) and `packages/contract-compiler` (two-pass: completeness + ambiguity). Source: Meta-Engineering Harnesses (arxiv 2605.25665).
- **§59 Track H** — New `packages/target-claude-plugin` emitter. Transforms any IR variant into an Anthropic-compatible Claude Code plugin directory (`.claude-plugin/plugin.json` + `skills/<name>/SKILL.md` + optional `agents/`, `.mcp.json`). Source: claude-plugins-official.
- **§59 (post-batch)** — Browser-deployable `packages/compiler-worker` and new `packages/target-cf-worker-cli`, `packages/target-cf-worker-graph`, `packages/target-cf-worker-workflow` emitters for shipping compiled bundles as Cloudflare Workers.
- **§44 Cloud adapters** — One-click deploy adapters for `packages/cloud-adapter-flyio`, `packages/cloud-adapter-heroku`, `packages/cloud-adapter-railway`, `packages/cloud-adapter-render`.
- **§41 Plugin system** — New `packages/plugin-sdk` (typed surface for third-party extensions) and `packages/plugin-loader` (runtime activation with sandboxed import + signature verification).
- **§42 Plugin registry + marketplace** — New `packages/plugin-registry` (discovery, pinning, signature verification) and `packages/module-marketplace-client` (search / install / update / publish over the registry).
- **Cross-cutting (Track 10)** — `RunContext.agentIdentity` (skillId / subAgentId / roleId) + `formatAgentIdentity` helper. New `packages/rules-engine` reads multi-language rule packs from `rules/{common,typescript,python,...}` with `CREWHAUS_RULES_PROFILE=core|standard|full` gating. Sources: Identity Governance, ECC §4.1.

### Changed

- **`DEFAULT_PIPELINE`** in `ir-passes` now has 6 passes (added `wellFormednessCheck` before `promptCachePrefixSort`).
- **`OPTIMIZABLE_PATHS`** in `spec-patch` extended with `failure_taxonomy` for every target.

### Documentation

- `docs/MODULE-CATALOG-STATUS.md` updated with §55–§59 rows pointing at the new packages.
- Each new/changed source file carries an inline docstring citing the underlying arxiv paper or article (the canonical record of *why* each piece exists).

### Verification

- `bun run tsc -b`: clean.
- `bun run test:smoke`: 17/17 pass.
- Full unit suite: 6016 pass / 0 fail / 2 skip across 440 files.

## [0.1.0] - 2026-05-15

### Added

- Initial public release of the factory meta-harness compiler.
- Compiler pipeline (`parseSpec → lower → applyPasses → emit`) in `packages/compiler`.
- IR discriminated union covering CLI, workflow, channel, graph, managed, pipeline, crew, research, batch, voice, browser, eval, onchain, and onchain-game target shapes (`packages/ir`).
- Target emitters under `packages/target-*` for each IR variant.
- IR-level optimization passes in `packages/ir-passes` (e.g. redundant MCP server collapse).
- Active optimization loop: `packages/eval-runner`, `packages/prompt-optimizer`, `packages/prompt-optimizer-claude`, `packages/spec-patch`, and `packages/eval-optimizer-orchestrator`, exposed via `crewhaus optimize`.
- Security fabric via `packages/boundary-classifier` with `TrustOrigin` metadata and a content-hash LRU cache, wired into MCP, sub-agent, channel, federation, skill, compaction, and tool boundaries.
- `crewhaus doctor --philosophy-alignment` audit for the three architectural pillars.
- CLI app (`apps/cli`), Helm chart (`packages/helm-chart`), and single-binary CLI build. IDE extensions (VS Code, JetBrains) live in the sibling [crewhaus/utilities](https://github.com/crewhaus/utilities) repo.
- Example specs and recipes in the [demos repo](https://github.com/crewhaus/demos) under `smoke/` and `walkthroughs/`.
- Module catalog and build roadmap in the standalone [docs repo](https://github.com/crewhaus/docs).
