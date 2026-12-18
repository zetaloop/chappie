import type { Context } from "@deepseek-ai/cordis";
import type {} from "@deepseek-ai/dsh-api-session-controller";
import type {} from "@deepseek-ai/dsh-client-connection";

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
              async launch({ cwd, mode }) {
                const { sessionId } = await ctx.sessionController.create({
                  cwd: await launchDirectory(cwd),
                  ...(mode ? { agentPreset: mode } : {}),
                });
                const agent = ctx.agents.get(sessionId);
                if (!agent) throw new Error(`DSH session ${sessionId} is not active`);
                agent.model.select({ provider: "chappie", model: "remote" });
                controller.enqueue(encoder.encode(`data: ${sessionId}\n\n`));
                return sessionId;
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
