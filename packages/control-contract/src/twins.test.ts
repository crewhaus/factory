import { describe, expect, test } from "bun:test";
import {
  CLI_VERBS,
  COMMAND_KINDS,
  type CliTwin,
  DELEGATION_ACTIONS,
  DEPLOYMENT_ID_RE,
  OPERATIONS,
  OPERATOR_SUPERSEDE_REASONS,
  TWIN_PLACEHOLDERS,
  attIdFromDigest,
  isId,
  isLaneId,
  mintId,
  mintRunId,
  parseTwin,
  renderTwin,
} from "./index.js";

const HRN = "hrn_0123456789abcdef";
const APPR = "appr_0123456789abcdef";
const SHOW: CliTwin = { argv: ["approvals", "show", "{appr}", "--dir", "{dir}"] };
const CHOICE: CliTwin = { argv: ["approvals", "{choice}", "{appr}", "--dir", "{dir}"] };
const HARNESS: CliTwin = { argv: ["harness", "show", "{hrn}"] };

const DEP = "dep_01m76e6f05hp514w9j4v3qymka";
const PEOPLE = {
  psn: mintId("psn"),
  pcl: mintId("pcl"),
  pgr: mintId("pgr"),
  kind: "personal",
  area: "communication",
};

const RULE_ID = mintId("rule");
const QUALITY = {
  chg: mintId("chg"),
  rev: `sha256:${"ab".repeat(32)}`,
  dataset: "support-cases",
  evalRun: "run_0123456789abcdef",
  criterion: "dates-local",
};

const ACCESS = {
  grt: mintId("grt"),
  inv: mintId("inv"),
  crd: mintId("crd"),
  lnk: mintId("lnk"),
  cmd: mintId("cmd"),
};

const KNOWN = {
  item: "facts~support~-~mem_0123456789abcdef",
  fact: "mem_0123456789abcdef",
  lesson: "l0123456789abcdef",
  stamp: "2026-11-07T10-20-30",
};

/** What a revocation names: any of the access ids, or a member's. */
const REVOCATION = { revocationTarget: mintId("prn") };

const RUN = mintRunId();

/** An attention item's id as the area derives it, from a digest's bytes. */
const ATT = attIdFromDigest(new Uint8Array(32).map((_, i) => (i * 37 + 11) % 256));
const ACT = {
  attChoice: "grant",
  prn: mintId("prn"),
  dismissReason: "known",
  grun: "grun_0123456789abcdef",
  ckpt: "ckpt_0123456789abcdef",
  graphDecision: "approve",
  specName: "support-bot",
  env: "prod",
  version: "v1.2.0",
};
const WORK = {
  wi: mintId("wi"),
  belowWi: mintId("wi"),
  workSource: "continuity-goal:goal-0001",
  wiRev: "4",
};
const PROJECT = {
  con: mintId("con"),
  appName: "CrewHaus for acme",
  src: mintId("src"),
  binding: "app",
  scope: "read",
  repoSlug: "acme/widgets",
  week: "2026-W48",
  sink: "email",
};

const CREATION = {
  crs: mintId("crs"),
  csrc: mintId("csrc"),
  outcome: "maintain-project",
  question: "cadence",
  answer: "weekly",
  folderName: "steward",
  rh: "rh_01m9d71tf97bs89yc8be9e9zsg",
  preset: "prepare",
  draft: "20261218T000000Z-0a1b2c3d",
};

