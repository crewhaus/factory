/**
 * The integrations area's running code: whether a change of Home's public address was made,
 * and GitHub (#522): each Home's own GitHub App, its installations and the one-hour leases harnesses use, for Home and the CLI
 * alike. Every refusal the records can decide comes before the receipt; the effect runs once
 * the receipt is written. Text owners type (an organization's name, the confirm name) is
 * checked against a closed grammar and never reaches a model.
 */
import { type IngressSettings, readIngressSettings } from "@crewhaus/access-control";
import {
  type CommandReceipt,
  type GithubAppStartRequest,
  type ReceiptEffect,
  isId,
} from "@crewhaus/control-contract";
import {
  connectionsLedger,
  readConnectionBindings,
  readHomeInstallationBindings,
  readSubjects,
  warnTrouble,
  writeHomeInstallationBinding,
} from "@crewhaus/control-records";
import {
  type FlowBinding,
  type GithubHome,
  type LeaseHarness,
  type WayBack,
  appHasRemains,
  buildManifest,
  connectionsById,
  createAppRecord,
  deleteLease,
  disconnectApp,
  endLeases,
  formTarget,
  hostOfApp,
  importAppKey,
  installUrl,
  leasedBindings,
  namesUnreadable,
  noClient,
  noHost,
  readClient,
  readIssued,
  recordWayBack,
  refreshLeases,
  replaceAppKey,
  serverFor,
  startFlow,
  subjectOfCon,
  syncApp,
  wayBackOf,
} from "@crewhaus/github-app";
import { shellWord } from "@crewhaus/tool-codehost/credentials";
import type { AreaRuntime, Executor, Reconciler, RetireRevoker } from "../executor";
import { fingerprintOf } from "../idempotency";
import { readLedgerKey } from "../ledgers";
import { NEEDS_DECISION, outcomeOf } from "../refusal";
import {
  type AccessRecords,
  type StandsSaid,
  accessAround,
  appBindings,
  listTrouble,
  listsFolder,
  refusedOffList,
  standsSaid,
} from "./access-on-record";
import type { ProjectCommandRefusal, ProjectPlan } from "./creation";
import { ledgerNames } from "./delegation";
import { NO_GITHUB, leaseEffects, leftEffects, syncEffects } from "./lease-effects";
import { sameFolder } from "./same-folder";

/** Home, for the GitHub commands: its records, its secret store, and every harness it knows. */
export type GithubCommandHome = GithubHome & {
  /** The live harnesses Home knows: whose leases are minted. */
  readonly harnesses: () => readonly LeaseHarness[];
  /** Every registry entry, archived ones included: the folders ended leases are deleted from. */
  readonly registered: () => readonly LeaseHarness[];
  /** The list's file while it cannot be read whole, and whether the caller may be told it. */
  readonly listUnreadable?: AccessRecords["listUnreadable"];
  readonly paths?: AccessRecords["paths"];
  /** Home's own address, where GitHub sends people back. */
  readonly homeOrigin: string;
  /** The sign-in session (`crd_…`) the caller came through, when they came through one. */
  readonly session?: string;
  /** The owner set Home's address, so there is no other one Home could be opened at. */
  readonly addressIsSet?: boolean;
  /** Home's public address for GitHub's webhooks, when the owner set one. */
  readonly publicUrl?: string;
  /** Keep a page for one flow; answers its path on Home. Absent: this head serves no pages. */
  readonly issuePage?: (page: GithubPage) => string;
};

/**
 * A page Home keeps for one flow, served once and only to the browser that started it: it
 * posts `manifest` to `target` on GitHub, or, with no manifest, sends the browser to
 * `target`. `target` carries the flow's state, so it is never answered, recorded or logged:
 * a command answers the page's path on Home instead.
 */
export type GithubPage = {
  /** The flow's digest: which browser may open the page. */
  readonly flow: string;
  readonly target: string;
  readonly manifest?: string;
};

