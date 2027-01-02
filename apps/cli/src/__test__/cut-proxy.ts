/**
 * Something in front of a Home that passes a request on, reads Home's whole answer, and then
 * hands on all of it, half of its body, or nothing: what a command sees when the connection
 * ends after Home did what it was asked.
 */
import { type AddressInfo, createServer } from "node:net";

/** What becomes of an answer on its way back. */
export type Passing = "all" | "half" | "nothing";

/** A request that reached Home, and how Home answered it. */
export type PassedOn = {
  readonly method: string;
  readonly path: string;
  readonly key: string | null;
  readonly status: number;
  readonly replayed: boolean;
};

export type CutProxy = {
  readonly origin: string;
  readonly seen: readonly PassedOn[];
  stop(): Promise<void>;
};

/** Listen on loopback in front of the Home at `target`; `passing` decides per path. */
export async function cutProxy(
  target: string,
  passing: (path: string) => Passing,
): Promise<CutProxy> {
  const seen: PassedOn[] = [];
  const server = createServer((socket) => {
    let got = Buffer.alloc(0);
    socket.on("error", () => undefined);
    socket.on("data", async (data) => {
      got = Buffer.concat([got, data as Buffer]);
      const end = got.indexOf("\r\n\r\n");
      if (end === -1) return;
      const [first = "", ...lines] = got.subarray(0, end).toString("latin1").split("\r\n");
      const headers = new Headers();
      for (const line of lines) {
        const at = line.indexOf(":");
        headers.append(line.slice(0, at), line.slice(at + 1).trim());
      }
      const body = got.subarray(end + 4);
      if (body.length < Number(headers.get("content-length") ?? 0)) return;
      const [method = "", path = ""] = first.split(" ");
      for (const name of ["host", "connection", "content-length", "accept-encoding"]) {
        headers.delete(name);
      }
      const answer = await fetch(`${target}${path}`, {
        method,
        headers,
        redirect: "manual",
        ...(body.length > 0 ? { body: new Uint8Array(body) } : {}),
      });
      const whole = Buffer.from(await answer.arrayBuffer());
      seen.push({
        method,
        path,
        key: headers.get("idempotency-key"),
        status: answer.status,
        replayed: answer.headers.get("idempotent-replayed") === "true",
      });
      const how = passing(path);
      if (how === "nothing") {
        socket.end();
        return;
      }
      for (const name of ["content-length", "content-encoding", "transfer-encoding"]) {
        answer.headers.delete(name);
      }
      answer.headers.set("content-length", String(whole.length));
      answer.headers.set("connection", "close");
      const head = [...answer.headers].map(([name, value]) => `${name}: ${value}`);
      socket.write(`HTTP/1.1 ${answer.status} X\r\n${head.join("\r\n")}\r\n\r\n`);
      socket.end(how === "all" ? whole : whole.subarray(0, Math.floor(whole.length / 2)));
    });
  });
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  return {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    seen,
    stop: () => new Promise((stopped) => server.close(() => stopped())),
  };
}