const SAMPLES = [
  {
    hrn: HRN,
    appr: APPR,
    dir: "/srv/poly",
    choice: "grant",
    dep: DEP,
    from: "dep_01m76e6f05hp514w9j4v3qymkb",
    ...PEOPLE,
    verdict: "keep",
    supersedeReason: "decided-in-error",
    rule: RULE_ID,
    ...QUALITY,
    changeReason: "not-worth-it",
    fraction: "0.2",
    ...ACCESS,
    ...REVOCATION,
    until: "2026-12-01T09:00:00Z",
    deferReason: "scheduled",
    plugin: "notes-pane",
    delegationAction: "merge",
    run: RUN,
    att: ATT,
    ...ACT,
    ...KNOWN,
    ...WORK,
    ...PROJECT,
    ...CREATION,
    declineReason: "not-now",
    correctionScope: "item",
    usd: "50",
    budgetReason: "planned-work",
    action: "tool:0000000000000104",
    call: "2",
    sess: "sess_00000000000000a1",
    lane: "heartbeat",
  },
  {
    hrn: HRN,
    appr: APPR,
    dir: "/srv/poly",
    choice: "deny",
    dep: DEP,
    from: "dep_01m76e6f05hp514w9j4v3qymkb",
    ...PEOPLE,
    verdict: "reject",
    supersedeReason: "other",
    rule: RULE_ID,
    ...QUALITY,
    changeReason: "other",
    fraction: ".5",
    ...ACCESS,
    ...REVOCATION,
    until: "2026-12-01T09:00:00.000+01:00",
    deferReason: "awaiting-someone",
    plugin: "abc",
    delegationAction: "rollout",
    run: RUN,
    att: ATT,
    ...ACT,
    attChoice: "wait-for-renewal",
    graphDecision: "reject",
    version: DEP,
    ...KNOWN,
    item: "wiki~support~-~billing-faq",
    stamp: "2026-11-07T10-20-30-2",
    lane: "schedule:discovery",
    wiRev: "12",
    ...WORK,
    ...PROJECT,
    ...CREATION,
    outcome: "something-else",
    preset: "observe",
    scope: "propose",
    declineReason: "needs-evidence",
    correctionScope: "all",
    usd: "12.5",
    budgetReason: "other",
    action: "answer:00000000000001ff",
    call: "all",
    sess: "sess_0123456789abcdef",
  },
];

const TWINS: readonly CliTwin[] = [
  ...OPERATIONS.flatMap((op) => (op.cliTwin === null ? [] : [op.cliTwin])),
  ...Object.values(COMMAND_KINDS).flatMap((kind) => (kind.cliTwin === null ? [] : [kind.cliTwin])),
];

describe("round trips", () => {
  test("every non-null twin renders and parses back", () => {
    let checked = 0;
    for (const twin of TWINS) {
      for (const sample of SAMPLES) {
        const rendered = renderTwin(twin, sample);
        if (!("argv" in rendered)) throw new Error(JSON.stringify(rendered));
        const parsed = parseTwin(twin, rendered.argv);
        expect(parsed).not.toBeNull();
        for (const [name, value] of Object.entries(parsed?.params ?? {})) {
          expect(value).toBe((sample as Record<string, string>)[name] as string);
        }
        checked++;
      }
    }
    expect(checked).toBeGreaterThanOrEqual(2 * 13);
  });

  test("a flag on its own parses with no value, once, and only where the template has it", () => {
    const twin: CliTwin = { argv: ["inbox", "show", "{att}", "--messages"] };
    const params = { att: ATT };
    expect(renderTwin(twin, params)).toEqual({ argv: ["inbox", "show", ATT, "--messages"] });
    expect(parseTwin(twin, ["inbox", "show", "--messages", ATT])).toEqual({ params });
    expect(parseTwin(twin, ["inbox", "show", ATT])).toBeNull();
    expect(parseTwin(twin, ["inbox", "show", ATT, "--messages", "--messages"])).toBeNull();
    expect(parseTwin(twin, ["inbox", "show", ATT, "--messages", "--json"])).toBeNull();
    const both: CliTwin = { argv: ["inbox", "show", "{att}", "--messages", "--dir", "{dir}"] };
    expect(parseTwin(both, ["inbox", "show", ATT, "--dir", "/h", "--messages"])).toEqual({
      params: { att: ATT, dir: "/h" },
    });
  });

  test("flag pairs parse in any order", () => {
    expect(parseTwin(SHOW, ["approvals", "show", "--dir", "/srv/poly", APPR])).toEqual({
      params: { appr: APPR, dir: "/srv/poly" },
    });
    expect(parseTwin(SHOW, ["--dir", "/srv/poly", "approvals", "show", APPR])).toEqual({
      params: { appr: APPR, dir: "/srv/poly" },
    });
  });

  test("{choice} in the verb slot takes grant and deny, nothing else", () => {
    expect(parseTwin(CHOICE, ["approvals", "grant", APPR, "--dir", "d"])?.params["choice"]).toBe(
      "grant",
    );
    expect(parseTwin(CHOICE, ["approvals", "deny", APPR, "--dir", "d"])?.params["choice"]).toBe(
      "deny",
    );
    expect(parseTwin(CHOICE, ["approvals", "show", APPR, "--dir", "d"])).toBeNull();
  });
});