/** What starting a flow hands back: the page to open, and what ties the flow to the browser. */
const startedFlow = (
  issuePage: (page: GithubPage) => string,
  flow: FlowBinding,
  page: Omit<GithubPage, "flow">,
): { readonly path: string; readonly browserBinding: FlowBinding } => ({
  path: issuePage({ ...page, flow: flow.digest }),
  browserBinding: { digest: flow.digest, browser: flow.browser },
});

const noPages = () =>
  refused(
    "unsupported",
    "not_served",
    "Connecting GitHub needs Home's browser pages: run crewhaus hangar.",
    { verb: "crewhaus hangar" },
  );

function refused(
  code: ProjectCommandRefusal["code"],
  reason: string,
  message: string,
  more: Omit<ProjectCommandRefusal, "code" | "reason" | "message"> = {},
): ProjectPlan {
  return { ok: false, refusal: { code, reason, message, ...more } };
}

const CON_REF = "home/connection/";
const ref = (con: string) => `${CON_REF}${con}`;

function failed(problem: string) {
  return {
    settle: { state: "failed" as const, outcome: outcomeOf("unavailable") },
    value: { problem },
  };
}

/** The app `con` names, live (or, with `removed`, one a disconnect left something of), or why not. */
function appOf(home: GithubCommandHome, con: string, removed = false) {
  const byId = connectionsById(home.hangarRoot);
  if (typeof byId === "string")
    return { code: "unavailable" as const, reason: "log_unreadable", message: byId };
  const app = byId.get(con);
  if (
    app === undefined ||
    app.kind !== "github-app" ||
    (app.state === "removed" && !(removed && appHasRemains(home.hangarRoot, byId, con)))
  ) {
    return {
      code: "not_found" as const,
      reason: "connection_unknown",
      message: "No GitHub App has that id.",
    };
  }
  return app;
}

/**
 * A flow from an app GitHub sends people back from to another address: it could not finish
 * here, so it does not start. Says how the app is moved, and where else Home may be opened,
 * unless its owner set this address as Home's only one.
 */
function elsewhere(home: GithubCommandHome, back: Extract<WayBack, { here: false }>): ProjectPlan {
  const { address, settings } = back;
  const here = addressOf(home);
  const page = `the app's Homepage, Callback and Setup URLs on its settings page on GitHub${settings !== undefined ? ` (${settings})` : ""}`;
  return refused(
    "precondition_failed",
    "other_address",
    address !== undefined
      ? `GitHub sends people back from this app to Home at ${address}. ${home.addressIsSet === true ? `To use it at ${here}` : `Open Home there to do this. To use ${here} instead`}, change ${address} to ${here} in ${page}, then try again.`
      : `Home has no record of the address GitHub sends people back to from this app. Make ${here} the address in ${page}, then try again.`,
  );
}

/**
 * Start a flow from an app that exists, once GitHub is known to send people back here
 * ({@link wayBackOf}). An app its owner moved here is recorded so first, under the receipt.
 */
function startFrom(
  home: GithubCommandHome,
  con: string,
  moved: boolean,
  begin: (receipt: CommandReceipt) => Readonly<Record<string, unknown>>,
): ProjectPlan {
  return {
    ok: true,
    effect: async (receipt) => {
      if (moved) {
        const wrote = await recordWayBack(home, con, addressOf(home));
        if (!wrote.ok) return failed(wrote.reason ?? "The app's address could not be recorded.");
      }
      const effects: ReceiptEffect[] = moved
        ? [{ kind: "connection", ref: ref(con), status: "done" }]
        : [];
      return { settle: { state: "succeeded", effects }, value: begin(receipt) };
    },
  };
}

/** What says on the way back whether the browser that started a flow is still signed in. */
const sessionOf = (home: GithubCommandHome) =>
  home.session !== undefined ? { session: home.session } : {};

/** Home's own address, as an origin. */
const addressOf = (home: GithubCommandHome): string => new URL(home.homeOrigin).origin;

