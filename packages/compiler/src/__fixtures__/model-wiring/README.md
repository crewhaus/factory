# `model-wiring` byte pins

0.6.0 PR 8a moved the ten emitters' hand-mirrored model-routing renderers
(`renderModelFailoverFields` in target-cli / channel / managed,
`renderStepModelFailoverFields` in workflow, `renderRoleModelFailoverFields` in
crew, `renderNodeModelFailoverFields` in graph, and the four `poolField` copies
in pipeline / research / batch / browser) onto ONE codegen twin —
`@crewhaus/model-service`'s `renderModelWiringFields` — of the `wireModels`
composition root the `crewhaus run` interpreter spreads (plan §2 stance 4, §13
row 8a, §17). The refactor's contract is that **no emitted byte changes**.

The `pre-continuity` pins prove that for specs that declare NO routing (the
renderers return `""` either way). These fixtures prove it for specs that DO
declare a pool, tiers or a failover chain, one per emitter that renders the
quartet:

| Key | Shape | Exercises |
|---|---|---|
| `cli-pool` | cli | `model_pool` on the agent block, two-space top-level call |
| `cli-tiers` | cli | `model_tiers` with a `routing` knob |
| `cli-fallbacks` | cli | `model_fallbacks` + `circuit_breaker` (the `escapeJsonString` path) |
| `cli-breaker` | cli | `circuit_breaker` alone (breaker-wraps the single primary) |
| `cli-new-keys` | cli | the plan §17 fixture: one NEW 0.6.0 key per level — a profile field (`temperature`, via `$fast`) on a candidate, a candidate-level `enabled: false`, pool-level `rules` — observable in the emitted `modelPool` literal |
| `channel-pool` | channel | eight-space `createAgent` body |
| `managed-fallbacks` | managed | four-space `runOneTurn` body, chain + breaker |
| `workflow-steps` | workflow | three steps: pool, tiers, chain + breaker, one per step call |
| `crew-roles` | crew | per-role pool and chain on the `RoleDefinition` literals |
| `graph-nodes` | graph | per-node pool and tiers (routing on nodes is itself new in 0.6.0 PR 7) |
| `pipeline-pool` | pipeline | pool on both the REPL and the eval-entry call |
| `research-pool` | research | pool-only shape |
| `batch-pool` | batch | pool-only shape |
| `browser-pool` | browser | pool-only shape |

- `<key>.spec.yaml` — the pinned spec.
- `<key>.<file>.txt` — every code file of the bundle that spec produced,
  compiled with `{ readme: false }` on the tree **immediately before PR 8a**
  (`origin/main` at `54aaca96`, the PR 7 tip — the last commit where every
  emitter rendered the quartet by hand).

`model-wiring-pin.test.ts` compiles each spec on the current tree and asserts
every bundle file equals its pin byte-for-byte; for `cli-new-keys` it also
parses the emitted `modelPool` literal and asserts it deep-equals the object
`wireModels(modelWiringFragmentFromIr(ir.agent), {})` hands to `runChatLoop` —
the bundle and the interpreter are one code path.

## Regenerating

Only when a LATER release deliberately changes what an emitter renders for
the routing quartet — never to paper over an accidental diff. From
`packages/compiler`, `compile()` each `<key>.spec.yaml` with `{ readme: false }`
via `./src/index.ts` (the workspace source, not a published
`@crewhaus/compiler`), write each bundle file to `<key>.<file>.txt`
(non-`[A-Za-z0-9_.-]` path characters replaced by `_`), and append a delta
note here saying what moved and why.

## 0.6.0 PR 9a delta — `scope` stamped on pooled workflow steps and graph nodes

`workflow-steps.agent.ts.txt` and `graph-nodes.agent.ts.txt` were regenerated
on the PR 9a tree: a pooled step's / node's `modelPool` literal now carries
`"scope":"<step or node name>"` when the spec pinned no `scope` (one line per
pooled step / node; every other byte is unchanged, and un-pooled steps and
nodes stay byte-identical). This is the emit-side twin of the crew
orchestrator's `scopeRolePool` (PR 7b) — `@crewhaus/model-service`'s
`scopedModelWiringFragment` — stamped where the loop options are assembled
because the compiler deliberately leaves the IR blob unstamped (plan §7.9).
runtime-core stamps the value on `model_route.scope`, and the routing store
keys arms by it from PR 10 on. A declared `scope` always wins (the crew and
cli fixtures are untouched).