describe("renderTwin", () => {
  test("names what is missing", () => {
    expect(renderTwin(SHOW, { appr: APPR })).toEqual({ missing: ["dir"] });
    expect(renderTwin(HARNESS, {})).toEqual({ missing: ["hrn"] });
  });
  test("missing wins over invalid", () => {
    expect(renderTwin(SHOW, { appr: "nope" })).toEqual({ missing: ["dir"] });
  });
  test("names what is invalid", () => {
    expect(renderTwin(SHOW, { appr: "nope", dir: "/x" })).toEqual({ invalid: ["appr"] });
    // A slug is never a twin's harness.
    expect(renderTwin(HARNESS, { hrn: "support" })).toEqual({ invalid: ["hrn"] });
  });
  test("{dir} refuses what a shell or a parser would misread", () => {
    for (const dir of ["", "--force", "-x", "a\nb", "a\u0000b", "a\tb"]) {
      expect(renderTwin(SHOW, { appr: APPR, dir })).toEqual({ invalid: ["dir"] });
    }
    expect(renderTwin(SHOW, { appr: APPR, dir: "/srv/my harnesses/a-b" })).toEqual({
      argv: ["approvals", "show", APPR, "--dir", "/srv/my harnesses/a-b"],
    });
  });
  test("it never throws on bad input", () => {
    expect(renderTwin(null as never, {})).toEqual({ invalid: ["twin"] });
    expect(renderTwin(HARNESS, null as never)).toEqual({ missing: ["hrn"] });
    expect(renderTwin(HARNESS, { hrn: 7 as never })).toEqual({ invalid: ["hrn"] });
    expect(renderTwin(HARNESS, { constructor: "x" } as never)).toEqual({ missing: ["hrn"] });
  });
});

describe("parseTwin refuses", () => {
  const cases: readonly (readonly [string, CliTwin, readonly string[]])[] = [
    ["a missing positional", HARNESS, ["harness", "show"]],
    ["a missing flag", SHOW, ["approvals", "show", APPR]],
    ["a flag with no value", SHOW, ["approvals", "show", APPR, "--dir"]],
    ["an invalid value", HARNESS, ["harness", "show", "support"]],
    ["an unknown flag", SHOW, ["approvals", "show", APPR, "--dir", "/d", "--by", "sam"]],
    ["a repeated flag", SHOW, ["approvals", "show", APPR, "--dir", "/d", "--dir", "/e"]],
    ["an extra positional", HARNESS, ["harness", "show", HRN, "more"]],
    ["a wrong literal", HARNESS, ["harness", "list", HRN]],
    ["a {dir} of --force", SHOW, ["approvals", "show", APPR, "--dir", "--force"]],
    ["a {dir} of -x", SHOW, ["approvals", "show", APPR, "--dir", "-x"]],
    ["a joined flag", SHOW, ["approvals", "show", APPR, "--dir=/d"]],
    ["an empty line", HARNESS, []],
  ];
  for (const [name, twin, argv] of cases) {
    test(name, () => expect(parseTwin(twin, argv)).toBeNull());
  }
  test("a non-string token, and a null twin", () => {
    expect(parseTwin(HARNESS, ["harness", 7 as never, HRN])).toBeNull();
    expect(parseTwin(null as never, ["harness"])).toBeNull();
    expect(parseTwin(null as never, [])).toBeNull();
  });
});