/**
 * The GitHub commands, planned. A flow is its receipt's actor's: the person who is signed in,
 * or this computer's own user on a Home with sign-in turned off.
 */
export function githubCommands() {
  return {
    /** `github.apps.start`: an app record, `creating`, and the form that registers it on GitHub. */
    async start(home: GithubCommandHome, body: GithubAppStartRequest): Promise<ProjectPlan> {
      const issuePage = home.issuePage;
      if (issuePage === undefined) return noPages();
      const host = body.host ?? "github.com";
      return {
        ok: true,
        effect: async (receipt) => {
          const created = await createAppRecord(home, {
            owner: receipt.actor,
            host,
            ...(body.org !== undefined ? { org: body.org } : {}),
            access: body.access,
            issuesWrite: body.issuesWrite,
            webhooks: home.publicUrl !== undefined,
            homeOrigin: home.homeOrigin,
            cmd: receipt.id,
          });
          if (!created.ok) return failed(created.reason);
          const flow = startFlow(
            home.hangarRoot,
            {
              purpose: "manifest",
              principal: receipt.actor,
              host: new URL(home.homeOrigin).host,
              connection: created.con,
              ...sessionOf(home),
            },
            home.now,
          );
          const manifest = buildManifest({
            name: created.name,
            access: body.access,
            issuesWrite: body.issuesWrite,
            homeOrigin: home.homeOrigin,
            ...(home.publicUrl !== undefined ? { publicUrl: home.publicUrl } : {}),
            con: created.con,
          });
          const { path, browserBinding } = startedFlow(issuePage, flow, {
            target: `${formTarget({ ...(body.org !== undefined ? { org: body.org } : {}), host })}?state=${flow.state}`,
            manifest: JSON.stringify(manifest),
          });
          return {
            settle: {
              state: "succeeded",
              effects: [{ kind: "connection", ref: ref(created.con), status: "done" }],
            },
            value: { connection: created.con, formUrl: path, browserBinding },
          };
        },
      };
    },

    /** `github.installations.start`: the way to where a person picks the app's repositories. */
    async installStart(home: GithubCommandHome, con: string): Promise<ProjectPlan> {
      const issuePage = home.issuePage;
      if (issuePage === undefined) return noPages();
      const app = appOf(home, con);
      if ("code" in app) return { ok: false, refusal: app };
      const subject = subjectOfCon(home.hangarRoot, con);
      if (app.state === "connected" && subject?.host === undefined) {
        return refused("unavailable", "subject_unreadable", noHost(home.hangarRoot, con));
      }
      if (app.state !== "connected" || subject?.slug === undefined || subject.host === undefined) {
        return refused(
          "precondition_failed",
          "app_not_ready",
          "This app is not created on GitHub yet.",
        );
      }
      const { slug, host } = subject;
      const back = await wayBackOf(home, app, addressOf(home));
      if (!back.here) return elsewhere(home, back);
      return startFrom(home, con, back.moved, (receipt) => {
        const flow = startFlow(
          home.hangarRoot,
          {
            purpose: "setup",
            principal: receipt.actor,
            host: new URL(home.homeOrigin).host,
            connection: con,
            ...sessionOf(home),
          },
          home.now,
        );
        const { path, browserBinding } = startedFlow(issuePage, flow, {
          target: `${installUrl({ host, slug })}?state=${flow.state}`,
        });
        return { connection: con, url: path, browserBinding };
      });
    },

    /** `github.installations.sync`: one installations list, and each installation's repositories. */
    sync(home: GithubCommandHome, con: string): ProjectPlan {
      const byId = connectionsById(home.hangarRoot);
      if (typeof byId === "string") return refused("unavailable", "log_unreadable", byId);
      const found = byId.get(con);
      const appCon =
        found?.kind === "github-installation"
          ? found.app
          : found?.kind === "github-app"
            ? found.id
            : undefined;
      if (found === undefined || found.state === "removed" || appCon === undefined) {
        return refused(
          "not_found",
          "connection_unknown",
          "No GitHub App or installation has that id.",
        );
      }
      return {
        ok: true,
        effect: async (receipt) => {
          const answer = await syncApp(home, appCon, receipt.id, home.registered());
          const effects = syncEffects(answer, ref(appCon));
          if (answer.problem !== undefined) {
            const { settle, value } = failed(answer.problem);
            return { settle: { ...settle, effects }, value };
          }
          return { settle: { state: "succeeded", effects }, value: { connection: appCon } };
        },
      };
    },

    /** `github.leases.refresh`: every installation binding of one harness, minted now. */
    refresh(home: GithubCommandHome, harness: LeaseHarness): ProjectPlan {
      // Leases are minted only for a live harness Home lists under that id, at that folder.
      const listed = home
        .harnesses()
        .some((h) => h.id === harness.id && sameFolder(h.dir, harness.dir));
      if (!listed) {
        const trouble = listTrouble(home);
        if (trouble !== undefined) return { ok: false, refusal: trouble };
        return refused(
          "precondition_failed",
          "harness_unregistered",
          "Home does not list this harness here, so it mints nothing for it.",
          { verb: "crewhaus harness add" },
        );
      }
      const read = readConnectionBindings(harness.dir);
      if (read.state === "unreadable")
        return refused("unavailable", "bindings_unreadable", read.reason);
      const recorded = readHomeInstallationBindings(home.hangarRoot);
      if (recorded.state === "unreadable")
        return refused("unavailable", "bindings_unreadable", recorded.reason);
      const names = (
        recorded.state === "present" ? Object.keys(recorded.bindings[harness.id] ?? {}) : []
      ).sort();
      const copies =
        read.state === "present" &&
        Object.values(read.file.bindings).some((b) => b.credentialRef?.kind === "installation");
      if (names.length === 0 && !copies) {
        return refused(
          "unsupported",
          "needs_connection",
          "No repository of this harness is bound through a GitHub App.",
          {
            verb: "crewhaus repo bind",
          },
        );
      }
      return {
        ok: true,
        effect: async () => {
          const answer = await refreshLeases({
            hangarRoot: home.hangarRoot,
            harnesses: [harness],
            secrets: home.secrets,
            ports: home.ports,
            force: true,
          });
          const effects: ReceiptEffect[] = [
            ...names.map(
              (name): ReceiptEffect => ({
                kind: "lease",
                status: answer.failed.some((f) => f.binding === name) ? "failed" : "done",
                observed: name,
              }),
            ),
            // Bindings only the harness's own file holds, one effect for them all.
            ...answer.failed
              .filter((f) => !names.includes(f.binding))
              .map(
                (f): ReceiptEffect => ({ kind: "lease", status: "failed", observed: f.binding }),
              ),
            // The tokens these replaced, where GitHub did not confirm they are over.
            ...leftEffects(answer.left, "lease.replaced"),
            ...(answer.problem !== undefined
              ? [{ kind: "lease", status: "failed" as const, note: answer.problem }]
              : []),
          ];
          if (answer.failed.length > 0) {
            return {
              settle: { state: "failed", outcome: outcomeOf("unavailable"), effects },
              value: { problem: answer.failed.map((f) => `${f.binding}: ${f.why}`).join("; ") },
            };
          }
          return { settle: { state: "succeeded", effects }, value: {} };
        },
      };
    },

    /** `github.apps.replaceKey`: a new key for the app, checked before it is stored. */
    async replaceKey(
      home: GithubCommandHome,
      con: string,
      privateKey: string,
    ): Promise<ProjectPlan> {
      const app = appOf(home, con);
      if ("code" in app) return { ok: false, refusal: app };
      if (app.appId === undefined) {
        return refused(
          "precondition_failed",
          "app_not_ready",
          "This app is not created on GitHub yet.",
        );
      }
      try {
        await importAppKey(privateKey);
      } catch (err) {
        return refused("invalid", "invalid_field", (err as Error).message, { field: "privateKey" });
      }
      return {
        ok: true,
        effect: async () => {
          const kept = await replaceAppKey(home, con, privateKey);
          if (!kept.ok) return failed(kept.reason);
          return { settle: { state: "succeeded", effects: [] }, value: { connection: con } };
        },
      };
    },

    /**
     * `github.disconnect`: typed confirm against the app's name, or against its id when Home
     * cannot read the app's name or its server; everything under it goes. An app that is
     * removed already has no name any more: it is taken by its id while something of it is
     * left, so a disconnect that stopped part-way is finished by running it again.
     */
    disconnect(home: GithubCommandHome, con: string, confirmName: string): ProjectPlan {
      const app = appOf(home, con, true);
      if ("code" in app) return { ok: false, refusal: app };
      const again = app.state === "removed";
      const names = readSubjects(home.hangarRoot);
      const subject = names.state === "present" && !again ? names.subjects[con] : undefined;
      const name = subject?.label;
      const byItsId = name === undefined || subject?.host === undefined;
      if (confirmName !== name && !(byItsId && confirmName === con)) {
        return refused(
          "invalid",
          "invalid_field",
          again
            ? `This app is disconnected, and Home still has something of it to end. Type its id, ${con}, to finish.`
            : names.state === "unreadable"
              ? `${namesUnreadable(names.reason)} Then type the app's name to disconnect it. To give the app up without that, type its id, ${con}.`
              : name === undefined
                ? `Home has no name for this app. Type its id, ${con}, to disconnect it.`
                : byItsId
                  ? `Type the app's name exactly, or its id, ${con}, to disconnect it.`
                  : "Type the app's name exactly to disconnect it.",
          {
            field: "confirmName",
          },
        );
      }
      return {
        ok: true,
        effect: async (receipt) => {
          const done = await disconnectApp(home, con, home.registered(), receipt.id);
          if (!done.ok) return failed(done.reason ?? "The app could not be disconnected.");
          return {
            settle: {
              state: "succeeded",
              effects: [
                { kind: "connection", ref: ref(con), status: "done" },
                ...leaseEffects({
                  ...done.leases,
                  ...(done.reason !== undefined ? { problem: done.reason } : {}),
                }),
                ...(done.secretsLeft !== undefined
                  ? [
                      {
                        kind: "secret",
                        status: "failed" as const,
                        note: `${done.secretsLeft} Home tries again while it runs. To try now: crewhaus github disconnect ${con} --confirm ${con}`,
                      },
                    ]
                  : []),
              ],
            },
            value: {
              connection: con,
              ...(done.onGithub === true
                ? {
                    next:
                      done.settingsUrl !== undefined
                        ? `Remove the app on GitHub too: ${done.settingsUrl}`
                        : "Remove the app on GitHub too: it is in its owner's settings, under Developer settings, GitHub Apps.",
                  }
                : {}),
            },
          };
        },
      };
    },

    /**
     * `me.links.github.start`: the way to GitHub's sign-in, for linking the caller's account.
     * A link is a member's: with nobody signed in there is no one to link to.
     */
    async linkStart(
      home: GithubCommandHome,
      appCon: string | undefined,
      member: string | undefined,
    ): Promise<ProjectPlan> {
      const issuePage = home.issuePage;
      if (issuePage === undefined) return noPages();
      if (!isId("prn", member)) {
        return refused(
          "precondition_failed",
          "sign_in_off",
          "Linking your GitHub account needs you to be signed in to Home, and this Home has sign-in turned off.",
        );
      }
      const byId = connectionsById(home.hangarRoot);
      if (typeof byId === "string") return refused("unavailable", "log_unreadable", byId);
      const app =
        appCon !== undefined
          ? byId.get(appCon)
          : [...byId.values()].find((c) => c.kind === "github-app" && c.state === "connected");
      if (
        app === undefined ||
        app.kind !== "github-app" ||
        app.state !== "connected" ||
        app.appId === undefined
      ) {
        return refused(
          "precondition_failed",
          "needs_connection",
          "No GitHub App is connected to this Home, so there is nothing to link to.",
        );
      }
      const client = await readClient(home.secrets, app.id);
      if (client === undefined) {
        return refused("unavailable", "secret_missing", noClient(home.hangarRoot, app.id));
      }
      const appId = app.id;
      const host = hostOfApp(home.hangarRoot, appId);
      if (host === undefined)
        return refused("unavailable", "subject_unreadable", noHost(home.hangarRoot, appId));
      const back = await wayBackOf(home, app, addressOf(home));
      if (!back.here) return elsewhere(home, back);
      return startFrom(home, appId, back.moved, (receipt) => {
        const flow = startFlow(
          home.hangarRoot,
          {
            purpose: "user",
            principal: receipt.actor,
            host: new URL(home.homeOrigin).host,
            connection: appId,
            ...sessionOf(home),
          },
          home.now,
        );
        const web = serverFor(home, host).web;
        const query = new URLSearchParams({
          client_id: client.clientId,
          state: flow.state,
          redirect_uri: `${addressOf(home)}/oauth/github/user`,
        });
        const { path, browserBinding } = startedFlow(issuePage, flow, {
          target: `${web}/login/oauth/authorize?${query.toString()}`,
        });
        return { url: path, browserBinding };
      });
    },
  };
}

