import type { Context } from "@deepseek-ai/cordis";
import type {} from "@deepseek-ai/dsh-api-session-controller";
import type {} from "@deepseek-ai/dsh-client-connection";
import type { SessionId } from "@deepseek-ai/dsh-session";

import { Client } from "./client.ts";
import type { Config } from "./config.ts";
import { launchDirectory } from "./launch.ts";

export function desktopLaunch(ctx: Context, config: Config) {
  const lifetime = new AbortController();
  ctx.effect(() => () => lifetime.abort());
  ctx.connection.fetch.register({
    path: "/api/chappie/launch",
    methods: ["GET"],
    requestBody: "buffered",
    async fetch(request) {
      const signal = AbortSignal.any([request.signal, lifetime.signal]);
      const encoder = new TextEncoder();
      let client: Client;
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          client = new Client(config, {
            launcher: {
              agent: "dsh",
              async launch({ cwd, mode, sessionId }) {
                const directory = await launchDirectory(cwd);
                let id: SessionId;
                if (sessionId) {
                  id = sessionId as SessionId;
                  const result = await ctx.sessionController.resolveAgent(id);
                  if ("error" in result) throw new Error(result.error.message);
                  if (result.agent.model.current()?.provider !== "chappie")
                    throw new Error(`DSH session ${id} is not using Remote`);
                } else {
                  id = (
                    await ctx.sessionController.create({
                      cwd: directory,
                      ...(mode ? { agentPreset: mode } : {}),
                    })
                  ).sessionId;
                }
                const agent = ctx.agents.get(id);
                if (!agent) throw new Error(`DSH session ${id} is not active`);
                agent.model.select({ provider: "chappie", model: "remote" });
                controller.enqueue(encoder.encode(`data: ${id}\n\n`));
                return id;
              },
            },
          });
          signal.throwIfAborted();
          signal.addEventListener(
            "abort",
            () => {
              client.close();
              controller.close();
            },
            { once: true },
          );
          controller.enqueue(encoder.encode(":\n\n"));
          client.start();
        },
        cancel() {
          client.close();
        },
      });
      return new Response(stream, {
        headers: {
          "content-type": "text/event-stream",
          "cache-control": "no-store",
        },
      });
    },
  });
}
