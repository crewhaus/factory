/**
 * Manager settings — HM-198's persisted half, plus HM-187's read-only mode.
 *
 * Everything here is MANAGER state (`<hangarRoot>/settings.json`), never
 * harness state: notification rules, quiet hours, the webhook sink, the
 * read-only toggle, and whether onboarding has been completed. Deleting the
 * file loses preferences and nothing else, which is the same posture the
 * rollup cache takes.
 *
 * ---------------------------------------------------------------------------
 * HM-187 — read-only mode, and what it actually protects
 * ---------------------------------------------------------------------------
 * A UI-only toggle is decoration: the routes are still there, and one stale
 * tab, one keyboard shortcut or one `curl` still starts a daemon in front of
 * an audience. So the refusal lives in the SERVER's dispatch, ahead of every
 * handler, and it is expressed the only way that cannot drift as routes are
 * added: **a route whose row in the route table writes a receipt is refused**,
 * because a receipt is what every change writes, and the toggle itself is the
 * one exemption. A request that only reads is answered, whatever its method.
 *
 * Be precise about the threat it answers. Read-only mode prevents ACCIDENTS
 * during a screen-share or a demo — a misclick, a keyboard binding, a
 * half-finished form. It is not an authorization boundary: route
 * authorization is, and it runs first, so lifting the mode needs the
 * permission to manage Home's settings (an owner can always undo their own
 * toggle). A server started with
 * `readOnlyLocked` refuses even the un-toggle, for the case where the person
 * driving is not the person who owns the machine; the refusal names the
 * restart as the way out, because a lock that can be lifted over the wire is
 * not a lock.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { OWNER_BLOCKS, SETTINGS_FILENAME } from "@crewhaus/access-control";
import { type SmtpSettings, smtpSettingsOf } from "@crewhaus/attention/notifications";
import { webhookUrlProblem } from "@crewhaus/tool-notify/webhook";
import {
  DEFAULT_QUIET_HOURS,
  DEFAULT_RULES,
  type NotificationRule,
  type QuietHours,
  normalizeQuietHours,
  normalizeRules,
} from "./notifications";
import { ROUTE_TABLE, type RouteRow } from "./route-table";

export { SETTINGS_FILENAME };
const SETTINGS_VERSION = 1;

export type NotificationSettings = {
  readonly rules: readonly NotificationRule[];
  readonly quietHours: QuietHours;
  /** Groups muted across every rule (per-rule muting lives on the rule). */
  readonly mutedGroups: readonly string[];
  /** Webhook sink target, or null. Checked on write, and again when the file is read. */
  readonly webhookUrl: string | null;
  /**
   * Why the URL the file holds is not used, as a sentence that never quotes it; absent when
   * there is none, or it is used. The file keeps that URL until a write names `webhookUrl`.
   */
  readonly webhookProblem?: string;
  /** Home's mail server, without its password (a secret, kept apart), or null. */
  readonly smtp: SmtpSettings | null;
};

export type OnboardingSettings = {
  /** ISO-8601 when the operator finished (or dismissed) first-boot setup. */
  readonly completedAt: string | null;
};

export type HangarSettings = {
  readonly version: number;
  readonly readOnly: boolean;
  readonly notifications: NotificationSettings;
  readonly onboarding: OnboardingSettings;
  /**
   * Whether the names kept in harnesses' Thredz workspaces are in Home's search. Absent is
   * on, so it is here only when a person turned it off.
   */
  readonly knowledge?: { readonly thredzIndex: false };
};

/**
 * What an owner agreed to when they turned Home's assistant on. It is no part of
 * {@link HangarSettings}, which this process remembers: whether members' questions may be
 * sent is what the file holds now ({@link storedAssistant}). Absent is off.
 */
export type AssistantSettings = {
  readonly enabled: true;
  /** The model provider they were shown: questions go to it, and to no other. */
  readonly connection: string;
  /** The most one member's answers cost in a day (UTC), in dollars. */
  readonly dailyCapUsd: number;
  /** The most answers of unknown cost one member gets in a day (UTC). */
  readonly dailyCapAnswers: number;
};

export const DEFAULT_SETTINGS: HangarSettings = {
  version: SETTINGS_VERSION,
  readOnly: false,
  notifications: {
    rules: DEFAULT_RULES,
    quietHours: DEFAULT_QUIET_HOURS,
    mutedGroups: [],
    webhookUrl: null,
    smtp: null,
  },
  onboarding: { completedAt: null },
};

