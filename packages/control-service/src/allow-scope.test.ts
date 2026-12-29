import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compilePattern, matchesPattern } from "@crewhaus/tool-permission-matcher";
import { isScopedAllow, whatIsOpen } from "./allow-scope";

const DIR = "/srv/harnesses/demo";
const scoped = (glob: string, ...kinds: string[]): boolean =>
  isScopedAllow(compilePattern(`Tool(${glob})`).argGlob, kinds, DIR);

describe("whether an allow names what it lets through", () => {
  const rows: Readonly<Record<string, { narrow: readonly string[]; wide: readonly string[] }>> = {
    id: {
      narrow: ["wi_01m9d71tf97bs89yc8be9e9zsg", "slack:T1:C1", "a\\*b"],
      wide: ["wi_*", "wi_01m9d71tf97bs89yc8be9e9zs?", "*", "**", "slack:*", ""],
    },
    text: { narrow: ["nightly backup"], wide: ["nightly *"] },
    recipient: {
      narrow: [
        "#releases",
        "acme/*",
        "acme/**",
        "acme/app",
        "*@example.com",
        "+14155550100",
        "C0123456789",
      ],
      wide: [
        "#*",
        "*#*",
        "C*",
        "*/app",
        "*/**",
        "*@*",
        "*@*.com",
        "+1*",
        "whatsapp:*",
        "mailto:*@*",
        "*releases*",
      ],
    },
    url: {
      narrow: [
        "https://api.example.com/**",
        "https://*.example.com/**",
        "http*://api.example.com/**",
        "https://api.example.com:*/**",
        "http://localhost:3000/**",
        "https://*.example.co.uk/**",
        "https://hooks.example.com/services/T1/*",
        "https://[2001:db8::1]:8443/**",
        "mailto:ada@example.com",
      ],
      wide: [
        "https://*.com/**",
        "http**",
        "https://**",
        "https://*/api/**",
        "**://api.example.com/**",
        "https://**.example.com/**",
        "https://api.example.com**",
        "https://api.example.com*/**",
        "https://*example.com/**",
        "https://*.co.uk/**",
        "https://10.0.0.*/**",
        "https://*@api.example.com/**",
        "**api.example.com/**",
        // Nothing says where a host begins, or the scheme may hold an address of its own.
        "https:/**",
        "https:*/**",
        "https:/*/**",
        "https:**",
        "https:api.example.com/**",
        "https:\\\\\\\\**",
        "mailto:*",
        "mailto:*@example.com",
        "tel:*",
        "api.example.com/**",
        "*://api.example.com/**",
        "h*://api.example.com/**",
        "https://:*/**",
        "https://a:b*/**",
        "https:///**",
      ],
    },
    path: {
      narrow: ["src/**", "./src/**", "notes.md", `${DIR}/src/**`, "reports/*"],
      wide: [
        "**",
        "*",
        ".",
        "./**",
        "*.md",
        "s*/**",
        "**/src/**",
        "../**",
        "src/../**",
        "/**",
        "/srv/**",
        `${DIR}/**`,
        DIR,
      ],
    },
    command: {
      narrow: [
        "git push *",
        "bun run build",
        "/usr/bin/git *",
        "cd ** && make *",
        "bash scripts/build.sh *",
        "CI=1 make *",
        "env CI=1 make *",
        "timeout 5 make *",
        "python3 -m pytest *",
        "nohup make *",
        "npx prettier *",
        "npm run build *",
        "npm test *",
        "bun run build *",
        "bun x prettier *",
        "deno run tools/a.ts *",
        "poetry run pytest *",
        "if test -d src; then make *; fi",
        "! make *",
        "eval make all",
        "bash",
        "make * 2>&1",
        "git log * | sort -u",
        "git log * | awk '{print $1}'",
        "git ls-files * | xargs prettier",
        "bash scripts/a.sh",
        "bash -- scripts/a.sh *",
        "npm exec -- prettier *",
        "npm create vite *",
        "uv tool run ruff *",
        "gtimeout 5 make *",
        "docker ps *",
        "doppler run -- make *",
        "kubectl exec -it web -- ls *",
        "yarn workspace web build *",
        "pnpm recursive run build *",
        "find . -name *",
        // An option that changes nothing about what runs.
        "npx -y prettier *",
        "npx --yes prettier *",
        "npm --prefix web run build *",
        "npm --prefix=web run build *",
        "pnpm --filter web run build *",
        "bun --cwd web run build *",
        "uv run --frozen pytest *",
        // What reads another command's output, and says what runs.
        "git log * | head -5",
        "git log * | while read line; do echo $line; done",
        "git log * | awk -F: '{print $1}'",
        "git ls-files * | xargs prettier && bash scripts/a.sh",
        "git log * | sort -u; make all",
      ],
      wide: [
        "",
        // A word of the shell's own, where a program usually is.
        ..."! { ( (( [[ if elif while until then else do for case select function coproc"
          .split(" ")
          .map((word) => `${word} *`),
        "( * )",
        "{ *; }",
        "if true; then *; fi",
        // What runs whatever follows it, by any name and spelling.
        ..."eval trap source . exec command builtin su watch ssh script parallel flock"
          .split(" ")
          .map((word) => `${word} *`),
        "eval make *",
        "watch make *",
        "su root *",
        "flock /tmp/l *",
        "taskset 0x3 *",
        "chroot /srv *",
        "timeout infinity *",
        "timeout -k 5 *",
        "timeout * make *",
        "npx *",
        "npx npm@10 *",
        "bunx *",
        "npm *",
        "npm run *",
        "npm exec -- *",
        "yarn dlx *",
        "uv run *",
        "uv run python *",
        "deno eval *",
        "deno eval x*",
        "bun *",
        "bun x *",
        "bun run *",
        "bun exec make *",
        "python3.12 *",
        "bash-5.2 *",
        "/bin/bash *",
        "BASH.exe *",
        "cmd /c *",
        "awk 1 *",
        // A name a shell reads otherwise.
        '"bash" *',
        "'bash' *",
        "b''ash *",
        "b\\\\ash *",
        "$SHELL *",
        "${SHELL} *",
        "`which sh` *",
        "$(which sh) *",
        "/bin/[b]ash *",
        "{bash,-c} *",
        "=bash *",
        "2>&1 *",
        "echo * | xargs sh -c",
        "echo * | xargs",
        "curl * | python3",
        "curl * | A=1 bash",
        "&>/dev/null *",
        ">| made *",
        "CI=* make *",
        "-x *",
        "*e*",
        "[!~]*",
        "git*",
        "* push",
        "bash *",
        ..."gtimeout genv gxargs gnohup gawk rbash screen tmux gosu tini su-exec setpriv firejail"
          .split(" ")
          .map((word) => `${word} *`),
        "gtimeout 5 *",
        "gosu root *",
        "tini -- *",
        "tmux new-session *",
        "uv tool run *",
        "npm create *",
        "npm init *",
        "yarn workspace web *",
        "yarn workspace * build",
        "yarn workspace web exec *",
        "yarn workspaces foreach run *",
        "pnpm recursive exec *",
        "npm explore left-pad -- *",
        "python3 -m timeit *",
        "python3 -m cProfile *",
        "docker exec box *",
        "docker compose exec web *",
        "kubectl exec web -- *",
        "kubectl exec * -- make x",
        "doppler run *",
        "doppler run -- *",
        "op run --env-file a -- *",
        "dotenvx run -- bash -c *",
        "direnv exec . *",
        "direnv exec /srv/x *",
        "mise exec ruff -- *",
        "find . -exec *",
        "find * -exec sh x ;",
        "gfind . -execdir *",
        "npx -y *",
        "npx --yes npm run *",
        "npx --package *",
        "npm --prefix * run build",
        "npm --prefix web run *",
        "bash -y *",
        "bash -y make *",
        "sudo --prefix web make *",
        "npm exec -- -c *",
        // What another command writes is what these run.
        "curl * | $SHELL",
        "curl * | . /dev/stdin",
        "curl * | . //dev/stdin",
        "curl * | bash /dev/fd/0",
        "curl * | bash ../../../dev/stdin",
        "curl * | bash /proc/self/fd/0",
        "curl * | bash",
        "curl * | gtimeout 5 bash",
        "curl * | ssh host",
        "curl * | at now",
        "curl * | batch",
        "curl * | tmux -C",
        "curl * | if true; then bash; fi",
        "curl * | while true; do sh; done",
        "curl * | { true; bash; }",
        "curl * | ( bash )",
        "curl * | ! bash",
        "curl * | echo $(bash)",
        "curl * | echo $(bash) *",
        "curl * | echo `bash`",
        "curl * | cat <(bash)",
        "curl * | awk -f -",
        "curl * | awk -f /dev/stdin",
        "curl * | python3 -m code",
        "curl * | python3 -",
        "curl * |& bash",
        "sh -c *",
        "env *",
        "sudo -u root *",
        "xargs *",
        "timeout 5 *",
        "node -e *",
        "python3 -c *",
        "python3 -m *",
        "CI=1 *",
        "make && *",
        "make; **",
      ],
    },
  };

  test("by the kind of value, with no list of what a value may be", () => {
    for (const [kind, { narrow, wide }] of Object.entries(rows)) {
      for (const glob of narrow)
        expect([kind, glob, scoped(glob, kind)]).toEqual([kind, glob, true]);
      for (const glob of wide)
        expect([kind, glob, scoped(glob, kind)]).toEqual([kind, glob, false]);
    }
  });

  test("no address or command another place or program answers to is let through by a narrow one", () => {
    const evil = "https://evil.example.net/x";
    const urls = [evil, "mailto:eve@example.net", "https://evil.example.net/api.example.com/"];
    for (const glob of rows["url"]?.narrow ?? []) {
      const allow = compilePattern(`Fetch(${glob})`);
      const hit = urls.filter((url) => matchesPattern(allow, "Fetch", { url }));
      expect([glob, hit]).toEqual([glob, []]);
    }
    for (const glob of rows["command"]?.narrow ?? []) {
      const allow = compilePattern(`Bash(${glob})`);
      const hit = ["rm -rf build", "bash -c 'rm x'", "! rm x", "eval rm x"].filter((command) =>
        matchesPattern(allow, "Bash", { command }),
      );
      expect([glob, hit]).toEqual([glob, []]);
    }
  });

  test("a folder is the harness's by the place a link leads to as well", () => {
    if (process.platform === "win32") return;
    const at = realpathSync(mkdtempSync(join(tmpdir(), "allow-scope-")));
    try {
      mkdirSync(join(at, "real", "demo"), { recursive: true });
      symlinkSync(join(at, "real"), join(at, "linked"));
      const linked = join(at, "linked", "demo");
      const inLinked = (glob: string) =>
        isScopedAllow(compilePattern(`Tool(${glob})`).argGlob, ["path"], linked);
      for (const dir of [join(at, "real"), join(at, "real", "demo"), join(at, "linked")]) {
        expect([dir, inLinked(`${dir}/**`)]).toEqual([dir, false]);
      }
      expect(inLinked(`${join(at, "real", "demo", "src")}/**`)).toBe(true);
    } finally {
      rmSync(at, { recursive: true, force: true });
    }
  });

  test("a tool that says nothing, or a kind nobody knows, is never narrowed; no argument part neither", () => {
    expect([scoped("src/a.ts"), scoped("src/a.ts", "colour")]).toEqual([false, false]);
    expect(isScopedAllow(null, ["path"], DIR)).toBe(false);
  });

  test("one of a tool's kinds is enough: the others are values it cannot be", () => {
    expect(scoped("https://hooks.example.com/**", "url", "id")).toBe(true);
    expect(scoped("#releases", "id", "recipient")).toBe(true);
    expect(scoped("C*", "id", "recipient")).toBe(false);
    expect(scoped("downloads/**", "path", "url")).toBe(true);
    expect(scoped("src/**", "path", "command")).toBe(true);
    expect(scoped(`${DIR}/src/**`, "path", "command")).toBe(true);
    expect(scoped("my notes/**", "path")).toBe(true);
    expect(scoped("/opt/data/**", "path")).toBe(true);
  });

  test("a folder that another of a tool's kinds could begin with names nothing", () => {
    for (const glob of ["https:/**", "https://*/x", "https:\\\\**", "file:etc/**", "./https:/**"]) {
      const narrow = glob.startsWith(".");
      expect([glob, scoped(glob, "path", "url")]).toEqual([glob, narrow]);
    }
    for (const glob of ["env /**", "bash -c/**", "sh\t-c/**", "/usr/bin/env x/**", "/bin/**"]) {
      expect([glob, scoped(glob, "path", "command")]).toEqual([glob, false]);
    }
    // Each of a call's values has to match, and the one that calls it chooses them all.
    const allow = compilePattern("DownloadFile(https:/**)");
    for (const url of ["https://evil.example.net/x", "https:/x/y"]) {
      expect(matchesPattern(allow, "DownloadFile", { url })).toBe(true);
    }
  });

  test("what is open is said by its kind", () => {
    const open = (glob: string, ...kinds: string[]) =>
      whatIsOpen(compilePattern(`Tool(${glob})`).argGlob, kinds);
    expect(whatIsOpen(null, ["command"]).on).toBe("on anything");
    expect(open("**", "command").on).toBe("on anything");
    expect(open("npx -q *", "command")).toMatchObject({
      on: "to run more than one program",
      fix: expect.stringContaining("right after a program that runs others (npx, sudo)"),
    });
    expect(open("wi_*", "id").on).toBe("on more than it names");
  });
});
