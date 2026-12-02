/**
 * Everything a browser received: every response's headers and body, from before
 * sign-in on, and the frames of every live event stream the page read. For a check
 * that something never reaches the browser, where a read that quietly came back empty
 * would pass for proof.
 */
import type { Response } from "playwright";

export type ReceivedResponse = {
  readonly path: string;
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  /** Undefined if no body could be read; `unread` says whether that is a problem. */
  readonly body: string | undefined;
  /**
   * A live event stream's frames, as the page read them: this response's stream, whole
   * and in order (a stream captured on this path with no response of its own to match is
   * added to the path's last one, kept whole). Undefined when none were captured.
   */
  readonly frames?: string;
};

/** The streams captured on each path: one text per stream, in the order each began. */
export type CapturedStreams = ReadonlyMap<string, readonly string[]>;

/** How long one body gets. The browser may never finish one the page never read. */
const BODY_BOUND_MS = 5_000;

const isStream = (headers: Readonly<Record<string, string>>): boolean =>
  headers["content-type"]?.includes("text/event-stream") === true;

/**
 * Keep what each response brings. A live event stream has no end to wait for, so its
 * body stays unread; its frames come from the page instead (`observeFrames`, the
 * session's `onStreamFrames`), kept per stream (`stream` names one wrapped response), so
 * two streams on one path never interleave, and `received()` folds them in.
 */
export function responseRecorder(): {
  readonly observe: (response: Response) => void;
  readonly observeFrames: (path: string, text: string, stream?: string) => void;
  /** The frames captured so far on one path, every stream whole, or undefined. */
  readonly framesOf: (path: string) => string | undefined;
  /** The streams captured on each path so far. */
  readonly streams: () => CapturedStreams;
  readonly received: () => Promise<readonly ReceivedResponse[]>;
} {
  const pending: Array<Promise<ReceivedResponse>> = [];
  // Per stream, in the order each began.
  const captured = new Map<string, { path: string; text: string }>();
  const streams = (): CapturedStreams => {
    const out = new Map<string, string[]>();
    for (const { path, text } of captured.values()) out.set(path, [...(out.get(path) ?? []), text]);
    return out;
  };
  return {
    observeFrames: (path, text, stream = path) => {
      const at = captured.get(stream);
      captured.set(stream, { path, text: `${at?.text ?? ""}${text}` });
    },
    framesOf: (path) => {
      const texts = streams().get(path);
      return texts === undefined ? undefined : texts.join(STREAM_JOIN);
    },
    streams,
    observe: (response) => {
      pending.push(
        (async () => {
          const headers = await response.allHeaders();
          const body = isStream(headers)
            ? undefined
            : await Promise.race([
                response.text().catch(() => undefined),
                Bun.sleep(BODY_BOUND_MS).then(() => undefined),
              ]);
          return {
            path: new URL(response.url()).pathname,
            status: response.status(),
            headers,
            body,
          };
        })(),
      );
    },
    received: async () => withFrames(await Promise.all(pending), streams()),
  };
}

/** Between two whole streams' texts: a frame boundary, so neither runs into the other. */
const STREAM_JOIN = "\n\n";

/**
 * Each captured stream folded into one event-stream response on its path, in order: a
 * path with more stream responses than captured streams leaves the rest without frames
 * (`unreadResponses` names them), and a captured stream with no response left joins the
 * path's last one.
 */
export function withFrames(
  responses: readonly ReceivedResponse[],
  streams: CapturedStreams,
): readonly ReceivedResponse[] {
  const lastOf = new Map<string, number>();
  responses.forEach((response, i) => {
    if (isStream(response.headers)) lastOf.set(response.path, i);
  });
  const used = new Map<string, number>();
  return responses.map((response, i) => {
    const texts = streams.get(response.path);
    if (!isStream(response.headers) || texts === undefined) return response;
    const n = used.get(response.path) ?? 0;
    const mine = lastOf.get(response.path) === i ? texts.slice(n) : texts.slice(n, n + 1);
    used.set(response.path, n + mine.length);
    return mine.length === 0 ? response : { ...response, frames: mine.join(STREAM_JOIN) };
  });
}

/** Each place a value appears in what was received. */
export function whereReceived(responses: readonly ReceivedResponse[], value: string): string[] {
  const places: string[] = [];
  const add = (place: string): void => {
    if (!places.includes(place)) places.push(place);
  };
  for (const { path, headers, body, frames } of responses) {
    for (const [name, content] of Object.entries(headers)) {
      if (name.includes(value) || content.includes(value)) add(`${name} header of ${path}`);
    }
    if (body?.includes(value) === true) add(`body of ${path}`);
    if (frames?.includes(value) === true) add(`frames of ${path}`);
  }
  return places;
}

/**
 * The responses whose body should have been read and was not. A redirect or an
 * empty answer has none to read. A live event stream is read by its frames: one
 * whose frames were not captured is named.
 */
export function unreadResponses(responses: readonly ReceivedResponse[]): readonly string[] {
  return responses
    .filter(
      ({ status, body, frames }) =>
        body === undefined &&
        frames === undefined &&
        !(status >= 300 && status < 400) &&
        status !== 204,
    )
    .map(({ path, status, headers }) =>
      isStream(headers) ? `a live stream from ${path}` : `${status} from ${path}`,
    );
}
