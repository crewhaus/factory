/**
 * The access lists through the API answer what they read, or say why they could not: a
 * sign-in record that cannot be read lists no device, never an empty list.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { type V1Home, v1Home } from "../__test__/v1-home";

let home: V1Home;

beforeAll(async () => {
  home = await v1Home();
}, 60_000);

afterAll(async () => {
  await home?.t.stop();
});

describe("access.devices.list", () => {
  test("answers 503 sign_in_unreadable, with no items, when the sign-in records cannot be read", async () => {
    const listed = await home.call("GET", "/api/v1/access/devices");
    expect(listed.status).toBe(200);
    const devices = join(home.t.hangarRoot, "access", "devices.jsonl");
    rmSync(devices, { force: true });
    mkdirSync(devices);
    try {
      const refused = await home.call("GET", "/api/v1/access/devices");
      expect(refused.status).toBe(503);
      expect((refused.body["error"] as Record<string, unknown>)["reason"]).toBe(
        "sign_in_unreadable",
      );
      expect(refused.body["items"]).toBeUndefined();
    } finally {
      rmSync(devices, { recursive: true, force: true });
    }
  });
});
