/**
 * A browser session over the console, and the one file that knows how sign-in
 * works. A session fails on anything that broke along the way, so a journey can
 * never pass over a page that errored: a console error, a page error, a CSP
 * violation, a failed asset, any 5xx, or the script-execution sentinel.
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Browser, BrowserContext, Page, Response } from "playwright";
import { settle, trackInFlight } from "./settle";

/** All a session reads from a Home. `session-self-test` aims it at its own server. */
export type HomeAddress = {
  readonly url: string;
  readonly bootPath: string;
  readonly token: string;
};

export type SessionFailureKind =
  | "console-error"
  | "page-error"
  | "csp-violation"
  | "failed-asset"
  | "server-error"
  | "sentinel";

export type SessionFailure = {
  readonly kind: SessionFailureKind;
  readonly route: string;
  readonly reason: string;
};

export type OpenSessionOptions = {
  /** Names the trace file on failure. */
  readonly label?: string;
  readonly viewport?: { readonly width: number; readonly height: number };
  readonly reducedMotion?: "reduce" | "no-preference";
  /** The console theme, set before the app reads it. */
  readonly theme?: "dark" | "light";
  /** Sees every response from before sign-in, which a listener added later would miss. */
  readonly onResponse?: (response: Response) => void;
  /**
   * Sees the frames of every live event stream a page of this session reads, from before
   * sign-in on: each page's `fetch` is wrapped so each `text/event-stream` body is passed
   * on as it is read, chunk by chunk, with its path and `stream`, a name for that one
   * response unique in the session. The console opens every stream through `fetch`.
   */
  readonly onStreamFrames?: (path: string, text: string, stream: string) => void;
  /**
   * Statuses this journey answers itself with `page.route` (a refusal, a
   * conflict), or has Home answer by what it types, each for one exact path. The browser logs "Failed to load
   * resource" for them, and that line is the journey's own doing, so it is
   * excused for that path and that status only. A 4xx only: a 5xx is always
   * a failure, whoever produced it.
   */
  readonly expectedStatuses?: readonly ExpectedStatus[];
  /**
   * Join through an invite link instead of the boot link: the session opens the link,
   * types `name` on the join screen and joins as the member the invite makes.
   */
  readonly invite?: { readonly link: string; readonly name: string };
};

export type ExpectedStatus = { readonly pathname: string; readonly status: number };

export type Session = {
  readonly page: Page;
  readonly context: BrowserContext;
  failures(): readonly SessionFailure[];
  /** Requests and JS modules seen since the session opened. Report only. */
  counts(): { readonly requests: number; readonly jsModules: number };
  /**
   * Go to a hash route and wait for it to settle. A route the page is on already is not
   * drawn again; `freshVisit` in `journeys/a11y-states.ts` does that.
   */
  visit(route: string): Promise<void>;
  /** Throw, naming every failure with its route and reason, if there are any. */
  assertClean(): void;
  /**
   * Close it. A trace is written if the session recorded a failure or `trace` is
   * `"keep"`. A self-test, whose planted failures are the point, passes `"discard"`.
   */
  close(opts?: { readonly trace?: "keep" | "discard" }): Promise<void>;
};

let browser: Promise<Browser> | undefined;

/** One browser per process, launched on first use. */
export function sharedBrowser(): Promise<Browser> {
  browser ??= (async () => {
    const { chromium } = await import("playwright");
    return chromium.launch();
  })();
  return browser;
}

/** Close the shared browser. The suite calls this when it ends. */
export async function closeSharedBrowser(): Promise<void> {
  if (browser === undefined) return;
  const running = browser;
  browser = undefined;
  await (await running).close();
}

/**
 * Whether a console error is a failure, and why. One thing is not: the
 * browser's "Failed to load resource" for an `/api/*` 404, because 404 is how
 * the client learns something is absent, and absence is not an error. Nor is
 * that line for a status the journey answered itself (`expected`), on exactly
 * that path. Anything else is, including a 404 for an asset and any other
 * status from the API.
 */
