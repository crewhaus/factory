/**
 * The address of Home's GitHub page (#522), and what `crewhaus github connect` and `install`
 * print of it: the same words here and against a Home elsewhere (`--server`). Creating the
 * app and picking its repositories need a browser signed in to GitHub, which starts on that
 * page. Side-effect free on import, and it imports nothing.
 */

const CON_RE = /^con_[0-9a-hjkmnp-tv-z]{26}$/;

/** What the command line asks for: the page, at one app when `install` names it. */
export type GithubPageAsk = { readonly app?: string } | { readonly problem: string };

/** The ask of `crewhaus github connect` or `install [<con>]`; `undefined` for another command. */
export function githubPageAsk(argv: readonly string[]): GithubPageAsk | undefined {
  const [noun, verb, ...words] = argv;
  if (noun !== "github" || (verb !== "connect" && verb !== "install")) return undefined;
  const [app, ...more] = words;
  if (verb === "connect") {
    return app === undefined ? {} : { problem: "github connect: this command takes no name" };
  }
  if (app === undefined) return {};
  return more.length === 0 && CON_RE.test(app)
    ? { app }
    : { problem: "github install: name one app, con_… (see crewhaus github status)" };
}

/** Home's GitHub page, on the Home at `base` (an origin), at one app's card when given. */
export function githubPageUrl(base: string, app?: string): string {
  const page = `${base.replace(/\/+$/, "")}/#/connections/github`;
  return app === undefined ? page : `${page}?app=${app}`;
}

/** What the command prints: the page's address, and how to be signed in there. */
export function githubPageLines(url: string, where: "here" | "elsewhere"): readonly string[] {
  return [
    `Open Home's GitHub page: ${url}`,
    where === "here"
      ? "If Home asks you to sign in: crewhaus hangar open"
      : "If Home asks you to sign in, sign in there.",
  ];
}

/** What there is to do while no Home runs on this computer. */
export const HOME_NOT_RUNNING =
  "Home is not running. Start it with crewhaus hangar, then run this again.";
