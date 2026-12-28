import { existsSync, mkdirSync } from "node:fs";
/**
 * `crewhaus notify`: Home's notifications from the command line (#517), read from Home's
 * folder, so it works with Home stopped.
 *
 * - `status` shows whether Home tells people with its window closed, Home's rules, your
 *   own preferences, where a notice can reach you and what reached you in the last day.
 *   It writes nothing.
 * - `test --sink <sink>` sends you one test notice on one sink, through the same sinks and
 *   delivery ledger Home's tick uses, and adds one line to that ledger: one a minute, and a
 *   few a day, on each sink. This computer's notifications are its owner's, and Home's
 *   webhook is tested only by whoever manages Home's settings. To an email address not
 *   confirmed yet, the test carries the code that confirms it in Home.
 * - `digest --preview` shows your daily summary as it would go now. It writes nothing.
 *
 * "You" is the person this computer's user is in Home's access records, or Home's owner
 * while Home has none. A user who is no one there sees Home's own settings only.
 */
import { homedir } from "node:os";
import {
  type AccessSnapshotRead,
  type LocalIdentity,
  loadAccessSnapshot,
  localActorOf,
  localPrincipalOf,
} from "@crewhaus/access-control";
import { readOwnerSettings } from "@crewhaus/access-control";
import {
  KIND_LABELS,
  NOTICE_SINKS,
  type NoticeSink,
  type NotificationSenders,
} from "@crewhaus/attention/notifications";
import { EXIT_FOR_ERROR } from "@crewhaus/control-contract";
import { type ControlService, currentLocalIdentity } from "@crewhaus/control-service";
import { DEFAULT_HANGAR_PORT } from "@crewhaus/hangar-server";
import {
  EMAIL_UNCONFIRMED,
  type HomeNotificationsService,
  type NotificationService,
  type NotifiedHarness,
  type NotifiedPerson,
  lastDay,
  mineOf,
  openLocalNotifications,
} from "@crewhaus/hangar-server/notifications";
import {
  type HangarHarnessEntry,
  openHangarRegistry,
  resolveHangarRoot,
} from "@crewhaus/harness-registry";
import { systemClock } from "@crewhaus/harness-supervisor";
import { directControl } from "./daemon-cmd";
import { parseFamilyArgs as parseArgs } from "./family-args";
import { defaultIsPidAlive, readHangarLock } from "./hangar-cmd";
import { residentState } from "./hangar-service";
import { jsonSafe, printable } from "./printable";
import type { CliFamily } from "./verbs";

export const CLI_FAMILY = {
  verb: "notify",
  since: "0.9.0",
  bare: "status",
  sub: {
    status: { flags: { json: "boolean" } },
    test: { flags: { sink: "value", json: "boolean" } },
    digest: { flags: { preview: "boolean", json: "boolean" } },
  },
} as const satisfies CliFamily;

export type NotifyDeps = {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly now?: () => number;
  /** This machine's user; the one running the process by default. */
  readonly identity?: LocalIdentity;
  /** The sinks a test notice goes out on; this computer's real ones by default. */
  readonly senders?: NotificationSenders;
  /** `process.platform` by default. */
  readonly platform?: NodeJS.Platform;
  /** Who a person is in a harness's records; the CLI's direct control service by default. */
  readonly control?: () => ControlService;
};

const USAGE = [
  "usage: crewhaus notify [status] [--json]",
  "       crewhaus notify test [--sink in-app|os|webhook|email|slack] [--json]",
  "       crewhaus notify digest --preview [--json]",
  "  Home's notifications: what tells you, where, and what reached you in the last day.",
  "  `test` sends you one test notice. `digest --preview` shows your daily summary as it",
  "  would go now. Change your own preferences in Home, under Settings.",
];

/** What an OS user who is no one in Home's records is told. */
export const NOT_A_PERSON =
  "This computer's user is not one of this Home's people, so only Home's own settings are shown. Home's owner can invite you with `crewhaus access invite`.";

type Out = { readonly lines: readonly string[]; readonly exitCode: number };

const fail = (code: keyof typeof EXIT_FOR_ERROR, line: string): Out => ({
  lines: [line],
  exitCode: EXIT_FOR_ERROR[code],
});

/** Every registered harness whose folder is there, without writing the registry. */
function harnessesOf(env: Readonly<Record<string, string | undefined>>): NotifiedHarness[] {
  try {
    return openHangarRegistry({ env: { ...env, CREWHAUS_NO_REGISTRY: "1" } })
      .list()
      .filter(
        (e: HangarHarnessEntry) =>
          e.archived === undefined && e.missingSince === null && existsSync(e.dir),
      )
      .map((e) => ({
        id: e.id,
        dir: e.dir,
        specName: e.specName,
        groups: e.groups ?? [],
        ...(e.slug !== undefined ? { slug: e.slug } : {}),
      }));
  } catch {
    return [];
  }
}

