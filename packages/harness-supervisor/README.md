# @crewhaus/harness-supervisor

The process layer: how a harness is spawned, watched, restarted, logged, and
adopted. A library — no CLI, no HTTP — driven by the manager server and the
`crewhaus daemon` verbs.

```ts
import {
  buildSpawnPlan,
  createHarnessSupervisor,
  createProcessOps,
  runPreflightGate,
} from "@crewhaus/harness-supervisor";

const supervisor = createHarnessSupervisor({
  harnessDir,
  target: "channel",
  ops: createProcessOps(),
  plan: () => buildSpawnPlan({ harnessDir, target: "channel", processEnv: process.env }),
  gate: (options) => runPreflightGate({ harnessDir, env: spawnEnv, ...options }),
});

await supervisor.adopt();        // re-attach to a daemon a previous manager started
const started = await supervisor.start();
supervisor.subscribe((event) => { /* state | output | exit */ });
await supervisor.stop();         // SIGTERM, then SIGKILL after a 15 s grace
```

## Ops state is harness-local

Everything lives under `<harness>/.crewhaus/run/`, never in a central manager
directory — so `state backup` and `retire` capture run history for free, and a
harness copied to another machine carries its own history with it.

```
.crewhaus/run/
  daemon.json                 runfile: pid + OS start time + argv fingerprint (atomic, 0600)
  daemon.lock                 the start claim, held across preflight (O_EXCL, 0600)
  runs.jsonl                  append-only run ledger (open record + close patch, folded by runId)
  logs/<runId>.log            captured child stdout+stderr
  logs/<runId>.events.jsonl   extracted TraceEvents, already scrubbed
  logs/<runId>.cursor         the pump's byte-exact resume point
  control-token               minted control.v1 bearer, 0600
  gateway-jwt-secret          a managed daemon's generated signing secret, 0600, replaced each boot
  .gitignore                  `*`, written beside that secret and left alone when one exists
```

Retention keeps the last 20 runs or 50 MB, configurable per harness in
`.crewhaus/settings.json` under `manager.logRetention`.

## Spawn contracts

| Run class | Shapes | Launch |
|---|---|---|
| `interactive` | cli, browser | `crewhaus run <spec>` when a `crewhaus` bin resolves (harness `node_modules/.bin` first, then PATH), else `bun dist/agent.ts`. Attached, piped stdio, tee'd to the run log. Only this launch can resume a session. |
| `daemon` | channel, managed, crew, voice | `bun --no-env-file dist/daemon.ts`, detached, stdio redirected to the log **file descriptor** (pipes die with the manager). Singleton per harness. |
| `worker` | batch | `bun --no-env-file dist/agent.ts` with daemon-class supervision. |
| `one-shot` | workflow, graph, pipeline, research, eval, onchain, onchain-game | `bun --no-env-file dist/agent.ts`; tracked as a job, never restarted. |
| `mcp-server` | `crewhaus serve --mcp` projections | stdio or HTTP+SSE, port-tracked. |
| `serverless` / `export` | cf-worker / claude-plugin emits | not processes — a deployment record and an inspector target. |

Every spawn: cwd is the **harness root** (never the bundle dir, never a temp
dir), the `.env` chain is merged **under** `process.env`. The chain is the
files Bun reads, in Bun's order for the mode `NODE_ENV` gives (`.env`,
`.env.<mode>`, `.env.local`, `.env.<mode>.local`; `test` reads no
`.env.local`), with loader settings left out, and a compiled bundle runs with
`--no-env-file`, so that chain is all it takes from the harness's files. A
loader setting that any of Bun's env files in the harness or the manager's own
directory assigns is left out of `process.env` too, by name, whatever its value.
Each of those files is read only when it is a regular file of at most 1 MiB
(`ENV_FILE_MAX_BYTES`), links followed, and the read never waits; anything else
supplies nothing and is a ref with `present: false`, and while one is there in
either directory every loader setting except `PATH` is left out. The shared files
`manager.envFiles` names are bounded together too: the first 32 entries
(`SHARED_ENV_FILES_MAX`) and 4 MiB in all (`SHARED_ENV_BYTES_MAX`), each file read
and counted once however often it is listed. An entry past either limit is a ref
with `present: false` and `pastLimit: true`.
`CREWHAUS_TRACE=json` and `CREWHAUS_COST_TRACKING=1` are stamped, the relocation variables
(`CREWHAUS_SESSION_DIR`, `CREWHAUS_DATASETS_DIR`, `CREWHAUS_WATCHME_ROOT`,
`CREWHAUS_SHARED_DIR`) are honoured and reported as overrides, and the
control.v1 token is passed through the ENV — never argv.

