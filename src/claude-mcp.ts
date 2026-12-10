import { once } from "node:events";
import { type IncomingMessage, request } from "node:http";
import { json, text } from "node:stream/consumers";
import { McpServer, type ServerContext } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import packageJson from "../package.json" with { type: "json" };
import { claudeSocket } from "./claude-tools.ts";
import { readConfig } from "./config.ts";
import { definitions, type NativeResult } from "./local.ts";

const config = await readConfig();
const server = new McpServer({ name: "chappie", version: packageJson.version });
for (const definition of definitions) {
	if (!config.localTools && definition.name !== "transfer") continue;
	server.registerTool(
		definition.name,
		{
			description: definition.description,
			inputSchema: definition.parameters,
			...(definition.name === "remote_sessions" ||
			definition.name === "remote_tools"
				? { annotations: { readOnlyHint: true } }
				: {}),
		},
		async (args: Record<string, unknown>, { mcpReq }: ServerContext) => {
			const res = await new Promise<IncomingMessage>((resolve, reject) => {
				const req = request(
					{
						socketPath: claudeSocket,
						method: "POST",
						path: `/${definition.name}`,
						signal: mcpReq.signal,
					},
					resolve,
				);
				req.on("error", reject);
				req.end(
					JSON.stringify({ id: mcpReq._meta?.["claudecode/toolUseId"], args }),
				);
			});
			if (res.statusCode !== 200) throw new Error(await text(res));
			const { details, ...result } = (await json(res)) as NativeResult;
			return { ...result, ...(details ? { _meta: { details } } : {}) };
		},
	);
}
const closed = once(process.stdin, "close");
const handle = serveStdio(() => server);
try {
	await closed;
} finally {
	await handle.close();
}