export type GithubCommands = ReturnType<typeof githubCommands>;

/**
 * A disconnect is done once the app is removed and nothing of it is left to end, whichever
 * step got there. Its records alone do not say so: they go before its secrets do.
 */
const onDisconnect: Reconciler = (receipt, { hangarRoot }) => {
  if (hangarRoot === undefined || !receipt.target.startsWith(CON_REF)) return "unknown";
  const con = receipt.target.slice(CON_REF.length);
  const byId = connectionsById(hangarRoot);
  return typeof byId !== "string" &&
    byId.get(con)?.state === "removed" &&
    !appHasRemains(hangarRoot, byId, con)
    ? "done"
    : "unknown";
};

const onConnections: Reconciler = (receipt, { hangarRoot }) =>
  hangarRoot !== undefined && ledgerNames(connectionsLedger(hangarRoot), receipt.id)
    ? "done"
    : "unknown";

/** A retire's GitHub effects: its tokens are the harness's, so each is named by its binding. */
const RETIRE_LEASE = "retire.github-lease";

/**
 * Why `crewhaus retire` does nothing in this folder: Home does not list it, and has GitHub
 * access on record, so nothing says that none of it is this folder's. `undefined` when it may
 * go on. Reads only.
 *
 * First consumer: `crewhaus retire`, before its receipt and on a dry run.
 */
