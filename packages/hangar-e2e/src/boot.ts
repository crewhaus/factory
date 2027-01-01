/**
 * Start Home in this process, over a seeded fleet, through its public surface.
 * Notifications go to recording sinks, so no OS toast fires, and the server gets
 * an explicit environment that never spreads this process's.
 */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Delivery,
  type HangarServer,
  type ProcessLayerOptions,
  createProcessLayer,
  startHangarServer,
} from "@crewhaus/hangar-server";
import { hangarAssets } from "@crewhaus/hangar-ui";
import { openHangarRegistry } from "@crewhaus/harness-registry";
import type { Fleet } from "./seed/fleet";
import type { HomeAddress } from "./session";

type JobRunner = NonNullable<ProcessLayerOptions["runJob"]>;
type JobStore = Parameters<NonNullable<ProcessLayerOptions["wrapJobStore"]>>[0];

export type RecordedNotifications = {
  readonly os: Delivery[];
  readonly webhook: Array<{ readonly delivery: Delivery; readonly url: string }>;
};

export type BootHomeOptions = {
  /** Supervision over these ops rather than real children. */
  readonly ops?: ProcessLayerOptions["ops"];
  readonly clock?: ProcessLayerOptions["clock"];
  /** What runs a queued job, in place of a child process. */
  readonly runJob?: ProcessLayerOptions["runJob"];
  /** Variables added to the server's environment. */
  readonly env?: Readonly<Record<string, string>>;
  readonly now?: () => number;
  /** What Home's tick learns about this computer, in place of probing the one it runs on. */
  readonly hostFacts?: NonNullable<Parameters<typeof startHangarServer>[0]>["hostFacts"];
  /** Home's assistant: how it reaches a model, and whether this Home has it released. */
  readonly assistant?: NonNullable<Parameters<typeof startHangarServer>[0]>["assistant"];
  /** How Home reaches GitHub: a fake on loopback. No keychain is given, so an app's key is a file of this scratch Home's. */
  readonly github?: NonNullable<Parameters<typeof startHangarServer>[0]>["github"];
};

export type Home = HomeAddress & {
  readonly port: number;
  /** Where this Home looks for installed plugins (empty until a journey installs one). */
  readonly pluginsDir: string;
  /** Where a harness made here goes unless its folder is named: never the real home folder. */
  readonly harnessParent: string;
  /** Home's own root, where its control records (plugin grants among them) live. */
  readonly hangarRoot: string;
  readonly fleet: Fleet;
  readonly notifications: RecordedNotifications;
  readonly server: HangarServer;
  stop(): Promise<void>;
};

/** Boot Home on an OS-assigned loopback port. */
export function bootHome(fleet: Fleet, opts: BootHomeOptions = {}): Home {
  const scratch = mkdtempSync(join(tmpdir(), "hangar-e2e-home-"));
  const root = join(scratch, "hangar");
  const cwd = join(scratch, "cwd");
  mkdirSync(cwd, { recursive: true });
  const env: Record<string, string> = { ...fleet.env, ...opts.env };
  const now = opts.now ?? Date.now;
  const notifications: RecordedNotifications = { os: [], webhook: [] };
  const onWarn = (): void => {};
  // A job this Home is given to run settles its receipt as one that Home runs itself does.
  // The adapter that moves it exists once the server does, so both ends are joined late.
  const given = opts.runJob;
  let store: JobStore | undefined;
  let settling: { readonly store: JobStore; readonly run: JobRunner } | undefined;

  const processLayer =
    opts.ops === undefined && opts.runJob === undefined
      ? undefined
      : createProcessLayer({
          registry: openHangarRegistry({ root: fleet.registryRoot, env, now, onWarn }),
          env,
          now,
          onWarn,
          hangarRoot: root,
          managerVersion: "e2e",
          noPreflight: true,
          ...(opts.ops !== undefined ? { ops: opts.ops } : {}),
          ...(opts.clock !== undefined ? { clock: opts.clock } : {}),
          ...(given !== undefined
            ? {
                runJob: (job, ctx) => (settling?.run ?? given)(job, ctx),
                wrapJobStore: (own) => {
                  store = own;
                  return {
                    append: (record) => (settling?.store ?? own).append(record),
                    read: () => own.read(),
                  };
                },
              }
            : {}),
        });

  const pluginsDir = join(scratch, "plugins");
  const harnessParent = join(scratch, "harnesses");
  const server = startHangarServer({
    port: 0,
    root,
    registryRoot: fleet.registryRoot,
    assets: hangarAssets,
    pluginsDir,
    harnessParent,
    cwd,
    env,
    now,
    onWarn,
    notificationSinks: {
      os: (delivery) => {
        notifications.os.push(delivery);
      },
      webhook: (delivery, url) => {
        notifications.webhook.push({ delivery, url });
      },
    },
    ...(processLayer !== undefined ? { processLayer } : {}),
    ...(opts.hostFacts !== undefined ? { hostFacts: opts.hostFacts } : {}),
    ...(opts.assistant !== undefined ? { assistant: opts.assistant } : {}),
    ...(opts.github !== undefined ? { github: opts.github } : {}),
  });
  if (given !== undefined && store !== undefined) {
    const { jobs } = server.controlService;
    settling = { store: jobs.wrapStore(store), run: jobs.wrapRun(given) };
  }
  const { bootPath, token } = server;
  if (bootPath === undefined || token === undefined) {
    throw new Error("Home booted without auth, which no journey asks for");
  }

  return {
    url: server.url,
    port: server.port,
    pluginsDir,
    harnessParent,
    hangarRoot: root,
    bootPath,
    token,
    fleet,
    notifications,
    server,
    stop: async () => {
      await server.stop();
      rmSync(scratch, { recursive: true, force: true });
    },
  };
}
