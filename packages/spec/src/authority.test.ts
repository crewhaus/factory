import { describe, expect, test } from "bun:test";
import { DISPLAY_CONTROL_SOURCE } from "@crewhaus/tool-categories";
import { stringify } from "yaml";
import { NOT_IN_A_PATTERN_RE, authorityIssues, decisionsIssues } from "./blocks/authority";
import { delegationIssues } from "./blocks/delegation";
import { DELTA_090_ISSUES, isAuthorityDestination, parseSpec } from "./index";

const CLI = {
  name: "steward",
  target: "cli",
  agent: { model: "claude-opus-4-7", instructions: "Help." },
  tools: ["read", "bash"],
};

function parse(permissions: Record<string, unknown>) {
  return parseSpec(stringify({ ...CLI, permissions }));
}
function refusal(permissions: Record<string, unknown>): string {
  try {
    parse(permissions);
  } catch (err) {
    return (err as Error).message;
  }
  return "";
}

describe("permissions.authority", () => {
  test("a preset, each class's policy and limits, and placements parse", () => {
    const spec = parse({
      authority: {
        preset: "prepare",
        classes: {
          research: { policy: "auto", sources: ["docs/**", "https://docs.example.com/**"] },
          draft: { commands: ["bun test", "git status"], checks_on: "this-computer" },
          publish: { policy: "auto", destinations: ["github:acme/app", "slack:#releases"] },
          ship: { policy: "ask", decided_by: "owner" },
          govern: { policy: "owner" },
        },
        tools: { mcp__notes__search: "research", "mcp__deploy__*": "ship" },
      },
    }) as { permissions?: { authority?: Record<string, unknown> } };
    expect(spec.permissions?.authority?.["preset"]).toBe("prepare");
  });

  test("ship never runs on its own, and govern is the owner's alone", () => {
    expect(refusal({ authority: { classes: { ship: { policy: "auto" } } } })).toContain(
      'permissions.authority.classes.ship.policy must be "ask": merging, deploying and adopting ask a person unless the owner delegates them',
    );
    expect(refusal({ authority: { classes: { govern: { policy: "ask" } } } })).toContain(
      `permissions.authority.classes.govern.policy must be "owner": purpose, permissions and protected checks are the owner's to change`,
    );
  });

  test("publishing on its own needs somewhere named", () => {
    expect(refusal({ authority: { classes: { publish: { policy: "auto" } } } })).toContain(
      'permissions.authority.classes.publish.policy "auto" needs destinations',
    );
    expect(
      refusal({
        authority: { classes: { publish: { policy: "auto", destinations: ["github:acme/app"] } } },
      }),
    ).toBe("");
  });

  test("a destination is one of the four kinds", () => {
    for (const ok of [
      "github:acme/app",
      "slack:#releases",
      "email:@acme.dev",
      "https://hooks.acme.dev/**",
    ]) {
      expect(`${ok} ${isAuthorityDestination(ok)}`).toBe(`${ok} true`);
    }
    for (const bad of ["github:acme", "slack:releases", "email:ops@acme.dev", "http://x.dev"]) {
      expect(`${bad} ${isAuthorityDestination(bad)}`).toBe(`${bad} false`);
      expect(refusal({ authority: { classes: { publish: { destinations: [bad] } } } })).toContain(
        "is github:<org>/<repo>, slack:#<channel>, email:@<domain> or an https:// address",
      );
    }
  });

  test("a command is its first words; a value holds no parenthesis or invisible character", () => {
    expect(refusal({ authority: { classes: { draft: { commands: ["bun *"] } } } })).toContain(
      "is a command's first words",
    );
    expect(refusal({ authority: { classes: { draft: { commands: ["bun (x)"] } } } })).toContain(
      "holds no parenthesis, control or invisible character",
    );
    expect(refusal({ authority: { classes: { draft: { commands: ["bun​test"] } } } })).toContain(
      "holds no parenthesis, control or invisible character",
    );
  });

  test("a command, a source and a destination refuse every invisible character a rule's pattern refuses", () => {
    const INVISIBLE = ["\u3164", "\u034f", "\u115f", "\u{E0100}"];
    for (const ch of INVISIBLE) {
      const cases: Array<Record<string, unknown>> = [
        { draft: { commands: [`bun${ch} test`] } },
        { research: { sources: [`docs${ch}/**`] } },
        { publish: { destinations: [`https://example.com/${ch}`] } },
      ];
      for (const classes of cases) {
        expect({
          ch: ch.codePointAt(0),
          classes,
          refused: refusal({ authority: { classes } }).includes(
            "holds no parenthesis, control or invisible character",
          ),
        }).toEqual({ ch: ch.codePointAt(0), classes, refused: true });
      }
    }
    // An emoji's presentation selector is an ordinary part of a value.
    expect(NOT_IN_A_PATTERN_RE.test("docs\ufe0f/**")).toBe(false);
  });

  test("the spec's check refuses exactly the characters a rule's pattern refuses, and parentheses", () => {
    const display = new RegExp(DISPLAY_CONTROL_SOURCE, "u");
    expect(NOT_IN_A_PATTERN_RE.flags).toBe("u");
    expect(NOT_IN_A_PATTERN_RE.test("(")).toBe(true);
    expect(NOT_IN_A_PATTERN_RE.test(")")).toBe(true);
    const differ: number[] = [];
    for (let cp = 0; cp <= 0x10ffff; cp++) {
      if (cp === 0x28 || cp === 0x29) continue;
      const ch = String.fromCodePoint(cp);
      if (NOT_IN_A_PATTERN_RE.test(ch) !== display.test(ch)) differ.push(cp);
    }
    expect(differ).toEqual([]);
  }, 20_000); // two regex tests for each of the 1.1 million code points: slow on CI runners

  test("a command that starts with a program that runs another command is refused", () => {
    for (const command of [
      "env",
      "npx",
      "sudo",
      "npx npm",
      "sudo git",
      "bash -c",
      "bun x",
      "npx npm@latest",
      "bunx npm@10",
      "pnpm dlx yarn@1",
      "npx gh@2",
      "bun run",
      "uv run",
      "setsid",
      "fish",
      "busybox",
      "watch",
      "corepack",
      "corepack pnpm",
      "mise exec",
      "doppler run",
      "direnv exec .",
      "pipenv run",
      "flock /tmp/l",
      "time uv",
      "sometool run",
      "bun test --",
      "cmd /c",
      "watch make",
      "su bob make",
      "gtimeout 10",
      "sometool run --quiet",
      "bundle exec bash",
      "npm run watch",
      "yarn workspace web",
      "git rebase",
      "npm exe",
      "bun test packages/bun",
    ]) {
      expect({
        command,
        refusal: refusal({ authority: { classes: { draft: { commands: [command] } } } }),
      }).toMatchObject({
        command,
        refusal: expect.stringContaining("which can run another command: list the command it runs"),
      });
    }
    // The refusal also says what a command holds past its first word.
    const told = refusal({
      authority: { classes: { draft: { commands: ["bun test packages/bun"] } } },
    });
    expect(told).toContain("Past its first word, a listed command holds no --");
    expect(told).toContain("by a program that runs others (sh, env, watch)");
    expect(told).toContain("no git, gh, npm, bun, pnpm, yarn or crewhaus command that merges");
    expect(told).toContain("as the last part of a path, counts too");
    for (const command of [
      "yarn workspace web publish",
      "npm publis",
      "git subtree push",
      "git-push origin",
      "git config alias.p",
      "npm run pull",
    ]) {
      expect({
        command,
        refusal: refusal({ authority: { classes: { draft: { commands: [command] } } } }),
      }).toMatchObject({
        command,
        refusal: expect.stringContaining("which can merge, push, release or publish"),
      });
    }
    for (const command of [
      "npx tsc",
      "time make",
      "bun test",
      "bun run lint",
      "pnpm exec tsc",
      "uv run pytest",
      "vitest watch",
      "vitest run",
      "npm run build",
      "bundle exec rspec",
    ]) {
      expect({
        command,
        refusal: refusal({ authority: { classes: { draft: { commands: [command] } } } }),
      }).toEqual({ command, refusal: "" });
    }
  });

  test("a command is plain words: no quote and no shell operator", () => {
    for (const command of [
      '"git" push',
      "git 'push'",
      "bun test > out",
      "make; rm",
      "a | b",
      "a && b",
      "echo $X",
      "a `b`",
    ]) {
      expect({
        command,
        refusal: refusal({ authority: { classes: { draft: { commands: [command] } } } }),
      }).toMatchObject({
        command,
        refusal: expect.stringContaining(
          "is a command's first words, with no *, ?, \\, parenthesis, quote or shell operator",
        ),
      });
    }
  });

  test("a placement names a tool or an MCP server's tools", () => {
    expect(refusal({ authority: { tools: { "not a tool": "draft" } } })).toContain(
      "is not a tool name or an MCP server's tools",
    );
    expect(refusal({ authority: { tools: { Write: "nowhere" } } })).toContain("places a tool in");
  });

  test("an unknown key is refused at every level", () => {
    expect(refusal({ authority: { extra: 1 } })).not.toBe("");
    expect(refusal({ authority: { classes: { draft: { extra: 1 } } } })).not.toBe("");
    expect(refusal({ decisions: { per_class: { ship: { extra: 1 } } } })).not.toBe("");
  });
});

