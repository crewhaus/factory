# Absent corpus

`absent-corpus.digests.json` holds the SHA-256 of every file that `compile()` emits, README included,
for each spec in [`../../absent-corpus.ts`](../../absent-corpus.ts): one minimal spec per target shape.
It pins the rule from [#514](https://github.com/crewhaus/factory/issues/514) that a spec which does not
declare a new key compiles to the same bytes. `delta-090-absent.test.ts` holds it.

## The schedule object form

`schedule-object.digests.json` pins the same thing for six specs in
[`../../schedule-corpus.ts`](../../schedule-corpus.ts): the channel, managed and batch specs above, each
with a cron `schedule:` object (timezone, jitter and instructions) and an interval one. It was
generated before `schedule:` took a list, so the list form cannot move a byte of a spec that keeps the
object form. `schedule-lanes.test.ts` holds it. Regenerate it under the same rule as the absent corpus.

## The schedule list form

`schedule-lanes.present.digests.json` pins what the list form compiles to: the same three specs, each
with two named lanes declared out of name order (`weekly-report`, a cron lane whose instructions hold a
quote, a backtick, `${x}` and a newline; then `discovery`, an interval lane). Unlike the files above it
pins a feature that is present, so a deliberate change to how named lanes are emitted moves it:
regenerate it in that pull request and add a delta note below. A change that moves it while touching
nothing about named lanes is the same bug as above.

## The plugins name list

`plugins-strings.digests.json` pins the same thing for two specs in
[`../../plugins-corpus.ts`](../../plugins-corpus.ts): the cli and channel specs above, each with a
`plugins:` list of plain names (one listed twice). It was generated before `plugins:` took a
`{name, tools}` entry, so that form cannot move a byte of a spec that lists plain names.
`plugins-entries.test.ts` holds it. Regenerate it under the same rule as the absent corpus.

## The plugins entry form

`plugins-grants.present.digests.json` pins what a `{name, tools}` entry compiles to: the same two
specs, each with a name and then an entry whose tools arrive out of order with a repeat. The entry
lowers with `tools` sorted and de-duplicated, and the emitted `names:` carries it as JSON beside the
name. It pins a feature that is present, so a deliberate change to how entries are emitted moves it:
regenerate it in that pull request and add a delta note below.
## The delegation ceiling

`delegation.present.ir.json` is what `permissions.delegation` lowers to, as the IR's `permissions`
for a cli spec that also declares a mode and a rule, compared as JSON text so a reordered key moves it
(`delegation-ceiling.test.ts`). The key reaches no emitter: the same test compiles every shape that has
`permissions:` with and without it and holds the files equal, so it adds no digest file here.

## The repositories block

`repositories.present.digests.json` pins what a declared `repositories:` compiles to: the five specs in
[`../../repositories-corpus.ts`](../../repositories-corpus.ts), one per shape that delivers work, each
with the workspace tools, the token variable's name, two bindings out of name order and an `intent:`.
The bundle makes one `bindWorkspaceRepositories(...)` call with the bindings sorted by name and their
defaults resolved, and the intent is inside that call and nowhere else. It pins a feature that is
present, so a deliberate change to how the block is emitted moves it: regenerate it in that pull request
and add a delta note below.

## When to regenerate

Only for a deliberate emitter change, and never to quiet a failure you cannot explain. A pull request
that adds a key changes nothing here: if it does, the key reaches a spec that does not use it, and that
is the bug. Append a note to "Delta notes" below saying what changed and why.

```sh
bun packages/compiler/src/__fixtures__/delta-090/regenerate.ts
```

The version bump in a release moves no digest: `compile()` emits no `package.json`.

## Delta notes

**Managed secret delta — `managed`'s `daemon.ts` only.** A generated signing secret is saved to
`.crewhaus/run/gateway-jwt-secret` (0600), beside a `.gitignore` holding `*`, and the log names the
path; the imports gain `lstatSync`, `mkdirSync`, `rmSync`, `writeFileSync` and `dirname`. The boot
lines about where `CREWHAUS_TENANTS_ROOT` belongs are emitted only for a spec that declares a tool that
may work on files, or `provability:`, and the managed spec here declares neither. No other digest
moves.

**Webhook body limit delta — `channel`'s `gateway.ts` and `daemon.ts` only.** The gateway reads a
webhook body through `readRequestBodyCapped` (`@crewhaus/gateway-protocol/body-limit`) on its events
and actions routes, so a body over the limit is answered 413 before `verify()`, and its config gains an
optional `maxBodyBytes`. The daemon resolves the limit once from `CHANNEL_WEBHOOK_MAX_BYTES` (1 MiB when
unset) and passes it to the gateway and to the public port's `Bun.serve` as `maxRequestBodySize`. No
other digest moves.

**Managed runs delta — `managed`'s `daemon.ts` only.** The `crewhaus.v1` handler, the run-event
registry and the signing-secret bootstrap delegate to `@crewhaus/gateway-server/managed-runs`
(`createManagedRuns`, `resolveGatewaySecret`); the emitted code keeps only the turn itself, and the
daemon starts and stops the queued-run follower with the gateway. Imports follow. The tenants-root
check is emitted only for a spec that declares a tool that works on files, which the managed spec here
does not. No other digest moves.

**Channel delegation delta — `channel`'s `gateway.ts` only.** The gateway hands its actions route to
`createApprovalActions(…).handle(interaction, actionAdapter)` after its capped read, `verify()` and
`parseInteraction`, and its events route to `handleInboundEvent(parsed.event, adapter, {dedup,
sessionRouter})` after its handshake, capped read, `verify()` and `parseInbound`, both from
`@crewhaus/channel-adapter-base`; it imports nothing from `@crewhaus/permission-engine`. No other
digest moves.

**Plugins entry form — new pins only.** `plugins:` takes a `{name, tools}` entry beside a plugin
name on cli and channel. `plugins-strings.digests.json` was generated before the entry form existed
and does not move; `plugins-grants.present.digests.json` is new. The emitters render `names:` as the
JSON of the lowered list, as before, so a name list compiles to the same bytes. No other digest
moves.

**Schedule hardening delta — the lane form on channel, managed and batch, and the object form on channel and
batch.** Each `nextDueAt` reads the armed timer's recorded fire time (`nextAt`) and no daemon imports
`nextWakeDelayMs`; a named lane's tick body binds its lane id once as a JSON literal. Moved:
`schedule-lanes.present.digests.json` (channel-lanes `daemon.ts`, managed-lanes `daemon.ts`, batch-lanes
`agent.ts`) and `schedule-object.digests.json` (channel-cron and channel-interval `daemon.ts`, batch-cron and
batch-interval `agent.ts`). No other digest moves.

**Spend settings — new pins only.** `budget.period` lowers inside `IrBudget` as `period: {every,
usdMicros, starts?, timezone?}`, so the emitters that render the whole budget carry it;
`budget-period.present.digests.json` pins cli, channel and workflow with every period key. A declared
`models.<name>.price` lowers onto the profile and, as `declaredPricing` sorted by model string, onto
each model-wiring block; `renderModelWiringFields` appends `declaredPricing: {...}` after the routing
fields only when it is present, and a workflow's shared budget meter prices with it.
`models-price.present.digests.json` pins cli, workflow and crew. A spec that declares neither compiles
to the same bytes, so no other digest moves.

**Repositories — new pins only.** `repositories:` lowers on cli, workflow, channel, managed and batch, and a
declared `intent:` beside it. `repositories.present.digests.json` is new. `intent:` alone compiles to the same
bytes as before on every shape, so no other digest moves.

**The agreement — new pins only.** `permissions.authority` lowers into rules appended after the spec's own
`permissions.rules`, and with `permissions.decisions` into `permissions.decisionPolicy`; each approvals-wiring
emitter appends `, policy: <JSON literal>` inside its `approvals: { store, surface }` literal only when the IR
carries it. `authority.present.digests.json` pins nine shapes and a cli spec with tools, and
`authority.present.ir.json` that cli spec's lowered permissions, key order included. A spec that declares neither
key compiles to the same bytes, so no other digest moves.

**Managed schedule object form on the shared scheduler — `managed`'s `daemon.ts` only.** The managed daemon's
`schedule:` object arms with durable-execution's `armSchedule`, as channel and batch do: `__scheduleSpec` is one
JSON wake literal, the `schedule` lane's `nextDueAt` reads `__schedule?.nextAt()`, the armed line is one JSON
string, and shutdown and drain call `__schedule?.cancel()`. A cron is read in its declared `timezone` (UTC when none
is declared) and a wait of any length wakes once at its recorded time. Moved: `schedule-object.digests.json`
(managed-cron and managed-interval `daemon.ts`). No other digest moves.

**Schedule catch-up — new pins only.** `catch_up: once | skip` on the `schedule:` object and on each lane lowers to
`catchUp` after `jitterMs`, and every daemon's wake literal (one control-codegen `wakeScheduleLiteral`) carries it.
With it declared, the single lane's `armSchedule` handlers pass the wake to `tick(__wake)` and read
`lastWakeAt: () => __control.lastTickAt("schedule")`, and the lanes' `armScheduleLanes` handlers do the same per
lane. `schedule-catchup.present.digests.json` pins channel, managed and batch in both forms. A spec without
`catch_up` compiles to the same bytes, so no other digest moves.

**Delegated merges — new pins only.** `permissions.delegation.merge` lowers inside the ceiling as `merge:
{heldOutChecks, maxFiles, maxLines, mayChange, method, protectedPaths, repositories, watchMs}`, keys sorted:
`mayChange` is the spec's `may_change` as written, in NFC, and `protectedPaths` are the built-in ones, then the
spec's own, each once. `delegation-merge.present.ir.json` pins a cli spec's lowered permissions. No emitter reads
the ceiling, so no digest moves. On voice, onchain and onchain-game a declared ceiling now says that no delegated
action reaches the shape (an `accepted-but-unwired` warning), and emits the same files.

**A person's merge and revert are ship commands.** `crewhaus work merge` and `crewhaus work revert` join the
ship commands a command tool always asks before running, so an agreement over `Bash` or `RunCommand` appends
four more `alwaysAsk` rules (`Bash(crewhaus work merge)`, `Bash(crewhaus work merge *)` and the same for
`revert`) after `Bash(crewhaus deploy promote *)`, and its `decisionPolicy` lists them in `ask`.
`authority.present.ir.json` moves with them, and in `authority.present.digests.json` only `cli-authority`'s
`agent.ts`, the one spec in that corpus whose tools include Bash. A spec without `permissions.authority` compiles
to the same bytes.

**The agreement spares the harness's own setup.** A writer whose class runs on its own gets
`alwaysAsk <Tool>(<path>)` for the spec (`**/crewhaus.yaml`, `**/crewhaus.yml`), `**/.crewhaus/**`,
`skills/**`, the memory files at the root and the files a stdio MCP server starts from, ahead of the
agreement's allows (a tool that acts beneath a directory gets the same paths at the root alone), with
one allow ahead of them for a work item's checkout (`.crewhaus/workspaces/*/wt/**`). `Bash` and
`RunCommand` ask for every merge, push, release, publish and `gh api` line, and, where the owner let
listed commands run on this computer, for a line that names the setup. Moved: the cli spec's `agent.ts`
in `authority.present.digests.json` and its lowered rules and `ask` list in `authority.present.ir.json`
(it carries `write` and `bash` and lists `bun test` with `checks_on: this-computer`). The nine shapes'
agreement pins and every other digest stay as they were.

**What a harness's evals measure with is the owner's to change.** The agreement's protected setup also
names the eval inputs at the workspace root: `eval/graders.yaml`, `graders.yaml`, `eval/dataset.jsonl`,
`eval/sentinel.jsonl` and `eval/sentinel-baseline/**`, so a writer whose class runs on its own gets
`alwaysAsk <Tool>(<path>)` for each after the memory files (a tool that acts beneath a directory gets the
same paths), and, where listed commands run on this computer, a command line that names `graders.yaml`,
`eval/dataset.jsonl` or `eval/sentinel` asks too (`Bash(**graders.yaml**)` and the rest, after
`Bash(**LESSONS.md**)`). A spec under an agreement that declares `learning.exam`, a stdio MCP server or a
spec file named other than `crewhaus.yaml` also carries those files in `decisionPolicy.setupFiles`, and its
approvals literal prints them. Moved: the cli spec's `agent.ts` in `authority.present.digests.json` and its
lowered rules and `ask` list in `authority.present.ir.json`. The corpus declares no exam, MCP server or spec
name, so `setupFiles` moves no pin; the nine shapes' agreement pins and every other digest stay as they were.

**A managed daemon's own id and its scheduled turns — `managed`'s `daemon.ts` only.** The boot refuses a reserved
deployment id: `checkFederationDeploymentId(process.env)` runs before the signing secret is resolved and exits 21.
Each scheduled turn runs inside its tenant's scope (`withTenant`) and is recorded by managed-runs
(`managedRuns.runScheduled`), on the single lane and on every named lane; the report of a parked one names the
command that decides it (`reportForLog`). Moved for the boot check and the federated turn's options: every managed
`daemon.ts`, in `absent-corpus.digests.json`, `authority.present.digests.json` and
`repositories.present.digests.json`. Moved for all of it: `schedule-object.digests.json` (managed-cron and
managed-interval), `schedule-lanes.present.digests.json` (managed-lanes) and `schedule-catchup.present.digests.json`
(both managed entries). No `agent.ts` and no other shape moves.

**A federated call to a managed daemon — `managed`'s `daemon.ts` only.** An authorized federated call is run and
recorded by managed-runs: the emitted `dispatch` calls `managedRuns.runFederated` with the tenant and the payload, and
`createRunContext` is no longer imported. `authorize` is `federationPeerGate`, and `proxySecret` is
`CREWHAUS_FEDERATION_PROXY_SECRET`. Moved: every managed `daemon.ts`, in `absent-corpus.digests.json`,
`authority.present.digests.json`, `repositories.present.digests.json`, `schedule-object.digests.json`,
`schedule-lanes.present.digests.json` and `schedule-catchup.present.digests.json`. No `agent.ts` and no other shape
moves.

**The build a bundle's repositories come from — the `repositories` specs only.** The one call,
`bindWorkspaceRepositories({…})`, carries `specHash` as its last key: `specRevision` of the text compiled, the same
revision the bundle's stamp and the deployment record hold. Moved: the entry file that makes the call, once for each
of the five shapes of `repositories.present.digests.json` (`daemon.ts` on channel, `agent.ts` on the others). A spec
that binds no repository prints nothing, so no other digest moves.

**A command line asks by what it names, whichever tool runs it.** Under an agreement a tool that runs a command
line on this computer asks for a ship command anywhere in the line (`Bash(**git** push**)` and the rest, one glob for
each family's program and last word, with `git-push` and two for a git alias beside git's). Where listed commands run on this
computer it also asks for the setup by the names a change of directory leaves (`dataset.jsonl`, `sentinel.jsonl`,
`sentinel-baseline`, and `skills` wherever that name ends), for a line that holds a variable or a substitution or
names a shell with options or as its last word, and `Bash` for one that holds `~`, a brace list or a file pattern. Moved: the
cli spec's `agent.ts` in `authority.present.digests.json` and its lowered rules and `ask` list in
`authority.present.ir.json` (the one spec in that corpus that carries `bash`). The other shapes' agreement pins and
every other digest stay as they were, and a spec without `permissions.authority` compiles to the same bytes.