/** Whether Home tells people with its window closed, as Home itself says it. */
function serviceOf(
  hangarRoot: string,
  env: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform,
): NotificationService {
  const lock = readHangarLock(hangarRoot);
  if (lock?.mode === "resident" && defaultIsPidAlive(lock.pid)) {
    return {
      present: true,
      state: "running",
      note: "Home is running as a service: notifications arrive while its window is closed",
      verb: null,
    };
  }
  const unit = residentState({ platform, homedir: env["HOME"] ?? homedir() }).state;
  return unit === "installed"
    ? {
        present: true,
        state: "installed",
        note: "The service is installed but not running: notifications stop when Home's window closes",
        verb: "crewhaus hangar status",
      }
    : {
        present: false,
        state: "absent",
        note: "Install the service to get notifications while Home's window is closed",
        verb: "crewhaus hangar install",
      };
}

/** Home's page for what needs a person: its own address when it has one, else this computer's. */
function linkOf(hangarRoot: string): string {
  let base: string | undefined;
  try {
    const owner = readOwnerSettings(hangarRoot);
    base = owner.ok ? owner.settings.baseUrl : undefined;
  } catch {
    base = undefined;
  }
  const port = readHangarLock(hangarRoot)?.port;
  const origin =
    base ?? `http://127.0.0.1:${port !== undefined && port > 0 ? port : DEFAULT_HANGAR_PORT}`;
  return `${origin}/#/home/needs-you`;
}

/**
 * Who "you" are: Home's owner while Home has no access records, the person this OS user is
 * linked to, or no one.
 */
function personOf(
  service: HomeNotificationsService,
  read: AccessSnapshotRead,
  identity: LocalIdentity,
): NotifiedPerson | undefined {
  if (read.state === "absent" || (read.state === "present" && read.snapshot.owner === undefined)) {
    return service.personNamed(undefined);
  }
  if (read.state !== "present") return undefined;
  const principal = localPrincipalOf(read.snapshot, localActorOf(identity));
  return principal === undefined ? undefined : service.personNamed(principal);
}

const onOff = (on: boolean): string => (on ? "on" : "off");

/** Each sink in words. */
const SINK_WORDS: Readonly<Record<NoticeSink, string>> = {
  "in-app": "In Home",
  os: "This computer",
  webhook: "Home's webhook",
  email: "Email",
  slack: "Slack",
};

/** Where a test went, as a sentence. */
const SENT_TO: Readonly<Record<NoticeSink, string>> = {
  "in-app": "your list in Home",
  os: "this computer",
  webhook: "Home's webhook",
  email: "your email",
  slack: "Slack",
};

function quietLine(mine: Record<string, unknown>): string {
  const quiet = mine["quiet"] as
    | {
        timezone: string;
        quietWindows: ReadonlyArray<{ start: string; end: string; days?: readonly string[] }>;
      }
    | null
    | undefined;
  if (quiet === undefined || quiet === null || quiet.quietWindows.length === 0) return "none";
  const windows = quiet.quietWindows
    .map((w) => `${w.start}-${w.end}${w.days !== undefined ? ` (${w.days.join(", ")})` : ""}`)
    .join("; ");
  return `${windows}, ${quiet.timezone}${mine["letUrgentThrough"] === true ? "; urgent items come through" : ""}`;
}

