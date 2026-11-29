# @crewhaus/permission-engine

Decides each tool call: allow, ask or deny. It reads a `RuleSet` of five sources (flag,
settings, the spec's own rules, hooks, built-ins; the first matching rule wins) under one of
the permission modes, after the floors no rule can lift (the sandbox floor and the
runtime-state floor). Patterns are matched by
[`@crewhaus/tool-permission-matcher`](../tool-permission-matcher).

## `@crewhaus/permission-engine/authority`

The agreement in a spec's `permissions.authority` and `permissions.decisions`, turned into
data the gate and the runtime already read. Pure data and functions: no filesystem, no
runtime.

- **Action classes.** Every tool has one of five classes: `research`, `draft`, `publish`,
  `ship` or `govern`. `actionClassOf(flags)` derives it from a tool's facts (read-only is
  research; an internal writer is draft; an external writer is publish), and an explicit
  class wins. `resolveActionClass(name, flags, policy)` answers at the call: the agreement's
  placement by name or by MCP server pattern, else the builtin row's class, else the facts.
- **Presets.** `PRESETS` holds Observe, Prepare and Operate, each with the sentence a person
  reads. No preset lets `ship` run on its own or gives `govern` to anyone but the owner.
- **Rules.** `expandAuthority(block, carriedTools)` returns the rules the agreement adds after
  the spec's own, in order: asks for every ship and govern tool and for the fixed ship
  commands (`SHIP_COMMANDS`); allows for each class that runs on its own, scoped by its
  limits (sources, command prefixes, destinations through `DESTINATION_TOOLS`); asks for the
  rest of each class that asks. Rules are written only for tools the spec carries. A
  generated allow lifts no floor.
- **Preview and conflicts.** `previewAuthority(...)` lists each generated rule with the rule
  it overrides or is overridden by; `conflictsWith(settingsRules, generated)` finds a
  settings-layer allow that would decide before an agreement ask.
- **Codegen twin.** `renderDecisionPolicyField(ir)` prints `""` when the IR carries no
  decision policy, and otherwise `, policy: <literal>` for the `approvals` option every
  approvals-wiring emitter writes. The literal's `revision` is the build's `policyRevision`.
- **Reading an agreement.** `agreementOfRecord(record)` reads the decision policy a
  deployment record holds, and `authorityView(policy, limits)` builds the rows Setup ›
  Authority and `crewhaus permissions classes` show from it.