**Managed bind delta — `managed.daemon.ts` only.** The managed daemon now
passes a host to `gateway.listen`, so its pin gained a `HOST` constant
(`process.env.HOST ?? "0.0.0.0"`), the host argument on the `listen` call and
the host in the boot banner. `gateway-server`'s `listen(port, host =
"127.0.0.1")` default meant the shape's ONLY listener — `/healthz`
included — bound loopback inside its own `EXPOSE 8080` image, so every probe
and request from outside the container was refused while the in-container
healthcheck stayed green. Nothing else in either bundle moved; the eight added
and two removed lines are entirely that change, and the continuity opt-out
contract is untouched.

**Managed secret delta — `managed.daemon.ts` only.** A generated signing secret
is saved to `.crewhaus/run/gateway-jwt-secret` (0600), beside a `.gitignore`
holding `*`, which replaces anything at that name but a regular file, and the
log names the path; the imports gain `lstatSync`, `mkdirSync`, `rmSync`,
`writeFileSync` and `dirname`. The boot lines about where
`CREWHAUS_TENANTS_ROOT` belongs ride the same change. They are emitted only for
a spec that declares a tool that may work on files, or `provability:`, and the
spec pinned here declares neither, so they move no byte of this pin. Nothing
else in the bundle moves.


**Webhook body limit delta — `channel-pool.gateway.ts` and `channel-pool.daemon.ts` only.**
The channel gateway reads a webhook body through `readRequestBodyCapped` from
`@crewhaus/gateway-protocol/body-limit` on its events and actions routes,
instead of `req.text()`: a body over the limit is answered 413 before
`verify()`, and the gateway config gains an optional `maxBodyBytes`. The daemon
resolves the limit once (`CHANNEL_WEBHOOK_MAX_BYTES`, 1 MiB when unset), prints
a boot warning for a value it cannot use, and passes the same number to
`createGateway` and to the public port's `Bun.serve` as `maxRequestBodySize`.
Nothing else in the bundle moves.

**Managed runs delta — `managed-fallbacks.daemon.ts` only.** The `crewhaus.v1`
handler, the run-event registry and the signing-secret bootstrap delegate to
`@crewhaus/gateway-server/managed-runs` (`createManagedRuns`,
`resolveGatewaySecret`); the emitted code keeps only the turn itself, and the
daemon starts and stops the queued-run follower with the gateway. Imports
follow. The tenants-root check is emitted only for a spec that declares a tool
that works on files, which the spec pinned here does not. Nothing else in the
bundle moves.

**Channel delegation delta — `channel-pool.gateway.ts` only.** The channel gateway hands its two
library-owned routes to `@crewhaus/channel-adapter-base`. The actions route keeps
its capped read, `verify()` and `parseInteraction`, then calls
`approvalActions.handle(interaction, actionAdapter)`, where `approvalActions` is
one `createApprovalActions({approvals, adapters, sessionRouter, auditSink?})` per
gateway: a click is decided as the member the clicker is linked to. The events
route keeps its handshake, capped read, `verify()` and `parseInbound`, then
returns `handleInboundEvent(parsed.event, adapter, {dedup, sessionRouter})`,
which dedupes, records the run that will answer the message and answers `ok`.
The gateway imports nothing from `@crewhaus/permission-engine`: a standing rule is
made by the one decision step every surface calls.
Nothing else in the bundle moves.

**Deployment id delta — `managed-fallbacks.daemon.ts` only.** The boot refuses a reserved
deployment id: before the signing secret is resolved, the daemon asks
`checkFederationDeploymentId` from `@crewhaus/gateway-server/managed-runs`
about `CREWHAUS_FEDERATION_DEPLOYMENT_ID`, prints its answer and exits 21. The
import name, those five lines and the federated turn's options are the whole
delta. Nothing else in the bundle moves.

**Federated runs delta — `managed-fallbacks.daemon.ts` only.** An authorized
federated call is run and recorded by managed-runs: the emitted `dispatch` calls
`managedRuns.runFederated` with the tenant and the payload, and mints no id and
enters no scope of its own. `createRunContext` is no longer imported. `authorize`
is `federationPeerGate` from `@crewhaus/gateway-server`, and `proxySecret` is
`CREWHAUS_FEDERATION_PROXY_SECRET`; the comment above them says what a TLS
terminator sends. Nothing else in the bundle moves.