async function notifyCommand(argv: readonly string[], deps: NotifyDeps): Promise<Out> {
  if (argv.includes("--help") || argv.includes("-h")) return { lines: USAGE, exitCode: 0 };
  const first = argv[0];
  const sub = first === undefined || first.startsWith("-") ? "status" : first;
  const rest = first === undefined || first.startsWith("-") ? argv : argv.slice(1);
  if (!Object.hasOwn(CLI_FAMILY.sub, sub)) {
    throw new Error(
      `unknown notify verb "${sub}" (expected: ${Object.keys(CLI_FAMILY.sub).join(" | ")})`,
    );
  }
  const verb = sub as keyof typeof CLI_FAMILY.sub;
  const label = `notify ${verb}`;
  const args = parseArgs(label, rest, CLI_FAMILY.sub[verb].flags);
  if (args.positional.length > 0) {
    return fail("invalid", `${label}: unexpected "${args.positional[0]}"`);
  }
  const json = args.booleans.has("json");
  const env = deps.env ?? process.env;
  const now = deps.now ?? systemClock.now;
  const platform = deps.platform ?? process.platform;
  const identity = deps.identity ?? currentLocalIdentity();
  const hangarRoot = resolveHangarRoot(env);
  let control: ControlService | undefined;
  const controlOf = (): ControlService => {
    control ??=
      deps.control?.() ?? directControl({ env, identity, clock: { ...systemClock, now } });
    return control;
  };
  const warnings: string[] = [];
  const service = openLocalNotifications({
    hangarRoot,
    now,
    onWarn: (message) => warnings.push(message),
    harnesses: () => harnessesOf(env),
    actorOf: (dir, principal) =>
      controlOf().decisions.readActorOf(dir, { kind: "principal", principal }),
    service: () => serviceOf(hangarRoot, env, platform),
    link: () => linkOf(hangarRoot),
    platform,
    ...(deps.senders !== undefined ? { senders: deps.senders } : {}),
  });
  let read: AccessSnapshotRead;
  try {
    read = loadAccessSnapshot(hangarRoot);
  } catch (err) {
    read = { state: "unreadable", reason: err instanceof Error ? err.message : String(err) };
  }
  const person = personOf(service, read, identity);

  if (verb === "status") return statusOut(service, person, now(), json);
  if (person === undefined) return fail("forbidden", NOT_A_PERSON);

  if (verb === "test") {
    const raw = args.values.get("sink")?.[0] ?? "in-app";
    if (!(NOTICE_SINKS as readonly string[]).includes(raw)) {
      return fail("invalid", `notify test: --sink is one of: ${NOTICE_SINKS.join(", ")}`);
    }
    const sink = raw as NoticeSink;
    const confirming =
      sink === "email" &&
      service
        .sinkRows(person)
        .some((row) => row.sink === "email" && row.reason === EMAIL_UNCONFIRMED);
    const refusal = service.testRefusal(person, sink);
    if (refusal === undefined) {
      // A Home that never ran has no folder yet; the test's one ledger line goes there.
      mkdirSync(hangarRoot, { recursive: true, mode: 0o700 });
    }
    if (refusal !== undefined) {
      return fail(
        refusal.status === 403 ? "forbidden" : refusal.status === 429 ? "rate_limited" : "conflict",
        refusal.message,
      );
    }
    const outcome = await service.sendTest(person, sink);
    const sent = outcome.state === "sent";
    const error =
      outcome.state === "failed" || outcome.state === "unavailable" || outcome.state === "limited"
        ? outcome.error
        : sent
          ? undefined
          : "it was not sent";
    if (json) {
      return {
        lines: [
          JSON.stringify(
            {
              sink,
              sent,
              ...(error !== undefined ? { error } : {}),
              ...(warnings.length > 0 ? { warnings } : {}),
            },
            null,
            2,
          ),
        ],
        exitCode: sent ? 0 : EXIT_FOR_ERROR.unavailable,
      };
    }
    return sent
      ? {
          lines: [
            confirming
              ? "Sent a code to your email. Enter it in Home, under Settings, to confirm the address."
              : `Sent a test to ${SENT_TO[sink]}.`,
          ],
          exitCode: 0,
        }
      : {
          lines: [`The test to ${SENT_TO[sink]} did not go.`, `  ${error}`, ...warnings],
          exitCode: EXIT_FOR_ERROR.unavailable,
        };
  }

  // digest
  if (!args.booleans.has("preview")) {
    return fail(
      "invalid",
      "notify digest: add --preview; your summary itself goes out at the time you set in Home",
    );
  }
  const record = service.recordOf(person);
  const content = await service.digest(person);
  const set = record?.digest !== undefined && record.digest !== null;
  if (json) {
    return {
      lines: [
        JSON.stringify(
          {
            set,
            at: set ? (record?.digest?.at ?? null) : null,
            timezone: set ? (record?.digest?.timezone ?? null) : null,
            date: content?.date ?? null,
            waiting: content?.waiting ?? 0,
            byBand: content?.byBand ?? {},
            resolved: content?.resolved ?? 0,
            mergeReady: content?.mergeReady ?? 0,
            text: content?.text ?? null,
          },
          null,
          2,
        ),
      ],
      exitCode: 0,
    };
  }
  return {
    lines: [
      set
        ? `Your daily summary goes at ${record?.digest?.at} ${record?.digest?.timezone}. As it would go now:`
        : "You have no daily summary set; set one in Home, under Settings. As it would go now:",
      "",
      ...(content?.text ?? "Nothing is waiting for you, and nothing closed in the last day.").split(
        "\n",
      ),
    ],
    exitCode: 0,
  };
}