export function consoleErrorReason(
  text: string,
  locationUrl: string,
  expected: readonly ExpectedStatus[] = [],
): string | null {
  let pathname = "";
  try {
    pathname = new URL(locationUrl).pathname;
  } catch {
    // No usable location: nothing to excuse it with.
  }
  const failedLoad = text.startsWith("Failed to load resource");
  const isApi404 = failedLoad && text.includes("status of 404") && pathname.startsWith("/api/");
  const isExpected =
    failedLoad &&
    pathname !== "" &&
    expected.some(
      (e) =>
        e.status >= 400 &&
        e.status < 500 &&
        e.pathname === pathname &&
        text.includes(`status of ${e.status}`),
    );
  return isApi404 || isExpected ? null : `${text} (${locationUrl})`;
}

const spentBootPaths = new WeakSet<object>();

/**
 * The path that signs a new session in: a single-use boot link, which redirects to a
 * one-time code the console trades for a session of its own. `bootPath` is one link
 * minted at boot (empty when there is none), so the first session on a Home spends it
 * and any later one mints its own with Home's key, from loopback, as the CLI does.
 */
export async function signInPath(home: HomeAddress): Promise<string> {
  if (!spentBootPaths.has(home) && home.bootPath !== "") {
    spentBootPaths.add(home);
    return home.bootPath;
  }
  const res = await fetch(`${home.url}/api/boot-ticket`, {
    method: "POST",
    headers: { authorization: `Bearer ${home.token}` },
    keepalive: false,
  });
  if (!res.ok) throw new Error(`minting a sign-in ticket answered ${res.status}`);
  return ((await res.json()) as { bootPath: string }).bootPath;
}

let traceCounter = 0;

/** How long Home may take to answer a join, the browser's key making before the request included. */
const JOIN_ANSWER_MS = 30_000;
/**
 * How long the join screen may stay after Home accepts: the page opens the sealed session,
 * keeps the device key and draws the console.
 */
const JOIN_SCREEN_LEAVES_MS = 10_000;

/** A refusal's own words, read from a non-200 answer: never the request, never a 200's body. */
export async function refusalWords(response: Response): Promise<string> {
  try {
    const body = (await response.json()) as Record<string, unknown>;
    const error =
      typeof body["error"] === "object" && body["error"] !== null ? body["error"] : body;
    const { code, reason, message } = error as Record<string, unknown>;
    return JSON.stringify({ code, reason, message });
  } catch {
    return "(no JSON body)";
  }
}

/**
 * Join from an invite in `page`: the join is decided by Home's answer to the accept, then by
 * the join screen leaving. On failure the error names that answer's status (and a refusal's
 * code, reason and message), the trace is kept as a failing session's is, and the context
 * is closed, since no session exists yet to close it.
 */
export async function joinFromInvite(
  page: Page,
  context: BrowserContext,
  invite: { readonly link: string; readonly name: string },
  label: string | undefined,
): Promise<void> {
  try {
    await page.goto(invite.link);
    const joining = page.getByRole("heading", { name: "Join Home" });
    await joining.waitFor({ timeout: 10_000 });
    await page.getByLabel("Your name").fill(invite.name);
    const answered = page.waitForResponse(
      (r) =>
        r.request().method() === "POST" &&
        new URL(r.url()).pathname === "/api/v1/auth/accept-invite",
      { timeout: JOIN_ANSWER_MS },
    );
    const clicked = Date.now();
    await page.getByRole("button", { name: "Join Home" }).click();
    const response = await answered.catch((err: unknown) => {
      throw new Error(
        `the join: Home did not answer accept-invite in ${Date.now() - clicked} ms (${String(err)})`,
      );
    });
    const took = Date.now() - clicked;
    if (response.status() !== 200) {
      throw new Error(
        `the join: accept-invite answered ${response.status()} in ${took} ms: ${await refusalWords(response)}`,
      );
    }
    await joining.waitFor({ state: "detached", timeout: JOIN_SCREEN_LEAVES_MS }).catch(() => {
      throw new Error(
        `the join: accept-invite answered 200 in ${took} ms, and the join screen was still up ${JOIN_SCREEN_LEAVES_MS} ms later`,
      );
    });
  } catch (error) {
    const artifacts = process.env["HANGAR_E2E_ARTIFACTS"];
    if (artifacts !== undefined && artifacts !== "") {
      mkdirSync(artifacts, { recursive: true });
      traceCounter += 1;
      const name = `${label ?? "session"}-join-${traceCounter}.trace.zip`;
      await context.tracing.stop({ path: join(artifacts, name) }).catch(() => undefined);
    }
    await context.close().catch(() => undefined);
    throw error;
  }
}

