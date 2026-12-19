import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ParentRunHandle, SubAgentDefinition } from "@crewhaus/agent-context-isolation";
import { openEventLog } from "@crewhaus/event-log";
import type { FederationRouter } from "@crewhaus/federation-router";
import { emptyRuleSet } from "@crewhaus/permission-engine";
import { createRunContext, runWithScope } from "@crewhaus/run-context";
import { spawnSubAgent } from "./index.js";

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
      const def = {
        name: "peer",
        description: "remote",
        instructions: "go",
        federation: { url: "https://peer.example/a2a" },
      } as unknown as SubAgentDefinition;
      const spawn = (hosts: string[]) =>
        runWithScope({ locality: { mode: "listed", providers: [], hosts } }, () =>
          spawnSubAgent(parent, {
            def,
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
});