test("the placeholders, pinned, with empty flags", () => {
  expect(Object.keys(TWIN_PLACEHOLDERS)).toEqual([
    "{hrn}",
    "{appr}",
    "{choice}",
    "{dir}",
    "{dep}",
    "{from}",
    "{psn}",
    "{pcl}",
    "{pgr}",
    "{kind}",
    "{area}",
    "{verdict}",
    "{supersedeReason}",
    "{rule}",
    "{chg}",
    "{rev}",
    "{changeReason}",
    "{dataset}",
    "{fraction}",
    "{evalRun}",
    "{criterion}",
    "{grt}",
    "{inv}",
    "{crd}",
    "{lnk}",
    "{cmd}",
    "{until}",
    "{deferReason}",
    "{plugin}",
    "{delegationAction}",
    "{run}",
    "{att}",
    "{attChoice}",
    "{prn}",
    "{revocationTarget}",
    "{dismissReason}",
    "{grun}",
    "{ckpt}",
    "{graphDecision}",
    "{specName}",
    "{env}",
    "{version}",
    "{wi}",
    "{belowWi}",
    "{declineReason}",
    "{correctionScope}",
    "{workSource}",
    "{usd}",
    "{budgetReason}",
    "{action}",
    "{call}",
    "{sess}",
    "{con}",
    "{appName}",
    "{src}",
    "{binding}",
    "{scope}",
    "{repoSlug}",
    "{week}",
    "{crs}",
    "{csrc}",
    "{rh}",
    "{outcome}",
    "{question}",
    "{answer}",
    "{preset}",
    "{draft}",
    "{folderName}",
    "{lane}",
    "{wiRev}",
    "{sink}",
    "{item}",
    "{fact}",
    "{lesson}",
    "{stamp}",
  ]);
  for (const grammar of Object.values(TWIN_PLACEHOLDERS)) expect(grammar.flags).toBe("");
});

test("the creation placeholders take an id, a closed name or one line of answer, never a flag", () => {
  const grammar = TWIN_PLACEHOLDERS as Readonly<Record<string, RegExp>>;
  const refused = (name: string, values: readonly string[]) =>
    values.filter((value) => (grammar[name] as RegExp).test(value));
  expect(refused("{crs}", ["", "crs_1", "../crs", CREATION.crs.toUpperCase()])).toEqual([]);
  expect(refused("{csrc}", [CREATION.crs, "https://example.com", "/srv/poly"])).toEqual([]);
  expect(refused("{outcome}", ["", "anything", "Chat", "chat x"])).toEqual([]);
  expect(refused("{question}", ["", "--yes", "a b", "../x"])).toEqual([]);
  expect(refused("{answer}", ["--yes", "-x", "a\nb", "a\u0000", "x".repeat(2_001)])).toEqual([]);
  // No answer at all is one to a question that may have none, such as which checks to run.
  expect(refused("{answer}", ["", "weekly", "acme/widgets", "$50", "Keep it fresh."])).toHaveLength(
    5,
  );
  expect(refused("{preset}", ["", "mature", "autonomous"])).toEqual([]);
  expect(refused("{draft}", ["", "../x", "d_1"])).toEqual([]);
  expect(refused("{folderName}", ["", "--yes", "a/b", "a\\b", "a\nb", "x".repeat(256)])).toEqual(
    [],
  );
  expect(refused("{folderName}", ["steward", "My harness", ".notes"])).toHaveLength(3);
});

test("{lane} is the one lane grammar: it agrees with isLaneId", () => {
  const grammar = (TWIN_PLACEHOLDERS as Readonly<Record<string, RegExp>>)["{lane}"] as RegExp;
  const verdicts: Record<string, boolean> = {
    heartbeat: true,
    schedule: true,
    "schedule:discovery": true,
    janitor: false,
    "schedule:Bad": false,
    "heartbeat:x": false,
    "schedule:": false,
    "": false,
  };
  for (const [lane, expected] of Object.entries(verdicts)) {
    expect(`${lane} ${grammar.test(lane)} ${isLaneId(lane)}`).toBe(
      `${lane} ${expected} ${expected}`,
    );
  }
});

