import { once } from "node:events";
import { hostname } from "node:os";
import { fileURLToPath } from "node:url";
import {
	inputRequired,
	inputResponse,
	McpServer,
	type ServerContext,
} from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import packageJson from "../package.json" with { type: "json" };
import { Client } from "./client.ts";
import { readConfig } from "./config.ts";
import type { SessionDescription } from "./ipc.ts";
import { definitions } from "./local.ts";
import { Session } from "./session.ts";

const config = await readConfig();
const device = new Client(config);
const workspaces = new Map<
	string,
	{ description: SessionDescription; session: Session }
>();
const server = new McpServer({ name: "chappie", version: packageJson.version });
for (const tool of definitions) {
	if (!config.localTools && tool.name !== "transfer") continue;
	server.registerTool(
		tool.name,
		{
			description: tool.description,
			inputSchema: tool.parameters,
			...(tool.name === "remote_sessions" || tool.name === "remote_tools"
				? { annotations: { readOnlyHint: true } }
				: {}),
		},
		async (args: Record<string, unknown>, { mcpReq }: ServerContext) => {
			const id = mcpReq._meta?.["antigravity.google/conversation_id"];
			if (typeof id !== "string" || !id)
				throw new Error("Antigravity did not provide the conversation ID");
			let cwd = "";
			if (tool.name === "transfer") {
				const response = inputResponse(mcpReq.inputResponses, "workspace");
				if (response.kind === "missing")
					return inputRequired({
						inputRequests: { workspace: inputRequired.listRoots() },
					});
				if (response.kind !== "roots")
					throw new Error("Expected Antigravity workspace roots");
				const root = response.roots[0];
				if (root) cwd = fileURLToPath(root.uri);
			}
			let workspace = workspaces.get(id);
			if (!workspace) {
				const description = {
					id,
					agent: "antigravity",
					device: hostname(),
					cwd,
				};
				const session = new Session(description, config);
				session.update();
				workspace = { description, session };
				workspaces.set(id, workspace);
			} else if (tool.name === "transfer") workspace.description.cwd = cwd;
			const { details, ...result } = await tool.execute(
				workspace.session,
				args,
				mcpReq.signal,
			);
			return { ...result, ...(details ? { _meta: { details } } : {}) };
		},
	);
}
device.start();
const closed = once(process.stdin, "close");
const handle = serveStdio(() => server);
try {
	await closed;
} finally {
	device.close();
	for (const workspace of workspaces.values()) workspace.session.close();
	await handle.close();
}