describe("permissions.decisions", () => {
  test("a deadline, a fallback and an escalation, overall and per class", () => {
    expect(
      refusal({
        decisions: {
          deadline: "24h",
          if_unanswered: "continue-independent",
          escalate: { after: "8h", to: "owner" },
          per_class: { ship: { deadline: "4h", if_unanswered: "deny" } },
          questions: { deadline: "2h", if_unanswered: "stop" },
        },
      }),
    ).toBe("");
  });

  test("a fallback needs a deadline here or above it", () => {
    expect(refusal({ decisions: { if_unanswered: "deny" } })).toContain(
      "permissions.decisions.if_unanswered needs a deadline here or above it",
    );
    expect(refusal({ decisions: { per_class: { ship: { if_unanswered: "deny" } } } })).toContain(
      "permissions.decisions.per_class.ship.if_unanswered needs a deadline",
    );
    expect(
      refusal({ decisions: { deadline: "1d", per_class: { ship: { if_unanswered: "deny" } } } }),
    ).toBe("");
  });

  test("a ship decision's fallback lands inside the seven days it is kept", () => {
    const said = "a ship decision waits at most 7 days; shorten the deadline or drop if_unanswered";
    for (const deadline of ["7d", "10d", "168h"]) {
      expect(
        refusal({ decisions: { per_class: { ship: { deadline, if_unanswered: "pause-lane" } } } }),
      ).toContain(said);
      expect(refusal({ decisions: { deadline, if_unanswered: "deny" } })).toContain(said);
    }
    // Shorter, or with no fallback, a deadline is kept as it is.
    expect(
      refusal({ decisions: { per_class: { ship: { deadline: "6d", if_unanswered: "deny" } } } }),
    ).toBe("");
    expect(refusal({ decisions: { per_class: { ship: { deadline: "10d" } } } })).toBe("");
    // Another class's longer deadline is not a ship decision's.
    expect(
      refusal({ decisions: { per_class: { draft: { deadline: "10d", if_unanswered: "deny" } } } }),
    ).toBe("");
    // A ship row's own short deadline wins over a long one above it.
    expect(
      refusal({
        decisions: {
          deadline: "10d",
          if_unanswered: "deny",
          per_class: { ship: { deadline: "4h" } },
        },
      }),
    ).toBe("");
  });

  test("escalation comes before the deadline it sits under", () => {
    expect(
      refusal({ decisions: { deadline: "4h", escalate: { after: "4h", to: "owner" } } }),
    ).toContain("permissions.decisions.escalate.after comes before the deadline");
    expect(
      refusal({
        decisions: {
          deadline: "1d",
          per_class: { ship: { escalate: { after: "2d", to: "owner" } } },
        },
      }),
    ).toContain("permissions.decisions.per_class.ship.escalate.after comes before the deadline");
  });

  test("a duration uses the spec's grammar, and a deadline is longer than zero", () => {
    expect(refusal({ decisions: { deadline: "soon" } })).toContain(
      "is a duration such as 30m, 4h or 2d",
    );
    expect(refusal({ decisions: { deadline: "0h" } })).toContain("is longer than zero");
  });

  test("a fallback outside the closed list is refused", () => {
    expect(refusal({ decisions: { deadline: "1h", if_unanswered: "grant" } })).toContain(
      '"continue-independent", "defer", "pause-lane" or "deny"',
    );
    expect(refusal({ decisions: { questions: { if_unanswered: "guess" } } })).toContain(
      '"continue-with-suggestion" or "stop"',
    );
  });
});

describe("the cross-field checks", () => {
  test("are appended after every older one, authority then decisions, then the delegation ceiling", () => {
    expect(DELTA_090_ISSUES.indexOf(authorityIssues)).toBe(DELTA_090_ISSUES.length - 3);
    expect(DELTA_090_ISSUES.indexOf(decisionsIssues)).toBe(DELTA_090_ISSUES.length - 2);
    expect(DELTA_090_ISSUES.indexOf(delegationIssues)).toBe(DELTA_090_ISSUES.length - 1);
  });
});