function statusOut(
  service: HomeNotificationsService,
  person: NotifiedPerson | undefined,
  now: number,
  json: boolean,
): Out {
  const home = service.settingsNow();
  const running = service.service();
  const record = person === undefined ? undefined : service.recordOf(person);
  const mine = mineOf(record);
  const sinks = person === undefined ? [] : service.sinkRows(person);
  const day = person === undefined ? undefined : lastDay(service, person, now);
  /** Home holds a webhook URL it does not use; the webhook's row below says why. */
  const unused = home.webhookProblem !== undefined;
  if (json) {
    return {
      lines: [
        JSON.stringify(
          {
            service: running,
            home: {
              rules: home.rules,
              quietHours: home.quietHours,
              mutedGroups: home.mutedGroups,
              webhookSet: home.webhookUrl !== null || unused,
            },
            you:
              person === undefined
                ? null
                : {
                    owner: person.owner,
                    mine,
                    updatedAt: record?.updatedAt ?? null,
                    sinks,
                    last24h: day,
                  },
          },
          null,
          2,
        ),
      ],
      exitCode: 0,
    };
  }
  const lines = [
    `${running.note}${running.verb !== null ? ` (\`${running.verb}\`)` : ""}.`,
    "",
    "Home's rules:",
  ];
  const on = home.rules.filter((r) => r.enabled);
  if (on.length === 0) lines.push("  none on");
  for (const rule of on) {
    lines.push(
      `  ${KIND_LABELS[rule.kind]}: ${rule.sinks.join(", ")}${rule.mutedGroups.length > 0 ? ` (not for ${rule.mutedGroups.join(", ")})` : ""}`,
    );
  }
  const q = home.quietHours;
  lines.push(
    `  Quiet hours: ${q.enabled ? `${String(q.startHour).padStart(2, "0")}:00-${String(q.endHour).padStart(2, "0")}:00` : "off"}`,
    `  Muted groups: ${home.mutedGroups.length > 0 ? home.mutedGroups.join(", ") : "none"}`,
    `  Webhook: ${unused ? "set, but not used" : home.webhookUrl !== null ? "set" : "not set"}`,
    "",
  );
  if (person === undefined) {
    lines.push(NOT_A_PERSON);
    return { lines, exitCode: 0 };
  }
  lines.push(
    record === undefined
      ? "Your preferences: none set; Home's rules apply to you."
      : `Your preferences (changed ${record.updatedAt}):`,
  );
  if (record !== undefined) {
    const rules = (mine["rules"] ?? []) as ReadonlyArray<{ kind: string; enabled: boolean }>;
    for (const rule of rules) {
      const label = (KIND_LABELS as Readonly<Record<string, string>>)[rule.kind] ?? rule.kind;
      lines.push(`  ${label}: ${onOff(rule.enabled)} for you`);
    }
    const digest = mine["digest"] as { at: string; timezone: string } | null | undefined;
    lines.push(
      `  Daily summary: ${digest !== undefined && digest !== null ? `${digest.at} ${digest.timezone}` : "none"}`,
      `  Quiet hours: ${quietLine(mine)}`,
      `  Muted groups: ${((mine["mutedGroups"] ?? []) as string[]).join(", ") || "none"}`,
    );
    const harnesses = Object.entries((mine["harnesses"] ?? {}) as Record<string, string>);
    if (harnesses.length > 0) {
      lines.push(`  Per harness: ${harnesses.map(([id, choice]) => `${id} ${choice}`).join(", ")}`);
    }
  }
  lines.push("", "Where a notice can reach you:");
  for (const row of sinks) {
    lines.push(
      `  ${SINK_WORDS[row.sink].padEnd(15)}${row.available ? "yes" : `no: ${row.reason}`}${row.note !== undefined ? ` (${row.note})` : ""}`,
    );
  }
  lines.push(
    "",
    `Last 24 hours: ${day?.truncated === true ? "at least " : ""}${day?.sent ?? 0} sent, ${day?.failed ?? 0} failed.`,
  );
  return { lines, exitCode: 0 };
}

/** `crewhaus notify …`, as lines and an exit code. */
export async function runNotifyCommand(
  argv: readonly string[],
  deps: NotifyDeps = {},
): Promise<Out> {
  const out = await notifyCommand(argv, deps);
  return { ...out, lines: out.lines.map(argv.includes("--json") ? jsonSafe : printable) };
}
