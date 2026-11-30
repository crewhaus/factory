/**
 * The specs that pin what a declared agreement compiles to (#514, #517): every shape whose
 * bundle parks a tool call, from the absent corpus with one agreement appended (a preset,
 * class limits, a ship decider, and deadlines overall and for ship), and a cli spec that
 * carries read, write, command, publishing, ship and govern tools so its rules are
 * generated. `__fixtures__/delta-090/authority.present.digests.json` pins the output, and
 * `authority.present.ir.json` the cli spec's lowered permissions, key order included.
 */
import { ABSENT_CORPUS } from "./absent-corpus";

export const AUTHORITY_BLOCK = `permissions:
  rules:
    - {type: alwaysDeny, pattern: "Write(.env)"}
  authority:
    preset: prepare
    classes:
      draft: {commands: [bun test], checks_on: this-computer}
      publish: {policy: auto, destinations: ["github:acme/app"]}
      ship: {decided_by: owner}
  decisions:
    deadline: 24h
    if_unanswered: continue-independent
    per_class:
      ship: {deadline: 4h, if_unanswered: deny, escalate: {after: 1h, to: owner}}
`;

/** The cli spec whose generated rules the IR golden pins. */
export const AUTHORITY_CLI = `name: steward
target: cli
agent:
  model: claude-opus-4-7
  instructions: Help.
tools: [read, write, bash, prCreate, deployRollback, specPatchApply]
${AUTHORITY_BLOCK}`;

/** The shapes whose bundles render the approvals literal the policy joins. */
export const AUTHORITY_SHAPES = [
  "batch",
  "browser",
  "channel",
  "crew",
  "graph",
  "managed",
  "pipeline",
  "research",
  "workflow",
] as const;

export const AUTHORITY_CORPUS: Readonly<Record<string, string>> = Object.freeze({
  "cli-authority": AUTHORITY_CLI,
  ...Object.fromEntries(
    AUTHORITY_SHAPES.map((shape) => [
      `${shape}-authority`,
      `${ABSENT_CORPUS[shape]}${AUTHORITY_BLOCK}`,
    ]),
  ),
});
