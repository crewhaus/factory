/**
 * The programs that run another command: a draft prefix that starts with one is accepted
 * only when the prefix names the plain program it runs.
 */
import { describe, expect, test } from "bun:test";
import {
  COMMAND_WRAPPER_PROGRAMS,
  SHIP_COMMANDS_BY_GLOB,
  SHIP_COMMAND_FAMILIES,
  SHIP_COMMAND_GLOBS,
  commandWrapperOf,
  goesOnToCommand,
  holdsRunWord,
  shipCommandFamilyOf,
  shipProgramOf,
} from "./index";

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
      ["corepack", "corepack"],
      ["pnpx", "pnpx"],
      ["concurrently", "concurrently"],
      ["npm-run-all", "npm-run-all"],
      ["arch", "arch"],
      ["parallel", "parallel"],
      ["eval", "eval"],
      ["volta", "volta"],
      ["volta run", "volta run"],
      ["mise", "mise"],
      ["mise exec", "mise exec"],
      ["mise x", "mise x"],
      ["asdf", "asdf"],
      ["asdf exec", "asdf exec"],
      ["fnm", "fnm"],
      ["fnm exec", "fnm exec"],
      ["direnv", "direnv"],
      ["direnv exec", "direnv exec"],
      ["doppler", "doppler"],
      ["doppler run", "doppler run"],
      ["op", "op"],
      ["op run", "op run"],
      ["nix", "nix"],
      ["nix run", "nix run"],
      ["nix shell", "nix shell"],
      ["nix develop", "nix develop"],
      ["devbox", "devbox"],
      ["devbox run", "devbox run"],
      ["pipenv", "pipenv"],
      ["pipenv run", "pipenv run"],
      ["dotenvx", "dotenvx"],
      ["dotenvx run", "dotenvx run"],
      ["infisical", "infisical"],
      ["infisical run", "infisical run"],
      ["foreman", "foreman"],
      ["foreman run", "foreman run"],
      ["chamber", "chamber"],
      ["chamber exec", "chamber exec"],
      ["corepack pnpm", "corepack"],
      ["pnpx git", "pnpx"],
      ["arch -arm64", "arch"],
      ["parallel :::", "parallel"],
      ["concurrently tsc", "concurrently"],
      ["npm-run-all lint", "npm-run-all"],
      ["flock /tmp/l", "flock"],
      ["flock /tmp/l git", "flock"],
      ["flock -n /tmp/l make", "flock"],
      ["chroot /srv", "chroot"],
      ["su bob", "su"],
      ["su bob env", "su"],
      ["runuser bob", "runuser"],
      ["direnv exec .", "direnv exec"],
      ["direnv exec . bun", "direnv exec"],
      ["script /tmp/o", "script"],
      ["taskset ff", "taskset"],
      ["chrt batch", "chrt"],
      ["timeout infinity", "timeout"],
      ["timeout 10 make", "timeout"],
      ["mise exec node@20", "mise exec"],
      ["mise x node@20", "mise x"],
      ["chamber exec svc", "chamber exec"],
      ["nix run nixpkgs#git", "nix run"],
      ["nix shell nixpkgs#git", "nix shell"],
      ["nix develop .", "nix develop"],
      ["MISE EXEC node@20", "mise exec"],
      ["uv", "uv"],
      ["uv --quiet", "uv"],
      ["uv --quiet run pytest", "uv"],
      ["time uv", "time"],
      ["sudo mise", "sudo"],
      ["npx uv --quiet", "npx"],
      ["FOO=1 make", "FOO=1"],
      ["-c make", "-c"],
      ["sometool run", "sometool run"],
      ["sometool exec", "sometool exec"],
      ["sometool x", "sometool x"],
      ["sometool RUN", "sometool RUN"],
      ["npm run", "npm run"],
      ["docker exec", "docker exec"],
      ["npx vitest run", "npx vitest run"],
      ["constructor x", "constructor x"],
      ["sometool git", "sometool git"],
      ["sometool git push", "sometool git"],
      ["sometool all git push origin", "sometool all git"],
      ["sometool gh pr merge", "sometool gh"],
      ["sometool yarn npm publish", "sometool yarn"],
      ["npx tsc git", "npx"],
      ["sometool -- make", "sometool --"],
      ["bun test --", "bun test --"],
      ["pnpm exec tsc -- x", "pnpm exec"],
      ["command", "command"],
      ["builtin", "builtin"],
      ["doas", "doas"],
      ["dash", "dash"],
      ["zsh", "zsh"],
      ["mksh", "mksh"],
      ["ash", "ash"],
      ["yash", "yash"],
      ["posh", "posh"],
      ["csh", "csh"],
      ["tcsh", "tcsh"],
      ["unshare", "unshare"],
      ["nsenter", "nsenter"],
      ["su bob make", "su"],
      ["runuser bob make", "runuser"],
      ["script /tmp/o make", "script"],
      ["watch make", "watch"],
      ["eval make", "eval"],
      ["cmd /c", "cmd"],
      ["cmd.exe /C", "cmd"],
      ["cmd /c make", "cmd"],
      ["powershell make", "powershell"],
      ["env-cmd .env", "env-cmd"],
      ["env-cmd .env make", "env-cmd"],
      ["devbox run make", "devbox run"],
      ["genv", "env"],
      ["gtimeout 10", "timeout"],
      ["gtimeout infinity", "timeout"],
      ["gtime", "time"],
      ["gnice", "nice"],
      ["gnohup", "nohup"],
      ["gstdbuf -o0", "stdbuf"],
      ["gchroot /srv", "chroot"],
      ["gxargs", "xargs"],
      ["yarn workspace", "yarn workspace"],
      ["yarn workspace web", "yarn workspace"],
      ["yarn workspace web build", "yarn workspace"],
      ["yarn workspaces", "yarn workspaces"],
      ["yarn workspaces foreach", "yarn workspaces"],
      ["pnpm recursive test", "pnpm recursive"],
      ["pnpm multi test", "pnpm multi"],
      ["pnpm m test", "pnpm m"],
      ["npm explore foo", "npm explore"],
      ["npm explor foo", "npm explore"],
      ["git submodule update", "git submodule"],
      ["git bisect good", "git bisect"],
      ["git rebase main", "git rebase"],
      ["git subtree add", "git subtree"],
      ["git filter-branch x", "git filter-branch"],
      ["git for-each-repo x", "git for-each-repo"],
      ["git difftool x", "git difftool"],
      ["npm exe", "npm exec"],
      ["npm exe git", "npm exec"],
      ["npm run-script", "npm run-script"],
      ["npm run-s", "npm run-s"],
      ["npm runScript", "npm runScript"],
      ["npm rum", "npm rum"],
      ["npm urn", "npm urn"],
      ["pnpm run-script", "pnpm run-script"],
      ["yarn concurrently", "yarn concurrently"],
      ["bun exec make", "bun exec"],
      ["pnpm uv", "pnpm uv"],
      ["pnpm git submodule", "pnpm git"],
      ["sometool run --quiet", "sometool run --quiet"],
      ["sometool run --project web", "sometool run --project web"],
      ["sometool exec 20", "sometool exec 20"],
      ["sometool all run FOO=1", "sometool all run FOO=1"],
      ["docker run -it", "docker run -it"],
      ["cargo run --release", "cargo run --release"],
      ["npx vitest run --coverage", "npx vitest run --coverage"],
      // A runner behind the run word of a program on no list.
      ["bundle exec bash", "bundle exec bash"],
      ["sometool run env", "sometool run env"],
      ["sometool run sudo", "sometool run sudo"],
      ["uv tool run npx", "uv tool run npx"],
      ["docker compose run sh", "docker compose run sh"],
      ["sometool exec sh -c", "sometool exec sh -c"],
      ["sometool x /bin/BASH.exe", "sometool x /bin/BASH.exe"],
      ["sometool run mise", "sometool run mise"],
      ["sometool run uv --quiet", "sometool run uv --quiet"],
      ["sometool run mise exec node", "sometool run mise exec node"],
      ["sometool run yarn watch", "sometool run yarn watch"],
      ["sometool run pnpm uv run", "sometool run pnpm uv run"],
      ["npx vitest run watch", "npx vitest run watch"],
      // A package script named like a runner reads the same.
      ["npm run watch", "npm run watch"],
      ["npm run env", "npm run env"],
      ["npm run script", "npm run script"],
      ["pnpm run time", "pnpm run time"],
      ["sometool npm publis", "sometool npm"],
      ["sometool git stash push", "sometool git"],
      ["sometool yarn workspace web publish", "sometool yarn workspace web publish"],
      // A runner's verb with an option after it: the answer is the runner, not the whole prefix.
      ["doppler run --project web", "doppler run"],
      ["op run --env-file=.env", "op run"],
      ["volta run --node 20", "volta run"],
      ["asdf exec --x", "asdf exec"],
      ["fnm exec --using=20", "fnm exec"],
      ["devbox run --pure", "devbox run"],
      ["pipenv run --x", "pipenv run"],
      ["dotenvx run --quiet", "dotenvx run"],
      ["infisical run --env=dev", "infisical run"],
      ["foreman run --env .env", "foreman run"],
      ["uv run --quiet", "uv run"],
      ["pipx run --spec tsc", "pipx run"],
      ["poetry run --quiet", "poetry run"],
      ["pdm run --x", "pdm run"],
      ["hatch run --x", "hatch run"],
      ["rye run --list", "rye run"],
      ["conda run -n base", "conda run"],
      ["pixi run --frozen", "pixi run"],
      ["pixi exec --spec x", "pixi exec"],
      ["yarn dlx --quiet", "yarn dlx"],
      ["yarn exec --x", "yarn exec"],
      ["yarn run --inspect", "yarn run"],
      ["bun x --bun", "bun x"],
      ["bun run --bun", "bun run"],
      ["npm exec --yes", "npm exec"],
      ["npm x --yes", "npm x"],
      ["pnpm dlx --silent", "pnpm dlx"],
      ["pnpm exec --recursive", "pnpm exec"],
    ];
    for (const [prefix, wrapper] of wrapped) {
      expect([prefix, commandWrapperOf(prefix)]).toEqual([prefix, wrapper]);
    }
  });

  test("every one-word program in the list, bare, answers itself", () => {
    expect(COMMAND_WRAPPER_PROGRAMS.length).toBeGreaterThan(40);
    for (const name of COMMAND_WRAPPER_PROGRAMS) {
      expect([name, commandWrapperOf(name)]).toEqual([name, name]);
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
      "pnpm exec tsc",
      "npm exec tsc",
      "vitest watch",
      "npm run build",
      "direnv exec . tsc",
      "flock /tmp/l make",
      "timeout infinity make",
      "pipenv run pytest",
      "uv sync",
      "time uv sync",
      "mise install",
      "vitest run",
      "cypress run",
      "vitest run src",
      "cargo run src/main.rs",
      "sometool git status",
      // `gh pr` alone would start `gh pr merge`: three words are read.
      "sometool gh pr view",
      "vitest run --coverage",
      "vitest run watch",
      "bundle exec rspec",
      "docker compose run web",
      "sometool run uv sync",
      "sometool run yarn build",
      "sometool run pnpm uv sync",
      "npm run watch:css",
      "cypress run --headless",
      "npm run build --silent",
      "npm run-script build",
      "npm test",
      "npm update",
      "npm explain foo",
      "yarn build",
      "yarn exec tsc",
      "pnpm lint",
      "bun build",
      "pwsh scripts/check.ps1",
      "gtimeout infinity make",
      "gmake check",
      "7z a",
      "constructor y",
      "__proto__ y",
      "",
    ]) {
      expect([prefix, commandWrapperOf(prefix)]).toEqual([prefix, undefined]);
    }
  });
});

