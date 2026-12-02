/**
 * Test fixtures for the accept policy's evidence check: a run a person started, with its
 * rows in the runs ledger and its session log written through the runtime's own writer.
 * Tests only.
 */
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { mintId, mintRunId } from "@crewhaus/control-contract";
import { append, runsLedger } from "@crewhaus/control-records";
import { type AppendEvent, openEventLog } from "@crewhaus/event-log";

/** What a person typed, and the part of it a proposal quotes. */
export const SAID =
  "Please let me export the quarterly ledger as CSV, I copy rows by hand every week.";
export const QUOTE = "export the quarterly ledger as CSV";

/** The doors a run row's trigger names, as the control service and the gateway write them. */
export const HOME = { kind: "api", via: "home" } as const;
export const CLI = { kind: "api", via: "cli" } as const;
export function slack(senderRef: string = mintId("prn")) {
  return {
    kind: "channel",
    via: "slack",
    source: {
      platform: "slack",
      conversationRef: `cv_${randomBytes(8).toString("hex")}`,
      messageRef: `mg_${randomBytes(8).toString("hex")}`,
      senderRef,
    },
  } as const;
}

/** A fresh session id, as the runtime mints one. */
export function sessionId(): string {
  return `sess_${randomBytes(8).toString("hex")}`;
}

export function sessionsDir(dir: string): string {
  return join(dir, ".crewhaus", "sessions");
}

/** Record one run row; `fields` adds `trigger`, `session`, `continues`, `parent`, … */
export function recordRow(dir: string, run: string, fields: Record<string, unknown> = {}): void {
  const written = append(runsLedger(dir), {
    id: run,
    state: "running",
    at: new Date().toISOString(),
    trigger: { kind: "cli" },
    ...fields,
  });
  if (!written.ok) throw new Error("the run row could not be written");
}

/**
 * Append events to a session log through the runtime's writer, as run `run` when given, in
 * `root` (default: the harness's own session directory).
 */
export async function writeLog(
  dir: string,
  session: string,
  events: readonly AppendEvent[],
  run?: string,
  root: string = sessionsDir(dir),
): Promise<void> {
  const log = await openEventLog(session, {
    rootDir: root,
    ...(run !== undefined ? { run } : {}),
  });
  for (const event of events) await log.append(event);
  await log.close();
}

/** A person's message as a Home- or `runs create`-started run logs it. */
export const PERSON_LINE: AppendEvent = {
  kind: "user_message",
  payload: { content: SAID, source: "api" },
};

export type Said = {
  readonly run: string;
  readonly session: string;
  /** `session:<id>#<line>` for the person's message. */
  readonly ref: string;
  readonly quote: string;
};

/**
 * A run a person started (Home by default): its row names the session, and its log holds
 * `events` (the person's message, then the harness's reply, by default). `line` is the
 * 1-based line the ref names.
 */
export async function personSaid(
  dir: string,
  opts: {
    readonly trigger?: Record<string, unknown>;
    readonly fields?: Record<string, unknown>;
    readonly events?: readonly AppendEvent[];
    readonly line?: number;
    readonly run?: string;
    readonly session?: string;
    /** The session directory the log is written to; default the harness's own. */
    readonly root?: string;
  } = {},
): Promise<Said> {
  const run = opts.run ?? mintRunId();
  const session = opts.session ?? sessionId();
  recordRow(dir, run, { trigger: opts.trigger ?? HOME, session, ...opts.fields });
  await writeLog(
    dir,
    session,
    opts.events ?? [PERSON_LINE, { kind: "assistant_message", payload: { content: "Sure." } }],
    run,
    opts.root,
  );
  return { run, session, ref: `session:${session}#${opts.line ?? 1}`, quote: QUOTE };
}

/** Observed evidence quoting `quote` from the message `ref` names. */
export function quoted(ref: string, quote: string = QUOTE) {
  return { label: "observed", kind: "observed-usage", ref, quote, note: "A person asked for it." };
}
