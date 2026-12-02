/**
 * What `crewhaus build-image` and `crewhaus cloud deploy` say first: a container is not yet a
 * supported way to run a harness continuously, and what is.
 */
export const CONTAINER_NOTICE =
  "Containers aren't a supported way to run continuously yet. Use a Linux or Mac machine with the service installed.";

/** Say the notice once, on stderr, so a command's own output stays clean. */
export function writeContainerNotice(
  write: (line: string) => void = (line) => process.stderr.write(`${line}\n`),
): void {
  write(CONTAINER_NOTICE);
}