export function retireRefusal(
  home: AccessRecords,
  harnessDir: string,
): ProjectCommandRefusal | undefined {
  return listsFolder(home, harnessDir) ? undefined : refusedOffList(home, harnessDir);
}

/**
 * What a retire of the harness Home lists here says of GitHub access it does not end: what
 * may be this folder's all the same, by the names of its records, and whether Home had any on
 * record for the harness. Asked before anything is ended, so a dry run says the same.
 *
 * When Home had none on record for this harness, every other harness's is mentioned, whatever
 * the folder's own files name. Those only decide whether it is said that Home had none.
 */
function leftByRetire(
  list: Omit<AccessRecords, "hangarRoot">,
  hangarRoot: string,
  harness: string,
  dir: string,
  names: readonly string[] | undefined,
): StandsSaid {
  const home = { ...list, hangarRoot };
  const around = accessAround(home, { harness, dir });
  const { own, mine, others, unread } = around;
  const none = own.length === 0 && unread.length === 0;
  const said = standsSaid(home, {
    ...around,
    others: none ? others : [],
  });
  const asked = mine.length + others.length > 0 || names === undefined || names.length > 0;
  const nothing = none && asked ? ["Home had no GitHub access on record for this harness."] : [];
  return { kept: [...nothing, ...said.kept], named: [...nothing, ...said.named] };
}

