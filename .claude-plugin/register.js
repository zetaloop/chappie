import { historyText } from "../dist/history.js";
import { resultRows, toolSummary } from "../dist/presentation.js";

let bridge;
let turn;
const turnModel = "chappie-remote";
const results = [];
const payloads = new Map();
let nextPayload = 0;
// Each JSON-encoded fragment must fit the mod's 4 MiB fetch body.
const partSize = 1024 * 1024;

async function send(base, path, body, $) {
  const reply = await $.http.fetch(`${base}/${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body,
  });
  if (!reply.ok) throw new Error(reply.text);
  return reply.text ? JSON.parse(reply.text) : undefined;
}

async function post(base, path, value, $) {
  const body = JSON.stringify(value);
  if (body.length <= partSize) return send(base, path, body, $);
  const id = String(++nextPayload);
  payloads.set(id, body);
  try {
    return await send(base, `${path}?payload=${id}`, "null", $);
  } finally {
    payloads.delete(id);
  }
}

async function control($, base, request) {
  let value;
  try {
    switch (request.method) {
      case "wake": {
        await $.mcp.connect("tools");
        if (turn) break;
        const reply = await $.prompt.submit({
          text: "Continue the remote turn.",
        });
        if (reply.drop) throw new Error(reply.drop);
        break;
      }
      case "abort":
        if (turn) await $.turn.abort({ turnId: turn });
        break;
      case "history":
        value = historyText(await $.session.messages({ as: "api" }));
        break;
      case "transcript": {
        const { transcriptPath } = await $.session.info();
        const rows = await $.session.messages({ last: 1 });
        if ("deny" in rows) throw new Error(rows.deny);
        value = { path: transcriptPath, leaf: rows.at(-1)?.uuid };
        break;
      }
      case "payload":
        value = payloads.get(request.payload);
        if (value === undefined) throw new Error("Claude Code payload has ended");
        break;
      case "environment":
        value =
          (await $.session.usage({ breakdown: "summary" })).context.breakdown?.skills
            ?.skillFrontmatter ?? [];
        break;
    }
    if (typeof value === "string" && value.length > partSize) {
      let offset = 0;
      for (; offset + partSize < value.length; offset += partSize)
        await send(
          base,
          "reply",
          JSON.stringify({
            id: request.id,
            part: value.slice(offset, offset + partSize),
          }),
          $,
        );
      value = value.slice(offset);
      await send(base, "reply", JSON.stringify({ id: request.id, value }), $);
    } else {
      await post(base, "reply", { id: request.id, value }, $);
    }
  } catch (error) {
    await post(base, "reply", { id: request.id, error: String(error) }, $);
  }
}

function connect($) {
  if (bridge) return bridge;
  bridge = new Promise((resolve, reject) => {
    void (async () => {
      const args = [await $.session.id(), await $.session.cwd(), await $.session.model()];
      const child = $.process.spawn({
        argv: ["node", `${$.plugin.root}/dist/claude.js`, ...args],
      });
      let buffer = "";
      let base;
      for await (const { stream, text } of child) {
        if (stream === "stderr") {
          $.ui.log(text, { to: "debug" });
          continue;
        }
        buffer += text;
        const lines = buffer.split("\n");
        buffer = lines.pop();
        for (const line of lines) {
          const message = JSON.parse(line);
          if (message.url) {
            base = message.url;
            resolve(base);
          } else void control($, base, message).catch((error) => $.ui.log(String(error)));
        }
      }
      throw new Error("Chappie session connection ended");
    })().catch((error) => {
      bridge = undefined;
      reject(error);
    });
  });
  return bridge;
}

export function register(on) {
  on(
    "ui.render",
    {
      surface: "terminal",
      component: "ToolUse",
      props: { tool: /^mcp__plugin_chappie_tools__/ },
    },
    ($, e, next) => {
      const { tool, input, output, isExpanded, isInterrupted, isErrored } = e.props;
      if (isExpanded || isInterrupted) return next(e);
      const name = tool.split("__").at(-1);
      const { Text } = $.ui.resolve(e);
      return Text({
        wrap: "end",
        children: [
          Text({
            color: isErrored ? "error" : output === undefined ? "inactive" : "success",
            children: "● ",
          }),
          Text({ weight: "semibold", children: name }),
          ` ${toolSummary(name, input)}`,
        ],
      });
    },
  );
  on(
    "ui.render",
    {
      surface: "terminal",
      component: "ToolResult",
      props: {
        tool: /^mcp__plugin_chappie_tools__remote_(sessions|tools|launch)$/,
      },
    },
    (_$, e, next) => {
      const { tool, output, isExpanded, isErrored } = e.props;
      if (isExpanded || isErrored || !Array.isArray(output)) return next(e);
      const name = tool.split("__").at(-1);
      const rows = resultRows(name, undefined, output, undefined, false);
      return next({
        ...e,
        props: { ...e.props, output: rows.flatMap((row) => row.content) },
      });
    },
  );
  on("session.start", async ($, e, next) => {
    const started = await next(e);
    const base = await connect($);
    // A headless run enters its supplied prompt through turn.start.
    if (e.isInteractive) await post(base, "start", {}, $);
    return started;
  });
  on("classic.PostModelSwitch", async ($, e, next) => {
    await post(await connect($), "session", { id: e.session_id, cwd: e.cwd, model: e.to_model }, $);
    return next(e);
  });
  on("classic.SessionStart", async ($, e, next) => {
    await post(
      await connect($),
      "session",
      {
        id: e.session_id,
        cwd: e.cwd,
        model: e.model ?? (await $.session.model()),
      },
      $,
    );
    return next(e);
  });
  on("classic.CwdChanged", async ($, e, next) => {
    await post(
      await connect($),
      "session",
      {
        id: e.session_id,
        cwd: await $.session.cwd(),
        model: await $.session.model(),
      },
      $,
    );
    return next(e);
  });
  on("turn.start", async ($, e, next) => {
    if (!e.agentId && (await $.session.model()) === "remote") {
      turn = e.turnId;
      results.length = 0;
      await post(await connect($), "start", { turnId: turn, prompt: !!e.text }, $);
    }
    return next(e);
  });
  on("session.append", { door: "tool-result" }, async (_$, e, next) => {
    const row = await next(e);
    if (turn && !e.agentId && row.message)
      for (const block of row.message.content)
        if (block.type === "tool_result") results.push(block);
    return row;
  });
  on("classic.PostToolBatch", async ($, e, next) => {
    if (turn && !e.agent_id)
      await post(await connect($), "batch", { turnId: turn, results: results.splice(0) }, $);
    return next(e);
  });
  on("turn.complete", async ($, e, next) => {
    if (turn === e.turnId) {
      turn = undefined;
      const remaining = results.splice(0);
      if ((await $.session.model()) === "remote") {
        const error = e.isAborted
          ? "Claude Code turn interrupted"
          : e.reason === "error" || e.reason === "refusal"
            ? e.answer || e.reason
            : undefined;
        await post(
          await connect($),
          "end",
          {
            turnId: e.turnId,
            error,
            results: remaining,
          },
          $,
        );
      }
    }
    return next(e);
  });
  // Mark main-loop requests before Claude builds their Messages API payload.
  on("turn.step", { model: "remote" }, async function* (_$, e, next) {
    return yield* next(e.agentId ? e : { ...e, model: turnModel });
  });
  on("prompt.submit", async ($, e, next) => {
    const reply = await next(e);
    if (
      !reply.drop &&
      !e.command &&
      next.origin.plugin === "engine" &&
      (await $.session.model()) === "remote"
    ) {
      const content = [{ type: "text", text: reply.text }];
      for (const attachment of e.attachments ?? []) {
        if (attachment.type !== "image" || !attachment.id) {
          content.push({
            type: "text",
            text: attachment.filename ?? attachment.type,
          });
          continue;
        }
        let data = "",
          mimeType,
          offset;
        do {
          const part = await $.prompt.media({ id: attachment.id, offset });
          if (part.base64 === undefined) {
            content.push({ type: "text", text: part.unreadable ?? part.deny });
            data = "";
            break;
          }
          mimeType = part.mediaType;
          data += part.base64;
          offset = part.next;
        } while (offset !== undefined);
        if (data) content.push({ type: "image", data, mimeType });
      }
      await post(await connect($), "input", { content }, $);
    }
    return reply;
  });
  on("http.fetch", async ($, e, next) => {
    if (
      next.origin.plugin !== "engine" ||
      !/\/v1\/messages(?:[/?]|$)/.test(e.url) ||
      typeof e.init?.body !== "string"
    )
      return next(e);
    if ((await $.session.model()) !== "remote") return next(e);
    const body = JSON.parse(e.init.body);
    if (body.model !== turnModel && body.model !== "remote") return next(e);
    const operation = e.url.includes("/count_tokens")
      ? "tokens"
      : body.model === turnModel
        ? "messages"
        : "generation";
    try {
      const base = await connect($);
      return await next({
        ...e,
        url: `${base}/${operation}`,
        init: {
          method: "POST",
          headers: { "content-type": "application/json" },
          body:
            operation === "messages"
              ? JSON.stringify({ stream: body.stream, tools: body.tools })
              : e.init.body,
        },
      });
    } catch (error) {
      return {
        ok: false,
        status: 400,
        headers: { "content-type": "application/json" },
        text: JSON.stringify({
          type: "error",
          error: { type: "invalid_request_error", message: String(error) },
        }),
      };
    }
  });
}
