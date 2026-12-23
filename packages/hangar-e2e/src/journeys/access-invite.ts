/**
 * Invites made the way an owner makes them: on Settings › Access, through the form a
 * person fills in, with the link read from the page once Home's sealed answer is opened.
 * Shared by the invite and roles journeys; not a journey itself.
 */
import { type Session, refusalWords } from "../session";
import { freshVisit } from "./a11y-states";

/** The roles the form offers, by the value the API takes. */
export type InviteRole = "viewer" | "operator" | "maintainer" | "owner";

/** How long Home may take to answer an invite, the page's seal making before the request included. */
const INVITE_ANSWER_MS = 30_000;

/**
 * Make an invite for `role` from the owner's Access page, and read its link. `harness` names
 * the one it is for; `"home"` is all of them.
 * The link is the one this call's own click made: the form is drawn afresh with no result
 * beside it, and Home's answer to the click names this role and harness. So a journey may
 * make several in a row. No error here prints an answer's body or a link Home sealed.
 */
export async function inviteLink(
  owner: Session,
  role: InviteRole,
  harness: string,
): Promise<string> {
  const everywhere = harness === "home";
  const route = everywhere
    ? "#/settings/access"
    : `#/settings/access?harness=${encodeURIComponent(harness)}`;
  await freshVisit(owner, route);
  const page = owner.page;
  await page.getByLabel("Role", { exact: true }).selectOption(role);
  await page.getByLabel("Where", { exact: true }).selectOption(everywhere ? "home" : "harness");
  const target = page.getByLabel("Group or harness (when not all)");
  if (!everywhere && (await target.inputValue()) !== harness) {
    throw new Error(`the invite form names ${await target.inputValue()}, not ${harness}`);
  }
  const twin = await page
    .locator(".access-card code.twin-cmd")
    .filter({ hasText: "crewhaus access invite" })
    .first()
    .textContent();
  const where = everywhere ? " --home" : ` --harness ${harness}`;
  if (twin !== `crewhaus access invite --role ${role}${where}`) {
    throw new Error(`the invite's command-line twin reads "${twin}"`);
  }
  const result = page.locator(".invite-result");
  const code = result.locator("code");
  if ((await code.count()) !== 0) throw new Error("an earlier invite's link is still on the page");
  const answered = page.waitForResponse(
    (r) =>
      r.request().method() === "POST" && new URL(r.url()).pathname === "/api/v1/access/invites",
    { timeout: INVITE_ANSWER_MS },
  );
  // A click that throws leaves this wait unread; its rejection must not land on a later journey.
  answered.catch(() => undefined);
  const clicked = Date.now();
  await page.getByRole("button", { name: "Create invite link" }).click();
  const response = await answered.catch((err: unknown) => {
    throw new Error(
      `the invite: Home did not answer access/invites in ${Date.now() - clicked} ms (${String(err)})`,
    );
  });
  const took = Date.now() - clicked;
  if (response.status() !== 200) {
    throw new Error(
      `the invite: access/invites answered ${response.status()} in ${took} ms: ${await refusalWords(response)}`,
    );
  }
  // A repeated command can answer 200 with its receipt alone.
  const { invite } = (await response.json()) as {
    readonly invite?: { readonly role?: string; readonly scope?: string };
  };
  if (invite === undefined) {
    throw new Error("the invite: access/invites answered 200 and named no invite");
  }
  const scope = everywhere ? "home" : `harness:${harness}`;
  if (invite.role !== role || invite.scope !== scope) {
    throw new Error(
      `the invite: asked for ${role} on ${scope}, and Home made ${invite.role} on ${invite.scope}`,
    );
  }
  await code.waitFor({ timeout: 10_000 });
  const said = (await result.locator("p").first().textContent()) ?? "";
  if (!said.startsWith("Send this link to them. It works once, until ")) {
    throw new Error(`the invite says "${said}"`);
  }
  const link = ((await code.textContent()) ?? "").trim();
  if (!/\/invite#c=[A-Za-z0-9_-]+$/.test(link)) throw new Error(`the invite link is "${link}"`);
  return link;
}
