import { once } from "node:events";
import { chmod } from "node:fs/promises";
import { createServer as createHttpServer, type IncomingMessage } from "node:http";
import { join } from "node:path";

import {
  localhostOriginValidation,
  type NodeIncomingMessageLike,
  toNodeHandler,
} from "@modelcontextprotocol/node";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { StdioServerTransport, serveStdio } from "@modelcontextprotocol/server/stdio";

import { Broker } from "./broker.ts";
import { Client } from "./client.ts";
import { getDirectory, readConfig } from "./config.ts";
import { ipcEndpoint, prepareUnixSocket } from "./ipc.ts";
import { createServer } from "./server.ts";

const terminationSignals =
  process.platform === "win32" ? ["SIGINT", "SIGTERM"] : ["SIGHUP", "SIGINT", "SIGTERM"];

function prepareMcpRequest(req: IncomingMessage): req is IncomingMessage & NodeIncomingMessageLike {
  if (!req.method || !req.url) return false;
  const target = URL.parse(req.url, `http://${req.headers.host}`);
  if (target?.pathname !== "/mcp") return false;
  // The Node adapter reconstructs the URL from Host and an origin-form target.
  req.headers.host = target.host;
  req.url = target.pathname + target.search;
  return true;
}

async function listenHttp(broker: Broker) {
  const directory = getDirectory();
  const endpoint =
    process.platform === "win32" ? `${ipcEndpoint(directory)}-mcp` : join(directory, "mcp.sock");
  if (process.platform !== "win32") await prepareUnixSocket(endpoint);

  await using resources = new AsyncDisposableStack();
  const handler = createMcpHandler(() => createServer(broker, "http"));
  resources.defer(() => handler.close());
  const serve = toNodeHandler(handler);
  const validateOrigin = localhostOriginValidation();
  const server = createHttpServer((req, res) => {
    if (!validateOrigin(req, res)) return;
    if (!prepareMcpRequest(req)) {
      res.writeHead(404).end();
      return;
    }
    void serve(req, res).catch((error: Error) => res.destroy(error));
  });
  await once(server.listen(endpoint), "listening");
  resources.defer(() => {
    const closed = server[Symbol.asyncDispose]();
    server.closeAllConnections();
    return closed;
  });
  if (process.platform !== "win32") await chmod(endpoint, 0o600);
  return resources.move();
}

export async function serve(): Promise<void> {
  const config = await readConfig();
  const broker = config.connect ? undefined : new Broker(getDirectory());
  const client = new Client(config, {
    onClose: (error) => console.error(error.message),
  });
  let stop: (() => void) | undefined;
  const stopped = new Promise<void>((resolve) => {
    stop = resolve;
  });
  const requestStop = (): void => stop?.();

  for (const signal of terminationSignals) {
    process.once(signal, requestStop);
  }

  try {
    if (!broker) {
      client.start(true);
      await stopped;
      return;
    }
    await broker.start();
    await client.connect();
    await using _http = config.http ? await listenHttp(broker) : undefined;
    const output = process.stdout;
    const transport = new StdioServerTransport(process.stdin, output);
    output.once("error", requestStop);
    process.stdin.once("end", requestStop);
    process.stdin.once("close", requestStop);
    const handle = serveStdio(() => createServer(broker, "stdio"), {
      transport,
      onerror(error) {
        console.error(error);
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "EPIPE" || code === "ERR_STREAM_DESTROYED") requestStop();
      },
    });
    await stopped;
    await handle.close();
  } finally {
    client.close();
    await broker?.close();
  }
}