## Liveness, adoption, and the pump

A runfile is live only when the pid exists, the OS process start time matches
(within the tolerance a whole-second `ps` forces), and the OS command line
still contains the recorded argv in order. Anything else is stale: the runfile
is cleared, the run is closed in the ledger, and the last log tail is attached.
A runfile restored from a backup fails the start-time check by construction.

`adoptRunning()` returns a pump positioned at the recorded cursor. The cursor
records the byte offset of the last fully consumed text **and** the size of the
events file at that moment, so a manager restart loses nothing (unconsumed
bytes are re-read) and duplicates nothing (events written past the last cursor
write are truncated and re-derived).

The pump runs the same brace-extraction splitter the public `@crewhaus/ui` host
uses — balanced-JSON scanning that never stalls on prose containing braces,
holds back torn lines, and recognises the run-id-less crew kinds — then scrubs
every byte before it leaves the process: values from the harness's own env
become `«NAME»`.

The pump is also where the control plane's port is learned. The plan asks for
`CREWHAUS_CONTROL_PORT=0`, so the daemon's `[control] … listening on
http://host:port` line is the only place the real port exists; the supervisor
parses it out of the captured prose and patches `controlPort` into the runfile.
Recording it here rather than in the console is what lets `crewhaus daemon
wake` / `drain` reach a daemon a shell started, with no console running.

## Exit classification

| Exit | Class | Policy |
|---|---|---|
| 0, or the operator's own SIGTERM | clean | operator stop ⇒ `stopped`; a long-running shape exiting 0 unasked ⇒ "exited cleanly (unexpected)" and the policy decides |
| 20 spec, 21 config, 30 auth, 31 billing, 33 budget | terminal | **never auto-restart** — 33 especially: a restart resets the in-memory budget ledger and re-arms the spend the cap just stopped |
| 36 approval_pending | parked | not a failure — the run is waiting on a human |
| everything else | crash | backoff 500 ms → 30 s, max 5 restarts per rolling 10-minute window, then `crash-looping` (manual start only) with forensics attached |

## Concurrency

Daemons are singleton per harness, under **two** claims. The runfile cannot be
the whole lock — it records a pid, and there is no pid until the spawn, so the
entire preflight run would sit inside the window. `start()` therefore takes
`daemon.lock` with an `O_EXCL` create before the liveness check, and hands the
claim over to the runfile once that exists; a lock whose holder is gone, whose
pid was recycled, or that is simply older than any start can take is broken and
retaken. Two managers starting the same harness in the same second now produce
one daemon, not two. On Windows a `daemon.lock` that is still being deleted is
waited for, up to two seconds, instead of refusing the start. A start also waits
for the manager's own last one to finish removing its lock, which has the same
limit.

`stop()` only signals what it holds. A supervisor that never adopted the
running daemon (the other head started it) answers
`{ stopped: false, reason: "not-adopted" }` rather than deleting a live
daemon's lock and reporting success — call `adoptIfRunfile()` first, which
`restart()` does for you.

While a daemon runs, `restart()` first asks `decideStart()` what the new start
would refuse that can be decided before it runs: its plan, preflight (every
area but the ports the daemon holds) and, when no compile will run, the build
check or the head's admission in decide-only mode. A refusal comes back with
`kept: true` and the daemon is never stopped. A start that compiles first
decides its build after the compile, and operator hooks run only in the start.

One **mutating**
job per harness — eval, optimize, flywheel, dream, compile, and one-shot runs
queue; read-only jobs (`doctor`, `audit verify`, `security digest`) bypass. The
global queue runs 3 at a time and persists its pending entries, so queued work
survives a manager restart; work that was *running* when the manager died is
recorded `interrupted` and never silently re-run.

`cancel()` reaches a RUNNING job, not just a queued one — but only through a
child the runner handed back (`ctx.register(processOpsChild(ops, pid))`). A
runner that registers nothing cannot be cancelled and cannot be stopped at
shutdown, and `cancel()` answers `false` rather than claiming otherwise.

## Manager shutdown

