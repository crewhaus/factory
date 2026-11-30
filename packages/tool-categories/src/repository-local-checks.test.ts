/**
 * The owner's agreement line "Runs your project's checks on this computer" (#517) reaches
 * the workspace tools' registrar only when the agreement says so: absent, the registrar's
 * config is as before.
 */
import { describe, expect, test } from "bun:test";
import { planRepositoryInits } from "./config";

const SITE = [{ tools: ["workspaceCheck"] }];
const REPOS = { repositories: [{ name: "app", host: "github", repo: "acme/app" }] } as never;

describe("planRepositoryInits", () => {
  test("carries localChecks only when the agreement's policy sets it", () => {
    const [absent] = planRepositoryInits(SITE, REPOS);
    expect(absent?.config).not.toHaveProperty("localChecks");
    const [set] = planRepositoryInits(SITE, {
      ...(REPOS as object),
      permissions: { decisionPolicy: { localChecks: true } },
    } as never);
    expect(set?.config).toMatchObject({ localChecks: true });
    const [other] = planRepositoryInits(SITE, {
      ...(REPOS as object),
      permissions: { decisionPolicy: {} },
    } as never);
    expect(other?.config).not.toHaveProperty("localChecks");
  });
});
