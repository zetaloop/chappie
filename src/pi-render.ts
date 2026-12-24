import { hostname } from "node:os";

import { parseStreamingJson } from "@earendil-works/pi-ai";
import {
  formatSize,
  getMarkdownTheme,
  renderDiff,
  type Theme,
  type ToolRendererResolver,
  type ToolRenderers,
} from "@earendil-works/pi-coding-agent";
import {
  type Component,
  Container,
  Markdown,
  Text,
  sliceByColumn,
  visibleWidth,
} from "@earendil-works/pi-tui";

import type { NativeTool } from "./local.ts";
import { resultRows, toolHeading, toolSummary } from "./presentation.ts";
import type { FilePatch } from "./preview.ts";
import { transferTitle } from "./transfer.ts";

function fileDiff(file: FilePatch) {
  return file.hunks
    .map(({ oldStart, newStart, lines }) => {
      let before = oldStart;
      let after = newStart;
      return lines
        .map((line) => {
          if (line.startsWith("-")) return `-${before++} ${line.slice(1)}`;
          if (line.startsWith("+")) return `+${after++} ${line.slice(1)}`;
          if (!line.startsWith(" ")) return line;
          before++;
          return ` ${after++} ${line.slice(1)}`;
        })
        .join("\n");
    })
    .join("\n…\n");
}

function singleLine(title: string): Component {
  return {
    render(width) {
      if (visibleWidth(title) <= width) return [title];
      // End bold, dim and foreground color without resetting the surrounding tool background.
      return [width ? `${sliceByColumn(title, 0, width - 1, true)}\x1b[22;39m…` : ""];
    },
    invalidate() {},
  };
}

function preview(body: Component, theme: Theme, tail = false): Component {
  return {
    render(width) {
      const lines = body.render(width);
      if (lines.length <= 5) return [...lines];
      const more = lines.length - 5;
      const hint = `… (${more} more ${more === 1 ? "line" : "lines"})`;
      const notice = theme.fg("muted", sliceByColumn(hint, 0, width, true));
      return tail ? [notice, ...lines.slice(-5)] : [...lines.slice(0, 5), notice];
    },
    invalidate: () => body.invalidate(),
  };
}

function invocation(
  name: string,
  args: unknown,
  theme: Theme,
  expanded: boolean,
  details?: unknown,
) {
  const { action, note, text } = toolHeading(name, args, expanded, details);
  const title =
    theme.fg("toolTitle", theme.bold(name)) +
    (action ? theme.fg("accent", ` ${action}`) : "") +
    (note ? theme.fg("muted", `  ${note}`) : "");
  if (text !== undefined) {
    const view = new Container();
    view.addChild(new Text(title, 0, 0));
    const body = new Markdown(text, 0, 0, getMarkdownTheme());
    view.addChild(expanded ? body : preview(body, theme));
    return view;
  }
  if (expanded && args && Object.keys(args).length)
    return new Text(`${title}\n${theme.fg("muted", JSON.stringify(args, null, 2))}`, 0, 0);
  return singleLine(title);
}

export function renderCall(name: string): NonNullable<ToolRenderers["renderCall"]> {
  return (args, theme, context) => {
    if (name === "transfer") {
      const header = new Text(
        theme.fg("toolTitle", theme.bold(transferTitle(args, hostname()))),
        0,
        0,
      );
      context.state.header = header;
      return header;
    }
    return context.isPartial ? invocation(name, args, theme, context.expanded) : new Container();
  };
}

export function codemodeRenderer(tools: NativeTool[]): ToolRendererResolver {
  const names = new Set(tools.map((tool) => tool.name));
  const compact = (call: { name: string; args: string }) => {
    if (!names.has(call?.name) || typeof call.args !== "string") return call;
    // Codemode stores a JSON preview, which may end before the last argument.
    const clipped = call.args.endsWith("...");
    const args = parseStreamingJson(clipped ? call.args.slice(0, -3) : call.args);
    const summary = toolSummary(call.name, args);
    return { ...call, args: clipped ? `${summary} …`.trim() : summary };
  };
  return (name, next) => {
    const native = next();
    const draw = native?.renderResult;
    if (name !== "codemode" || !draw) return native;
    return {
      ...native,
      renderResult(result, options, theme, context) {
        const calls: { name: string; args: string }[] | undefined = result.details?.calls;
        if (
          !options.expanded &&
          Array.isArray(calls) &&
          calls.some((call) => names.has(call?.name))
        ) {
          result = {
            ...result,
            details: { ...result.details, calls: calls.map(compact) },
          };
        }
        return draw(result, options, theme, context);
      },
    };
  };
}

export function renderResult(name: string): NonNullable<ToolRenderers["renderResult"]> {
  return (result, { expanded }, theme, context) => {
    const view = new Container();
    if (name === "transfer" && result.details?.device) {
      const title = transferTitle(context.args, result.details.device, result.details);
      context.state.header?.setText(theme.fg("toolTitle", theme.bold(title)));
    }
    const rows = resultRows(name, context.args, result.content, result.details, expanded, (bytes) =>
      theme.fg("dim", formatSize(bytes)),
    );
    if (name !== "transfer" && !context.isPartial)
      view.addChild(invocation(name, context.args, theme, expanded, result.details));
    for (const row of rows) {
      const indent = (row.depth ?? 0) * 2;
      if (row.label) view.addChild(new Text(theme.fg("accent", row.label), indent, 0));
      if (row.title) {
        const icon = row.isError ? theme.fg("error", "✗") : theme.fg("success", "✓");
        const summary = row.summary ? theme.fg("muted", `  ${row.summary}`) : "";
        view.addChild(singleLine(`${" ".repeat(indent)}${icon} ${row.title}${summary}`));
      }
      for (const file of row.files ?? []) {
        view.addChild(new Text(theme.fg("accent", file.path), indent, 0));
        view.addChild(new Text(renderDiff(fileDiff(file)), indent, 0));
      }
      const body = row.content
        .flatMap((block) => (block.type === "text" ? [block.text] : []))
        .join("\n");
      if (!body) continue;
      const text = new Text(
        theme.fg((row.isError ?? (!row.label && context.isError)) ? "error" : "toolOutput", body),
        indent,
        0,
      );
      view.addChild(expanded ? text : preview(text, theme, row.shell || row.isError));
    }
    return view;
  };
}
