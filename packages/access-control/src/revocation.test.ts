/**
 * One revocation is one change: a removed service's scoped tokens end in the row that
 * removes it, a planner's refusal writes nothing, and removing a member ends every way they
 * are signed in, a tab-only LAN session among them.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { planRevocation, scopedEpochBumpRow } from "./access";
import { authenticate } from "./authenticate";
import { readRevision } from "./files";
import { accessPaths } from "./paths";
import { ensureScopedKey, mintScopedToken, verifyScopedToken } from "./scoped";
import { openSignIn } from "./sign-in";
import { foldSignIn } from "./sign-in-records";
import { LOCAL, homeFixture, ok, removeTempDirs, rowCount, treeOf } from "./test-helpers";

afterAll(removeTempDirs);

const PRINCIPALS = join("access", "principals.jsonl");

async function serviceWithScopedToken() {
  const home = await homeFixture();
  const a = home.addHarness("a");
  const minted = ok(
    await home.access.mintServiceToken(home.actor, {
      service: "portal",
      permissions: [],
      harnesses: [a.id],
      contentRead: true,
    }),
  );
  await ensureScopedKey(home.root);
  const answer = await mintScopedToken(
    home.root,
    { credential: minted.token.id, refs: [`${a.id}/run/run_0badcafe`], acts: ["run.events.read"] },
    { now: home.clock.now },
  );
  if (!answer.ok) throw new Error(answer.message);
  return { home, minted, token: answer.token };
}

function epochOf(root: string): number {
  const read = readRevision(root);
  return read.state === "present" ? read.value.epoch : 0;
}

describe("removing a service ends its scoped tokens in the same change", () => {
  test("one principals row moves the epoch and removes it; the token then answers token_revoked", async () => {
    const { home, minted, token } = await serviceWithScopedToken();
    const signIn = openSignIn(home.root, { now: home.clock.now, localActor: LOCAL });
    const key = await ensureScopedKey(home.root);
    const verified = await verifyScopedToken(token, home.snapshot(), key, home.clock.now());
    expect(verified.ok).toBe(true);
    const rowsBefore = rowCount(home.root, PRINCIPALS);
    const epochBefore = epochOf(home.root);

    const done = await home.access.removeMember(home.actor, minted.principal);
    if (!done.ok) throw new Error(done.reason);

    expect(epochOf(home.root)).toBe(epochBefore + 1);
    expect(done.rev).toBe(epochBefore + 1);
    expect(rowCount(home.root, PRINCIPALS)).toBe(rowsBefore + 1);
    const last = readFileSync(join(home.root, PRINCIPALS), "utf8").trim().split("\n").pop();
    expect(JSON.parse(last as string)).toMatchObject({
      id: minted.principal,
      state: "removed",
      scopedEpoch: 1,
    });
    expect(done.changes.map((c) => c.kind).sort()).toEqual(
      ["credential.revoked", "service.epoch", "service.revoked"].sort(),
    );

    const after = await verifyScopedToken(token, home.snapshot(), key, home.clock.now());
    expect(after).toEqual({ ok: false, reason: "token_revoked" });
    const answer = await authenticate(
      new Request("http://127.0.0.1:4200/api/harnesses", {
        headers: { authorization: `Bearer ${token}` },
      }),
      { address: "127.0.0.1", listener: "tcp" },
      {},
      { signIn, bootToken: undefined, now: home.clock.now },
    );
    expect(answer.kind === "refused" && `${answer.status} ${answer.reason}`).toBe(
      "401 token_revoked",
    );
  });

  test("a member is refused as a service: the planner answers invalid, and nothing is written", async () => {
    const home = await homeFixture();
    const member = ok(
      await home.access.grant(home.actor, {
        member: "Ana",
        create: true,
        role: "viewer",
        scope: "home",
      }),
    );
    const snapshot = home.snapshot();
    const row = snapshot.principals.find((p) => p.id === member.principal);
    if (row === undefined) throw new Error("no member row");
    const state = {
      snapshot,
      now: home.clock.now(),
      at: "2026-11-01T00:00:00.000Z",
      by: home.owner,
    };
    expect(scopedEpochBumpRow(row, state)).toMatchObject({ ok: false, code: "invalid" });
    expect(planRevocation(snapshot, { service: member.principal }, state)).toMatchObject({
      ok: false,
      code: "invalid",
    });

    const before = treeOf(join(home.root, "access"));
    const settled = await home.access.settleRevocation(home.actor, { service: member.principal });
    expect(settled).toMatchObject({ ok: false, code: "invalid" });
    expect(treeOf(join(home.root, "access"))).toEqual(before);
  });
});

describe("removing a member ends every way they are signed in", () => {
  test("a tab-only LAN session from an invite is refused once the member is removed", async () => {
    const home = await homeFixture();
    const invite = ok(
      await home.access.createInvite(home.actor, { role: "viewer", scope: "home" }),
    );
    const signIn = openSignIn(home.root, { now: home.clock.now, localActor: LOCAL });
    const secret = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
    const joined = await signIn.acceptInvite({
      code: invite.code,
      displayName: "Ana",
      sessionSecret: secret,
      bindHost: "192.168.1.20",
    });
    if (!joined.ok) throw new Error(joined.message);
    const bearer = `cha_${secret}`;
    const fromLan = () =>
      authenticate(
        new Request("http://192.168.1.20:4200/api/harnesses", {
          headers: { host: "192.168.1.20:4200", authorization: `Bearer ${bearer}` },
        }),
        { address: "192.168.1.31", listener: "tcp" },
        { lanHost: "192.168.1.20" },
        { signIn, bootToken: undefined, now: home.clock.now },
      );
    expect((await fromLan()).kind).toBe("principal");

    const removed = await home.access.removeMember(home.actor, joined.principal);
    if (!removed.ok) throw new Error(removed.reason);
    expect(removed.result.revoked.sessions).toBe(1);
    expect(removed.result.signIn).toBeUndefined();

    expect(await signIn.verifyBearer(bearer)).toEqual({ ok: false, reason: "session_unknown" });
    const answer = await fromLan();
    expect(answer.kind === "refused" && `${answer.status} ${answer.reason}`).toBe(
      "401 session_unknown",
    );
    const fold = foldSignIn(home.root);
    const session = fold.ok
      ? [...fold.sessions.values()].find((row) => row.principal === joined.principal)
      : undefined;
    expect(session).toMatchObject({ state: "ended", reason: "member-removed" });
  });

  /**
   * A member signed in on a tab-only LAN session, then removed while the sign-in ledger
   * could not take the ending: the session's row still says active.
   */
  async function removedWithLiveRow() {
    const home = await homeFixture();
    const invite = ok(
      await home.access.createInvite(home.actor, { role: "viewer", scope: "home" }),
    );
    const signIn = openSignIn(home.root, { now: home.clock.now, localActor: LOCAL });
    const secret = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
    const joined = await signIn.acceptInvite({
      code: invite.code,
      displayName: "Ana",
      sessionSecret: secret,
      bindHost: "192.168.1.20",
    });
    if (!joined.ok) throw new Error(joined.message);
    // The sign-in ledger cannot take the ending: a directory stands where the file goes.
    const sessions = join(home.root, accessPaths().signIn.sessions);
    const kept = readFileSync(sessions);
    rmSync(sessions);
    mkdirSync(sessions);
    const removed = await home.access.removeMember(home.actor, joined.principal);
    if (!removed.ok) throw new Error(removed.reason);
    expect(removed.result.signIn).toBe("unavailable");
    rmSync(sessions, { recursive: true });
    writeFileSync(sessions, kept, { mode: 0o600 });
    const fold = foldSignIn(home.root);
    const row = fold.ok
      ? [...fold.sessions.values()].find((session) => session.principal === joined.principal)
      : undefined;
    expect(row?.state).toBe("active");
    const fromLan = (handle: typeof signIn) =>
      authenticate(
        new Request("http://192.168.1.20:4200/api/harnesses", {
          headers: { host: "192.168.1.20:4200", authorization: `Bearer cha_${secret}` },
        }),
        { address: "192.168.1.31", listener: "tcp" },
        { lanHost: "192.168.1.20" },
        { signIn: handle, bootToken: undefined, now: home.clock.now },
      );
    return {
      signIn,
      bearer: `cha_${secret}`,
      principal: joined.principal,
      sessionRef: row?.id as string,
      fromLan,
    };
  }

  test("a session of a removed member is refused even when its row was never ended", async () => {
    const { signIn, fromLan } = await removedWithLiveRow();
    const answer = await fromLan(signIn);
    expect(answer.kind === "refused" && `${answer.status} ${answer.reason}`).toBe(
      "401 session_unknown",
    );
  });

  test("the sign-in check alone refuses a removed member's session whose row still says active", async () => {
    const { signIn, bearer } = await removedWithLiveRow();
    expect(await signIn.verifyBearer(bearer)).toEqual({ ok: false, reason: "session_unknown" });
  });

  test("authenticate alone refuses a session that speaks for a removed member", async () => {
    const { signIn, principal, sessionRef, fromLan } = await removedWithLiveRow();
    // A sign-in that vouches for the session anyway: only authenticate's own check is left.
    const vouching: typeof signIn = {
      ...signIn,
      verifyBearer: async () => ({
        ok: true,
        principal,
        sessionRef,
        tabOnly: true,
        bindHost: "192.168.1.20",
      }),
    };
    const answer = await fromLan(vouching);
    expect(answer.kind === "refused" && `${answer.status} ${answer.reason}`).toBe(
      "401 session_unknown",
    );
  });
});
