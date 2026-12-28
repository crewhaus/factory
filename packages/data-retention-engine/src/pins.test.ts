import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pinsNaming, removePins } from "./pins";
import { RetentionConfigError } from "./retention-config";

let root: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "retention-pins-")));
  mkdirSync(join(root, ".crewhaus"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const A = "sess_00000000000000a1";
const B = "sess_00000000000000b2";
const file = () => join(root, ".crewhaus", "retention.json");

describe("removePins", () => {
  test("removes exactly these pins and keeps every other key", () => {
    writeFileSync(
      file(),
      JSON.stringify({
        version: 1,
        sessions: { maxAgeDays: 7 },
        pins: [A, B],
        extra: { keep: true },
      }),
    );
    expect(pinsNaming(root, [A])).toEqual([A]);
    expect(removePins(root, [A, "not-a-session"])).toEqual({ removed: [A] });
    expect(JSON.parse(readFileSync(file(), "utf8"))).toEqual({
      version: 1,
      sessions: { maxAgeDays: 7 },
      pins: [B],
      extra: { keep: true },
    });
    expect(removePins(root, [A])).toEqual({ removed: [] });
  });

  test("an absent file is left absent, and a malformed one is refused unchanged", () => {
    expect(removePins(root, [A])).toEqual({ removed: [] });
    writeFileSync(file(), "{not json");
    expect(() => removePins(root, [A])).toThrow(RetentionConfigError);
    expect(readFileSync(file(), "utf8")).toBe("{not json");
  });

  test("a file larger than is read of it is refused unchanged", () => {
    const past = 1024 * 1024 + 1;
    writeFileSync(file(), JSON.stringify({ pins: [A] }));
    truncateSync(file(), past);
    expect(() => removePins(root, [A])).toThrow("is larger than the 1 MiB that are read of it");
    expect(statSync(file()).size).toBe(past);
  });

  test("a link out of the harness is refused, and what it points at is unchanged", () => {
    const outside = realpathSync(mkdtempSync(join(tmpdir(), "retention-pins-out-")));
    try {
      const target = join(outside, "retention.json");
      writeFileSync(target, JSON.stringify({ pins: [A] }));
      symlinkSync(target, file());
      expect(() => removePins(root, [A])).toThrow(RetentionConfigError);
      expect(JSON.parse(readFileSync(target, "utf8"))).toEqual({ pins: [A] });
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });
});
