// node:http in front of bot.fetch. Other runtimes take bot.fetch as it is
// (Bun.serve({ fetch: bot.fetch }), Deno.serve(bot.fetch), a worker's fetch).
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import type { Bot } from "./bot.js";

export function toNodeListener(bot: Pick<Bot, "fetch">): (req: IncomingMessage, res: ServerResponse) => void {
  return (req, res) => {
    void respond(bot, req, res);
  };
}

async function respond(bot: Pick<Bot, "fetch">, req: IncomingMessage, res: ServerResponse): Promise<void> {
  // Kolta closing the connection is how Stop arrives (§5.3): it becomes the request's signal.
  const disconnect = new AbortController();
  res.once("close", () => {
    if (!res.writableFinished) disconnect.abort();
  });

  let response: Response;
  try {
    const headers = new Headers();
    // Every value as received: a header sent twice must stay visible to the signature check (§4).
    for (const [name, values] of Object.entries(req.headersDistinct)) for (const value of values ?? []) headers.append(name, value);
    const method = req.method ?? "GET";
    const hasBody = method !== "GET" && method !== "HEAD";
    response = await bot.fetch(
      new Request(new URL(req.url ?? "/", "http://localhost"), {
        method,
        headers,
        signal: disconnect.signal,
        // Node's Readable.toWeb is typed with node:stream/web's ReadableStream, which is the global one at runtime.
        ...(hasBody && { body: Readable.toWeb(req) as unknown as ReadableStream<Uint8Array>, duplex: "half" }),
      }),
    );
  } catch (error) {
    // bot.fetch answers its own failures; this is a request node could not turn into a Request.
    console.error("kolta bot (node):", error);
    response = new Response(null, { status: 400 });
  }

  if (res.destroyed) {
    await response.body?.cancel();
    return;
  }
  res.writeHead(response.status, Object.fromEntries(response.headers));
  if (response.body === null) {
    res.end();
    return;
  }
  res.flushHeaders();
  try {
    await pipeline(Readable.fromWeb(response.body as unknown as NodeReadableStream<Uint8Array>), res);
  } catch {
    // The client went away mid-answer. pipeline destroyed the source, which cancels the body and aborts the run.
  }
}

export interface ServeOptions {
  port: number;
  /** Only this path reaches the bot; anything else is 404. Default "/". */
  path?: string;
  host?: string;
}

/** A node:http server for the bot, listening. Wait for its "listening" event to read the port. */
export function serve(bot: Pick<Bot, "fetch">, options: ServeOptions): Server {
  const listener = toNodeListener(bot);
  const path = options.path ?? "/";
  const server = createServer((req, res) => {
    if (new URL(req.url ?? "/", "http://localhost").pathname !== path) {
      res.writeHead(404).end();
      return;
    }
    listener(req, res);
  });
  server.listen(options.port, options.host);
  return server;
}