`runManagerShutdown()` is what makes a console's Ctrl-C an actual exit. It
enumerates every supervisor's `liveChild()` and applies one rule: **a run
survives iff the next manager can find it again.** A daemon-kind run holds a
runfile, so it detaches and is re-adopted with its log intact; an attached
interactive run, an mcp-server projection, and a manager-spawned one-shot hold
no claim anyone could enumerate, so they are stopped rather than orphaned.
Running jobs are signalled and their ledger rows left OPEN, so `restore()`
reopens them as `interrupted`. Every stop is bounded by a deadline — a child
that will not die must not stop the manager from exiting — and the report
names what survived and what the next manager will do with it.

## Manager helpers

What a manager needs on top of supervision lives here as well, so the console
and `crewhaus daemon` share one implementation and neither depends on the
other. `@crewhaus/hangar-server` still re-exports every one of these names, for
one release.

| Import | What it gives you |
|---|---|
| `@crewhaus/harness-supervisor/run-detail` | `runsView` (the run ledger, newest first), `runDetail` (one run: its ledger row, its events and the scrubbed tail of its log), `runLogFile`, `isSupervisorRunId` |
| `@crewhaus/harness-supervisor/job-kinds` | the closed job vocabulary: `JOB_KINDS`, `isJobKind`, and `jobArgv`, which builds a job's `crewhaus` argv and throws `JobArgumentError` for an argument that is not a plain name or harness-relative path |
| `@crewhaus/harness-supervisor/unseen` | the invisible characters a masker looks past, taken out by `withoutUnseen` and looked for by `holdsUnseen`, beside the set a terminal printer uses (`UNSEEN_SOURCE`); `isSecretField` and `isSecretFlag` ask about a name read without them. The same module as `@crewhaus/infra-utils/unseen` |
| `@crewhaus/harness-supervisor/masked-keys` | `maskedKeys`, which names the keys of an object whose strings are masked: a field's name stays unless a secret is in it, and no two keys become one; `defineOwn` sets a key such as `__proto__` as a plain field |
| `@crewhaus/harness-supervisor` | `mergedSpawnEnv` and `readHarnessEnvFiles` (the env a spawn would get, and the chain it comes from), the scrubbers `harnessScrubber` and `spawnEnvScrubber`, the path checks `resolveInside`, `resolveContained` and `isSafePathSegment`, the readers `readEnvFileText`, `readSpecText` and `readRegularFile` (a regular file within a size cap, never waiting), and the `.env` writer |

`runDetail` replaces the values it knows (the merged spawn env) by default. A
server that also masks credential *shapes* passes its own `makeScrubber` and
`mapEvent`.

### The `.env` writer

`upsertEnvVar(path, key, value)` and `unsetEnvVar(path, key)` are the only
writers of env values, and they sit beside `parseEnvText`, the reader every
spawn environment is built with, so a value comes back byte for byte. They keep
comments and line order, promote a `# KEY=` stub in place, never delete a line
(unset leaves a `# KEY=` stub), and leave the file at mode 0600. A name that is
not a variable name, or a value with a newline or a NUL, is refused with an
`EnvWriteError` that names the variable and never the value. So is a name
CrewHaus sets for the commands it starts (`RESERVED_ENV_NAMES` in `./job-kinds`),
in any letter case, and `unsetEnvVar` can still comment such a line out. A Home
job carries every one of those names from the process that starts it
(`homeSpawnEnv`). So does a run a manager starts in a process of its own for the
control API or `crewhaus runs` (`API_RUN_SHAPES`), with the compile and the
hooks that prepare it. Every other supervised start leaves the names out of what
it takes from the env files. Both functions also refuse,
with the same error and without changing the file, an env file that is not a
regular file, and one that is, or would become, larger than the 1 MiB a spawn
reads. Any other failure is thrown as it came, with nothing written.

## Testing

Every seam is injectable — `ProcessOps`, `Clock`, the plan builder, the gate,
the scrubber, the id minter — and `./testkit` ships a controllable clock and a
fake `ProcessOps` so the manager server and the CLI can test their own
supervision wiring without spawning anything. The only real spawns in this
package's own suite are a handful of tiny fixture scripts under `fixtures/`,
each with an explicit timeout, covering the things a fake cannot prove:
signals, OS start times, fd-redirected stdout, and whether a manager process
actually exits while its children are alive (`mini-manager.ts`).
