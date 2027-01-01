/**
 * The Spend view says this period's spend against each harness's limit, says when cost
 * is unknown and never shows it as $0, names the renewal day, says a used-up limit is
 * waiting for budget, and the total says "at least" when it must. The header's controls
 * say why one is unavailable and that accepted work is not done work; Access words a
 * person's grants plainly. Every new console file builds DOM without HTML strings, and
 * Home's first paint and the Overview ask for no more than they declare.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  accessWords,
  hostLines,
  inviteTwin,
  memberTwin,
  membersModel,
  previewLines,
  removalBlocked,
  removalSummary,
  scopeOf,
  yourListWords,
  // @ts-expect-error — hand-written browser JS, typed as text for the embed map
} from "../assets/js/views/access.js";
import {
  controlsModel,
  receiptWords,
  renderHarnessControls,
  retireLines,
  // @ts-expect-error — hand-written browser JS, typed as text for the embed map
} from "../assets/js/views/harness-controls.js";
import {
  SPEND_LIMITS_UNREAD,
  SPEND_UNTRACKED,
  spendRowModel,
  spendTotalLine,
  // @ts-expect-error — hand-written browser JS, typed as text for the embed map
} from "../assets/js/views/spend.js";
import {
  type FakeNode,
  fakeBody,
  fakeDocument,
  installFakeDom,
  settled,
  under,
} from "./__test__/fake-dom";

const ROW = {
  harness: "hrn_000000000000000a",
  name: "support",
  present: true,
  periodId: "month-2026-11-01",
  every: "month",
  renewsAt: "2026-12-01T00:00:00.000Z",
  timezone: "UTC",
  capUsdMicros: 10_000_000,
  extensionsUsdMicros: 0,
  spentUsdMicros: 2_500_000,
  reservedUsdMicros: 0,
  unknownCalls: 0,
  exhausted: false,
  truncated: false,
};

describe("the Spend view", () => {
  test("spend against the limit, and the renewal day", () => {
    const m = spendRowModel(ROW);
    expect([m.spent, m.limit, m.renews, m.status]).toEqual([
      "$2.50",
      "$10.00",
      "1 Dec",
      "Within its limit",
    ]);
    expect(m.unknown).toBeNull();
  });

  test("unknown cost says how many calls, never $0", () => {
    const m = spendRowModel({ ...ROW, spentUsdMicros: 0, unknownCalls: 3 });
    expect(m.unknown).toBe("+ cost unknown for 3 calls");
    expect(spendRowModel({ ...ROW, unknownCalls: 1 }).unknown).toBe("+ cost unknown for 1 call");
  });

  test("a row with unknown cost or a capped read is a floor, within its limit only so far", () => {
    for (const over of [{ unknownCalls: 2 }, { truncated: true }]) {
      const m = spendRowModel({ ...ROW, ...over });
      expect([m.spent, m.status]).toEqual([
        "at least $2.50",
        "Within its limit so far (some cost unknown)",
      ]);
    }
    // A used-up limit still says it is waiting.
    const usedUp = spendRowModel({ ...ROW, unknownCalls: 2, exhausted: true });
    expect(usedUp.spent).toBe("at least $2.50");
    expect(usedUp.status).toBe("Waiting for budget until 1 Dec");
  });

  test("every settled call unpriced reads Not known, never $0", () => {
    const m = spendRowModel({ ...ROW, spentUsdMicros: 0, unknownCalls: 3 });
    expect(m.spent).toBe("Not known");
    expect(m.unknown).toBe("+ cost unknown for 3 calls");
    expect(JSON.stringify(m)).not.toContain("$0.00");
    // A capped read with no unknown calls keeps its read amount, as a floor.
    expect(spendRowModel({ ...ROW, spentUsdMicros: 0, truncated: true }).spent).toBe(
      "at least $0.00",
    );
  });

  test("no limit counted says untracked only when it knows", () => {
    const zero = {
      harnesses: 0,
      capUsdMicros: 0,
      spentUsdMicros: 0,
      reservedUsdMicros: 0,
      unknownCalls: 0,
    };
    expect(SPEND_LIMITS_UNREAD).toBe("Some spending limits could not be read.");
    expect(spendTotalLine({ ...zero, lowerBound: true }, 2)).toBe(SPEND_LIMITS_UNREAD);
    expect(
      spendTotalLine(zero, 2, [
        { harness: "hrn_000000000000000b", present: false, why: "no_period" },
        { harness: "hrn_000000000000000c", present: false, why: "spec_unreadable" },
      ]),
    ).toBe(SPEND_LIMITS_UNREAD);
    expect(
      spendTotalLine(zero, 2, [
        { harness: "hrn_000000000000000b", present: false, why: "no_period" },
        { harness: "hrn_000000000000000c", present: false, why: "no_period" },
      ]),
    ).toBe(SPEND_UNTRACKED);
  });

  test("a used-up limit is waiting for budget until it renews", () => {
    expect(spendRowModel({ ...ROW, exhausted: true }).status).toBe(
      "Waiting for budget until 1 Dec",
    );
  });

  test("no period is no spending limit", () => {
    const m = spendRowModel({
      harness: "hrn_000000000000000b",
      name: "x",
      present: false,
      why: "no_period",
    });
    expect([m.limit, m.status, m.spent]).toEqual([
      "No spending limit",
      "No spending limit",
      "Not tracked",
    ]);
  });

  test("a Home where no harness has a limit shows no $0, and a total names its scope", () => {
    const none = spendTotalLine(
      { harnesses: 0, capUsdMicros: 0, spentUsdMicros: 0, reservedUsdMicros: 0, unknownCalls: 0 },
      2,
    );
    expect(none).toBe("No harness has a spending limit, so spending is not tracked.");
    expect(none).not.toContain("$0");
    for (const row of [
      { harness: "hrn_000000000000000b", name: "b", present: false, why: "no_period" },
      { harness: "hrn_000000000000000c", name: "c", present: false, why: "no_period" },
    ]) {
      expect(JSON.stringify(spendRowModel(row))).not.toContain("$0");
    }
    expect(
      spendTotalLine(
        {
          harnesses: 1,
          capUsdMicros: 1_000_000,
          spentUsdMicros: 250_000,
          reservedUsdMicros: 0,
          unknownCalls: 0,
        },
        3,
      ),
    ).toBe("This period, across the harness with a limit: $0.25 of $1.00 spent.");
  });

  test("the total says at least when some cost is unknown, and names the unknown calls", () => {
    expect(
      spendTotalLine(
        {
          harnesses: 2,
          capUsdMicros: 20_000_000,
          spentUsdMicros: 4_000_000,
          reservedUsdMicros: 0,
          unknownCalls: 2,
          lowerBound: true,
        },
        2,
      ),
    ).toBe("This period: at least $4.00 of $20.00 spent, and cost unknown for 2 calls.");
    expect(
      spendTotalLine(
        {
          harnesses: 1,
          capUsdMicros: 1_000_000,
          spentUsdMicros: 0,
          reservedUsdMicros: 0,
          unknownCalls: 0,
        },
        1,
      ),
    ).toBe("This period: $0.00 of $1.00 spent.");
  });

  test("when every settled call was unpriced, the total and the row both say not known, never $0", () => {
    const row = { ...ROW, capUsdMicros: 5_000_000, spentUsdMicros: 0, unknownCalls: 3 };
    const totals = {
      harnesses: 1,
      capUsdMicros: 5_000_000,
      spentUsdMicros: 0,
      reservedUsdMicros: 0,
      unknownCalls: 3,
      lowerBound: true,
    };
    const line = String(spendTotalLine(totals, 1, [row]));
    expect(line).toBe("This period: spending not known against $5.00 (cost unknown for 3 calls).");
    expect(line).not.toContain("$0.00");
    expect(spendRowModel(row).spent).toBe("Not known");
    // Across several harnesses, scoped the same way, and one call is singular.
    expect(spendTotalLine({ ...totals, harnesses: 2, unknownCalls: 1 }, 3)).toBe(
      "This period, across the 2 harnesses with a limit: spending not known against $5.00 (cost unknown for 1 call).",
    );
    // A capped read with no unknown calls keeps its read amount, as the row does.
    expect(spendTotalLine({ ...totals, unknownCalls: 0 }, 1)).toBe(
      "This period: at least $0.00 of $5.00 spent.",
    );
  });
});

describe("the header's controls", () => {
  test("a control the caller may not use says why, in words", () => {
    const rows = controlsModel(
      { display: { state: "running" }, you: { control: true, deploy: false, retire: false } },
      "hrn_000000000000000a",
    );
    expect(rows.map((r: { label: string }) => r.label)).toEqual([
      "Pause new work",
      "Finish current work, then stop",
      "Disable",
      "Retire…",
    ]);
    expect(rows.map((r: { reason: string | null }) => r.reason)).toEqual([
      null,
      null,
      "Needs Maintainer: ask an owner",
      "Needs Owner: ask an owner",
    ]);
    expect(rows[0]?.twin).toBe("crewhaus daemon pause hrn_000000000000000a");
    expect(rows[0]?.quietOption).toBe("Don't reply to messages while paused");
  });

  test("a paused harness offers Resume, a disabled one Enable", () => {
    const paused = controlsModel({ display: { state: "paused" }, you: {} });
    expect(paused[0]?.label).toBe("Resume new work");
    const off = controlsModel({ display: { state: "disabled" }, you: {} });
    expect(off[2]?.label).toBe("Enable");
  });

  test("the receipt line is the server's sentence, and accepted work is not done", () => {
    expect(
      receiptWords({
        ok: true,
        body: { line: "Paused new work; the daemon confirmed", receipt: { state: "succeeded" } },
      }),
    ).toBe("Paused new work; the daemon confirmed · Done");
    expect(receiptWords({ ok: true, body: { receipt: { state: "accepted" } } })).toBe("Accepted");
    expect(receiptWords({ ok: false, error: { message: "You may not." } })).toBe("You may not.");
  });

  test("a retire's answer is a line for each step, what still stands included", () => {
    const stands = "Another Home still has GitHub access on record as app.";
    const steps = [
      { kind: "revokeConnections", status: "done", note: "3 revoker(s) ran" },
      { kind: "github-access", status: "skipped", note: stands },
      { kind: "keepDisabled", status: "planned" },
    ];
    expect(retireLines({ ok: true, body: { steps, remedy: "Retire it again." } })).toEqual([
      "3 revoker(s) ran",
      stands,
      "keepDisabled",
      "Retire it again.",
    ]);
    expect(retireLines({ ok: false, error: { message: "You may not." } })).toEqual([]);
    expect(retireLines({ ok: true, body: {} })).toEqual([]);
  });

  test("once a harness is retired, focus is on what the retire did, with what still stands under it", async () => {
    const restore = installFakeDom();
    try {
      const stands = "Another Home still has GitHub access on record as app.";
      const sent: unknown[] = [];
      const panel = renderHarnessControls(
        { slug: "support", display: { state: "stopped" }, you: { retire: true } },
        { id: "hrn_000000000000000a" },
        {
          deps: {
            createAction: (_op: string, { body }: { body: { dryRun: boolean } }) => ({
              run: async () => {
                sent.push(body);
                return {
                  ok: true,
                  body: body.dryRun
                    ? { nonce: "n1", steps: [{ kind: "archive", note: "Its files stay." }] }
                    : { steps: [{ kind: "github-access", status: "skipped", note: stands }] },
                };
              },
            }),
          },
        },
      ) as FakeNode;
      fakeBody.appendChild(panel);
      const button = (text: string) =>
        under(fakeBody).find((n) => n.tag === "button" && n.textContent === text) as FakeNode;
      button("Retire…").click();
      await settled();
      const input = under(fakeBody).find((n) => n.tag === "input") as FakeNode;
      input.value = "support";
      button("Retire").focus();
      button("Retire").click();
      await settled();
      expect(sent.at(-1)).toEqual({ dryRun: false, confirmName: "support", nonce: "n1" });
      const on = fakeDocument.activeElement;
      expect([on.tag, on.textContent, on.getAttribute("tabindex")]).toEqual([
        "h3",
        "What the retire did",
        "-1",
      ]);
      expect(on.parentNode?.textContent).toContain(stands);
    } finally {
      restore();
    }
  });
});

describe("Access", () => {
  test("a person's grants, in words", () => {
    expect(accessWords([], true)).toBe("Owner of Home");
    expect(
      accessWords([
        { role: "operator", scope: "harness:hrn_000000000000000a" },
        { role: "operator", scope: "harness:hrn_000000000000000b" },
      ]),
    ).toBe("Operator on 2 harnesses");
    expect(accessWords([{ role: "viewer", scope: "home" }])).toBe("Viewer of Home");
    expect(accessWords([])).toBe("No access");
  });

  test("a member's row counts only what is live of theirs", () => {
    const [row] = membersModel({
      members: { items: [{ id: "prn_a", kind: "member", displayName: "Ana" }] },
      grants: { items: [{ id: "grt_1", principal: "prn_a", role: "operator", scope: "home" }] },
      devices: { items: [{ id: "dev_1", principal: "prn_a" }] },
      tokens: {
        items: [
          { id: "crd_1", principal: "prn_a" },
          { id: "crd_2", principal: "prn_b" },
        ],
      },
      links: { items: [{ id: "lnk_1", principal: "prn_a" }] },
    });
    expect(row.name).toBe("Ana");
    expect([row.grants, row.devices, row.tokens, row.linkIds]).toEqual([
      ["grt_1"],
      ["dev_1"],
      ["crd_1"],
      ["lnk_1"],
    ]);
  });

  const ok = (items: unknown[], extra: Record<string, unknown> = {}) => ({
    ok: true,
    status: 200,
    body: { items, ...extra },
  });
  const whole = () => ({
    members: ok([{ id: "prn_a", kind: "member", displayName: "Ana" }]),
    grants: ok([{ id: "grt_1", principal: "prn_a", role: "operator", scope: "home", live: true }]),
    links: ok([]),
    devices: ok([{ id: "dev_1", principal: "prn_a", state: "active" }]),
    tokens: ok([]),
  });

  test("Remove is withheld when a list failed or was cut", () => {
    expect(removalBlocked(whole())).toBeNull();
    const failed = { ...whole(), devices: { ok: false, status: 503, error: { message: "x" } } };
    expect(removalBlocked(failed)).toContain("couldn't be read");
    const cut = { ...whole(), tokens: ok([], { truncated: { reason: "page_limit" } }) };
    expect(removalBlocked(cut)).toContain("more access records");
  });

  const removed = (receipt: Record<string, unknown>, settled: Record<string, number> = {}) => ({
    ok: true,
    status: 200,
    body: {
      principal: "prn_a",
      revoked: { grants: 1, tokens: 0, links: 0, invites: 0, devices: 1, sessions: 1 },
      settled: { queuedRuns: 0, runningRuns: 0, ...settled },
      receipt,
    },
  });

  test("after Remove, signed out everywhere only when the one receipt shows it", () => {
    const row = { id: "prn_a", name: "Ana" };
    const done = removed(
      {
        state: "succeeded",
        effects: [
          { kind: "access", ref: "dev_1", status: "done", observed: "device.revoked" },
          { kind: "access", status: "done", observed: "session.ended" },
        ],
      },
      { queuedRuns: 2, runningRuns: 1 },
    );
    expect(removalSummary(row, done)).toBe(
      "Ana is signed out everywhere and has no access now. 2 queued runs cancelled. 1 run is still running.",
    );
    // The command that removes them, only for a removal that did not go through.
    for (const answer of [
      removed({ state: "rejected", effects: [] }),
      removed({ state: "unknown", effects: [] }),
      { ok: false, status: 409, error: { message: "That is the Home's owner." } },
      undefined,
    ]) {
      const said = removalSummary(row, answer);
      expect(said).not.toContain("signed out everywhere");
      expect(said).toContain("crewhaus access revoke --member prn_a");
    }
  });

  test("once they are gone, what Home still settles or could not look at is said, with no command to remove them again", () => {
    const row = { id: "prn_a", name: "Ana" };
    const said = (...effects: unknown[]) =>
      removalSummary(row, removed({ state: "succeeded", effects }));
    const gone = "Ana is signed out everywhere and has no access now.";
    const settling = "Home is still settling what they left.";
    for (const effect of [
      { kind: "harness", ref: "hrn_x", status: "unknown" },
      { kind: "run", ref: "hrn_x/run/run_9", status: "failed" },
      { kind: "command", ref: "cmd_1", status: "failed" },
    ]) {
      expect(said(effect)).toBe(`${gone} ${settling}`);
    }
    const unread = { kind: "harness", status: "unknown", note: "running-runs" };
    expect(said({ ...unread, ref: "hrn_x" })).toBe(
      `${gone} ${settling} Couldn't check which of their runs are still running on hrn_x.`,
    );
    expect(said(unread)).toBe(
      `${gone} ${settling} Couldn't check which of their runs are still running.`,
    );
    const away = (n: number) =>
      Array.from({ length: n }, (_, i) => ({
        kind: "harness",
        ref: `hrn_${i}`,
        status: "unknown",
        note: "folder-away",
      }));
    expect(said(...away(1))).toBe(
      `${gone} Couldn't look at a harness whose folder is not there: hrn_0.`,
    );
    expect(said(...away(5))).toBe(
      `${gone} Couldn't look at 5 harnesses whose folders are not there: hrn_0, hrn_1, hrn_2, and 2 more.`,
    );
    expect(said({ kind: "decision", ref: "apr_1", status: "failed" })).toBe(
      `${gone} 1 approval they gave couldn't be asked again.`,
    );
    expect(said({ kind: "access", status: "failed", observed: "sign-in" })).toBe(
      "Ana has no access now. Their sign-ins couldn't be recorded as ended; they are refused all the same.",
    );
  });

  test("a run that could not be stopped leaves the access gone, and is named with the command that asks Home to stop it", () => {
    const row = { id: "prn_a", name: "Ana" };
    const left = (n: number, observed = "executor-offline") =>
      Array.from({ length: n }, (_, i) => ({
        kind: "run",
        ref: `hrn_x/run/run_${i}`,
        status: "failed",
        note: "not-stopped",
        observed,
      }));
    const summary = (effects: unknown[], runningRuns = effects.length) =>
      removalSummary(row, removed({ state: "succeeded", effects }, { runningRuns }));
    expect(summary(left(1))).toBe(
      "Ana is signed out everywhere and has no access now. 1 running run couldn't be stopped. To ask Home to stop it, in a terminal: crewhaus runs cancel run_0 --harness hrn_x --server <home>",
    );
    expect(summary(left(5))).toContain(
      "5 running runs couldn't be stopped. To ask Home to stop them,",
    );
    expect(summary(left(5))).toContain("crewhaus runs cancel run_2 --harness hrn_x");
    expect(summary(left(5))).toEndWith("; and 2 more");
    expect(summary(left(1), 3)).toContain("now. 2 runs are still running. 1 running run couldn't");
    // Home has just asked these, so it is not named as something to do.
    expect(summary(left(1, "failed"))).toBe(
      "Ana is signed out everywhere and has no access now. 1 running run couldn't be stopped. Home asked, and still running: run_0 on hrn_x.",
    );
    const both = summary([...left(4, "failed"), ...left(1)]);
    expect(both).toContain("run_2 on hrn_x, and 1 more. To ask Home to stop it, in a terminal:");
    for (const text of [both, summary(left(5))]) expect(text).not.toContain("access revoke");
  });

  test("what removing someone would settle, in words", () => {
    expect(
      previewLines({
        queuedRuns: 2,
        acceptedCommands: 1,
        unusedGrants: 1,
        deviceRequests: 0,
        runningRuns: [{ harness: "hrn_a", run: "run_1" }],
        standingRules: [],
        unknown: [],
      }),
    ).toEqual([
      "2 queued runs are cancelled.",
      "1 waiting command is refused.",
      "1 approval is asked again.",
      "1 run is still running.",
    ]);
    expect(previewLines({})).toEqual([]);
  });

  test("Your account says a list that was not read couldn't be read, never None", () => {
    expect(
      yourListWords("Devices", {
        ok: false,
        status: 503,
        error: { message: "Home's sign-in records cannot be read." },
      }),
    ).toBe("Your devices couldn't be read. Home's sign-in records cannot be read.");
    expect(yourListWords("Command-line tokens", { ok: false, status: 0 })).toBe(
      "Your command-line tokens couldn't be read.",
    );
    expect(yourListWords("Linked accounts", { ok: true, status: 200, body: {} })).toBe(
      "Your linked accounts couldn't be read.",
    );
    expect(yourListWords("Devices", { ok: true, status: 200, body: { items: [] } })).toBeNull();
  });

  test("a command the page shows names the member by id, and quotes what it must", () => {
    const twin = memberTwin({ id: "prn_0123456789abcdef", name: "a; touch ~/owned" });
    expect(twin).toBe("crewhaus access revoke --member prn_0123456789abcdef");
    expect(twin).not.toContain("touch");
    expect(inviteTwin("operator", "group", "ops; rm -rf ~")).toBe(
      "crewhaus access invite --role operator --group 'ops; rm -rf ~'",
    );
    expect(inviteTwin("operator", "harness", "$(curl x|sh)")).toBe(
      "crewhaus access invite --role operator --harness '$(curl x|sh)'",
    );
  });

  test("an invite's twin and scope follow where it is for", () => {
    expect(inviteTwin("operator", "harness", "hrn_000000000000000a")).toBe(
      "crewhaus access invite --role operator --harness hrn_000000000000000a",
    );
    expect(inviteTwin("viewer", "home", "")).toBe("crewhaus access invite --role viewer --home");
    expect(scopeOf("group", "ops")).toBe("group:ops");
    expect(scopeOf("harness", "")).toBe("home");
  });

  test("Hosts says where Home runs, and Windows hears that the service is not there yet", () => {
    const lines = hostLines(
      {
        host: { name: "studio", reachedBy: "lan" },
        version: "0.9.0",
        service: { installed: "unknown" },
      },
      "Win32",
    );
    expect(lines[0]).toBe("Home runs on studio, reached over the local network.");
    expect(lines.at(-1)).toContain("isn't supported on Windows yet");
  });

  test("Hosts without a name says how Home is reached, and names no computer", () => {
    const first = (host: Record<string, unknown>) =>
      hostLines({ host, version: "0.9.0", service: { installed: "unknown" } })[0];
    expect(first({ loopback: true, reachedBy: "loopback" })).toBe("Home runs on this computer.");
    expect(first({ loopback: false, reachedBy: "lan" })).toBe(
      "You reach Home over the local network.",
    );
    expect(first({ loopback: false, reachedBy: "proxy" })).toBe("You reach Home through a proxy.");
  });
});

describe("the new console files", () => {
  const ROOT = join(import.meta.dir, "..", "assets", "js");
  const FILES = [
    "ui/connectivity.js",
    "ui/version-guard.js",
    "views/access.js",
    "views/decision-card.js",
    "views/harness-controls.js",
    "views/library-group.js",
    "views/overview-cards.js",
    "views/spend.js",
  ];

  test("build DOM without HTML strings", () => {
    let scanned = 0;
    for (const file of FILES) {
      const source = readFileSync(join(ROOT, file), "utf8");
      expect(
        `${file}: ${/innerHTML|outerHTML|insertAdjacentHTML|document\.write/.test(source)}`,
      ).toBe(`${file}: false`);
      scanned += 1;
    }
    expect(scanned).toBe(FILES.length);
  });

  test("Home's first paint and the Overview ask for no more than they declare", () => {
    const home = readFileSync(join(ROOT, "views/home.js"), "utf8");
    // The status line is one `home.status` read and Needs you one read of Home's inbox; the
    // other panels keep their own reads.
    expect([...home.matchAll(/call\("([a-z.A-Z]+)"/g)].map((m) => m[1])).toEqual([
      "home.status",
      "attention.list",
    ]);
    const cards = readFileSync(join(ROOT, "views/overview-cards.js"), "utf8");
    const calls = [...cards.matchAll(/call\("([a-z.A-Z]+)"/g)].map((m) => m[1]);
    expect(calls).toEqual([
      "harnesses.get",
      "decisions.list",
      "runs.list",
      "delegations.list",
      "budget.get",
      // How the running build was activated, once there is one.
      "deployments.get",
      // The Operating limits card's retry, only when a person asks to read its rules again.
      "delegations.list",
    ]);
  });
});
