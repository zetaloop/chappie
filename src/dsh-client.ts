import type { Context } from "@deepseek-ai/cordis";
import type {} from "@deepseek-ai/dsh-client-locale/client";
import {
  CodeBlock,
  DiffBlock,
  DisclosureRow,
  IconApiOutlineRegular,
  MarkdownText,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type {} from "@deepseek-ai/dsh-client-ui-renderer/client";
import type { PropsLocale, PropsRenderFactories } from "@deepseek-ai/dsh-client-ui-slots";
import type { ToolCallViewProps } from "@deepseek-ai/dsh-client-ui-tool/client";
import type {} from "@deepseek-ai/dsh-client-ui-workspace/client";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import { Fragment, createElement as h } from "react";

import { destination, outgoingMessage, resultRows, toolSummary } from "./presentation.ts";

export const inject = ["uiWorkspace", "slots"];

function ToolRow(props: ToolCallViewProps & PropsRenderFactories & PropsLocale<"conversation">) {
  const { expanded, toggle } = props.useDisclosure();
  const name = props.toolName;
  const raw =
    props.phase === "result"
      ? props.block.call?.argsRaw
      : props.phase === "start"
        ? props.block.argsRaw
        : undefined;
  let args: unknown;
  if (raw) {
    try {
      args = JSON.parse(raw);
    } catch {
      args = undefined;
    }
  }
  const rows =
    props.phase === "result"
      ? resultRows(name, args, props.block.content, props.block.meta, expanded)
      : [];
  const details = props.phase === "result" ? props.block.meta : undefined;
  const summary = toolSummary(name, args, "inline", details);
  const target = destination(name, details);
  const message = outgoingMessage(name, args, expanded);
  const first = rows[0]?.content[0];
  const action = summary || (first?.type === "text" && first.text.split("\n", 1)[0]);
  const captions = rows.flatMap((row) => {
    const preview = row.content.find((block) => block.type === "text")?.text?.split("\n", 1)[0];
    const prefix = row.depth ? "› ".repeat(row.depth) : "";
    if (row.label) return [prefix + row.label, ...(preview ? [preview] : [])];
    if (row.isError === undefined || (!row.title && name !== "remote_call")) return [];
    return [
      `${prefix}${row.isError ? "✗" : "✓"} ${row.title ?? summary}${row.summary ? `  ${row.summary}` : ""}`,
      ...(row.isError && preview ? [preview] : []),
    ];
  });
  if (name !== "remote_call" && action) captions.unshift(action);
  const labels = { copyLabel: props.t("copy"), copiedLabel: props.t("copied") };
  const code = (code: string, lang?: string) => h(CodeBlock, { code, lang, ...labels });
  return h(
    DisclosureRow,
    {
      icon: h(IconApiOutlineRegular, { size: 14 }),
      title: target ? `${name}  ${target}` : name,
      open: expanded,
      expandable: props.phase !== "preparing",
      running: props.phase !== "result",
      onToggle: toggle,
      expandOnRowClick: true,
      collapsedContent: captions.join("  ") || action,
    },
    expanded &&
      (message
        ? h(
            Fragment,
            null,
            message.label,
            h(MarkdownText, {
              text: message.text,
              labels: {
                code: labels,
                footnotes: props.t("markdown.footnotes"),
              },
            }),
          )
        : raw && code(raw, "json")),
    expanded &&
      rows.map((row, i) => {
        const text = row.content
          .flatMap((block) => (block.type === "text" ? [block.text] : []))
          .join("\n");
        const images = row.content.flatMap((block) =>
          block.type === "image" && "attachment" in block ? [{ attachment: block.attachment }] : [],
        );
        return h(
          "div",
          { key: i, style: { marginInlineStart: `${row.depth ?? 0}em` } },
          row.label && h("strong", null, row.label),
          row.title && h("strong", null, `${row.isError ? "✗" : "✓"} ${row.title}`),
          row.summary && h("span", null, `  ${row.summary}`),
          row.files &&
            h(DiffBlock, {
              diffs: row.files.flatMap(({ path, hunks }) =>
                hunks.map(({ lines }) => ({
                  path,
                  oldText: lines
                    .filter((l) => l.startsWith(" ") || l.startsWith("-"))
                    .map((l) => l.slice(1))
                    .join("\n"),
                  newText: lines
                    .filter((l) => l.startsWith(" ") || l.startsWith("+"))
                    .map((l) => l.slice(1))
                    .join("\n"),
                })),
              ),
              labels: {
                copy: props.t("copy"),
                copied: props.t("copied"),
                codeLabel: props.t("codeBlock.title"),
                wrapLabel: props.t("codeBlock.wrap"),
                unwrapLabel: props.t("codeBlock.unwrap"),
                collapse: props.t("collapse"),
                collapseAria: props.t("diff.collapseAria"),
                expand: (n) => props.t("diff.expandRest", { count: n, n }),
                expandAria: (n) => props.t("diff.expandAria", { count: n, n }),
              },
            }),
          text && code(text),
          images.length
            ? props.renderFactorySlot("conversation.images.content", {
                images,
                loadImage: props.loadImage,
                align: "start",
              })
            : null,
        );
      }),
  );
}

export function apply(ctx: Context) {
  if (location.protocol !== "dsh-app:") return;
  ctx.slots.inject("tool.call.toolview", function* () {
    for (const key of [
      "remote_sessions",
      "remote_tools",
      "remote_call",
      "remote_launch",
      "remote_chat",
      "remote_exit",
      "transfer",
    ]) {
      yield ctx.slots.register(
        { name: "tool.call.toolview", key, locale: "conversation" },
        ToolRow,
      );
    }
  });
  const source = new EventSource("/api/chappie/launch");
  source.onmessage = (event: MessageEvent<SessionId>) => ctx.uiWorkspace.openSession(event.data);
  ctx.effect(() => () => source.close());
}