/** What a folder Home lists no harness at still holds of access through a GitHub App. */
function heldOffList(
  harnessDir: string,
): readonly { readonly name: string; readonly note: string; readonly tell?: string }[] {
  const bound = appBindings(harnessDir);
  const folder = shellWord(harnessDir);
  return [...new Set([...bound, ...leasedBindings(harnessDir)])].sort().map((name) => ({
    name,
    ...(bound.includes(name)
      ? {
          note: `Home lists no harness at this folder, so retiring it does not end the access it has as ${name}.`,
          tell: `To take ${name} out of the folder, then retire again: crewhaus repo unbind ${name} --harness ${folder}`,
        }
      : {
          note: `Home lists no harness at this folder, so retiring it does not end the token of its access file for ${name}: it runs out within an hour. The file goes. Retire again to go on.`,
        }),
  }));
}

/**
 * Ends a retired harness's GitHub access: Home's record of its installation bindings is
 * dropped, every token Home issued to it is ended, and its lease files are deleted. Which
 * tokens those are is Home's record, whatever the harness's own files say. The connections
 * stay Home's.
 *
 * What it leaves standing and may be this folder's all the same (another Home's record for
 * the harness, an id no list places, a row whose folder is gone, has no harness in it or
 * leads here) is told to the person with the command that ends it; the receipt counts it.
 * With no id, Home lists no harness at the folder, and nothing on record is known to be its
 * own: while the folder holds a binding through a GitHub App or an access file, the answer is
 * that its access was not ended.
 */