test("{wiRev} is a work item's revision number, never a content revision", () => {
  const grammar = (TWIN_PLACEHOLDERS as Readonly<Record<string, RegExp>>)["{wiRev}"] as RegExp;
  for (const good of ["1", "4", "123456789"]) expect(grammar.test(good)).toBe(true);
  for (const bad of ["0", "04", "1234567890", "-1", "1.5", `sha256:${"ab".repeat(32)}`, ""]) {
    expect(grammar.test(bad)).toBe(false);
  }
});

test("{sink} takes the closed sink names and nothing else", () => {
  const sink = (TWIN_PLACEHOLDERS as Readonly<Record<string, RegExp>>)["{sink}"] as RegExp;
  expect(["in-app", "os", "webhook", "email", "slack"].filter((s) => sink.test(s))).toHaveLength(5);
  expect(["", "sms", "--sink", "email;rm", "Email"].filter((s) => sink.test(s))).toEqual([]);
});

test("{run} takes a canonical run id, never an execution's", () => {
  const grammar = TWIN_PLACEHOLDERS as Readonly<Record<string, RegExp>>;
  const run = grammar["{run}"] as RegExp;
  expect(run.test(RUN)).toBe(true);
  for (const bad of ["run_0123456789abcdef", `${RUN}x`, "", "--harness", RUN.toUpperCase()]) {
    expect(run.test(bad)).toBe(false);
  }
  expect(renderTwin({ argv: ["runs", "show", "{run}"] }, { run: "run_0123456789abcdef" })).toEqual({
    invalid: ["run"],
  });
});

test("the quality placeholders take their ids and closed values, nothing else", () => {
  const grammar = TWIN_PLACEHOLDERS as Readonly<Record<string, RegExp>>;
  const holds = (token: string, value: string) => (grammar[token] as RegExp).test(value);
  expect(holds("{chg}", QUALITY.chg)).toBe(true);
  expect(isId("chg", QUALITY.chg)).toBe(true);
  expect(holds("{chg}", "chg_x")).toBe(false);
  expect(holds("{rev}", QUALITY.rev)).toBe(true);
  expect(holds("{rev}", "sha256:AB")).toBe(false);
  for (const ok of ["0.2", ".5", "0.5", "0.05", "0.4999"])
    expect(holds("{fraction}", ok)).toBe(true);
  for (const bad of ["0", "0.0", "0.6", "1", "-0.2", "0.51", ""]) {
    expect(holds("{fraction}", bad)).toBe(false);
  }
  expect(holds("{dataset}", "-rm")).toBe(false);
  expect(holds("{dataset}", "support-cases")).toBe(true);
  // A reason the system records on its own is never one a command may claim.
  for (const reason of ["base-moved", "instrument-changed", "regressed", "slo-rollback"]) {
    expect(holds("{changeReason}", reason)).toBe(false);
  }
  expect(holds("{evalRun}", QUALITY.evalRun)).toBe(true);
  // A criterion is its id, never a flag or a path.
  expect(holds("{criterion}", QUALITY.criterion)).toBe(true);
  for (const bad of ["-x", "../x", "Dates", "a"]) expect(holds("{criterion}", bad)).toBe(false);
});

test("{supersedeReason} is the reasons a person may give, and {rule} a rule id", () => {
  for (const reason of OPERATOR_SUPERSEDE_REASONS) {
    expect(TWIN_PLACEHOLDERS["{supersedeReason}"].test(reason)).toBe(true);
  }
  // A reason the system records on its own is never one a command may claim.
  for (const reason of ["revision-changed", "run-cancelled", "re-asked", "other-thing", ""]) {
    expect(TWIN_PLACEHOLDERS["{supersedeReason}"].test(reason)).toBe(false);
  }
  expect(TWIN_PLACEHOLDERS["{rule}"].test(RULE_ID)).toBe(true);
  expect(isId("rule", RULE_ID)).toBe(true);
  for (const value of [`${RULE_ID}x`, RULE_ID.toUpperCase(), "rule_short", APPR]) {
    expect(TWIN_PLACEHOLDERS["{rule}"].test(value)).toBe(isId("rule", value));
  }
});

