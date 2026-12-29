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
  the spec's own, in order: asks for every ship and govern tool, and for a ship command
  anywhere in a command line (`SHIP_COMMANDS`); allows for each class that runs on its own,
  scoped by its limits (sources, command prefixes, destinations through
  `DESTINATION_TOOLS`); asks for the rest of each class that asks. Rules are written only
  for tools the spec carries. A generated allow lifts no floor.
- **Command lines.** `commandToolOf(flags)` says, from a builtin's flags, whether it runs a
  command line on this computer (`Bash`, `RunCommand`, `RunTests`, ...). Such a tool is
  allowed the agreement's listed commands and nothing wider, whatever class it is placed in,
  and asks for a line that names the harness's own setup (`commandSetupPatterns`) or holds a
  variable or a substitution, or names a shell as a word of its own behind its first word,
  with options or as the last word (`find . -exec sh -c ...`, `ssh host bash`,
  `NAMED_SHELL_PATTERNS`). A shell's own line also asks when it
  holds `~`, a brace list or a file pattern. A listed command that ends in an option runs on
  its own only as written, and one that itself names something that asks gets no allow: a
  note in the preview says so, and in which tool when others run it.
  `touchesHarnessSetup(call)` and `shipsByCommand(call)` read the same patterns for the park
  of a call: the owner decides the first, whoever the agreement names for shipping the
  second. The ship commands are `SHIP_COMMAND_FAMILIES` in `@crewhaus/tool-categories`:
  `git push`, `gh pr merge`, `gh release`, `gh api`, `npm publish` and the rest of that list.
- **Preview and conflicts.** `previewAuthority(...)` lists each generated rule with the rule
  it overrides or is overridden by; `conflictsWith(settingsRules, generated)` finds a
  settings-layer allow that would decide before an agreement ask. An allow for a command line
  is compared with a ship command as its family writes it (its program by name or by a path,
  its verb whole or cut short by a wildcard), also behind a program the matcher reads through
  (`sudo *`), and with the setup's names as the allow writes them out.
- **Codegen twin.** `renderDecisionPolicyField(ir)` prints `""` when the IR carries no
  decision policy, and otherwise `, policy: <literal>` for the `approvals` option every
  approvals-wiring emitter writes. The literal's `revision` is the build's `policyRevision`.
- **Reading an agreement.** `agreementOfRecord(record)` reads the decision policy a
  deployment record holds, and `authorityView(policy, limits)` builds the rows Setup ›
  Authority and `crewhaus permissions classes` show from it.
