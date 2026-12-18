import { once } from "node:events";
import { mkdir } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { json } from "node:stream/consumers";

import { getDirectory } from "./config.ts";
import { prepareUnixSocket } from "./ipc.ts";
import { localTools } from "./local.ts";
import type { Session } from "./session.ts";

// Claude launches its mod helper and MCP server as children of the same CLI.
const directory = join(getDirectory(), "claude");
export const claudeSocket =
  process.platform === "win32"
    ? `\\\\.\\pipe\\chappie-claude-${process.ppid}`
    : join(directory, `${process.ppid}.sock`);

export async function listenClaudeTools(
  session: Session,
  remember: (id: string, details: unknown) => void,
) {
  const tools = new Map(localTools(session).map((tool) => [tool.name, tool]));
  if (process.platform !== "win32") {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await prepareUnixSocket(claudeSocket);
  }
  const server = createServer(async (req, res) => {
    const tool = tools.get(req.url?.slice(1) ?? "");
    if (req.method !== "POST" || !tool) {
      res.writeHead(404).end();
      return;
    }
    const controller = new AbortController();
    res.once("close", () => controller.abort());
    try {
      const { id, args } = (await json(req)) as { id?: string; args: unknown };
      const result = await tool.execute(session, args, controller.signal);
      if (id && result.details) remember(id, result.details);
      res.end(JSON.stringify(result));
    } catch (error) {
      res.writeHead(400).end(error instanceof Error ? error.message : String(error));
    }
  });
  await once(server.listen(claudeSocket), "listening");
  return server;
}
