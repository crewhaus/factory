# @crewhaus/control-service

The control plane's composition root ([#507](https://github.com/crewhaus/factory/issues/507),
[#513](https://github.com/crewhaus/factory/issues/513)). Every change a person makes to a harness,
from Home or from the CLI, is a **command**: its receipt is written before anything runs or answers,
so "accepted" is never "done", and a crash leaves a record that the next start can act on.

The design is in [module brief 325](https://github.com/crewhaus/docs/blob/main/module-briefs/325-control-service.md).
This package never imports `@crewhaus/hangar-server`, and a compiled harness loads one module of it: a
channel's adapter resolves approvals through `./approval-resolve`. The package so stands below the
compiler and `@crewhaus/creation-engine` and depends on neither: packages are published in the order
of their dependencies, and a circle has none.

What a build is judged by before it is activated has subpaths of its own, which load neither the
compiler nor a model adapter: `./gates` (the five checks, judged from facts), `./agreement-view` (the
agreement read from a spec and written back, and what a spec's tools reach) and `./spec-places` (where
each shape keeps its tools and instructions). The creation engine writes a harness by the same modules.

```ts
import { currentLocalIdentity, homeAuthorizeActor, wireControl } from "@crewhaus/control-service";

const control = wireControl(
  {
    hangarRoot,
    supervisorFor,
    drainRequest,
    identity: currentLocalIdentity(),
    probe: ops,
    authorizeActor: homeAuthorizeActor({ hangarRoot, groupsOf, now: Date.now }),
  },
  { mode: "direct" },
);
await control.commands.recover({ harness: dir });
const answer = await control.commands.submit(
  { kind: "controls.stop", target: `home/harness/${hrn}`, ledger: { harness: dir }, via: "cli" },
  async () => ({ settle: { state: "succeeded" }, value: "stopped" }),
);
```

## Modes

| Mode | Head | What it adds |
|---|---|---|
| `server` | Home | at boot, after adoption and the job queue's restore: recovery over every registered harness and Home's own ledger |
| `direct` | the CLI | before its first change to a harness: recovery of that harness only |

A mode changes where calls land, never what a call does: `crewhaus daemon stop` and Home's Stop write
the same receipt to the same ledger.

Every head passes `homeAuthorizeActor({hangarRoot, groupsOf, now, domains?})` as `authorizeActor`: a
command dispatched from its receipt, when it is submitted, recovered or started as a job, runs only
while its actor still holds the permission over a fresh read of the access records, through exactly
the live credential its receipt names when it names one. A receipt names a credential only together
with its own principal. A head without domain checkers refuses a domain permission.

A command under an owner's rule for Home's assistant is checked against that rule as well
(`assistantRules.allows`), and against `assistantMayAct` where a head passes one: it runs only while
the rule stands at that revision, on that harness, for that operation, and the assistant may act. A
managed run queued under one waits for its daemon, which asks nothing, so Home cancels it once the rule or
the assistant no longer lets it start (`rule-ended`): as either is turned off, and otherwise on its next
pass, within about a minute (`assistantRules.ruledOut`). On a harness that a rule covers or covered, any
waiting run whose receipt can't be read is cancelled too (`rule-unreadable`), since nothing says whether it
is under one. While Home is not running, or the harness is not on Home's list, such a run goes by the rule's
end date, and Home asks again as soon as it can.

## Receipts

| Ledger | Holds |
|---|---|
| `<harness>/.crewhaus/run/control/commands/` | every command about a harness, from either head |
| `<hangarRoot>/control/commands/` | commands about Home itself, and about a harness whose directory is gone |

A receipt holds ids, refs, keyed digests and states: never an argument, an input or a secret. Its
`actor` is the linked principal (`prn_…`) when Home's access records link the local user, and
otherwise `local:#<keyed digest>` under the ledger root's own key. Its `fingerprint` is a keyed digest
of the kind, the target, the path parameters, the query and the body without the fields the route
marks secret. Every row is the whole
receipt, folded by id through the `command` machine of `@crewhaus/control-contract`.

`commands.submit(request, effect?)`:

1. A request that is refused before acceptance writes nothing: an unknown kind, a malformed
   idempotency key or target, an unreadable digest key, a ledger that refuses the write.
2. The `accepted` receipt is written, stamped with the process that owns it (`executor`).
3. With an inline `effect`, it runs now and the receipt moves straight to its final state. It never
   writes `running`, so a refused start stays `rejected`. It is handed the check of whoever submitted
   the command, so an effect that starts work asks again right where the work starts.
4. Without one, the kind's registered executor runs it: `accepted → running → final`, through a
   compare-and-set, so two executors never both run one command.

## Idempotency

An `Idempotency-Key` value becomes the claim `idem/<first 32 hex of sha256(actor, harness, kind, key)>`;
the raw key is never written. The same key and fingerprint answer the original receipt as it stands,
also while it is still in flight, with `replayed: true`; a different request under the same key is
refused with `idempotency_key_reused`. A key is honoured for seven days: an older claim is removed on
the next touch. A claim whose receipt never landed is completed from the claim on the next touch.

## Recovery

`commands.recover(scope)` looks at `accepted` and `running` receipts whose executor is provably dead
(the mutating lease's rule, `holderProvablyDead`, or a start before the machine last booted):

| Found | Action |
|---|---|
| a job's receipt | the job queue moves it; Home settles one no job row names as `unknown` |
| one a member confirmed for Home's assistant (its `authority` is an `assistant-rule`) | `unknown`: interrupted, needs a decision, never run again |
| a control a later control of the same family on the same harness overtook | `unknown`: superseded by a later command, never run |
| a disable or enable in a harness's ledger after which another command recorded a disable in the operator record | `unknown`: superseded by a later command, never run |
| a daemon start accepted before the machine booted | `unknown`: not started, the machine restarted |
| `accepted`, safe to repeat | run again |
| `accepted`, not safe to repeat | reconcile: done → `succeeded`, not done → run again, else `unknown` |
| `running`, safe to repeat | the first recoverer to claim `recover/<cmd>` runs it again, or settles it `failed` (forbidden) when its submitter may no longer do it |
| `running`, not safe to repeat | reconcile: done → `succeeded`, not done → `failed`, else `unknown` |
| a legacy kind, or no executor | `unknown`: interrupted, needs a decision |

A receipt that names a credential or a sign-in session runs again only when the check of it answers
yes. When that cannot be decided now, the receipt is left as it is and nothing runs; a recovery that
had already claimed it gives the claim up, so a later one that can decide acts on it.

A control runs again only while it is the latest of its family on the harness: once an operator has
started, stopped or drained the daemon since, re-running an older daemon command would undo theirs.
The families are daemon (`controls.start`, `stop`, `restart`, `drain`), intake (`controls.pause`,
`resume`) and deployment (`controls.disable`, `enable`), each on its own; `controls.retire` is in
none, and has no executor, so it is never run again. The harness's operator record counts as a later
control of the deployment family: a disable another command recorded there at or after a disable or
enable was accepted overtakes it. A retire stamps that block with its own receipt's id, so a retire's
disable outranks every earlier disable or enable on that harness that never finished. A recorded
enable overtakes nothing this way; the family rule alone decides what it outranks.

It answers `{redispatched, reconciled, unknown}`, and `runsInterrupted` when a run sweep closed a
run: the core's sweep marks a chat message a channel daemon accepted, and whose process died before
its turn started, `interrupted` (`reason: "not-processed"`, by `sys:reconcile`). Recovery writes, so
it never runs on a read.

Each head stamps its receipts with its own process (`executor: {pid, startedAt, host, head}`). Both
heads pass their probe through `withOwnStartTime`, which answers the head's own start time from its
clock, so stamping never starts a helper program; a stamp whose start time no probe confirmed carries
`probed: false`, and recovery judges it by its pid alone.

## Areas

`src/areas.ts` composes every area's executors and reconcilers for every head, with one commented
placeholder per area, each between blank lines. `wireControl` refuses a composition with a kind no
module declares, a kind registered twice, an area with no module, or a kind that is not safe to repeat
with an executor and no reconciler. The core registers daemon control: executors for `controls.start`,
`stop`, `restart` and `drain` (the supervisor's verbs with their default options, adopting a daemon
first) and one reconciler for start and restart (a live runfile whose daemon started after acceptance).
It also registers the decision service's kinds, `decisions.resolve`, `decisions.supersede`,
`rules.create` and `rules.revoke`: each executor observes what its receipt's target names (the
decision claim, a request's row, a rule's row) and settles by it, and acts again on nothing. They act
on records alone, so their area declares them `unsupervised` and they run with no supervisor.

## Operator controls and retire

`applyOperatorControl(ctx, {kind, quiet?, reload?})` is the only writer of a harness's operator record
(`.crewhaus/run/control/operator.json`) for `controls.pause`, `resume`, `disable` and `enable`: the
block it writes carries the receipt's stored actor (`by`) and id (`cmd`). Writing the record is the
effect, so the receipt settles `succeeded` once it is written; then the head's control client `reload`
asks a running daemon to read it, and the receipt's daemon effect says what it saw (`confirmed`,
`applies within a second`, `applies when it starts`, or `recorded, not enforced` for a build without
the route). A record that cannot be read is never written: the receipt is `failed`, `unavailable`.
The same function is the four kinds' executor (records only, `unsupervised`): run by recovery it leaves
a block that already names the receipt alone, and otherwise writes a pause with the standard notice,
since a receipt keeps no argument. `recordDesired(dir, desired)` records whether the harness should be
running, for the recovery after a reboot; both heads lend it to their supervisors.

`retireSteps({harnessDir, receipt, hangarRoot, stop, stopDaemon?, ...})` is retire's own part: stop
(with `--stop`) and disable, cancel queued runs (taking each run's claim first), expire open approvals
and unspent grants with reason `retired`, revoke standing rules, run every area's retire revoker, then,
after the archive, disable the harness again in its live directory (the archive took its operator
record), append `harness.retired` to `<hangarRoot>/control/lifecycle.jsonl` and mark the registry row
of its own directory archived: the row whose directory is the harness's, by its spelling or its real
location, and only when that row carries the harness's own id. An area registers a revoker in `AreaRuntime.retireRevokers`;
`retireRevokers(areas)` lists them in composition order, and `wireControl` refuses a name registered
twice. `controls.retire`'s reconciler reads the lifecycle record.

## Decisions and standing rules

`decisions` is the one way a tool approval, or a request to a harness's owner, is decided, from
Home or the CLI. The surface says who asks (`DecisionActor`): Home's signed-in principal, the CLI's
local user (who counts as the member Home's access records link them to), or nobody; a display label
is shown with the decision and carries no authority. On a harness with an approver projection a
decision counts only from a member whose class reaches the request's (session-store's
`principalAuthorizer`). The service writes no receipt itself: Home's receipts middleware and the
CLI's `commands.submit` do. A tool approval's step is `resolveToolApproval`
(`@crewhaus/control-service/approval-resolve`), which a channel daemon's buttons call too: its
imports reach no Home package, so a compiled daemon can load it.

A grant with `always` also makes a standing rule: the narrowest allow that covers the approved call
(permission-engine's `narrowPatternFor`), for 30 days unless `days` says otherwise, kept as a row in
`.crewhaus/run/control/standing-rules.jsonl` beside its `.crewhaus/settings.json` entry. Only the
owner makes one; a member's `always` grants once and files a `dec_` request the owner answers.
`rules` lists live rules, waiting requests and whole-tool allows no record keeps, and ends a rule.
`harnessForSessionRoot` finds the harness a session root found through the environment belongs to,
and `settingsWriteClass` says which class a settings change needs.

### When a record can't be written

A decision, the spend of a grant, an activation and an owner's yes to a rule ask their record first
whether it can take a line. While it can't, the answer is `unavailable`, its reason names the file by
its place in the harness, nothing is claimed, and the same act can be asked for again. What ends or
stops something is claimed whatever happens to its line, and what is claimed is read as made: a rule
that is stopped decides nothing from then on, also while its line is missing. An act that is claimed
and whose line then fails says that it stands, and a spent grant is carried out by the caller that
spent it.

- A person's grant is handed to the merge executor while its spend can be written. One that could not
  be spent after all is handed over again by a later pass; when the command could not even claim how it
  ended, after ten minutes.
- A rule's grant that was not carried out is asked again: a new decision takes its place, for a person
  or for a rule that still applies. That is done once, however many passes run. One whose use is claimed
  and that is still unspent after ten minutes is asked again too, and its use counts no more: the effect
  runs only after the spend.
- An owner's yes to a requested rule is given while the rule's record, and for a standing rule the
  settings file, can take the rule. A yes whose rule stopped before its line, or before its entry in the
  settings, is finished by giving it again; so is an activation that stopped before the earlier build
  ended. `--always` decides the call as well, so it is not given twice: when its rule can't be made after
  the call is decided, the answer says so and no rule is left.
- Revoking all rules stops each one as it is at that moment. A rule that could not be stopped, one whose
  newest change can't be read among them, is named in the answer, which is then no success. A retire
  reports its step as failed, and the passes that end what is due name it too.
- What the agreement says about an overdue request is applied first: while that can't be done, nobody
  else decides it.

## Jobs

`jobs.wrapStore(store)` wraps the job queue's store, so a command carried out by a queued job moves
with it: running, done, failed, cancelled (a running command that is cancelled is `failed`, outcome
`cancelled`), and interrupted (`unknown`; a read-only job's is `failed`). A job row carries the
command's id, who queued it and the permissions its submit needed (`commandId`, `by`, `needs`).

`jobs.wrapRun(run)` wraps the queue's runner, so a job that carries a command starts only while its
submitter may still do it, also when the queue's restore puts it back after a restart: its kind's
permission and every permission in its `needs` must still hold, whatever state its receipt is in. A
refused job never calls the runner: it ends `cancelled`, and a receipt that has not settled moves
`accepted → rejected`, outcome `forbidden`. A legacy route's kind is checked against its route's
permission (`permissionOf`).

The job starts once its receipt is `running` under this process: the runner waits for that move, reads
the receipt again, and runs only when it says so. A receipt that a revocation or its own submit
settled first, or a move that cannot be written, ends the job `cancelled` without running it.

## Runs

`runAdapterFor(target)` names the adapter that carries out a harness's runs, from one table
(`RUN_ADAPTER_SHAPES`) that Home's `runs.create` capability reads too:

| Shape | Adapter | How a run starts |
|---|---|---|
| cli | job | a `0600` record under `.crewhaus/run/control/inputs/`, then one `crewhaus run --input-file` job |
| crew, workflow, graph | job | the input text in a `0600` file, read on stdin by one job |
| managed | managed | queued for the daemon's follower under the tenant `home`, and the daemon woken |
| every other shape | daemon | not started this way: the answer names the shape's own intake |

Each operation is planned first (`createRun`, `cancelRun`, `resumeRun`): a refusal (the operator record,
a build older than 0.9.0, a daemon that is not running, a run that ended) is answered before the command
is accepted, so it writes nothing. The plan's effect runs once the receipt is written. Every start asks
again whether whoever asked for the run may still start it (`h.run.submit`, through exactly the
credential and the sign-in session they came through), once its row is on the run ledger. A job is asked
about again when its turn comes, and once its hooks have run, right before it is spawned. A run refused
there is cancelled (`authority-revoked`) and its receipt is `rejected`, `forbidden`; so is one whose
check cannot be decided, when its receipt names a credential or a session. While the list of harnesses
cannot be read, a start counts the harness in no group, so one that rests on a role on a group is
refused. A managed run's daemon cannot ask, so it starts a run Home queued only once Home has admitted
it (`admitManagedRun`), which Home does when the check has passed. It waits no longer than the token it
was queued with, or the rule for Home's assistant it was queued under, lasts. While runs wait, a
revocation cancels them, and Home asks again once a minute about whoever a command names on each
(`expireQueuedRuns`, with `revocations.mayStart`), and about the rule for Home's assistant that command
is under, if any (`assistantRules.ruledOut`): on a no the run is cancelled (`authority-revoked`, or
`rule-ended` for the rule), and one whose asker cannot be decided, also because the list of harnesses
cannot be read, is asked about on the next pass. So a run also ends when a role ends with no access
change (its harness left a group), and, within about a minute, when Home sees its harness again after a
while without its folder.

A revocation reads the list of harnesses (`registeredHarnesses`). A list that cannot be read is not an
empty one: the sweep throws, the receipt says nothing was looked at, and the catch-up holds its place. A
harness whose folder is not there is named (`harnessesAway`), and holds nothing back. The catch-up's
full pass and the question asked once a minute leave what waits for somebody this Home's access records
never held, or for a rule its records never held: another Home over the same harness let them in, and
settles its own.

A job's environment names its run (`CREWHAUS_RUN_ID`) and the origin of its input
(`CREWHAUS_INPUT_ORIGIN=api`); its argv is a closed vocabulary.

A cancel goes by the run's folded state: a queued run is cancelled once its claim is won
(a run that already started is answered `running`); a running one is stopped by whoever
holds it; a parked job run is cancelled with no daemon running, after what it waits on is
withdrawn (`run-cancelled`, naming the run): the requests bound to it, to the top-level runs
its job started under it (`childRunsOf`) and to the runs those continue. It and each of its
parked runs end `cancelled`, so no id or session of theirs resumes. A request that can't be
withdrawn is named in the answer, and keeps neither the others nor the run from ending;
cancelling the run again withdraws what is left. So does cancelling a run again that was
running and has been stopped. When the harness keeps its sessions outside
its folder, the run is cancelled and the answer has a `decisions` effect `unknown`: the
requests could not be looked at. While the run ledger can take no line, or the approvals
can't be opened, read or locked, the cancel fails and nothing changes. A parked managed run
keeps its requests with its tenant, and is not cancelled here. A resume starts a parked job
run the API started again under the same run once what it waited on is decided; the job's
loops continue the run that parked, so the decided grant is spent once. The CLI twins are
`crewhaus runs list|show|create|cancel|resume`.

A repeated `Idempotency-Key` is answered before anything is planned: `commands.replayOf`
reads the first receipt the key names, and writes nothing.

## Exits

A CLI command refused by the control plane exits through `EXIT_FOR_ERROR` in `@crewhaus/control-contract`:
the band 50-56 of `@crewhaus/errors`' `EXIT_CODES`. A `rejected` receipt exits 55, or 38 when its outcome
is `disabled`.

## Limits

- A harness run from a directory with no `.crewhaus/run/` takes no mutating lease from the CLI; the CLI
  never creates that tree just to take one.
- Recovery cannot judge a process on another host, so a receipt stamped elsewhere is left alone.
