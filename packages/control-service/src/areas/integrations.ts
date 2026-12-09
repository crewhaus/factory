/**
 * The integrations area's running code for GitHub (#522): each Home's own
 * GitHub App, its installations and the one-hour leases harnesses use, for Home and the CLI
 * alike. Every refusal the records can decide comes before the receipt; the effect runs once
 * the receipt is written. Text owners type (an organization's name, the confirm name) is
 * checked against a closed grammar and never reaches a model.
 */
import { readdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import type { GithubAppStartRequest, ReceiptEffect } from "@crewhaus/control-contract";
import {
  connectionsLedger,
  readConnectionBindings,
  readHomeInstallationBindings,
  writeHomeInstallationBinding,
} from "@crewhaus/control-records";
import {
  type GithubHome,
  type LeaseHarness,
  appSecretName,
  buildManifest,
  connectionsById,
  createAppRecord,
  disconnectApp,
  formTarget,
  importAppKey,
  installUrl,
  readClient,
  refreshLeases,
  releaseLease,
  serverFor,
  startFlow,
  subjectOfCon,
  syncApp,
} from "@crewhaus/github-app";
import { LEASE_BINDING_RE, LEASE_DIR } from "@crewhaus/tool-codehost/credentials";
import type { AreaRuntime, Reconciler, RetireRevoker } from "../executor";
import { outcomeOf } from "../refusal";
import type { ProjectCommandRefusal, ProjectPlan } from "./creation";
import { ledgerNames } from "./delegation";

/** Home, for the GitHub commands: its records, its secret store, and every harness it knows. */
export type GithubCommandHome = GithubHome & {
  /** The live harnesses Home knows: whose leases are minted. */
  readonly harnesses: () => readonly LeaseHarness[];
  /** Every registry entry, archived ones included: whose leases a disconnect revokes. */
  readonly registered: () => readonly LeaseHarness[];
  /** Home's own address, where GitHub sends people back. */
  readonly homeOrigin: string;
  /** Home's public address for GitHub's webhooks, when the owner set one. */
  readonly publicUrl?: string;
  /** Keep a single-use form document for the manifest; answers where it is served. */
  readonly issueForm?: (form: {
    readonly target: string;
    readonly manifest: string;
    readonly state: string;
  }) => string;
};

function sameFolder(a: string, b: string): boolean {
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return false;
  }
}

function refused(
  code: ProjectCommandRefusal["code"],
  reason: string,
  message: string,
  more: Omit<ProjectCommandRefusal, "code" | "reason" | "message"> = {},
): ProjectPlan {
  return { ok: false, refusal: { code, reason, message, ...more } };
}

const ref = (con: string) => `home/connection/${con}`;

function failed(problem: string) {
  return {
    settle: { state: "failed" as const, outcome: outcomeOf("unavailable") },
    value: { problem },
  };
}

/** The app `con` names, live, or why not. */
function appOf(home: GithubCommandHome, con: string) {
  const byId = connectionsById(home.hangarRoot);
  if (typeof byId === "string")
    return { code: "unavailable" as const, reason: "log_unreadable", message: byId };
  const app = byId.get(con);
  if (app === undefined || app.kind !== "github-app" || app.state === "removed") {
    return {
      code: "not_found" as const,
      reason: "connection_unknown",
      message: "No GitHub App has that id.",
    };
  }
  return app;
}

