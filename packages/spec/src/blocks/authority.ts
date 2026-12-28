import {
  BUILTIN_TOOLS,
  DISPLAY_CONTROL_SOURCE,
  SHIP_PROGRAM_NAMES,
  commandWrapperOf,
  shipCommandFamilyOf,
} from "@crewhaus/tool-categories";
import { z } from "zod";
import type { Spec } from "../index";
import type { SpecAddIssue } from "./delta-090";
import { REPOSITORY_NAME_RE } from "./repositories";

/**
 * `permissions.authority:` and `permissions.decisions:` — one agreement that says what a
 * harness may do on its own (#514, #517).
 *
 * `authority` sorts every tool into one of five action classes (research, draft, publish,
 * ship, govern), gives each class a policy and its limits, and may start from a preset
 * (observe, prepare, operate). It lowers into ordinary permission rules after the spec's
 * own, so the gate needs no new path, and the classes' raises go to the park. Merging,
 * deploying and adopting (`ship`) always ask a person, unless the owner delegates them;
 * purpose, permissions and protected checks (`govern`) are the owner's alone. A preset
 * never changes either.
 *
 * `decisions` gives the decisions a harness raises a deadline, what happens when nobody
 * answers in time, and whom to escalate to, overall and per class. With no fallback, a
 * request waits however long its deadline says.
 *
 * Both are policy: part of the policy revision, read from the active deployment's record,
 * and only the owner changes them. The optimizer refuses them on every shape and the spec
 * editor treats them as a security surface (`packages/spec-patch/src/owner-keys.ts`).
 */

/** What a refused draft command is told besides the example: the rules past its first word. */
const LISTED_COMMAND_RULE = `Past its first word, a listed command holds no --, no run, exec or x followed by nothing, by an option or by a program that runs others (sh, env, watch), and no ${SHIP_PROGRAM_NAMES.slice(0, -1).join(", ")} or ${SHIP_PROGRAM_NAMES.at(-1)} command that merges, pushes, releases or publishes. One of those names alone, or as the last part of a path, counts too.`;

/** The five classes, from reading to deciding how a harness is run. */
export const AUTHORITY_CLASSES = ["research", "draft", "publish", "ship", "govern"] as const;
export const AUTHORITY_PRESETS = ["observe", "prepare", "operate"] as const;
export const DECISION_FALLBACKS = ["continue-independent", "defer", "pause-lane", "deny"] as const;
export const QUESTION_FALLBACKS = ["continue-with-suggestion", "stop"] as const;

/** The duration grammar the spec's other durations use (`30s`, `15m`, `4h`, `2d`). */
const DURATION_RE = /^\d+(?:ms|s|m|h|d)$/;
const UNIT_MS = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 } as const;

/** A duration in milliseconds, or `undefined` for one that is not one. */
export function authorityDurationMs(value: string): number | undefined {
  const m = /^(\d+)(ms|s|m|h|d)$/.exec(value);
  if (m === null) return undefined;
  const ms = Number(m[1]) * UNIT_MS[m[2] as keyof typeof UNIT_MS];
  return Number.isSafeInteger(ms) ? ms : undefined;
}

/** A tool name, or every tool of one MCP server (`mcp__<server>__*`). */
export const AUTHORITY_TOOL_RE = /^(?:[A-Za-z][A-Za-z0-9_]{0,127}|mcp__[A-Za-z0-9_-]{1,64}__\*)$/;
const GITHUB_DESTINATION_RE = /^github:([A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100})$/;
const SLACK_DESTINATION_RE = /^slack:#[a-z0-9][a-z0-9._-]{0,79}$/;
const EMAIL_DESTINATION_RE = /^email:@[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63})+$/;
const URL_DESTINATION_RE = /^https:\/\/[A-Za-z0-9*.-]+(?::\d{1,5})?(?:\/\S*)?$/;
/**
 * A character a value spliced into a rule's pattern never holds: a parenthesis, or one of
 * the control, bidirectional-text and invisible characters no rule's pattern holds
 * (`DISPLAY_CONTROL_SOURCE`, which permission-engine's `DISPLAY_CONTROL_RE` is built from
 * too).
 */
export const NOT_IN_A_PATTERN_RE = new RegExp(`[()]|${DISPLAY_CONTROL_SOURCE}`, "u");
/**
 * A command prefix is plain words: no glob characters, no parentheses, no quote and no
 * shell operator, so the words a person reads are the words a shell runs.
 */
