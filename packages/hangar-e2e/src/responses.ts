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
   * A live event stream's frames, as the page read them: every stream on this path, in
   * order. Undefined when none were captured.
   */
  readonly frames?: string;
};

/** How long one body gets. The browser may never finish one the page never read. */
const BODY_BOUND_MS = 5_000;

const isStream = (headers: Readonly<Record<string, string>>): boolean =>
  headers["content-type"]?.includes("text/event-stream") === true;

/**
 * Keep what each response brings. A live event stream has no end to wait for, so its
 * body stays unread; its frames come from the page instead (`observeFrames`, the
 * session's `onStreamFrames`), and `received()` folds them in by path.
 */
export function responseRecorder(): {
  readonly observe: (response: Response) => void;
  readonly observeFrames: (path: string, text: string) => void;
  /** The frames captured so far on one path, or undefined. */
  readonly framesOf: (path: string) => string | undefined;
  readonly received: () => Promise<readonly ReceivedResponse[]>;
} {
  const pending: Array<Promise<ReceivedResponse>> = [];
  const frames = new Map<string, string>();
  return {
    observeFrames: (path, text) => {
      frames.set(path, `${frames.get(path) ?? ""}${text}`);
    },
    framesOf: (path) => frames.get(path),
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
    received: async () => withFrames(await Promise.all(pending), frames),
  };
}

/** Each event stream's captured frames, folded into its responses by path. */
export function withFrames(
  responses: readonly ReceivedResponse[],
  frames: ReadonlyMap<string, string>,
): readonly ReceivedResponse[] {
  return responses.map((response) => {
    const text = frames.get(response.path);
    return isStream(response.headers) && text !== undefined
      ? { ...response, frames: text }
      : response;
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