export type SettingsPatch = {
  readonly readOnly?: boolean;
  readonly notifications?: {
    readonly rules?: unknown;
    readonly quietHours?: unknown;
    readonly mutedGroups?: unknown;
    readonly webhookUrl?: unknown;
    readonly smtp?: unknown;
  };
  readonly onboarding?: { readonly completedAt?: unknown };
  readonly knowledge?: { readonly thredzIndex?: boolean };
};

export type SettingsStore = {
  readonly path: string;
  get(): HangarSettings;
  /** Merge a patch and persist. Returns the settings as they now stand. */
  update(patch: SettingsPatch): HangarSettings;
  /**
   * Store the assistant's setting, or with `undefined` turn it off. Answers whether the file
   * now says so.
   */
  setAssistant(next: AssistantSettings | undefined): boolean;
};

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Validate a webhook target, with why it is refused as a sentence that never quotes it.
 * Refuses anything that is not http(s), and userinfo (`https://user:token@host/…`) outright:
 * a credential in a URL would be echoed back by the settings route, written to the settings
 * file in the clear, and logged by whatever receives the hook. A host that is this computer
 * or its network (`localhost`, a loopback, private or link-local address) is refused too; a
 * name that resolves to one is refused when the request is made.
 */
export function normalizeWebhookUrl(value: unknown): { url: string | null; error?: string } {
  if (value === null || value === undefined || value === "") return { url: null };
  if (typeof value !== "string") return { url: null, error: "The webhook URL must be text." };
  const problem = webhookUrlProblem(value);
  if (problem !== undefined) return { url: null, error: problem };
  return { url: new URL(value).toString() };
}

/**
 * Why a write to Home's notification block would be refused, as a sentence, or `undefined`:
 * for a caller that has more to write and must know before any of it.
 */
export function notificationsProblem(n: SettingsPatch["notifications"]): string | undefined {
  if (n === undefined) return undefined;
  if (Object.hasOwn(n, "webhookUrl")) {
    const { error } = normalizeWebhookUrl(n.webhookUrl);
    if (error !== undefined) return error;
  }
  const smtp = Object.hasOwn(n, "smtp") ? smtpSettingsOf(n.smtp ?? null) : null;
  return smtp !== null && "problem" in smtp ? smtp.problem : undefined;
}

/** Home's mail server as stored: checked, or `null` when absent or not well formed. */
function storedSmtp(raw: unknown): SmtpSettings | null {
  if (raw === undefined || raw === null) return null;
  const checked = smtpSettingsOf(raw);
  return checked === null || "problem" in checked ? null : checked;
}

/** The knowledge block as stored: only what is turned off. */
function knowledgeBlock(thredzIndex: unknown): Pick<HangarSettings, "knowledge"> {
  return thredzIndex === false ? { knowledge: { thredzIndex: false } } : {};
}

const within = (value: unknown, min: number, max: number): value is number =>
  typeof value === "number" && value >= min && value <= max;

/** The assistant's block as stored: kept only when it is whole, so a damaged one is off. */
function assistantOf(raw: unknown): AssistantSettings | undefined {
  if (!isRecord(raw) || raw["enabled"] !== true) return undefined;
  const { connection, dailyCapUsd, dailyCapAnswers } = raw;
  if (
    typeof connection !== "string" ||
    connection === "" ||
    !within(dailyCapUsd, 0.01, 100) ||
    !within(dailyCapAnswers, 1, 500) ||
    !Number.isInteger(dailyCapAnswers)
  ) {
    return undefined;
  }
  return { enabled: true, connection, dailyCapUsd, dailyCapAnswers };
}

function coerce(raw: unknown): HangarSettings {
  if (!isRecord(raw)) return DEFAULT_SETTINGS;
  const notifications = isRecord(raw["notifications"]) ? raw["notifications"] : {};
  const onboarding = isRecord(raw["onboarding"]) ? raw["onboarding"] : {};
  const mutedGroups = Array.isArray(notifications["mutedGroups"])
    ? notifications["mutedGroups"].filter((g): g is string => typeof g === "string")
    : [];
  const completedAt = onboarding["completedAt"];
  const webhook = normalizeWebhookUrl(notifications["webhookUrl"]);
  return {
    version: SETTINGS_VERSION,
    readOnly: raw["readOnly"] === true,
    notifications: {
      rules: normalizeRules(notifications["rules"]),
      quietHours: normalizeQuietHours(notifications["quietHours"]),
      mutedGroups,
      webhookUrl: webhook.url,
      ...(webhook.error !== undefined ? { webhookProblem: webhook.error } : {}),
      smtp: storedSmtp(notifications["smtp"]),
    },
    onboarding: { completedAt: typeof completedAt === "string" ? completedAt : null },
    ...knowledgeBlock(isRecord(raw["knowledge"]) ? raw["knowledge"]["thredzIndex"] : undefined),
  };
}