const COMMAND_PREFIX_RE = /^[^\s*?\\()"'`$;&|<>][^*?\\()"'`$;&|<>]*$/;

const duration = (path: string) =>
  z.string().regex(DURATION_RE, `${path} is a duration such as 30m, 4h or 2d`);
const autoOrAsk = (path: string) =>
  z.enum(["auto", "ask"], {
    errorMap: () => ({ message: `${path} is "auto" or "ask"` }),
  });
const valueList = (path: string) =>
  z
    .array(
      z
        .string()
        .min(1, `${path} holds no empty value`)
        .refine((v) => !NOT_IN_A_PATTERN_RE.test(v), {
          message: `${path} holds no parenthesis, control or invisible character`,
        }),
    )
    .max(64, `${path} holds at most 64 values`);

const classPath = (name: string) => `permissions.authority.classes.${name}`;

export const authorityBlock = z
  .object({
    preset: z
      .enum(AUTHORITY_PRESETS, {
        errorMap: () => ({
          message: 'permissions.authority.preset is "observe", "prepare" or "operate"',
        }),
      })
      .optional(),
    classes: z
      .object({
        research: z
          .object({
            policy: autoOrAsk(`${classPath("research")}.policy`).optional(),
            sources: valueList(`${classPath("research")}.sources`).optional(),
          })
          .strict()
          .optional(),
        draft: z
          .object({
            policy: autoOrAsk(`${classPath("draft")}.policy`).optional(),
            commands: valueList(`${classPath("draft")}.commands`).optional(),
            checks_on: z
              .enum(["sandbox", "this-computer"], {
                errorMap: () => ({
                  message: `${classPath("draft")}.checks_on is "sandbox" or "this-computer"`,
                }),
              })
              .optional(),
          })
          .strict()
          .optional(),
        publish: z
          .object({
            policy: autoOrAsk(`${classPath("publish")}.policy`).optional(),
            destinations: valueList(`${classPath("publish")}.destinations`).optional(),
          })
          .strict()
          .optional(),
        ship: z
          .object({
            policy: z
              .literal("ask", {
                errorMap: () => ({
                  message: `${classPath("ship")}.policy must be "ask": merging, deploying and adopting ask a person unless the owner delegates them`,
                }),
              })
              .optional(),
            decided_by: z
              .enum(["maintainer", "owner"], {
                errorMap: () => ({
                  message: `${classPath("ship")}.decided_by is "maintainer" or "owner"`,
                }),
              })
              .optional(),
          })
          .strict()
          .optional(),
        govern: z
          .object({
            policy: z
              .literal("owner", {
                errorMap: () => ({
                  message: `${classPath("govern")}.policy must be "owner": purpose, permissions and protected checks are the owner's to change`,
                }),
              })
              .optional(),
          })
          .strict()
          .optional(),
      })
      .strict()
      .optional(),
    tools: z
      .record(
        z.string(),
        z.enum(AUTHORITY_CLASSES, {
          errorMap: () => ({
            message:
              'permissions.authority.tools places a tool in "research", "draft", "publish", "ship" or "govern"',
          }),
        }),
      )
      .optional(),
  })
  .strict()
  .optional()
  .describe("what the harness may do on its own, by class of action; only the owner edits it");

const escalate = (path: string) =>
  z
    .object({
      after: duration(`${path}.after`),
      to: z.enum(["maintainer", "owner"], {
        errorMap: () => ({ message: `${path}.to is "maintainer" or "owner"` }),
      }),
    })
    .strict();

const fallback = (path: string) =>
  z.enum(DECISION_FALLBACKS, {
    errorMap: () => ({
      message: `${path} is "continue-independent", "defer", "pause-lane" or "deny"`,
    }),
  });

const level = (path: string) =>
  z
    .object({
      deadline: duration(`${path}.deadline`).optional(),
      if_unanswered: fallback(`${path}.if_unanswered`).optional(),
      escalate: escalate(`${path}.escalate`).optional(),
    })
    .strict()
    .optional();

const perClassPath = (name: string) => `permissions.decisions.per_class.${name}`;

export const decisionsBlock = z
  .object({
    deadline: duration("permissions.decisions.deadline").optional(),
    if_unanswered: fallback("permissions.decisions.if_unanswered").optional(),
    escalate: escalate("permissions.decisions.escalate").optional(),
    per_class: z
      .object({
        research: level(perClassPath("research")),
        draft: level(perClassPath("draft")),
        publish: level(perClassPath("publish")),
        ship: level(perClassPath("ship")),
        govern: level(perClassPath("govern")),
      })
      .strict()
      .optional(),
    questions: z
      .object({
        deadline: duration("permissions.decisions.questions.deadline").optional(),
        if_unanswered: z
          .enum(QUESTION_FALLBACKS, {
            errorMap: () => ({
              message:
                'permissions.decisions.questions.if_unanswered is "continue-with-suggestion" or "stop"',
            }),
          })
          .optional(),
      })
      .strict()
      .optional(),
  })
  .strict()
  .optional()
  .describe("deadlines, fallbacks and escalation for the decisions a harness raises");

type AuthorityBlock = NonNullable<z.infer<typeof authorityBlock>>;
type DecisionsBlock = NonNullable<z.infer<typeof decisionsBlock>>;

function permissionsOf(data: Spec):
  | {
      readonly authority?: AuthorityBlock;
      readonly decisions?: DecisionsBlock;
    }
  | undefined {
  const p = (data as { permissions?: unknown }).permissions;
  return typeof p === "object" && p !== null
    ? (p as { authority?: AuthorityBlock; decisions?: DecisionsBlock })
    : undefined;
}

/** Whether `value` names a place the publish class can be limited to. */
export function isAuthorityDestination(value: string): boolean {
  const github = GITHUB_DESTINATION_RE.exec(value);
  if (github !== null) return REPOSITORY_NAME_RE.test(github[1] as string);
  return (
    SLACK_DESTINATION_RE.test(value) ||
    EMAIL_DESTINATION_RE.test(value) ||
    URL_DESTINATION_RE.test(value)
  );
}

/** The message a ship or govern class's fixed policy gives, for a placement that would move it. */
const FIXED_CLASS_REASON = {
  ship: "merging, deploying and adopting ask a person unless the owner delegates them",
  govern: "purpose, permissions and protected checks are the owner's to change",
} as const;

/** The `ship` or `govern` class a builtin's own row gives it, by spec key or registered name. */
function fixedBuiltinClass(tool: string): "ship" | "govern" | undefined {
  const rows = BUILTIN_TOOLS as Readonly<
    Record<string, { readonly name: string; readonly actionClass?: string }>
  >;
  const byKey = Object.hasOwn(rows, tool) ? rows[tool] : undefined;
  const row = byKey ?? Object.values(rows).find((r) => r.name === tool);
  const cls = row?.actionClass;
  return cls === "ship" || cls === "govern" ? cls : undefined;
}

/**
 * The cross-field checks of `permissions.authority`: a tool placement names a tool or an
 * MCP server's tools and never moves a merging, deploying or governing tool out of its
 * class, a command prefix is plain words and covers no command that merges, pushes,
 * releases or publishes, a destination is one of the four kinds, and publishing on its own
 * needs somewhere named to publish to.
 */
export function authorityIssues(data: Spec, custom: SpecAddIssue): void {
  const block = permissionsOf(data)?.authority;
  if (block === undefined) return;
  const at = ["permissions", "authority"];
  for (const name of Object.keys(block.tools ?? {})) {
    if (!AUTHORITY_TOOL_RE.test(name)) {
      custom(
        [...at, "tools", name],
        `permissions.authority.tools.${name} is not a tool name or an MCP server's tools (mcp__<server>__*)`,
      );
      continue;
    }
    const fixed = fixedBuiltinClass(name);
    const placed = block.tools?.[name];
    if (fixed !== undefined && placed !== fixed) {
      custom(
        [...at, "tools", name],
        `permissions.authority.tools.${name} must stay "${fixed}": ${FIXED_CLASS_REASON[fixed]}`,
      );
    }
  }
  const commands = block.classes?.draft?.commands ?? [];
  commands.forEach((command, i) => {
    if (!COMMAND_PREFIX_RE.test(command) || command.trim() !== command) {
      custom(
        [...at, "classes", "draft", "commands", i],
        `${classPath("draft")}.commands[${i}] is a command's first words, with no *, ?, \\, parenthesis, quote or shell operator`,
      );
      return;
    }
    const family = shipCommandFamilyOf(command);
    if (family !== undefined) {
      custom(
        [...at, "classes", "draft", "commands", i],
        `${classPath("draft")}.commands[${i}] covers ${family}, which can merge, push, release or publish: those commands ask a person unless the owner delegates them`,
      );
      return;
    }
    const wrapper = commandWrapperOf(command);
    if (wrapper !== undefined) {
      custom(
        [...at, "classes", "draft", "commands", i],
        `${classPath("draft")}.commands[${i}] starts with ${wrapper} and is read as a line which can run another command: list the command it runs, such as "npx tsc". ${LISTED_COMMAND_RULE}`,
      );
    }
  });
  const publish = block.classes?.publish;
  (publish?.destinations ?? []).forEach((destination, i) => {
    if (!isAuthorityDestination(destination)) {
      custom(
        [...at, "classes", "publish", "destinations", i],
        `${classPath("publish")}.destinations[${i}] is github:<org>/<repo>, slack:#<channel>, email:@<domain> or an https:// address`,
      );
    }
  });
  if (publish?.policy === "auto" && (publish.destinations ?? []).length === 0) {
    custom(
      [...at, "classes", "publish", "destinations"],
      `${classPath("publish")}.policy "auto" needs destinations: name the places it may publish to on its own`,
    );
  }
}

type Level = {
  readonly deadline?: string;
  readonly if_unanswered?: string;
  readonly escalate?: { readonly after: string; readonly to: string };
};

/** A deadline is longer than zero, and escalation comes before the deadline it sits under. */
function levelIssues(
  lvl: Level,
  above: string | undefined,
  path: (string | number)[],
  custom: SpecAddIssue,
): void {
  const dotted = path.join(".");
  if (lvl.deadline !== undefined && authorityDurationMs(lvl.deadline) === 0) {
    custom([...path, "deadline"], `${dotted}.deadline is longer than zero`);
  }
  const deadline = lvl.deadline ?? above;
  if (lvl.if_unanswered !== undefined && deadline === undefined) {
    custom(
      [...path, "if_unanswered"],
      `${dotted}.if_unanswered needs a deadline here or above it: what happens when nobody answers needs a time when that is`,
    );
  }
  if (lvl.escalate !== undefined) {
    const after = authorityDurationMs(lvl.escalate.after);
    const by = deadline === undefined ? undefined : authorityDurationMs(deadline);
    if (after === 0)
      custom([...path, "escalate", "after"], `${dotted}.escalate.after is longer than zero`);
    if (after !== undefined && by !== undefined && after >= by) {
      custom(
        [...path, "escalate", "after"],
        `${dotted}.escalate.after comes before the deadline it sits under (${deadline})`,
      );
    }
  }
}

/** The cross-field checks of `permissions.decisions`. */
export function decisionsIssues(data: Spec, custom: SpecAddIssue): void {
  const block = permissionsOf(data)?.decisions;
  if (block === undefined) return;
  const at = ["permissions", "decisions"];
  levelIssues(block, undefined, at, custom);
  for (const name of AUTHORITY_CLASSES) {
    const lvl = block.per_class?.[name];
    if (lvl !== undefined) levelIssues(lvl, block.deadline, [...at, "per_class", name], custom);
  }
  if (block.questions !== undefined) {
    levelIssues(block.questions, block.deadline, [...at, "questions"], custom);
  }
  // A ship decision is kept for at most seven days: a fallback must land inside them.
  const ship = block.per_class?.ship;
  const shipDeadline = ship?.deadline ?? block.deadline;
  const shipFallback = ship?.if_unanswered ?? block.if_unanswered;
  const shipMs = shipDeadline === undefined ? undefined : authorityDurationMs(shipDeadline);
  if (shipFallback !== undefined && shipMs !== undefined && shipMs >= SHIP_DECISION_MAX_MS) {
    custom(
      ship?.deadline !== undefined ? [...at, "per_class", "ship", "deadline"] : [...at, "deadline"],
      "a ship decision waits at most 7 days; shorten the deadline or drop if_unanswered",
    );
  }
}

/** The longest a ship decision is kept: its deadline and its fallback land inside it. */
const SHIP_DECISION_MAX_MS = 7 * 24 * 60 * 60 * 1000;