/** The GitHub commands, planned. */
export function githubCommands() {
  return {
    /** `github.apps.start`: an app record, `creating`, and the form that registers it on GitHub. */
    async start(
      home: GithubCommandHome,
      by: string,
      body: GithubAppStartRequest,
    ): Promise<ProjectPlan> {
      if (home.issueForm === undefined) {
        return refused(
          "unsupported",
          "not_served",
          "Connecting GitHub needs Home's browser pages: run crewhaus hangar.",
          {
            verb: "crewhaus hangar",
          },
        );
      }
      const host = body.host ?? "github.com";
      const issueForm = home.issueForm;
      return {
        ok: true,
        effect: async (receipt) => {
          const created = await createAppRecord(home, {
            owner: by,
            host,
            ...(body.org !== undefined ? { org: body.org } : {}),
            access: body.access,
            issuesWrite: body.issuesWrite,
            webhooks: home.publicUrl !== undefined,
            cmd: receipt.id,
          });
          if (!created.ok) return failed(created.reason);
          const { state, browser } = startFlow(
            home.hangarRoot,
            {
              purpose: "manifest",
              principal: by,
              host: new URL(home.homeOrigin).host,
              connection: created.con,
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
          const formUrl = issueForm({
            target: `${formTarget({ ...(body.org !== undefined ? { org: body.org } : {}), host })}?state=${state}`,
            manifest: JSON.stringify(manifest),
            state,
          });
          return {
            settle: {
              state: "succeeded",
              effects: [{ kind: "connection", ref: ref(created.con), status: "done" }],
            },
            value: { connection: created.con, formUrl, browserBinding: browser },
          };
        },
      };
    },

    /** `github.installations.start`: where a person picks the repositories the app reaches. */
    installStart(home: GithubCommandHome, by: string, con: string): ProjectPlan {
      const app = appOf(home, con);
      if ("code" in app) return { ok: false, refusal: app };
      const subject = subjectOfCon(home.hangarRoot, con);
      if (app.state !== "connected" || subject?.slug === undefined) {
        return refused(
          "precondition_failed",
          "app_not_ready",
          "This app is not created on GitHub yet.",
        );
      }
      const slug = subject.slug;
      return {
        ok: true,
        effect: async () => {
          const { state, browser } = startFlow(
            home.hangarRoot,
            {
              purpose: "setup",
              principal: by,
              host: new URL(home.homeOrigin).host,
              connection: con,
            },
            home.now,
          );
          return {
            settle: { state: "succeeded", effects: [] },
            value: {
              connection: con,
              url: `${installUrl({ host: subject.host ?? "github.com", slug })}?state=${state}`,
              browserBinding: browser,
            },
          };
        },
      };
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
          const answer = await syncApp(home, appCon, receipt.id);
          if (answer.problem !== undefined) return failed(answer.problem);
          return {
            settle: {
              state: "succeeded",
              effects: [{ kind: "sync", ref: ref(appCon), status: "done" }],
            },
            value: { connection: appCon },
          };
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
      const names =
        read.state === "present"
          ? Object.entries(read.file.bindings)
              .filter(([, b]) => b.credentialRef?.kind === "installation")
              .map(([n]) => n)
          : [];
      if (names.length === 0) {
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
          const effects: ReceiptEffect[] = names.map((name) => ({
            kind: "lease",
            status: answer.failed.some((f) => f.binding === name) ? "failed" : "done",
            observed: name,
          }));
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
      const appId = app.appId;
      return {
        ok: true,
        effect: async () => {
          await home.secrets.rotate(appSecretName(appId, "pem"), { newValue: privateKey });
          return { settle: { state: "succeeded", effects: [] }, value: { connection: con } };
        },
      };
    },

    /** `github.disconnect`: typed confirm against the app's name; everything under it goes. */
    disconnect(home: GithubCommandHome, con: string, confirmName: string): ProjectPlan {
      const app = appOf(home, con);
      if ("code" in app) return { ok: false, refusal: app };
      const name = subjectOfCon(home.hangarRoot, con)?.label;
      if (name === undefined || confirmName !== name) {
        return refused(
          "invalid",
          "invalid_field",
          "Type the app's name exactly to disconnect it.",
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
                ...(done.leasesFailed > 0
                  ? [{ kind: "lease", status: "failed" as const, observed: `${done.leasesFailed}` }]
                  : []),
              ],
            },
            value: {
              connection: con,
              ...(done.settingsUrl !== undefined
                ? { next: `Remove the app on GitHub too: ${done.settingsUrl}` }
                : {}),
            },
          };
        },
      };
    },

    /** `me.links.github.start`: GitHub's sign-in page for linking the caller's account. */
    async linkStart(
      home: GithubCommandHome,
      by: string,
      appCon: string | undefined,
    ): Promise<ProjectPlan> {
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
      const client = await readClient(home.secrets, app.appId);
      if (client === undefined) {
        return refused(
          "unavailable",
          "secret_missing",
          "The app's client secret is not in Home's secret store.",
        );
      }
      const appId = app.id;
      return {
        ok: true,
        effect: async () => {
          const host = subjectOfCon(home.hangarRoot, appId)?.host ?? "github.com";
          const { state, browser } = startFlow(
            home.hangarRoot,
            {
              purpose: "user",
              principal: by,
              host: new URL(home.homeOrigin).host,
              connection: appId,
            },
            home.now,
          );
          const web = serverFor(home, host).web;
          const query = new URLSearchParams({
            client_id: client.clientId,
            state,
            redirect_uri: `${new URL(home.homeOrigin).origin}/oauth/github/user`,
          });
          return {
            settle: { state: "succeeded", effects: [] },
            value: {
              url: `${web}/login/oauth/authorize?${query.toString()}`,
              browserBinding: browser,
            },
          };
        },
      };
    },
  };
}