test("{delegationAction} is an action a rule may cover, and nothing else", () => {
  const grammar = TWIN_PLACEHOLDERS["{delegationAction}"];
  for (const action of DELEGATION_ACTIONS) expect(grammar.test(action)).toBe(true);
  for (const value of ["deploy", "Merge", "merge ", "", "--merge", "rollout|adopt"]) {
    expect(grammar.test(value)).toBe(false);
  }
  const preview: CliTwin = {
    argv: ["delegations", "preview", "{delegationAction}", "--harness", "{hrn}"],
  };
  expect(renderTwin(preview, { delegationAction: "adopt", hrn: HRN })).toEqual({
    argv: ["delegations", "preview", "adopt", "--harness", HRN],
  });
  expect(renderTwin(preview, { delegationAction: "deploy", hrn: HRN })).toEqual({
    invalid: ["delegationAction"],
  });
  expect(CLI_VERBS.delegations).toEqual([
    "list",
    "show",
    "preview",
    "propose",
    "pause",
    "revoke",
    "apply",
  ]);
});

test("the {dep} placeholder is the deployment id grammar", () => {
  expect(DEPLOYMENT_ID_RE.test(DEP)).toBe(isId("dep", DEP));
  expect(DEPLOYMENT_ID_RE.test(DEP)).toBe(true);
  for (const value of [
    "dep_short",
    `run_${DEP.slice(4)}`,
    `${DEP}x`,
    "dep_01M76E6F05HP514W9J4V3QYMKA",
  ]) {
    expect(DEPLOYMENT_ID_RE.test(value)).toBe(isId("dep", value));
  }
  expect(TWIN_PLACEHOLDERS["{dep}"]).toBe(DEPLOYMENT_ID_RE);
  expect(TWIN_PLACEHOLDERS["{from}"]).toBe(DEPLOYMENT_ID_RE);
});

describe("a deferral's twin", () => {
  const DEFER: CliTwin = {
    argv: [
      "approvals",
      "defer",
      "{appr}",
      "--until",
      "{until}",
      "--reason",
      "{deferReason}",
      "--dir",
      "{dir}",
    ],
  };

  test("round-trips, flags in any order", () => {
    const argv = [
      "approvals",
      "defer",
      APPR,
      "--until",
      "2026-12-01T09:00:00Z",
      "--reason",
      "scheduled",
      "--dir",
      "d",
    ];
    expect(parseTwin(DEFER, argv)).toEqual({
      params: { appr: APPR, until: "2026-12-01T09:00:00Z", deferReason: "scheduled", dir: "d" },
    });
    expect(
      renderTwin(DEFER, {
        appr: APPR,
        until: "2026-12-01T09:00:00Z",
        deferReason: "scheduled",
        dir: "d",
      }),
    ).toEqual({ argv });
  });

  test("a time without a zone, or a reason not on the closed list, is refused", () => {
    for (const until of ["2026-12-01T09:00:00", "2026-12-01", "tomorrow", "2026-12-01T09:00Zx"]) {
      expect(renderTwin(DEFER, { appr: APPR, until, deferReason: "scheduled", dir: "d" })).toEqual({
        invalid: ["until"],
      });
    }
    for (const reason of ["because", "", "Scheduled", "scheduled later"]) {
      expect(
        renderTwin(DEFER, {
          appr: APPR,
          until: "2026-12-01T09:00:00Z",
          deferReason: reason,
          dir: "d",
        }),
      ).toEqual({ invalid: ["deferReason"] });
    }
  });

  test("the access and command placeholders take their own ids only", () => {
    const grammar = TWIN_PLACEHOLDERS as Readonly<Record<string, RegExp>>;
    for (const [name, id] of Object.entries(ACCESS)) {
      expect((grammar[`{${name}}`] as RegExp).test(id)).toBe(true);
      expect((grammar[`{${name}}`] as RegExp).test(`${id}x`)).toBe(false);
      for (const [other, otherId] of Object.entries(ACCESS)) {
        if (other !== name) expect((grammar[`{${name}}`] as RegExp).test(otherId)).toBe(false);
      }
    }
  });
});

