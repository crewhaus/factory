/**
 * The programs that run another command: a draft prefix that starts with one runs on its
 * own only when what it runs is a plain program the prefix names.
 */
import { describe, expect, test } from "bun:test";
import { commandWrapperOf, shipCommandFamilyOf } from "./index";

describe("commandWrapperOf", () => {
  test("names the program when what it runs is not fixed to a plain program", () => {
    const wrapped: Array<[string, string]> = [
      ["env", "env"],
      ["env FOO=1", "env"],
      ["env git", "env"],
      ["npx", "npx"],
      ["npx npm", "npx"],
      ["npx -y tsc", "npx"],
      ["sudo", "sudo"],
      ["sudo git", "sudo"],
      ["sudo env node", "sudo"],
      ["pnpm dlx", "pnpm dlx"],
      ["bun x", "bun x"],
      ["npm exec", "npm exec"],
      ["bash -c", "bash"],
      ["bash", "bash"],
      ["timeout 10", "timeout"],
      ["/usr/bin/env", "env"],
      ["time bun", "time"],
      ["time bun test", "time"],
      ["sudo git status", "sudo"],
      ["npx pnpm", "npx"],
      ["npx npm@latest", "npx"],
      ["npx npm@10", "npx"],
      ["bunx npm@10", "bunx"],
      ["pnpm dlx yarn@1", "pnpm dlx"],
      ["npx gh@2", "npx"],
      ["npx @scope/npm@1", "npx"],
      ['"npx" npm', "npx"],
      ['npx "npm"', "npx"],
      ["bun run", "bun run"],
      ["bun run git", "bun run"],
      ["yarn run", "yarn run"],
      ["uv run", "uv run"],
      ["uv run git", "uv run"],
      ["uvx", "uvx"],
      ["pipx run", "pipx run"],
      ["poetry run", "poetry run"],
      ["pdm run", "pdm run"],
      ["cross-env", "cross-env"],
      ["dotenv", "dotenv"],
      ["env-cmd", "env-cmd"],
      ["setsid", "setsid"],
      ["setsid git", "setsid"],
      ["fish", "fish"],
      ["busybox", "busybox"],
      ["busybox sh", "busybox"],
      ["stdbuf -o0", "stdbuf"],
      ["caffeinate", "caffeinate"],
      ["ksh", "ksh"],
      ["pwsh", "pwsh"],
      ["watch", "watch"],
      ["watch -n1", "watch"],
      ["flock", "flock"],
      ["ionice", "ionice"],
      ["unbuffer", "unbuffer"],
    ];
    for (const [prefix, wrapper] of wrapped) {
      expect([prefix, commandWrapperOf(prefix)]).toEqual([prefix, wrapper]);
    }
  });

  test("answers nothing for a program that runs no other command, or one that runs a plain program", () => {
    for (const prefix of [
      "npx tsc",
      "bun test",
      "bun run lint",
      "uv run pytest",
      "npx tsc@5",
      "time make",
      "nice make",
      "make",
      "bash scripts/check.sh",
      "",
    ]) {
      expect([prefix, commandWrapperOf(prefix)]).toEqual([prefix, undefined]);
    }
  });
});

describe("shipCommandFamilyOf", () => {
  test("reads a program as a shell does: quotes out, at any version", () => {
    for (const [prefix, family] of [
      ['"git" push', "git push"],
      ["git 'push'", "git push"],
      ['"bun" publish', "bun publish"],
      ["npm@10 publish", "npm publish"],
      ["git", "git push"],
    ] as const) {
      expect([prefix, shipCommandFamilyOf(prefix)]).toEqual([prefix, family]);
    }
    expect(shipCommandFamilyOf("bun test")).toBeUndefined();
  });
});
