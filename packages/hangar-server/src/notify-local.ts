/**
 * Home's notifications read from Home's folder by a process that is not Home: what
 * `crewhaus notify` uses, with Home stopped or running. It reads the same files the
 * running Home does (its settings, its access records, each person's preferences and the
 * delivery ledger) and writes nothing, except what a test notice keeps: its ledger line,
 * its claims and, for an email address not confirmed yet, the hash of the code it carries.
 *
 * Published as `@crewhaus/hangar-server/notifications`.
 */
import { loadAccessSnapshot } from "@crewhaus/access-control";
import { type NotificationSenders, defaultSenders } from "@crewhaus/attention/notifications";
import { homeApproverReader } from "./home-approvers";
import {
  type HomeNotificationsService,
  type NotificationService,
  type NotifiedHarness,
  createHomeNotifications,
} from "./notification-ports";
import { openSettingsStore } from "./settings";
import { harnessAttentionOf } from "./v1/attention";

export {
  type HomeNotificationsService,
  type NotificationService,
  type NotifiedHarness,
  type NotifiedPerson,
  type SinkRow,
  EMAIL_UNCONFIRMED,
  OS_OWNER_ONLY,
  WEBHOOK_MANAGERS_ONLY,
  lastDay,
  mineOf,
} from "./notification-ports";

export type LocalNotificationsOptions = {
  readonly hangarRoot: string;
  readonly now: () => number;
  /** Every registered harness whose directory is there. */
  readonly harnesses: () => readonly NotifiedHarness[];
  /** Who a principal is in a harness's own records, as its overlays name them. */
  readonly actorOf: (harnessDir: string, principal: string) => Promise<string | undefined>;
  /** Whether Home tells people with its window closed. */
  readonly service: () => NotificationService;
  /** Home's page for what needs a person. */
  readonly link: () => string;
  /** The sinks a test notice goes out on; this computer's real ones by default. */
  readonly senders?: NotificationSenders;
  readonly platform?: string;
  readonly onWarn?: (message: string) => void;
};

/** Home's notifications as Home's folder holds them, for a process that is not Home. */
export function openLocalNotifications(opts: LocalNotificationsOptions): HomeNotificationsService {
  const settings = openSettingsStore(opts.hangarRoot, {
    ...(opts.onWarn !== undefined ? { onWarn: opts.onWarn } : {}),
  });
  const access = () => loadAccessSnapshot(opts.hangarRoot);
  return createHomeNotifications({
    hangarRoot: opts.hangarRoot,
    now: opts.now,
    ...(opts.onWarn !== undefined ? { onWarn: opts.onWarn } : {}),
    settings: () => settings.get().notifications,
    harnesses: opts.harnesses,
    attentionOf: (harness, at) =>
      harnessAttentionOf(opts.hangarRoot, harness, harness.dir, at, false),
    access,
    approvers: homeApproverReader({
      hangarRoot: opts.hangarRoot,
      snapshot: access,
      harnesses: () =>
        opts.harnesses().map((h) => ({ id: h.id, dir: h.dir, groups: [...h.groups] })),
      now: opts.now,
    }),
    actorOf: opts.actorOf,
    ownerLabel: "hangar",
    senders: opts.senders ?? defaultSenders(),
    ...(opts.platform !== undefined ? { platform: opts.platform } : {}),
    link: opts.link,
    service: opts.service,
  });
}