export const GITHUB_LEASES_REVOKER: RetireRevoker = {
  name: "github-leases",
  connections: true,
  async plan({ harnessDir, harnessId, hangarRoot, list, folderNames }) {
    const stays = (note: string) => ({ kind: "github-access", status: "skipped" as const, note });
    if (harnessId === undefined) {
      return heldOffList(harnessDir).flatMap(({ note, tell }) =>
        [note, ...(tell !== undefined ? [tell] : [])].map(stays),
      );
    }
    const home =
      hangarRoot !== undefined
        ? { ...(list ?? { registeredDirs: () => [] }), hangarRoot }
        : undefined;
    const own = home !== undefined ? accessAround(home, { harness: harnessId }).own : [];
    const names = new Set([...leasedBindings(harnessDir), ...own.map((r) => r.name)]);
    const left =
      list !== undefined && hangarRoot !== undefined
        ? leftByRetire(list, hangarRoot, harnessId, harnessDir, folderNames).named
        : [];
    return [
      ...[...names]
        .sort()
        .map((name) => ({ kind: "github-lease", status: "planned" as const, note: name })),
      ...left.map(stays),
    ];
  },
  async revoke({ harnessDir, harnessId, hangarRoot, github, list, folderNames, tell }) {
    const out: ReceiptEffect[] = [];
    const said =
      harnessId !== undefined && list !== undefined && hangarRoot !== undefined
        ? leftByRetire(list, hangarRoot, harnessId, harnessDir, folderNames)
        : undefined;
    if (hangarRoot !== undefined && harnessId !== undefined) {
      // Home's own record of the harness's installation bindings goes first: nothing is
      // minted for a retired harness from here on.
      const recorded = readHomeInstallationBindings(hangarRoot);
      if (
        recorded.state === "unreadable" ||
        (recorded.state === "present" && recorded.bindings[harnessId] !== undefined)
      ) {
        const dropped = await writeHomeInstallationBinding(hangarRoot, {
          harness: harnessId,
          binding: null,
        });
        if (!dropped.ok) warnTrouble(dropped, github?.ports.onWarn);
        out.push({
          kind: "retire.github-bindings",
          status: dropped.ok ? "done" : "failed",
          observed: harnessId,
          ...(dropped.ok ? {} : { note: dropped.reason }),
        });
      }
      const over = await endLeases(
        { hangarRoot, ...(github ?? NO_GITHUB) },
        { harness: harnessId, all: true },
        [{ id: harnessId, dir: harnessDir }],
      );
      out.push(...leaseEffects(over, RETIRE_LEASE));
    }
    if (harnessId === undefined) {
      for (const held of heldOffList(harnessDir)) {
        out.push({
          kind: "retire.github-bindings",
          status: "failed",
          observed: held.name,
          note: held.note,
        });
        if (held.tell !== undefined) tell?.(held.tell);
      }
    }
    for (const note of said?.kept ?? []) {
      out.push({ kind: "retire.github-access", status: "skipped", note });
    }
    for (const line of said?.named ?? []) if (!said?.kept.includes(line)) tell?.(line);
    // A file Home has no token on record for opens nothing Home issued; it goes too.
    for (const name of leasedBindings(harnessDir)) {
      if (deleteLease(harnessDir, name)) continue;
      out.push({
        kind: RETIRE_LEASE,
        status: "failed",
        observed: name,
        note: `${name}'s lease file could not be deleted.`,
      });
    }
    return out;
  },
};

