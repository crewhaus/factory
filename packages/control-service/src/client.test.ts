/**
 * A client head carries out nothing on its own computer: every command, whatever its kind,
 * goes to the remote Home once, and the answer is the Home's.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { wireClientControl } from "./client";
import type { SubmitAnswer, SubmitRequest } from "./commands";
import { CORE_RUNTIME } from "./core-runtime";
import { IDENTITY, fakeProbe, removeTempDirs, tempDir } from "./test-helpers";
import { wireControl } from "./wire";

afterAll(removeTempDirs);

const RECEIPT = {
  id: "cmd_01m76e6f05hp514w9j4v3qymka",
  kind: "controls.stop",
  state: "succeeded",
} as never;

describe("wireClientControl", () => {
  test("a kind with an executor on this computer still goes to the remote Home, and only there", async () => {
    // The precondition that gives the test its teeth: a local head would carry this kind out.
    expect(Object.hasOwn(CORE_RUNTIME.executors ?? {}, "controls.stop")).toBe(true);
    const sent: SubmitRequest[] = [];
    const answer: SubmitAnswer<unknown> = {
      ok: true,
      replayed: false,
      receipt: RECEIPT,
      value: { line: "from Home" },
    };
    const client = wireClientControl(async (request) => {
      sent.push(request);
      return answer;
    });
    let effects = 0;
    const request: SubmitRequest = {
      kind: "controls.stop",
      target: "home/harness/hrn_0123456789abcdef",
      ledger: { harness: tempDir("control-service-client-") },
      via: "cli",
      body: {},
    };
    const got = await client.commands.submit(request, async () => {
      effects++;
      return { value: undefined };
    });
    expect(client.mode).toBe("client");
    expect(sent).toEqual([request]);
    expect(effects).toBe(0);
    expect(got).toBe(answer);
  });

  test("a refusal from the remote Home is the answer, as it came", async () => {
    const refused: SubmitAnswer<unknown> = {
      ok: false,
      refusal: { code: "forbidden", message: "You may not stop this harness." },
    };
    const client = wireClientControl(async () => refused);
    expect(
      await client.commands.submit({
        kind: "controls.pause",
        ledger: { harness: "/nowhere" },
        via: "cli",
      }),
    ).toBe(refused);
  });

  test("wireControl will not build a client head", () => {
    expect(() =>
      wireControl(
        {
          hangarRoot: tempDir("control-service-client-home-"),
          identity: IDENTITY,
          probe: fakeProbe({}),
        } as never,
        { mode: "client" },
      ),
    ).toThrow(/wireClientControl/);
  });
});
