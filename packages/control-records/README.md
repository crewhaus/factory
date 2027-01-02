# @crewhaus/control-records

The file layer under the shared control core ([#507](https://github.com/crewhaus/factory/issues/507),
[#513](https://github.com/crewhaus/factory/issues/513)). Every control fact about a harness is a
file inside that harness. This package decides how those files are appended to, how an exactly-once
fact is settled, how a large file is read from its newest end, and how a reader resumes without
missing or repeating a line.

The design is in [module brief 324](https://github.com/crewhaus/docs/blob/main/module-briefs/324-control-records.md).
It is light and node-only: it imports `@crewhaus/control-contract`, `@crewhaus/infra-utils`,
`@crewhaus/tool-safety`'s `/fs` and `/regular-file`, and Node built-ins, and it spawns no process, so
a compiled daemon can import it. `surface.test.ts` holds that.

Primitives land here ahead of their callers. One caller is wired today, Hangar's approvals inbox, and
each export names its first consumer below.

## Files

`controlPaths(harnessDir)` spells these, relative to the harness, so no caller does; its first consumers
are the run ledger and the receipts. Directories are created only on a write path, `0700`; files are
`0600`. A file appears when a write first needs it, never at boot or on a read.

| Under `<harness>/.crewhaus/run/control/` | What it is |
|---|---|
| `lock` | the lock that orders fold-then-append sequences |
| `claims/<kind>/<name>.json`, `claims/gen/<object>/<n>.json` | one file per exactly-once fact: `{v, claim, at, seg, record}` |
| `<ledger>/NNNNNN.jsonl`, `<ledger>/watermark.json` | a segmented ledger, and `{v, seg, at}` for what has been dropped |
| `<ledger>.jsonl` | a single-file ledger, which never rolls; its positions are at segment `0` |
| `keys/digest.key` | the harness's digest key: 64 lowercase hex and a newline |
| `leases/mutating.json` | `{v, pid, startedAt?, host, head, kind, acquiredAt, leaseRef, cmd?, decider?, owner?}` |
| `operator.json` | whether intake is paused and the deployment disabled |
| `approvers.json` | the harness's copy of who may decide what, Home's address (`homeUrl`) when the owner set one, and the Home root whose access records wrote it (`accessRoot`) |
| `runs/NNNNNN.jsonl` | the run ledger (`runsLedger(harnessDir)`, on the run machine) |
| `attention/NNNNNN.jsonl` | what people did about inbox items (`attentionActionsLedger(harnessDir)`, on no machine): ids, closed codes and times |

`controlPaths(harnessDir).heartbeatFile` is `.crewhaus/run/control-heartbeat.json`, beside the control
token and outside `control/`: when a daemon last said it was alive.

Every primitive takes a containment root plus record paths relative to it, so the same code serves a
harness directory, a session root and the Hangar root.

## Ledgers and claims

A ledger is `{root, records: {dir} | {file}, lock, claims, machine?}`, each path relative to `root`;
`harnessLedger(harnessDir, records, {machine?})` fills in the shared lock and claims (first consumers:
the run ledger and the receipts). `machine` is set only for an object on a
control-contract machine. A record's lifecycle fields are its top-level `id` and `state`.

A claim file, published whole and exclusively, **decides** an exactly-once fact. The lock only orders
appends: the shared lock policy steals any lock older than 30 seconds, so a writer paused across a
laptop sleep can wake to find another inside. A crash between claim and append is repaired on the
next touch, and that repair can race a slow but live winner, so a claim's record can land twice.
**Every fold counts one record per claim and id, the first line, and only the caller answered
`won: true` may perform the effect.** A repair copies its record whole, so its duplicate shares both
and counts once; a row with no string `id` is keyed by its claim alone. A name that an expired claim
gave up and a new record claimed again, with a new id, is a new object, and a crash between that claim
and its append is repaired like any other (first consumer: idempotency keys).

| Export | Contract | First consumer |
|---|---|---|
| `append(ledger, record)` | One `O_APPEND` line, no lock and no read. A line of 4,096 bytes or more, its `\n` counted, is refused with `too-large`. | the run rows |
| `withLedgerLock(ledger, fn)` | `fn` runs under the lock with a locked append that first seals a torn final line. | the run ledger and the receipts |
| `appendAllLocked(ledger, records)` | Many lines for a caller already holding the lock, in one write per block of about 256 KB, with a turn for other work between two blocks. Answers how many were appended, and why no more. | Home's change log |
| `ledgerAppendRefusal(ledger)` | Why the ledger can take no line now, or `undefined`. Nothing is written and no file is made. | the cancel of a parked run |
| `publishClaim(ledger, claim, record)`, `readClaim(ledger, claim)` | `<kind>/<name>` or `gen/<object>/<n>`; a second publish answers `code: "exists"`; anything else is refused. | session-store's `decide` |
| `publishForLine(ledger, claim, record)` | `publishClaim` for a claim that a line of the ledger follows: while the ledger can take no line, it answers why, and nothing is claimed. | a vote on a deployment |
| `appendClaim(ledger, {claim, record})` | Publish, then append stamped with `claim`. Answers `{won: true}` or `{won: false, winner}`. A claim whose `seg` is below the watermark is never repaired. | decisions, idempotency, receipts |
| `appendClaimLocked(ledger, {claim, record})` | `appendClaim` for a caller already holding the lock, so one lock covers the claim and the writes that act on it. | the invite accept |
| `casAppend(ledger, id, expectState, next, precondition?)` | Fold, check, publish `gen/<id>/<g+1>`, append `{...next, id, gen}`. Answers `{applied: true}` or `{applied: false, current, illegal?, precondition?}`. A `precondition` `{inState, exactly: [{id, gen}]}` is checked on the same fold, under the lock: the objects in `inState` must be exactly the listed ids at their generations, or the answer is `precondition: "changed"` and nothing is claimed or appended. Generation claims are never removed. | activation, `dec_` decisions, attention overlays |
| `casAppendEachLocked(ledger, moves)` | `casAppend` for many moves of a caller already holding the lock, all decided from one fold, with a turn for other work every 100 of them. | rules past their end |
| `casAppendForLine(ledger, id, expectState, next, precondition?)`, `casAppendForLineLocked(…)` | `casAppend` that asks the ledger first, as `publishForLine` does. A lock that can't be taken is answered like a line that can't be written, named by its place. The second is for a caller already holding the lock. | the decisions of control-service, each spend of a grant, activation |
| `withLedgerLockOrRefusal(ledger, fn)` | `withLedgerLock`, answering a lock that can't be taken by its place. | the writes of rules |
| `foldStanding(ledger)` | `foldStates` with each object as its newest move leaves it, also while that move is only claimed. `owed` lists the objects whose line is missing, `unread` those whose newest claim can't be read. No lock and no write. | the readers of decisions, rules, deployments, changes, plugin grants and receipts |
| `movedSince(ledger, kept)` | For a reader that keeps what it read of the lines: the newest record of each `[id, gen]` that has moved since. One look for each, and a fold only when one moved. | Home's inbox, its overview rows, its list of running work |
| `writeOwedMoves(ledger)` | Adds the lines claimed moves still miss, once the ledger takes lines. | control-service, before an act and in its passes |
| `moveRefusal(ledger, id)` | Why an object can't be moved now (the lock, the line, the claim, or a newest move that can't be read), or `undefined`. Nothing is written. | what is done before its record is moved: a spec that is written, a change that is adopted |
| `foldStates(ledger)` | Every retained segment, uncapped, through the machine. An illegal row is kept, returned as an anomaly `{id, from, to, at}` and never applied. | the run ledger and the receipts |
| `expireClaim(ledger, claim, notBefore)` | Under the lock, re-reads the claim and removes it only while its `at` is older than `notBefore` (epoch ms). A younger, missing or unreadable-time claim stays; a generation claim is refused and never removed. The removal never follows a link. | idempotency keys, honoured for seven days |
| `expireClaimHeldBy(ledger, claim, receiptId)` | Under the lock, re-reads the claim and removes it only while its record's `id` is `receiptId`. A claim held by another id, or missing, stays; an unreadable claim is a failure answer; a generation claim is refused and never removed. The removal never follows a link. | Home's delivery receivers |
| `dropSegmentsBefore(ledger, seg)` | Under the lock: the watermark first, then the files. It only rises, and the newest segment is never dropped. | the scheduler's retention |

**A claimed move is made.** Every compare-and-set starts from the object's newest claim, and
`foldStanding` reads it, whether or not its line could be added; the next writer that can adds the
line. A compare-and-set whose line fails after its claim answers `claimed: true`. A reader that lets
something act on a rule, a grant or a decision uses `foldStanding`, and takes an object whose newest
claim can't be read for one that allows nothing. `readStandingRules` and `readDelegations` leave such a
rule out and name it in `unread`, so that what ends rules says which it could not end.

Objects move by a claim in the ledgers of decisions, deployments, delegation rules, standing rules,
changes, command receipts, plugin grants and the inbox's actions. There `foldStates` and `readPage` serve
histories and lists of lines (Home's event stream, the search index, a rule's history), which show a
claimed move once it has its line. `claimed-moves.test.ts` holds every package to that. In every other
ledger the line is the move.

`publishForLine` and `casAppendForLine` ask the ledger first: while it can take no line, they answer
why, and nothing is claimed. They are for what allows something, or answers someone who can ask again.
What ends something is claimed without asking.

Generation claims are keyed by `id` alone, so ledgers that share a claims directory must not reuse an
id. A refused publish or append answers tool-safety's `SafeFsFailure`. A lock that cannot be taken rejects
with `withFileLock`'s own error, its message intact. Anything but a regular file at the lock's name is
refused in the same words before the lock is created, so no OS creates the lock through a link.

**Segments.** A writer appends to the highest-numbered `NNNNNN.jsonl`. Past 8 MiB, the writer targets
the next number and creates it exclusively; a racing roller appends to the same new file. Nothing is
renamed, so an appender that opened a rolled segment can still land a late line. Every segment below
the watermark is evicted, even one not yet unlinked.

## Readers

| Export | Contract | First consumer |
|---|---|---|
| `readTail(root, given, {maxLines, maxBytes, followLeafSymlink?})` | Reads backwards, at most `maxBytes` plus one chunk. The newest complete lines in file order, `truncated`, `gaps`, `torn`. An absent file and a refused open are distinct answers. | Hangar's approvals inbox |
| `readPage(ledger, {limit, before?})` | Newest first across segments down to the watermark: `{items, next?, snapshotAt, gaps}`. `snapshotAt` is taken first and bytes past it are ignored, so "list, then resume from `snapshotAt`" has no gap and no duplicate. | the v1 lists |
| `snapshotAt(sources)` | A vector at the end of each source's last complete line, holding up to its newest two segments. | the resumable streams |
| `resume(sources, vector, {maxLines, maxBytes})` | `{items, next, waiting}`; items are `line`, `gap` or `reset`. Never throws on what a client sends. | the resumable streams |

A torn final line waits. A complete line that does not parse to a JSON object is a gap, and reading
goes on. A vector's position is control-contract's `CursorPosition`: `off` is the next unread complete
line and `tail` is the first 8 hex of sha256 over the up-to-64 bytes before it. A mismatch, a shorter
file or a mid-line offset is a `reset`; a position below the watermark is an `evicted` gap. `next` holds
the last two segments read into, so a line landing in the previous segment just after a roll is
delivered, and always passes `encodeCursor`. The wire string is control-contract's codec, called by
the HTTP layer.

## Safety records

Both readers are synchronous, take no lock, create nothing and consult no environment variable. Each
caches for one second per path by an injected clock, through its `create…Reader`. Absent is not an error. A file that is empty, torn, over its cap, a
link, a directory or otherwise not the record is **unreadable**, and so is a missing file with a regular
file anywhere up its path inside the root. The reason names the file and the fault, never a value from it.

| Export | Contract | First consumer |
|---|---|---|
| `readOperatorRecord(harnessDir)`, `createOperatorReader({now})` | `operator.json`: `{v, rev, intake, deployment, desired}`, cap 64 KiB. A reader is a function with a `refresh(harnessDir)` that reads the file now and keeps that answer. | the supervisor's start gate |
| `refreshOperatorRecord(harnessDir)` | Reads `operator.json` now through the default reader and keeps that answer, so every door reading through it, `intakeVerdict` included, answers from it at once, whatever the clock says. | the control plane's `POST /control/v1/operator/reload` |
| `operatorVerdict(read)` | `{intake, start, unreadable}`. Disabled wins over paused. Unreadable is paused and refused. | the supervisor's start gate |
| `readApproverProjection(harnessDir)`, `createApproverReader({now})` | `approvers.json`, cap 1 MiB. Absent is single-owner mode, present is enforced, unreadable fails closed. An answer goes straight to `verifyDecision`. Unknown keys stay on it. | the runtime's consume check |
| `intakeVerdict(harnessDir, {read?})` | `{state: "open"}` or `{state: "closed", reasons, notice, code, exitName, retryAfter?}`. Read `state`, `code`, `exitName`, `notice` and `retryAfter`; never switch exhaustively on `reasons[].kind`. A door puts `code` on the wire and `exitName` (the `EXIT_CODES` name) on an exit. A record both paused and disabled lists both reasons, so lifting one never lifts the other. The SLO gate's file is not a reason. | the doors that admit work, and `assertRunnable` |
| `assertRunnable(harnessDir, {mode, ignorePause?, read?})` | One answer per CLI entry point. It never exits or throws for an operator state; `exitName` names the exit code. | the CLI's entry points |
| `writeOperatorRecord(harnessDir, change)` | The record's one writer, format and lock only: `change` replaces each block it names whole (`intake`, `deployment`, `desired`). Under the control lock, from a fresh read: an absent record starts at `rev` 1 with `desired: "stopped"`, a present one gains one `rev` and keeps top-level fields it does not know, and one that cannot be read is never written. Atomic, `0600`, never through a link; the default reader is refreshed after. Answers `{ok: true, record}` or `{ok: false, reason}`. Never call it while holding a ledger lock: it takes the same lock. | the control service's operator controls and `recordDesired` |

`notice` in the operator record is a string to show, `null` for a pause recorded as quiet, or absent
for the fixed text.

| Export | Contract | First consumer |
|---|---|---|
| `registerIntakeRoot(harnessDir)`, `intakeRoot()`, `unregisterIntakeRoot(harnessDir)` | The directory of the control plane this process serves, resolved, in one slot on `globalThis` under `Symbol.for("@crewhaus/control-records/intake-root")` so two copies in a bundle share it. Absent in every CLI process. Unregistering another directory leaves the slot as it is. | the control plane's `start()` and `stop()`; the runtime's admission at loop start |
| `writeHeartbeat(harnessDir, beat)` | `.crewhaus/run/control-heartbeat.json`: `{v: 1, pid, at, operatorRev, paused, disabled, operatorUnreadable, activeRuns, runLedger}`, written whole, atomically, at `0600`, its directory at `0700` and contained. Only those fields are written. The caller supplies every value. Answers `{ok: true}` or `{ok: false, reason}` and never throws. | the control plane's heartbeat; its first reader is Home's "last verified" |

| Record | `interactive` | `run` | `start` |
|---|---|---|---|
| absent, or open | ok | ok | ok |
| intake paused | ok | `paused`, or ok with `pauseIgnored` when `ignorePause` | ok |
| deployment disabled (wins over paused) | `disabled` | `disabled` | `disabled` |
| unreadable | ok | `paused`, reason `unreadable`; `ignorePause` does not lift it | `disabled`, reason `unreadable` |

## Keyed digests

| Export | Contract | First consumer |
|---|---|---|
| `readDigestKey(harnessDir, {file?})` | `{state: "absent"}`, `{state: "present", hmac}` or `{state: "unreadable", reason}`. Creates nothing. `file` names another key file under the same root. | the decision log; access-control's subject key |
| `ensureDigestKey(harnessDir, {file?})` | For writers. Publishes exclusively; a racing creator reads the winner's key. An unreadable key is refused, never replaced. | the decision log; access-control's subject key |
| `keyedDigest(key, label, parts)` | HMAC-SHA256, lowercase hex, over the UTF-8 of `JSON.stringify([label, ...parts])`. | the decision log |
| `storedLocalActor(key, localActor)`, `LOCAL_ACTOR_LABEL` | `local:#<keyedDigest(key, "local-actor", [actor])>`: what a record holds for an unlinked local OS user, under the key of the root the record lives in. One definition, so records join. | the command receipts; the decision log |
| `storedLocalActorNow(root, localActor, { file? })` | the same, read at once under the root's own key, for a check that can't wait; `undefined` when there is no key or it can't be read | control-service's rules for the assistant |
| `CHANNEL_CONVERSATION_LABEL`, `CHANNEL_MESSAGE_LABEL`, `CHANNEL_SENDER_LABEL` | The labels of a channel message's keyed refs on its run rows: the conversation, the message and an unlinked sender. | channel-adapter-base's `acceptInbound` |

Stored digests join forever, so this format is a pin. The label keeps two purposes from joining.

## Runs a turn has not reached

| Export | Contract | First consumer |
|---|---|---|
| `runsLedger(harnessDir)` | The run ledger, `.crewhaus/run/control/runs/`, on the run machine. One definition for every writer. | the managed daemon's run rows; the runtime's run rows; a channel daemon's accepted messages |
| `appendPreparingRun(ledger, {id, at, trigger, holder})` | `queued`, then `preparing`, for one id, each line refused whole when it is not under 4 KiB. `holder` is `{pid, host, startedAt}`. | channel-adapter-base's `acceptInbound` |
| `newestRunRows(ledger)` | The newest row per id among the ledger's newest `RUN_ROW_PAGE_LINES` (256) lines. A view. | the settle and the control plane's run sweep |
| `settleUnstartedRun(ledger, id, close, accept?)` | Under the ledger's lock, closes a run whose newest row is still `preparing`, keeping its trigger, when the machine allows the close and `accept` agrees; a run the runtime has written after is never written after. | `acceptInbound`; the control plane's run sweep |

## The mutating lease

| Export | Contract | First consumer |
|---|---|---|
| `acquireMutatingLease(harnessDir, {head, kind, cmd?, decider?, owner?}, {waitMs, probe, now, sleep})` | Publishes exclusively. `cmd` and `decider` record the receipt a Home job carries out and the class Home decided for the person who asked. `owner: true` records that Home decided the owner's part of the job; anything else reads as absent. A contender polls until `waitMs`, then answers `{ok: false, holder}` naming kind, head, pid, host and since. | Home's job runner and the CLI's long mutating verbs |
| `withMutatingLease(harnessDir, who, fn, options)` | Runs `fn` holding the lease, and releases it when `fn` returns or throws. | Home's job runner and the CLI's long mutating verbs |
| `readMutatingLease(harnessDir)` | A pure read. | Home's job runner and the CLI's long mutating verbs |
| `holderProvablyDead({pid, startedAtMs?, host}, probe, host)` | The lease's own liveness rule, for any recorded process. | the lease; command recovery, judging a receipt's executor |
| `systemLeaseProbe` | A probe that knows this process's own start time from its clock, reads another process's from `/proc` on Linux, and answers "could not tell" (`undefined`) elsewhere. It starts no program. | the budget ledger (`./budget`) |
| `parsePsLstart`, `parseProcStartTime`, `parseProcBtime` | Pure parsers for `ps -p <pid> -o lstart=`, `/proc/<pid>/stat` and `/proc/stat`'s `btime`. | harness-supervisor's `ProcessOps`; `systemLeaseProbe` |

Only a provably dead holder loses the lease: the same host, and `isAlive(pid) === false`, or a recorded
start time more than 2 seconds from the probe's. A probe that cannot answer means held, a foreign host
is always held, and there is no age rule, because an eval holds it for an hour. An unreadable lease
file is held, with a refusal that says how to clear it. The default probe is `kill(pid, 0)` with an
unknown start time, so holders it records carry no `startedAt`; a caller that may spawn injects
harness-supervisor's `ProcessOps`. This package never imports harness-supervisor.

The budget ledger (`./budget`) records its holders with `systemLeaseProbe` by default, so every
reservation a process writes carries its start time, and a holder on a recycled pid is told apart on
Linux; on macOS and Windows another process's start time cannot be read without starting a program,
so there a holder past its lease stays held until it is provably gone.

## Rules

1. Reads take no lock, create nothing, and never compact or repair. Repair, sealing, retention and key
   creation are writer steps.
2. Every path is resolved inside its root through `@crewhaus/tool-safety/fs`. Nothing is written
   through a link planted at a record's name.
3. No `mkdirSync({recursive: true})` on a record path. Directories are made one contained component at
   a time, and the lock is handed a physical path, checked to be a regular file or nothing.
4. Time, sleep, process probes and the roll threshold are injected or seamed, so tests count work and
   never wait on a clock.
5. Every refusal is typed and names its reason.

**What records hold.** These shapes carry ids, states, actors, digests and refs. The operator's `reason`
and `notice` are the one operator-typed text. An actor in a record is a `prn_`, a `sys:` name or
`local:#<keyed digest>`, never a raw `local:<user>@<host>`; writers own that rule. No field name is one
the Hangar masker would redact as a credential: `digestKeyFile`, never `digestKey`.

## Limits

- **A lock stolen inside a lease break.** The lock orders breakers and the exclusive publish decides the
  holder, but a breaker whose lock is stolen between its re-read and its removal can remove a lease it
  no longer judged.
- **A ledger file past 256 MiB.** It is refused as a whole, never read in part: a fold, and a write
  decided by one, answer `too-large`, and a page or a resumed read shows one gap that says so. No writer
  comes near that size; a segment rolls at 8 MiB.
- **A line two rolls late.** `next` holds two segments, so a line landing in a segment two rolls behind
  the reader is not delivered.
- **A crash-torn line in a lock-free ledger.** `append` never seals, so the next row joins a torn line
  into one malformed line: one reported gap, and that row with it. A locked append seals first.
- **Local filesystems with hard links only.** A claim is exclusive because it is published by hard link.
  Without hard links the publish falls back to check-then-rename, where two publishers can both
  succeed, and a network filesystem is not supported.
