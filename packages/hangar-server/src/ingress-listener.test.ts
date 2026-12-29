import { afterEach, describe, expect, test } from "bun:test";
import type { Ingress } from "./ingress";
import { type IngressServe, createIngressListener } from "./ingress-listener";

const open: Array<{ stop(): Promise<void> }> = [];
afterEach(async () => {
  for (const listener of open.splice(0)) await listener.stop();
});

const HOOK = "/hooks/health";
const answers: Ingress = {
  fetch: async () => new Response("home"),
  idle: async () => undefined,
};

function listener(ingress: Ingress = answers) {
  const wanted: { port: number | undefined } = { port: undefined };
  const asked: Parameters<IngressServe>[0][] = [];
  const warnings: string[] = [];
  const made = createIngressListener({
    port: () => wanted.port,
    ingress,
    onWarn: (message) => warnings.push(message),
    serve: (options) => {
      asked.push(options);
      return Bun.serve(options);
    },
  });
  open.push(made);
  return { made, wanted, asked, warnings };
}

const refuses = (url: string) =>
  fetch(url).then(
    () => false,
    () => true,
  );

describe("the listener follows the wanted port", () => {
  test("it opens, stays, moves and closes, on 127.0.0.1 only", async () => {
    const { made, wanted, asked } = listener();
    made.follow();
    expect(asked).toEqual([]);
    expect(made.current()).toBeUndefined();

    // Port 0: the system gives one, and following again binds nothing.
    wanted.port = 0;
    made.follow();
    made.follow();
    expect(asked.map(({ port, hostname }) => [port, hostname])).toEqual([[0, "127.0.0.1"]]);
    const first = made.current();
    if (first === undefined) throw new Error("not open");
    expect(first).toMatchObject({ hostname: "127.0.0.1" });
    expect(await (await fetch(`${first.url}${HOOK}`)).text()).toBe("home");

    // Another port: one the system says is free.
    const probe = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
    const other = probe.port as number;
    await probe.stop(true);
    wanted.port = other;
    made.follow();
    expect(made.current()?.port).toBe(other);
    expect(await refuses(`${first.url}${HOOK}`)).toBe(true);

    wanted.port = undefined;
    made.follow();
    expect(made.current()).toBeUndefined();
    expect(await refuses(`http://127.0.0.1:${other}${HOOK}`)).toBe(true);
    expect(asked.every(({ hostname }) => hostname === "127.0.0.1")).toBe(true);
  });

  test("a port in use is said once and never thrown, and taken once it is free", async () => {
    const holder = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => new Response("other"),
    });
    const { made, wanted, warnings } = listener();
    wanted.port = holder.port;
    try {
      made.follow();
      made.follow();
      expect(made.current()).toBeUndefined();
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain(`127.0.0.1:${holder.port}`);
    } finally {
      await holder.stop(true);
    }
    made.follow();
    expect(made.current()?.port).toBe(wanted.port as number);
    expect(warnings).toHaveLength(1);
  });

  test("closing waits for no request in hand; stopping waits until the ingress is idle", async () => {
    let arrived: () => void = () => undefined;
    const inHand = new Promise<void>((resolve) => {
      arrived = resolve;
    });
    let settle: () => void = () => undefined;
    const settled = new Promise<void>((resolve) => {
      settle = resolve;
    });
    let idle = false;
    const { made, wanted } = listener({
      fetch: async () => {
        arrived();
        await settled;
        return new Response("late");
      },
      idle: async () => {
        await settled;
        idle = true;
      },
    });
    wanted.port = 0;
    made.follow();
    const lost = refuses(`${made.current()?.url}${HOOK}`);
    await inHand;
    wanted.port = undefined;
    made.follow();
    // Closed at once, with the request still in hand.
    expect(made.current()).toBeUndefined();
    expect(await lost).toBe(true);
    const stopped = made.stop();
    expect(idle).toBe(false);
    settle();
    await stopped;
    expect(idle).toBe(true);
    // Stopped is for good.
    wanted.port = 0;
    made.follow();
    expect(made.current()).toBeUndefined();
  });
});