describe("the work placeholders", () => {
  const grammar = TWIN_PLACEHOLDERS as Readonly<Record<string, RegExp>>;
  const decline: CliTwin = {
    argv: ["work", "decline", "{wi}", "--reason", "{declineReason}", "--harness", "{hrn}"],
  };
  const rank: CliTwin = {
    argv: ["work", "rank", "{wi}", "--above", "{belowWi}", "--scope", "{correctionScope}"],
  };
  const adopt: CliTwin = { argv: ["work", "adopt", "--from", "{workSource}"] };

  test("{wi} and {belowWi} take a work item's id, and nothing else", () => {
    for (const token of ["{wi}", "{belowWi}"]) {
      expect(grammar[token]?.test(mintId("wi"))).toBe(true);
      expect(grammar[token]?.test(mintId("cmd"))).toBe(false);
      expect(grammar[token]?.test(`${HRN}/work/${mintId("wi")}`)).toBe(false);
    }
  });

  test("{declineReason} and {correctionScope} take their closed lists", () => {
    const wi = mintId("wi");
    for (const reason of ["out-of-scope", "duplicate", "not-now", "wont-fix", "needs-evidence"]) {
      const rendered = renderTwin(decline, { wi, declineReason: reason, hrn: HRN });
      expect("argv" in rendered && parseTwin(decline, rendered.argv)?.params).toEqual({
        wi,
        declineReason: reason,
        hrn: HRN,
      });
    }
    expect(renderTwin(decline, { wi, declineReason: "because", hrn: HRN })).toEqual({
      invalid: ["declineReason"],
    });
    for (const scope of ["item", "similar", "all"]) {
      const params = { wi, belowWi: mintId("wi"), correctionScope: scope };
      const rendered = renderTwin(rank, params);
      expect("argv" in rendered && parseTwin(rank, rendered.argv)?.params).toEqual(params);
    }
    expect(renderTwin(rank, { wi, belowWi: wi, correctionScope: "everything" })).toEqual({
      invalid: ["correctionScope"],
    });
  });

  test("{workSource} is a continuity goal or an issue: a Thredz task renders no twin", () => {
    for (const source of ["continuity-goal:goal-0042", "github-issue:acme/app#12"]) {
      const rendered = renderTwin(adopt, { workSource: source });
      expect(rendered).toEqual({ argv: ["work", "adopt", "--from", source] });
      expect(parseTwin(adopt, ["work", "adopt", "--from", source])).toEqual({
        params: { workSource: source },
      });
    }
    for (const source of [
      "thredz-task:t1",
      "continuity-goal:x",
      "github-issue:acme/app",
      "github-issue:acme/app#0",
      "github-issue:acme#12",
      "github-issue:-acme/app#12 --harness",
    ]) {
      expect(renderTwin(adopt, { workSource: source })).toEqual({ invalid: ["workSource"] });
      expect(parseTwin(adopt, ["work", "adopt", "--from", source])).toBeNull();
    }
  });

  test("the repository and project placeholders take their ids and grammars, never a flag", () => {
    const fits = (token: keyof typeof TWIN_PLACEHOLDERS, value: string) =>
      TWIN_PLACEHOLDERS[token].test(value);
    expect(fits("{con}", mintId("con"))).toBe(true);
    expect(fits("{src}", mintId("src"))).toBe(true);
    expect(fits("{con}", mintId("src"))).toBe(false);
    for (const ok of ["CrewHaus Home", "CrewHaus for acme", "CrewHaus for a-1"]) {
      expect(fits("{appName}", ok)).toBe(true);
    }
    for (const bad of ["CrewHaus for -x", "CrewHaus for ", "--confirm", "CrewHaus for a b"]) {
      expect(fits("{appName}", bad)).toBe(false);
    }
    for (const ok of ["app", "web-2"]) expect(fits("{binding}", ok)).toBe(true);
    for (const bad of ["App", "-app", "2app", ""]) expect(fits("{binding}", bad)).toBe(false);
    for (const ok of ["read", "propose"]) expect(fits("{scope}", ok)).toBe(true);
    expect(fits("{scope}", "write")).toBe(false);
    expect(fits("{repoSlug}", "acme/widgets")).toBe(true);
    for (const bad of ["acme", "--acme/x", "acme/widgets/x"]) {
      expect(fits("{repoSlug}", bad)).toBe(false);
    }
    expect(fits("{week}", "2026-W48")).toBe(true);
    for (const bad of ["2026-W54", "2026-48", "W48"]) expect(fits("{week}", bad)).toBe(false);
  });
});