export type GithubCommands = ReturnType<typeof githubCommands>;

const onConnections: Reconciler = (receipt, { hangarRoot }) =>
  hangarRoot !== undefined && ledgerNames(connectionsLedger(hangarRoot), receipt.id)
    ? "done"
    : "unknown";

/** The bindings a harness holds a lease for, from the lease files themselves. */
function leasedBindings(harnessDir: string): readonly string[] {
  let names: string[];
  try {
    names = readdirSync(join(harnessDir, LEASE_DIR));
  } catch {
    return [];
  }
  return names
    .filter((n) => n.endsWith(".json"))
    .map((n) => n.slice(0, -".json".length))
    .filter((n) => LEASE_BINDING_RE.test(n))
    .sort();
}

/**
 * Ends a retired harness's GitHub access: Home's record of its installation bindings is
 * dropped, and every lease it holds is revoked on GitHub and deleted. It reads the lease
 * files, not the bindings, so it does not depend on which revoker runs first. The
 * connections stay Home's.
 */
export const GITHUB_LEASES_REVOKER: RetireRevoker = {
  name: "github-leases",
  connections: true,
  async plan({ harnessDir }) {
    return leasedBindings(harnessDir).map((name) => ({
      kind: "github-lease",
      status: "planned" as const,
      note: name,
    }));
  },
  async revoke({ harnessDir, harnessId, hangarRoot }) {
    const out: ReceiptEffect[] = [];
    // Home's own record of the harness's installation bindings goes first: nothing is
    // minted for a retired harness from here on.
    const recorded =
      hangarRoot !== undefined && harnessId !== undefined
        ? readHomeInstallationBindings(hangarRoot)
        : undefined;
    if (
      hangarRoot !== undefined &&
      harnessId !== undefined &&
      (recorded?.state === "unreadable" ||
        (recorded?.state === "present" && recorded.bindings[harnessId] !== undefined))
    ) {
      const dropped = await writeHomeInstallationBinding(hangarRoot, {
        harness: harnessId,
        binding: null,
      });
      out.push({
        kind: "retire.github-bindings",
        status: dropped.ok ? "done" : "failed",
        observed: harnessId,
      });
    }
    for (const name of leasedBindings(harnessDir)) {
      const got = await releaseLease(harnessDir, name, {});
      out.push({
        kind: "retire.github-lease",
        status: got.revoked === false || !got.deleted ? "failed" : "done",
        observed: name,
      });
    }
    return out;
  },
};

export const INTEGRATIONS_RUNTIME: AreaRuntime = {
  area: "integrations",
  reconcilers: {
    "github.installations.sync": onConnections,
    "github.disconnect": onConnections,
  },
  unsupervised: [
    "github.apps.start",
    "github.installations.start",
    "github.installations.sync",
    "github.leases.refresh",
    "github.apps.key.replace",
    "github.disconnect",
    "me.links.github.start",
  ],
  retireRevokers: [GITHUB_LEASES_REVOKER],
};
