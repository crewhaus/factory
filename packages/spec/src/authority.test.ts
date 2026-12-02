import { describe, expect, test } from "bun:test";
import { stringify } from "yaml";
import { authorityIssues, decisionsIssues } from "./blocks/authority";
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