/** The command that opens, moves or closes Home's public address for webhooks. */
export const INGRESS_SET_KIND = "home.ingress.set";
/** The owner's block it writes, as its receipt names it. */
export const INGRESS_SETTINGS_REF = "home/settings/ingress";

/** What a change of Home's public address asks for: only what the owner's block then holds. */
export function ingressSetBody(
  ingress: IngressSettings | undefined,
): Readonly<Record<string, unknown>> {
  if (ingress === undefined) return { off: true };
  const { publicUrl, tunnel, port } = ingress;
  return { hostname: new URL(publicUrl).host, tunnel: tunnel ?? null, port };
}

/** Whether the owner's settings hold exactly what the command asked for. */
async function ingressHeld(receipt: CommandReceipt, hangarRoot: string): Promise<boolean> {
  const read = readIngressSettings(hangarRoot);
  if (read.state === "invalid") return false;
  const key = await readLedgerKey("workspace", hangarRoot);
  if (key.state !== "present") return false;
  // A receipt keeps a digest of what it asked for, so what is there now is digested the same way.
  const now = await fingerprintOf(key.hmac, {
    kind: INGRESS_SET_KIND,
    target: INGRESS_SETTINGS_REF,
    body: ingressSetBody(read.state === "set" ? read.ingress : undefined),
  });
  return now === receipt.fingerprint;
}

/** It is never written again from its receipt: the owner may have set another one since. */
const onIngressSet: Executor = async ({ receipt, harnessDir }) =>
  (await ingressHeld(receipt, harnessDir))
    ? { state: "succeeded" }
    : { state: "unknown", outcome: NEEDS_DECISION };

const reconcileIngressSet: Reconciler = async (receipt, { hangarRoot, harnessDir }) => {
  const root = hangarRoot ?? harnessDir;
  return root !== undefined && (await ingressHeld(receipt, root)) ? "done" : "unknown";
};

export const INTEGRATIONS_RUNTIME: AreaRuntime = {
  area: "integrations",
  executors: { [INGRESS_SET_KIND]: onIngressSet },
  reconcilers: {
    [INGRESS_SET_KIND]: reconcileIngressSet,
    "github.installations.sync": onConnections,
    "github.disconnect": onDisconnect,
    "github.callback": onConnections,
  },
  unsupervised: [
    "github.apps.start",
    "github.installations.start",
    "github.installations.sync",
    "github.leases.refresh",
    "github.apps.key.replace",
    "github.disconnect",
    "github.callback",
    "me.links.github.start",
    INGRESS_SET_KIND,
  ],
  workspace: [INGRESS_SET_KIND],
  retireRevokers: [GITHUB_LEASES_REVOKER],
};