/** Open a context, sign in through the real boot path (or join from an invite), and wait for it to settle. */
export async function openSession(
  home: HomeAddress,
  opts: OpenSessionOptions = {},
): Promise<Session> {
  const context = await (await sharedBrowser()).newContext({
    ...(opts.viewport !== undefined ? { viewport: opts.viewport } : {}),
    ...(opts.reducedMotion !== undefined ? { reducedMotion: opts.reducedMotion } : {}),
  });
  await context.tracing.start({ snapshots: true, screenshots: false });

  const failures: SessionFailure[] = [];
  let route = "sign-in";
  let closing = false;
  let requests = 0;
  let jsModules = 0;
  const record = (kind: SessionFailureKind, reason: string): void => {
    failures.push({ kind, route, reason });
  };

  await context.exposeBinding("__e2eReportCsp", (_source, reason: string) => {
    record("csp-violation", reason);
  });
  await context.exposeBinding("__e2eReportSentinel", (_source, value: string) => {
    record("sentinel", `globalThis.__e2eSentinel was set to ${value}`);
  });
  await context.addInitScript(() => {
    const report = globalThis as unknown as {
      __e2eReportCsp(reason: string): void;
      __e2eReportSentinel(value: string): void;
    };
    globalThis.addEventListener("securitypolicyviolation", (event) => {
      const violation = event as SecurityPolicyViolationEvent;
      report.__e2eReportCsp(
        `${violation.effectiveDirective} blocked ${violation.blockedURI || "inline content"}`,
      );
    });
    let sentinel: unknown;
    Object.defineProperty(globalThis, "__e2eSentinel", {
      configurable: true,
      get: () => sentinel,
      set: (value: unknown) => {
        sentinel = value;
        report.__e2eReportSentinel(String(value));
      },
    });
  });
  if (opts.onStreamFrames !== undefined) {
    const onFrames = opts.onStreamFrames;
    await context.exposeBinding(
      "__e2eStreamFrames",
      (_source, path: string, stream: string, text: string) => {
        onFrames(path, text, stream);
      },
    );
    await context.addInitScript(() => {
      const report = globalThis as unknown as {
        __e2eStreamFrames(path: string, stream: string, text: string): Promise<void>;
      };
      // One name per wrapped response: this document's own, then a count.
      const documentTag = `${Date.now().toString(36)}.${Math.random().toString(36).slice(2)}`;
      let streams = 0;
      const original = globalThis.fetch.bind(globalThis);
      const wrapper = async (...args: Parameters<typeof fetch>): Promise<globalThis.Response> => {
        const res = await original(...args);
        const type = res.headers.get("content-type") ?? "";
        if (!type.includes("text/event-stream") || res.body === null) return res;
        const path = new URL(res.url, globalThis.location.href).pathname;
        streams += 1;
        const stream = `${documentTag}#${streams}`;
        const source = res.body.getReader();
        const decoder = new TextDecoder();
        // What the page reads passes through as it is, and each chunk is reported once.
        const body = new ReadableStream<Uint8Array>({
          async pull(controller) {
            const chunk = await source.read();
            if (chunk.done) {
              const tail = decoder.decode();
              if (tail !== "") void report.__e2eStreamFrames(path, stream, tail);
              controller.close();
              return;
            }
            const text = decoder.decode(chunk.value, { stream: true });
            if (text !== "") void report.__e2eStreamFrames(path, stream, text);
            controller.enqueue(chunk.value);
          },
          cancel(reason) {
            return source.cancel(reason);
          },
        });
        const wrapped = new Response(body, {
          status: res.status,
          statusText: res.statusText,
          headers: res.headers,
        });
        Object.defineProperty(wrapped, "url", { value: res.url });
        return wrapped;
      };
      globalThis.fetch = Object.assign(wrapper, { preconnect: globalThis.fetch.preconnect });
    });
  }
  if (opts.theme !== undefined) {
    await context.addInitScript((theme) => {
      try {
        localStorage.setItem("hangar.theme", theme);
      } catch {
        // A page with no storage has no theme to set.
      }
    }, opts.theme);
  }

  const page = await context.newPage();
  trackInFlight(page);
  if (opts.onResponse !== undefined) page.on("response", opts.onResponse);
  page.on("request", (request) => {
    requests += 1;
    if (request.resourceType() === "script") jsModules += 1;
  });
  page.on("console", (message) => {
    if (message.type() !== "error") return;
    const reason = consoleErrorReason(
      message.text(),
      message.location().url,
      opts.expectedStatuses ?? [],
    );
    if (reason !== null) record("console-error", reason);
  });
  page.on("pageerror", (error) => {
    record("page-error", error.message);
  });
  page.on("response", (response) => {
    const { pathname } = new URL(response.url());
    const status = response.status();
    if (status >= 500) record("server-error", `${status} from ${pathname}`);
    // A 304 is an asset the browser already holds, revalidated: not a failure.
    else if (pathname.startsWith("/assets/") && (status < 200 || status >= 300) && status !== 304) {
      record("failed-asset", `${status} from ${pathname}`);
    }
  });
  page.on("requestfailed", (request) => {
    if (closing) return;
    const { pathname } = new URL(request.url());
    if (pathname.startsWith("/assets/")) {
      record("failed-asset", `${pathname} failed: ${request.failure()?.errorText ?? "unknown"}`);
    }
  });

  if (opts.invite === undefined) {
    await page.goto(`${home.url}${await signInPath(home)}`);
  } else {
    route = "join";
    await joinFromInvite(page, context, opts.invite, opts.label);
  }
  await settle(page, route);

  const session: Session = {
    page,
    context,
    failures: () => [...failures],
    counts: () => ({ requests, jsModules }),
    visit: async (next) => {
      route = next;
      await page.evaluate((hash) => {
        globalThis.location.hash = hash;
      }, next);
      await settle(page, next);
    },
    assertClean: () => {
      if (failures.length === 0) return;
      const lines = failures.map((f) => `  ${f.kind} on ${f.route}: ${f.reason}`);
      throw new Error(`the session broke:\n${lines.join("\n")}`);
    },
    close: async (closeOpts = {}) => {
      if (closing) return;
      closing = true;
      const artifacts = process.env["HANGAR_E2E_ARTIFACTS"];
      const wanted =
        closeOpts.trace === "keep" || (closeOpts.trace !== "discard" && failures.length > 0);
      if (wanted && artifacts !== undefined && artifacts !== "") {
        mkdirSync(artifacts, { recursive: true });
        traceCounter += 1;
        const name = `${opts.label ?? "session"}-${traceCounter}.trace.zip`;
        await context.tracing.stop({ path: join(artifacts, name) });
      } else {
        await context.tracing.stop();
      }
      await context.close();
    },
  };
  return session;
}

/**
 * A page outside `openSession`: nothing is watching it. For the two places where
 * a console error is the designed behaviour, a 401 and a spent boot ticket.
 */
export async function openPlainPage(): Promise<{
  readonly page: Page;
  close(): Promise<void>;
}> {
  const context = await (await sharedBrowser()).newContext();
  const page = await context.newPage();
  return {
    page,
    close: async () => {
      await context.close();
    },
  };
}