test("a choice, a decision and a name are their own grammar, never a flag", () => {
  const fits = (token: keyof typeof TWIN_PLACEHOLDERS, value: string) =>
    TWIN_PLACEHOLDERS[token].test(value);
  for (const value of ["grant", "wait-for-renewal", "up", "promote"]) {
    expect(fits("{attChoice}", value)).toBe(true);
  }
  for (const value of ["inspect", "open", "adopt", "grant;id", "--force", ""]) {
    expect(fits("{attChoice}", value)).toBe(false);
  }
  expect(fits("{graphDecision}", "approve")).toBe(true);
  expect(fits("{graphDecision}", "ship it")).toBe(false);
  expect(fits("{grun}", "grun_0123456789abcdef")).toBe(true);
  expect(fits("{grun}", "run_0123456789abcdef")).toBe(false);
  expect(fits("{ckpt}", "ckpt_0123456789abcdef")).toBe(true);
  expect(fits("{ckpt}", "--checkpoint")).toBe(false);
  expect(fits("{ckpt}", "ckpt_0123456789ABCDEF")).toBe(false);
  expect(fits("{prn}", mintId("prn"))).toBe(true);
  expect(fits("{prn}", "local:sam@laptop")).toBe(false);
  expect(fits("{dismissReason}", "not-a-problem")).toBe(true);
  expect(fits("{dismissReason}", "because")).toBe(false);
  for (const token of ["{specName}", "{env}", "{version}"] as const) {
    expect(fits(token, "prod")).toBe(true);
    for (const value of ["--prod", "-p", "a b", "a;b", "", "$(id)", "a/b"]) {
      expect(`${token} ${value}: ${fits(token, value)}`).toBe(`${token} ${value}: false`);
    }
  }
  // An environment has no dot; a name and a version may.
  expect(fits("{env}", "prod.eu")).toBe(false);
  expect(fits("{version}", "v1.2.0")).toBe(true);
});

test("a knowledge twin takes an item's own id, and nothing that reads as a flag or a path", () => {
  const holds = (token: string, value: string) =>
    ((TWIN_PLACEHOLDERS as Readonly<Record<string, RegExp>>)[token] as RegExp).test(value);
  expect(holds("{item}", KNOWN.item)).toBe(true);
  for (const bad of ["--item", "../facts~support~-~x", "facts~support", `${KNOWN.item}\n`, ""]) {
    expect(holds("{item}", bad)).toBe(false);
  }
  expect([holds("{fact}", KNOWN.fact), holds("{fact}", "mem_x")]).toEqual([true, false]);
  expect([holds("{lesson}", KNOWN.lesson), holds("{lesson}", "-l")]).toEqual([true, false]);
  expect([holds("{stamp}", KNOWN.stamp), holds("{stamp}", "../x")]).toEqual([true, false]);
});
