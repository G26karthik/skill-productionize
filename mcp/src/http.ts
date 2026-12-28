import { createServer, request as httpRequest, type Server } from "node:http";
import { type AddressInfo, connect, createServer as createTcp } from "node:net";

export interface Call {
  method: string;
  path: string;
  headers?: Record<string, string> | undefined;
  body?: string | undefined;
}
export interface Reply {
  status: number;
  body: string;
  ms: number;
}

/** One request to the application on this machine. Null when it gave no answer in time or cut the connection. */
export function send(port: number, call: Call, timeoutMs: number): Promise<Reply | null> {
  const began = Date.now();
  return new Promise((resolve) => {
    const request = httpRequest({ host: "127.0.0.1", port, method: call.method, path: call.path, agent: false, headers: { ...(call.body !== undefined && { "content-type": "application/json", "content-length": String(Buffer.byteLength(call.body)) }), ...call.headers } }, (response) => {
      let body = "";
      response.on("data", (chunk) => body.length < 1_000_000 && (body += chunk));
      response.on("end", () => finish({ status: response.statusCode ?? 0, body, ms: Date.now() - began }));
      response.on("error", () => finish(null));
    });
    const timer = setTimeout(() => finish(null), timeoutMs);
    const finish = (reply: Reply | null) => {
      clearTimeout(timer);
      resolve(reply);
      request.destroy();
    };
    request.on("error", () => finish(null));
    request.end(call.body);
  });
}

const head = (call: Call, port: number, length: number) =>
  `${call.method} ${call.path} HTTP/1.1\r\nhost: 127.0.0.1:${port}\r\n${Object.entries({ "content-type": "application/json", ...call.headers }).map(([name, value]) => `${name}: ${value}\r\n`).join("")}content-length: ${length}\r\nconnection: close\r\n\r\n`;

/** Sends a request in two parts, with something happening in between. Gives the status of the answer, or null. */
export function sendInHalves(port: number, call: Call, between: () => Promise<void>, timeoutMs: number): Promise<number | null> {
  return new Promise((resolve) => {
    const body = Buffer.from(call.body ?? "");
    const socket = connect(port, "127.0.0.1");
    let answer = "";
    const finish = () => {
      clearTimeout(timer);
      socket.destroy();
      resolve(Number(/^HTTP\/1\.\d (\d{3})/.exec(answer)?.[1]) || null);
    };
    const timer = setTimeout(finish, timeoutMs);
    socket.on("data", (chunk) => (answer += chunk));
    socket.on("error", finish);
    socket.on("close", finish);
    socket.on("connect", () => {
      const half = Math.floor(body.length / 2);
      socket.write(head(call, port, body.length));
      socket.write(body.subarray(0, half));
      void between().then(() => socket.writable && socket.write(body.subarray(half)));
    });
  });
}

/** Sends a very large body and gives the number of bytes that the application took before it answered or hung up. */
export function flood(port: number, call: Call, bytes: number, timeoutMs: number): Promise<number> {
  return new Promise((resolve) => {
    const socket = connect(port, "127.0.0.1");
    const piece = Buffer.alloc(256 * 1024, "a");
    let sent = 0;
    const finish = () => {
      clearTimeout(timer);
      socket.destroy();
      resolve(Math.max(0, sent - socket.writableLength));
    };
    const timer = setTimeout(finish, timeoutMs);
    socket.on("data", finish);
    socket.on("error", finish);
    socket.on("close", finish);
    const more = () => {
      while (sent < bytes) {
        sent += piece.length;
        if (!socket.write(piece)) return void socket.once("drain", more);
      }
      setTimeout(finish, 500); // all of it was taken
    };
    socket.on("connect", () => {
      socket.write(head(call, port, bytes + 9));
      socket.write('{"pad":"');
      more();
    });
  });
}

export async function freePort(): Promise<number> {
  const server = createTcp();
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address() as AddressInfo;
  await new Promise((done) => server.close(done));
  return port;
}

/** Stands in for the services the application calls. It can answer, fail or hang. */
export class Stub {
  mode: "answer" | "fail" | "hang" | "slow" = "answer";
  calls = 0;
  /** Idempotency keys that came with the calls. Undefined for a call without one. */
  keys: (string | undefined)[] = [];
  readonly #server: Server;
  port = 0;

  constructor(status: number, body: string) {
    this.#server = createServer((request, response) => {
      this.calls++;
      this.keys.push(request.headers["idempotency-key"] as string | undefined);
      request.resume();
      if (this.mode === "hang") return;
      const fail = this.mode === "fail";
      const answer = () => response.writeHead(fail ? 503 : status, { "content-type": "application/json" }).end(fail ? '{"error":"unavailable"}' : body);
      if (this.mode === "slow") setTimeout(answer, 400);
      else answer();
    });
  }

  async open(): Promise<this> {
    await new Promise<void>((done) => this.#server.listen(0, "127.0.0.1", done));
    this.port = (this.#server.address() as AddressInfo).port;
    return this;
  }

  async close(): Promise<void> {
    this.#server.closeAllConnections();
    await new Promise((done) => this.#server.close(done));
  }
}
