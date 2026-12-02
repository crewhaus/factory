/**
 * Overview › Where it runs: each sentence has its tone in words and its command, and What
 * you can control names each control a shape cannot use with why. Built with
 * `createElement` only, and embedded.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  TONE_WORDS,
  availabilityModel,
  controlsListModel,
  // @ts-expect-error — hand-written browser JS, typed as text for the embed map
} from "../assets/js/views/availability.js";
import { hangarAssets } from "./index";

const SOURCE = readFileSync(
  join(import.meta.dir, "..", "assets", "js", "views", "availability.js"),
  "utf8",
);

describe("where it runs", () => {
  test("each statement keeps its words, says its tone in words, and its command", () => {
    const rows = availabilityModel({
      statements: [
        { id: "keeps-running", text: "Keeps running when you close Home.", verb: null, tone: "ok" },
        {
          id: "restarts-after-sign-in",
          text: "Restarts after a reboot once you sign in. To start at boot, an administrator can run `loginctl enable-linger sam`.",
          verb: "loginctl enable-linger sam",
          tone: "warn",
        },
        { id: "bad" },
      ],
    });
    expect(rows).toEqual([
      {
        id: "keeps-running",
        text: "Keeps running when you close Home.",
        tone: "ok",
        word: TONE_WORDS.ok,
        verb: null,
      },
      {
        id: "restarts-after-sign-in",
        text: "Restarts after a reboot once you sign in. To start at boot, an administrator can run `loginctl enable-linger sam`.",
        tone: "warn",
        word: TONE_WORDS.warn,
        verb: "loginctl enable-linger sam",
      },
    ]);
  });

  test("what you can control: each control the shape cannot use says why", () => {
    const rows = controlsListModel({
      capabilities: {
        "runs.retry": { supported: false, reason: "No.", verb: null },
        "schedule.catchUp": { supported: true },
        "runs.dedupeAcrossRestart": { supported: "unknown", reason: "Not checked." },
      },
    });
    expect(rows.map((r: { key: string; supported: string }) => [r.key, r.supported])).toEqual([
      ["runs.retry", "no"],
      ["schedule.catchUp", "yes"],
      ["runs.dedupeAcrossRestart", "unknown"],
    ]);
    expect(rows[0].reason).toBe("No.");
  });

  test("built with createElement only, labelled, and embedded", () => {
    for (const banned of ["innerHTML", "outerHTML", "insertAdjacentHTML", "document.write"]) {
      expect(SOURCE.includes(banned)).toBe(false);
    }
    expect(SOURCE).toContain('"aria-labelledby": "where-it-runs"');
    expect(Object.keys(hangarAssets)).toContain("/assets/js/views/availability.js");
  });
});
