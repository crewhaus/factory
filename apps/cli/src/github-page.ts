/**
 * The `crewhaus github` verbs that need Home's GitHub page, and what each says instead: the
 * same words here and against a Home elsewhere (`--server`). Side-effect free on import.
 */

const NEEDS_PAGE: Readonly<Record<"connect" | "install", string>> = {
  connect:
    "creating Home's GitHub App needs a browser sign-in on Home's GitHub page, which this version of Home does not have.",
  install:
    "picking the app's repositories needs a browser sign-in on Home's GitHub page, which this version of Home does not have.",
};

/** What `crewhaus github connect` and `install` answer, or `undefined` for another command. */
export function needsGithubPage(argv: readonly string[]): string | undefined {
  const [noun, verb] = argv;
  return noun === "github" && (verb === "connect" || verb === "install")
    ? `github ${verb}: ${NEEDS_PAGE[verb]}`
    : undefined;
}