/**
 * Open (and lazily create) the settings file. A torn or foreign file is
 * reported through `onWarn` and replaced by the defaults IN MEMORY — never
 * deleted, because a file this manager cannot parse may still be one the
 * operator can fix by hand.
 *
 * A webhook URL the file holds that {@link normalizeWebhookUrl} does not accept
 * is kept here, apart from the settings: `get()` answers `webhookUrl: null` and
 * why, never the URL itself, and every write puts it back into the file as it
 * was, until a write names `webhookUrl` (null included).
 */
export function openSettingsStore(
  hangarRoot: string,
  opts: { readonly onWarn?: (message: string) => void } = {},
): SettingsStore {
  const path = join(hangarRoot, SETTINGS_FILENAME);
  const onWarn = opts.onWarn ?? (() => {});
  let cached: HangarSettings | undefined;
  /** The file's webhook URL while it is not used, as the file holds it. Answered to no one. */
  let unused: { readonly webhookUrl: unknown } | undefined;

  const read = (): HangarSettings => {
    if (cached !== undefined) return cached;
    if (!existsSync(path)) {
      cached = DEFAULT_SETTINGS;
      return cached;
    }
    try {
      const raw: unknown = JSON.parse(readFileSync(path, "utf8"));
      cached = coerce(raw);
      const problem = cached.notifications.webhookProblem;
      if (problem !== undefined && isRecord(raw) && isRecord(raw["notifications"])) {
        unused = { webhookUrl: raw["notifications"]["webhookUrl"] };
        onWarn(`hangar-server: the webhook URL in ${path} is kept but not used: ${problem}`);
      }
    } catch (err) {
      onWarn(
        `hangar-server: ${path} is unreadable (${err instanceof Error ? err.message : String(err)}) — using defaults; the file is left in place`,
      );
      cached = DEFAULT_SETTINGS;
    }
    return cached;
  };

  /** The settings as the file holds them: a URL that is not used, never why. */
  const filed = (next: HangarSettings): Record<string, unknown> => {
    const { webhookProblem: _why, ...notifications } = next.notifications;
    return { ...next, notifications: { ...notifications, ...unused } };
  };

  const write = (
    next: HangarSettings,
    assistant: AssistantSettings | undefined,
  ): HangarSettings => {
    cached = next;
    try {
      mkdirSync(dirname(path), { recursive: true });
      // The owner's blocks are not this store's to change: they are read from the file
      // as it is NOW and written back untouched, whatever this process read at boot.
      writeFileSync(
        path,
        `${JSON.stringify({ ...filed(next), ...(assistant !== undefined ? { assistant } : {}), ...ownerBlocksOf(path) }, null, 2)}\n`,
        "utf8",
      );
    } catch (err) {
      onWarn(
        `hangar-server: could not persist settings to ${path}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    return next;
  };

  return {
    path,
    get: read,
    update: (patch) => {
      const current = read();
      const n = patch.notifications;
      const problem = notificationsProblem(n);
      if (problem !== undefined) throw new Error(problem);
      const webhook =
        n !== undefined && "webhookUrl" in n ? normalizeWebhookUrl(n.webhookUrl) : undefined;
      const smtp = n !== undefined && "smtp" in n ? storedSmtp(n.smtp) : undefined;
      // Named and accepted: what the file held is replaced, so there is nothing left to keep.
      if (webhook !== undefined) unused = undefined;
      const next: HangarSettings = {
        version: SETTINGS_VERSION,
        readOnly: patch.readOnly === undefined ? current.readOnly : patch.readOnly === true,
        notifications: {
          rules: n?.rules === undefined ? current.notifications.rules : normalizeRules(n.rules),
          quietHours:
            n?.quietHours === undefined
              ? current.notifications.quietHours
              : normalizeQuietHours(n.quietHours),
          mutedGroups:
            n?.mutedGroups === undefined
              ? current.notifications.mutedGroups
              : Array.isArray(n.mutedGroups)
                ? n.mutedGroups.filter((g): g is string => typeof g === "string")
                : [],
          webhookUrl: webhook === undefined ? current.notifications.webhookUrl : webhook.url,
          ...(webhook === undefined && current.notifications.webhookProblem !== undefined
            ? { webhookProblem: current.notifications.webhookProblem }
            : {}),
          smtp: smtp === undefined ? current.notifications.smtp : smtp,
        },
        onboarding: {
          completedAt:
            patch.onboarding === undefined || !("completedAt" in patch.onboarding)
              ? current.onboarding.completedAt
              : typeof patch.onboarding.completedAt === "string"
                ? patch.onboarding.completedAt
                : null,
        },
        ...knowledgeBlock(patch.knowledge?.thredzIndex ?? current.knowledge?.thredzIndex),
      };
      // The assistant's as the file holds it now: another change never brings an earlier one back.
      return write(next, storedAssistant(path));
    },
    setAssistant: (next) => {
      write(read(), next);
      return Bun.deepEquals(storedAssistant(path), next);
    },
  };
}

/**
 * The assistant's setting as the file holds it now; `undefined`, which is off, for a file
 * that can't be read or a block that isn't whole.
 *
 * First consumer: Home's assistant, each time it is asked anything.
 */
export function storedAssistant(path: string): AssistantSettings | undefined {
  try {
    const raw: unknown = JSON.parse(readFileSync(path, "utf8"));
    return isRecord(raw) ? assistantOf(raw["assistant"]) : undefined;
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// Read-only mode — the server-side refusal
// ---------------------------------------------------------------------------

/**
 * The `<METHOD> <path template>` pairs read-only mode allows although their row writes a
 * receipt: only the toggle itself, so whoever turned the mode on can turn it off (a lock
 * nobody can lift is a support ticket).
 *
 * Kept as EXACT route-table templates, never prefixes: an exemption that matched a prefix
 * would quietly widen every time a route was added underneath it.
 */
export const READ_ONLY_EXEMPT: ReadonlySet<string> = new Set(["PUT /api/read-only"]);

/**
 * True when read-only mode refuses this matched route: its row writes a receipt (it
 * changes something) and it is not the toggle. A row that writes none only reads, and is
 * answered whatever its method.
 */
export function isReadOnlyRefused(row: Pick<RouteRow, "method" | "path" | "receipt">): boolean {
  if (row.receipt === "none") return false;
  return !READ_ONLY_EXEMPT.has(`${row.method} ${row.path}`);
}

/**
 * Every route other than a GET that read-only mode still answers, as `<METHOD> <path>`,
 * sorted: derived from the route table, so it can never drift from what the gate does.
 */
export function readOnlyExempt(rows: readonly RouteRow[] = ROUTE_TABLE): string[] {
  return rows
    .filter((row) => row.method !== "GET" && !isReadOnlyRefused(row))
    .map((row) => `${row.method} ${row.path}`)
    .sort();
}

/** The refusal body — a fact about the manager, with the way out named. */
/**
 * The 403 body for a refused mutating request.
 *
 * `locked` is not decoration: the two modes have DIFFERENT remedies, and a
 * remedy that names the wrong one sends an operator to restart a manager
 * they could have toggled over the wire (or to toggle one that will refuse).
 * Plain `--read-only` is a session default and CAN be lifted with
 * `PUT /api/read-only {"enabled":false}`; only `--read-only-locked` requires
 * a restart.
 */
export function readOnlyRefusal(
  method: string,
  pathname: string,
  locked = false,
): Record<string, unknown> {
  return {
    error:
      "read-only mode is engaged — this manager refuses every request that would change something",
    code: "read_only",
    method,
    path: pathname,
    locked,
    remedy: locked
      ? "this manager was started with --read-only-locked; restart it without that flag"
      : 'turn it off in Settings (or PUT /api/read-only {"enabled":false})',
  };
}

// ---------------------------------------------------------------------------
// The owner's blocks: `access` and `links`
// ---------------------------------------------------------------------------

/** `access` and `links` exactly as the file holds them now; `{}` when it holds neither.
 *  They are the owner's (`@crewhaus/access-control` reads and writes them), so a write
 *  from this store carries them through untouched. */
function ownerBlocksOf(path: string): Record<string, unknown> {
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
    if (!isRecord(raw)) return {};
    const out: Record<string, unknown> = {};
    for (const key of OWNER_BLOCKS) if (key in raw) out[key] = raw[key];
    return out;
  } catch {
    return {};
  }
}
