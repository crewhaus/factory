import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ParentRunHandle, SubAgentDefinition } from "@crewhaus/agent-context-isolation";
import { openEventLog } from "@crewhaus/event-log";
import type { FederationRouter } from "@crewhaus/federation-router";
import { emptyRuleSet } from "@crewhaus/permission-engine";
import { createRunContext, runWithScope } from "@crewhaus/run-context";
import { withoutProxyVariables } from "@crewhaus/run-context/testing";
import { spawnSubAgent } from "./index.js";

/**
 * The fence reads the proxy variables of this process, and every value they had: keep the
 * shell's own, and what other test files set, out of this file.
 */
let putBack = (): void => {};
beforeAll(() => {
  putBack = withoutProxyVariables();
});
afterAll(() => putBack());

describe("a federated peer inside a locality fence", () => {
  test("a peer whose host the fence does not list is called with nothing", async () => {
    const root = mkdtempSync(join(tmpdir(), "fed-fence-"));
    try {
      const runContext = createRunContext({});
      const eventLog = await openEventLog(runContext.sessionId, { rootDir: root });
      const parent: ParentRunHandle = {
        runContext,
        eventLog,
        permissionMode: "default",
        permissionRules: { ...emptyRuleSet },
        tools: [],
        model: "claude-haiku-4-5",
        maxTokens: 64,
        sessionRootDir: root,
      };
      const calls: unknown[] = [];
      const router = {
        async call(req: unknown) {
          calls.push(req);
          return { reply: "remote answer" };
        },
      } as unknown as FederationRouter;
      const defAt = (url: string) =>
        ({
          name: "peer",
          description: "remote",
          instructions: "go",
          federation: { url },
        }) as unknown as SubAgentDefinition;
      const spawn = (hosts: string[], url = "https://peer.example/a2a") =>
        runWithScope({ locality: { mode: "listed", providers: [], hosts } }, () =>
          spawnSubAgent(parent, {
            def: defAt(url),
            prompt: "a note about someone",
            permissionMode: "default",
            permissionRules: { ...emptyRuleSet },
            childTools: [],
            sessionRootDir: root,
            federationRouter: router,
          } as never),
        );
      const refused = await spawn(["other.example"]);
      expect(refused.failure?.failureClass).toBe("locality_refused");
      const unnamed = await spawn(["peer.example"], "s3://peer.example/a2a");
      expect(unnamed.failure?.failureClass).toBe("locality_refused");
      expect(calls).toEqual([]);
      const allowed = await spawn(["peer.example"]);
      expect(allowed.failure).toBeUndefined();
      expect(allowed.finalMessage).toBe("remote answer");
      expect(calls).toHaveLength(1);
      await eventLog.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a peer on this computer is refused while a proxy elsewhere may carry the call", async () => {
    const root = mkdtempSync(join(tmpdir(), "fed-fence-"));
    const CHILD = `
      const { spawnSubAgent } = await import(process.env.SPAWNER);
      const { openEventLog } = await import("@crewhaus/event-log");
      const { emptyRuleSet } = await import("@crewhaus/permission-engine");
      const { createRunContext, runWithScope } = await import("@crewhaus/run-context");
      const sessionRootDir = process.env.ROOT;
      const runContext = createRunContext({});
      const eventLog = await openEventLog(runContext.sessionId, { rootDir: sessionRootDir });
      const permissions = { permissionMode: "default", permissionRules: { ...emptyRuleSet } };
      let calls = 0;
      const result = await runWithScope({ locality: { mode: "this-computer" } }, () =>
        spawnSubAgent(
          { runContext, eventLog, ...permissions, tools: [], model: "claude-haiku-4-5", maxTokens: 64, sessionRootDir },
          {
            def: { name: "peer", description: "remote", instructions: "go", federation: { url: "https://localhost:8443" } },
            prompt: "a note about someone",
            ...permissions,
            childTools: [],
            sessionRootDir,
            federationRouter: { async call() { calls += 1; return { reply: "remote answer" }; } },
          },
        ),
      );
      await eventLog.close();
      console.log("RESULT " + JSON.stringify({
        failure: result.failure?.failureClass ?? null, message: result.finalMessage ?? "", calls,
      }));
    `;
    // A child for each, because a proxy once set stays in effect for its process.
    const spawnWith = async (env: Record<string, string>) => {
      const child = Bun.spawn([process.execPath, "-e", CHILD], {
        cwd: join(import.meta.dir, ".."),
        env: {
          SPAWNER: join(import.meta.dir, "index.ts"),
          ROOT: root,
          HOME: root,
          HTTPS_PROXY: "http://proxy.example:3128",
          ...env,
        },
        stdout: "pipe",
        stderr: "inherit",
      });
      const out = await new Response(child.stdout).text();
      await child.exited;
      const line = out.split("\n").find((text) => text.startsWith("RESULT "));
      return JSON.parse((line ?? "").slice("RESULT ".length));
    };
    try {
      expect(await spawnWith({})).toMatchObject({ failure: "locality_refused", calls: 0 });
      expect(await spawnWith({ NO_PROXY: "localhost" })).toEqual({
        failure: null,
        message: "remote answer",
        calls: 1,
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
    // Each child loads the package, which takes seconds on a slow runner.
  }, 20_000);
});