describe("holdsRunWord", () => {
  test("a word that announces a command, in any letter case and as a whole word", () => {
    for (const line of ["run pytest", "a exec b", "x", "RUN", "a run-script b"]) {
      expect([line, holdsRunWord(line.split(" "))]).toEqual([line, true]);
    }
    for (const line of ["runner", "src/run.ts --exec-path", "xx"]) {
      expect([line, holdsRunWord(line.split(" "))]).toEqual([line, false]);
    }
    expect(holdsRunWord([])).toBe(false);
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

  test("what asks as a ship command is refused, whatever its first word", () => {
    for (const [prefix, family] of [
      ["git-push", "git push"],
      ["git-push origin", "git push"],
      ["/usr/lib/git-core/git-send-pack o", "git send-pack"],
      ["GIT-PUSH.EXE", "git push"],
      ["git config alias.p", "a line that reads as git config alias.<name>"],
      ["git config set alias.p", "a line that reads as git config alias.<name>"],
      ["bun test publish.test.ts", "a line that reads as bun publish"],
      ["npm run pull", "a line that reads as npm publish"],
    ] as const) {
      expect([prefix, shipCommandFamilyOf(prefix)]).toEqual([prefix, family]);
    }
    // Every command a pattern names, behind another word and on its own.
    for (const words of [...SHIP_COMMANDS_BY_GLOB.values()].flat()) {
      const line = words.join(" ").replaceAll("**", "p");
      for (const prefix of [line, `strace ${line}`, `strace ${line} x`]) {
        const refused = shipCommandFamilyOf(prefix) ?? commandWrapperOf(prefix);
        expect({ prefix, refused: refused !== undefined }).toEqual({ prefix, refused: true });
      }
    }
    expect(commandWrapperOf("strace git-push")).toBe("strace git-push");
    for (const prefix of [
      "git-lfs ls-files",
      "git diff alias.ts",
      "git add src/alias.ts",
      "push git",
    ]) {
      expect([prefix, shipCommandFamilyOf(prefix)]).toEqual([prefix, undefined]);
    }
  });

  test("a line cut off inside a word can go on to a command its program runs, or cannot", () => {
    for (const [program, before, start] of [
      // Behind a run word: a runner, a ship program or a ship verb can start that way.
      ["npm", ["run"], "g"],
      ["npm", ["run"], "PUB"],
      ["yarn", ["run"], "conc"],
      ["npm", ["run"], ""],
      ["bun", ["run"], "git"],
      // Inside the program's own command.
      ["npm", [], "r"],
      ["npm", [], "e"],
      ["npm", [], "urn"],
      ["pnpm", [], "rec"],
      ["bun", [], "ru"],
      ["yarn", [], "W"],
      ["git", [], "su"],
      ["git", [], "b"],
      ["yarn", ["workspace"], "w"],
      ["pnpm", ["git"], "su"],
    ] as const) {
      expect([program, before, start, goesOnToCommand(program, before, start)]).toEqual([
        program,
        before,
        start,
        true,
      ]);
    }
    for (const [program, before, start] of [
      ["npm", ["run"], "test:"],
      ["bun", ["run"], "lint"],
      ["yarn", ["run"], "build:"],
      ["npm", ["test"], ""],
      ["npm", [], "t"],
      ["pnpm", [], "build"],
      ["git", [], "log"],
      ["git", [], "e"],
      ["gh", ["run"], ""],
      ["gh", [], "r"],
      ["crewhaus", ["run"], ""],
      ["crewhaus", ["eval", "run"], ""],
    ] as const) {
      expect([program, before, start, goesOnToCommand(program, before, start)]).toEqual([
        program,
        before,
        start,
        false,
      ]);
    }
  });

  test("reads npm's shortened commands, and a ship verb with other words before it", () => {
    for (const [prefix, family] of [
      ["npm publis", "npm publish"],
      ["npm pu x", "npm publish"],
      ["yarn workspace web publish", "yarn with publish after its command"],
      ["pnpm recursive publish", "pnpm with publish after its command"],
      ["npm run publish", "npm with publish after its command"],
      ["git subtree push", "git with push after its command"],
      ["gh pr x merge", "gh with merge after its command"],
      ["crewhaus work x revert", "crewhaus with revert after its command"],
    ] as const) {
      expect([prefix, shipCommandFamilyOf(prefix)]).toEqual([prefix, family]);
    }
    for (const prefix of [
      "git status",
      "git commit",
      "gh pr view",
      "npm pack",
      "npm run build",
      "yarn npm info",
      "pnpm test",
      "crewhaus eval",
      "make push",
    ]) {
      expect([prefix, shipCommandFamilyOf(prefix)]).toEqual([prefix, undefined]);
    }
  });
});

describe("SHIP_COMMAND_GLOBS", () => {
  /** Letters and blanks with a `**` between them, as a regular expression: any run for each. */
  const matches = (glob: string, line: string): boolean =>
    new RegExp(`^${glob.replaceAll("**", ".*")}$`).test(line);

  test("each family is named by a glob, and each glob names a family", () => {
    const families = SHIP_COMMAND_FAMILIES.map((family) => family.join(" "));
    expect(families.length).toBeGreaterThan(10);
    for (const family of families) {
      const by = SHIP_COMMAND_GLOBS.filter((glob) => matches(glob, family));
      expect({ family, named: by.length > 0 }).toEqual({ family, named: true });
    }
    // npm publishes by the start of a command's name, git's commands are programs too, and a
    // line can give one of them another name.
    const more = [
      "npm pu",
      "npm pu x",
      "npm pub",
      "npm publis",
      "ssh host 'npm pu;ls'",
      "git-push",
      "git-send-pack o main",
      "/usr/lib/git-core/git-http-push o",
      "git -c alias.p=push p",
      "git config alias.p push",
      "git --config-env=alias.p=V p",
      "git config --global alias.p push",
    ];
    for (const line of more) {
      const by = SHIP_COMMAND_GLOBS.filter((glob) => matches(glob, line));
      expect({ line, named: by.length > 0 }).toEqual({ line, named: true });
    }
    for (const glob of SHIP_COMMAND_GLOBS) {
      const of = [...families, ...more].filter((line) => matches(glob, line));
      expect({ glob, names: of.length > 0 }).toEqual({ glob, names: true });
    }
    for (const line of [
      "git log",
      "git -c user.name=x commit",
      "git -c core.quotepath=off log",
      "git diff alias.ts",
      "git add src/alias.ts",
      "npm test",
      "npm run build",
      "gh pr view 1",
    ]) {
      expect([line, SHIP_COMMAND_GLOBS.filter((glob) => matches(glob, line))]).toEqual([line, []]);
    }
    expect(new Set(SHIP_COMMAND_GLOBS).size).toBe(SHIP_COMMAND_GLOBS.length);
    expect(Object.isFrozen(SHIP_COMMAND_GLOBS)).toBe(true);
  });

  test("each glob says which commands it names, and every family is among them", () => {
    expect([...SHIP_COMMANDS_BY_GLOB.keys()]).toEqual([...SHIP_COMMAND_GLOBS]);
    const named = [...SHIP_COMMANDS_BY_GLOB.values()].flat().map((words) => words.join(" "));
    for (const family of SHIP_COMMAND_FAMILIES) expect(named).toContain(family.join(" "));
    for (const [glob, commands] of SHIP_COMMANDS_BY_GLOB) {
      for (const words of commands) {
        const line = words.join(" ").replaceAll("**", "p");
        expect({ glob, line, named: matches(glob, line) }).toEqual({ glob, line, named: true });
      }
    }
    expect(SHIP_COMMANDS_BY_GLOB.get("**yarn** publish**")).toEqual([
      ["yarn", "publish"],
      ["yarn", "npm", "publish"],
    ]);
  });

  test("a ship program is told by a path, at a version and in quotes", () => {
    for (const [word, program] of [
      ["/usr/bin/git", "git"],
      ["npm@10", "npm"],
      ['"gh"', "gh"],
      ["GIT.EXE", "git"],
      ["gitk", undefined],
      ["strace", undefined],
    ] as const) {
      expect([word, shipProgramOf(word)]).toEqual([word, program]);
    }
  });
});
