import { describe, expect, test } from "bun:test";
import {
  type ReceivedResponse,
  responseRecorder,
  unreadResponses,
  whereReceived,
  withFrames,
} from "../responses";

const response = (over: Partial<ReceivedResponse>): ReceivedResponse => ({
  path: "/api/harnesses",
  status: 200,
  headers: { "content-type": "application/json" },
  body: "{}",
  ...over,
});

describe("whereReceived", () => {
  test("finds a value in a body, a header's value and a header's name, naming each", () => {
    const found = whereReceived(
      [
        response({ body: '{"key":"needle"}' }),
        response({ path: "/", headers: { "x-echo": "a needle here" }, body: "<html>" }),
        response({ path: "/assets/a.js", headers: { "x-needle": "1" }, body: "" }),
      ],
      "needle",
    );
    expect(found).toEqual([
      "body of /api/harnesses",
      "x-echo header of /",
      "x-needle header of /assets/a.js",
    ]);
  });

  test("a value nowhere is nowhere", () => {
    expect(whereReceived([response({}), response({ body: undefined })], "needle")).toEqual([]);
  });
});

describe("unreadResponses", () => {
  test("a body that should have come and did not is named", () => {
    expect(unreadResponses([response({ body: undefined })])).toEqual(["200 from /api/harnesses"]);
    expect(unreadResponses([response({ status: 404, body: undefined })])).toEqual([
      "404 from /api/harnesses",
    ]);
  });

  test("a redirect, an empty answer and a read body are fine", () => {
    expect(
      unreadResponses([
        response({ status: 302, body: undefined }),
        response({ status: 204, body: undefined }),
        response({}),
      ]),
    ).toEqual([]);
  });

  test("a live event stream whose frames were not captured is named; one whose frames were is read", () => {
    const stream = response({ headers: { "content-type": "text/event-stream" }, body: undefined });
    expect(unreadResponses([stream])).toEqual(["a live stream from /api/harnesses"]);
    const read = withFrames([stream], new Map([["/api/harnesses", ": open\n\n"]]));
    expect(read[0]?.frames).toBe(": open\n\n");
    expect(unreadResponses(read)).toEqual([]);
  });
});

describe("a live stream's frames", () => {
  const KEY = ["thz", "e2e", "planted00000000"].join("_");
  const fleetStream = response({
    path: "/api/v1/events",
    headers: { "content-type": "text/event-stream" },
    body: undefined,
  });

  test("a key planted in a fleet frame is found, as frames of its path", () => {
    const frame = `id: c1\nevent: harness.changed\ndata: {"note":"${KEY}"}\n\n`;
    const received = withFrames([fleetStream], new Map([["/api/v1/events", `: open\n\n${frame}`]]));
    expect(whereReceived(received, KEY)).toEqual(["frames of /api/v1/events"]);
    expect(whereReceived(received, "absent-value")).toEqual([]);
  });

  test("the recorder folds what the page read into the stream's response, chunk by chunk", async () => {
    const recorder = responseRecorder();
    recorder.observeFrames("/api/v1/events", ": open\n\nid: c1\nevent: x\nda");
    recorder.observeFrames("/api/v1/events", `ta: {"k":"${KEY}"}\n\n`);
    expect(recorder.framesOf("/api/v1/events")).toContain(`data: {"k":"${KEY}"}`);
    expect(recorder.framesOf("/api/other")).toBeUndefined();
    // A frame is folded only into an event stream's response, never another body.
    const plain = withFrames(
      [response({ path: "/api/v1/events" })],
      new Map([["/api/v1/events", KEY]]),
    );
    expect(plain[0]?.frames).toBeUndefined();
  });
});
