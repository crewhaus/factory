/**
 * The link to a work item's page that Home puts in text a code host publishes: a pull request's
 * body, a merge's comment, a revert's body.
 */
import { readHarnessIdentity } from "@crewhaus/control-records";
import { publicHomeLink } from "@crewhaus/tool-work/workspace";

/**
 * Home's page for an item of this harness, under `homeUrl`: Home's own configured address, as the
 * head that posts read it. Without one, or with one `publicHomeOrigin` leaves out, there is no
 * link and the text names the work item alone. Nothing in the harness's folder says where Home is.
 */
export function homeLinkOf(
  harnessDir: string,
  homeUrl: string | undefined,
): (wi: string) => string | undefined {
  return (wi) => {
    try {
      const identity = readHarnessIdentity(harnessDir);
      return identity.state === "present"
        ? publicHomeLink(homeUrl, identity.identity.id, wi)
        : undefined;
    } catch {
      return undefined;
    }
  };
}
