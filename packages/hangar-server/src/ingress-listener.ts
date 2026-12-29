/**
 * Home's ingress listener, following the owner's settings: `follow()` opens it when they
 * name a port, moves it when they name another and closes it when they name none, while Home
 * runs. One ingress serves Home's whole life, so a delivery Home has acknowledged is still
 * settled after its listener closed or moved.
 *
 * - It binds `127.0.0.1` only.
 * - Each request asks which port is wanted before it is answered, so an address its owner took
 *   away serves nothing more, however long Home's next tick takes.
 * - A port another program holds is a warning that names it, and the next `follow()` tries
 *   again.
 */
import { systemAccess, withRequestAccess } from "./access";
import { json } from "./http";
import type { Ingress } from "./ingress";

type Bound = {
  readonly hostname?: string | undefined;
  readonly port?: number | undefined;
  stop(closeActiveConnections?: boolean): Promise<void>;
};

export type IngressAddress = {
  readonly url: string;
  readonly hostname: string;
  readonly port: number;
};

export type IngressListener = {
  /** Open, move or close the listener as the wanted port says; nothing when it already does. */
  follow(): void;
  /** Read back from the bound socket; `undefined` while nothing listens. */
  current(): IngressAddress | undefined;
  /** Close for good, and wait for the deliveries in hand to be settled. */
  stop(): Promise<void>;
};

export type IngressServe = (options: {
  readonly port: number;
  readonly hostname: "127.0.0.1";
  readonly development: false;
  readonly fetch: (req: Request) => Promise<Response>;
}) => Bound;

export function createIngressListener(deps: {
  /** The port the settings want now; `undefined`: none. */
  readonly port: () => number | undefined;
  readonly ingress: Ingress;
  readonly onWarn: (message: string) => void;
  /** `Bun.serve`; injected in tests, which count and hold what is bound. */
  readonly serve?: IngressServe;
}): IngressListener {
  const serve = deps.serve ?? ((options) => Bun.serve(options));
  let bound: Bound | undefined;
  // The port last asked for, never the one the system gave for port 0.
  let asked: number | undefined;
  let warned: number | undefined;
  let stopped = false;

  /** Closes the connections too; what it still waits for never holds the caller. */
  const close = (): Promise<void> => {
    const closing = bound;
    bound = undefined;
    asked = undefined;
    return closing === undefined ? Promise.resolve() : closing.stop(true).catch(() => undefined);
  };

  const follow = (): void => {
    if (stopped) return;
    const wanted = deps.port();
    if (wanted === asked) return;
    void close();
    if (wanted === undefined) return;
    try {
      bound = serve({
        port: wanted,
        hostname: "127.0.0.1",
        development: false,
        fetch: async (req) => {
          if (stopped || deps.port() !== wanted) {
            // After this answer is on its way: closing ends the connections too.
            setTimeout(follow, 0);
            return json({ error: "not found" }, 404);
          }
          return withRequestAccess(systemAccess("ingress"), () => deps.ingress.fetch(req));
        },
      });
      asked = wanted;
      warned = undefined;
    } catch (err) {
      if (warned === wanted) return;
      warned = wanted;
      const why = err instanceof Error ? err.message : String(err);
      deps.onWarn(
        `hangar-server: Home cannot listen for webhooks on 127.0.0.1:${wanted} (${why}). It keeps trying; close what uses that port, or set another \`ingress.port\` in Home's settings and run the same \`crewhaus hangar expose\` command again, which moves the tunnel's rule to it.`,
      );
    }
  };

  return {
    follow,
    current: () =>
      bound === undefined
        ? undefined
        : {
            url: `http://${bound.hostname ?? ""}:${bound.port ?? 0}`,
            hostname: bound.hostname ?? "",
            port: bound.port ?? 0,
          },
    stop: async () => {
      stopped = true;
      await close();
      await deps.ingress.idle();
    },
  };
}
