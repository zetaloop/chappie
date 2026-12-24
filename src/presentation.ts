import type { TransferDetails } from "./files.ts";
import type { CallPreview, CallRange, FilePatch } from "./preview.ts";
import { displayPath, transferRows } from "./transfer.ts";

function fields(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function workspace(session: Record<string, unknown>, prefix = "@"): string {
  const device = line(session.device);
  const name = line(session.name);
  return device ? `${prefix}${device}${name ? `/${name}` : ""}` : "";
}

export function destination(name: string, details: unknown) {
  if (name === "remote_chat" || name === "remote_exit") return workspace(fields(details), "→ ");
  return name === "remote_call" ? workspace(fields(details)) : "";
}

function list(value: unknown, format?: (item: string) => string): string {
  if (!Array.isArray(value)) return "";
  const items = value.filter((item) => typeof item === "string");
  return (format ? items.map(format) : items).join(", ");
}

function line(...parts: unknown[]): string {
  return parts
    .filter((part) => typeof part === "string" && part)
    .join(" ")
    .replace(/[\s\p{Cc}]+/gu, " ")
    .trim();
}

function callSummary(value: unknown, view?: CallPreview): string {
  const call = fields(value);
  const input = fields(call.arguments);
  const subject = view?.argument ? input[view.argument] : view?.subject;
  if (typeof subject === "string") {
    const first = subject.split("\n", 1)[0];
    return line(call.name, first, first !== subject && "…");
  }
  if (typeof call.name === "string") {
    const summary = toolSummary(call.name, input);
    if (summary) return line(call.name, summary);
  }
  const args = Object.entries(input);
  const values = args.map(([key, arg]) => {
    let text: string;
    if (Array.isArray(arg)) text = "[…]";
    else if (arg !== null && typeof arg === "object") text = "{…}";
    else if (typeof arg === "string" && arg.includes("\n")) text = `${arg.split("\n", 1)[0]} …`;
    else text = String(arg);
    return args.length === 1 ? text : `${key}=${text}`;
  });
  return line(call.name, ...values);
}

export function toolSummary(
  name: string,
  value: unknown,
  layout: "inline" | "rows" = "inline",
  details?: unknown,
): string {
  const args = fields(value);
  switch (name) {
    case "remote_sessions":
      return line(args.agent, args.includeOffline && "including offline");
    case "remote_launch":
      return line(
        args.sessionId && "resume",
        args.agent,
        args.mode && `(${line(args.mode)})`,
        args.cwd,
      );
    case "remote_tools":
      return line(list(args.names));
    case "remote_call": {
      const calls = args.calls;
      if (!Array.isArray(calls) || !calls.length) return "";
      if (calls.length === 1) {
        const ranges = fields(details).calls as CallRange[] | undefined;
        if (layout === "rows" && ranges?.[0]?.view?.nested) return "";
        return callSummary(calls[0], ranges?.[0]?.view);
      }
      return layout === "rows"
        ? `${calls.length} calls`
        : list(calls.map((call) => fields(call).name));
    }
    case "remote_chat":
    case "remote_exit":
      return line(args.replyTo && "reply", args.text);
    case "transfer": {
      const paths = list(args.paths, displayPath);
      if (args.from) return line(list(fields(args.from).paths, displayPath), "→", paths);
      if (args.to) return line(paths, "→", list(fields(args.to).paths));
      return line(args.files && "Attachments →", paths);
    }
    default:
      return "";
  }
}

type Block = { type: string; text?: string };

export function outgoingMessage(name: string, value: unknown, expanded: boolean) {
  if (name !== "remote_chat" && name !== "remote_exit") return;
  const { sessionId, replyTo, text } = fields(value);
  if (typeof text !== "string") return;
  return {
    text,
    label: line(expanded && sessionId, replyTo && "reply", expanded && replyTo),
  };
}

export function toolHeading(name: string, args: unknown, expanded: boolean, details?: unknown) {
  const message = outgoingMessage(name, args, expanded);
  const calls = fields(details).calls as CallRange[] | undefined;
  const summary = !expanded && calls?.length === 1 && calls[0]?.view?.summary;
  return {
    action: expanded || message ? "" : toolSummary(name, args, "rows", details),
    note: line(summary, destination(name, details), message?.label),
    text: message?.text,
  };
}

export interface ResultRow<T extends Block> {
  depth?: number;
  label?: string;
  title?: string;
  summary?: string;
  shell?: boolean;
  files?: FilePatch[];
  isError?: boolean;
  content: readonly (T | { type: "text"; text: string })[];
}

function header(block: Block | undefined) {
  if (block?.type !== "text" || !block.text) return;
  try {
    return fields(JSON.parse(block.text));
  } catch {
    return;
  }
}

// Each hop adds a reference immediately after each image. The inner ranges
// address the blocks before that insertion.
function unwrap<T extends Block>(blocks: readonly T[]) {
  return blocks.filter((_block, i) => blocks[i - 1]?.type !== "image");
}

function updates<T extends Block>(
  content: readonly T[],
  details: unknown,
  expanded: boolean,
): ResultRow<T>[] {
  if (!content.length) return [];
  const sizes = fields(details).updates;
  if (!Array.isArray(sizes)) return [{ content }];
  const rows: ResultRow<T>[] = [];
  let start = 0;
  for (const size of sizes) {
    const data = header(content[start]);
    if (!data || !Number.isInteger(size) || size < 1 || start + size > content.length)
      return [{ content }];
    const body = content.slice(start + 1, start + size);
    start += size;
    const session = expanded && data.sessionId;
    if (typeof data.input === "string")
      rows.push({
        label: line("← User", session, expanded && data.input),
        content: body,
      });
    else if (typeof data.request === "string") {
      const label = line("←", data.kind, session, expanded && data.request);
      rows.push({
        label:
          expanded && typeof data.instructions === "string"
            ? `${label}\n${data.instructions}`
            : label,
        content: expanded ? body : [],
      });
    } else if (typeof data.deferredResult === "string")
      rows.push({
        label: line(
          "Deferred result",
          session,
          expanded && data.deferredResult,
          expanded && data.requestId,
          data.cwd,
          data.error,
        ),
        content: body,
      });
    else if (typeof data.toolName === "string")
      rows.push({
        title: line(data.toolName, expanded && data.toolCallId),
        isError: !!data.isError,
        content: expanded || data.isError ? body : body.filter((block) => block.type === "image"),
      });
    else return [{ content }];
  }
  return start === content.length ? rows : [{ content }];
}

export function resultRows<T extends Block>(
  name: string,
  args: unknown,
  content: readonly T[],
  details: unknown,
  expanded: boolean,
  formatSize: (bytes: number) => string = (bytes) => `${bytes} B`,
  nested = false,
): ResultRow<T>[] {
  const [head, ...rest] = content;
  if (name === "transfer") {
    const transfer = details as TransferDetails | undefined;
    if (!transfer?.device) return [{ content }];
    return [...transferRows(args, transfer, formatSize), ...updates(rest, details, expanded)];
  }
  const data = header(head);
  if (!data) return [{ content }];
  const rows: ResultRow<T>[] = [];
  const add = (text: string) => rows.push({ content: [{ type: "text", text }] });
  switch (name) {
    case "remote_call": {
      const ranges = fields(details).calls as CallRange[] | undefined;
      const calls = fields(args).calls;
      if (!Array.isArray(ranges) || !Array.isArray(calls)) return [{ content }];
      const batch = nested || calls.length > 1;
      let end = 1;
      for (const [index, range] of ranges.entries()) {
        if (!Number.isInteger(range?.end) || range.end <= end || range.end > content.length)
          return [{ content }];
        const blocks = content.slice(end + 1, range.end);
        end = range.end;
        const row: ResultRow<T> = { isError: range.isError, content: blocks };
        const { view } = range;
        if (view?.nested) {
          const inner = view.nested;
          const call = fields(calls[index]);
          const input = fields(call.arguments);
          const offset = inner.offset ?? 0;
          const body = unwrap(blocks.slice(offset));
          // Resource links added by the enclosing call follow the inner result.
          const length =
            (inner.calls.at(-1)?.end ?? 1) +
            (inner.updates ?? []).reduce((total, size) => total + size, 0);
          if (
            !Array.isArray(input.calls) ||
            header(body[0])?.sessionId !== input.sessionId ||
            length > body.length
          ) {
            row.title = callSummary(call);
            rows.push(row);
            continue;
          }
          rows.push({
            title: line(call.name),
            summary: workspace(inner),
            isError: range.isError,
            content: expanded ? blocks.slice(0, offset) : [],
          });
          for (const child of resultRows(
            "remote_call",
            input,
            body.slice(0, length),
            inner,
            expanded,
            formatSize,
            true,
          )) {
            child.depth = (child.depth ?? 0) + 1;
            rows.push(child);
          }
          if (expanded && length < body.length)
            rows.push({ content: body.slice(length), depth: 1 });
          continue;
        }
        if (expanded || batch) row.title = callSummary(calls[index], view);
        if (view?.summary) row.summary = view.summary;
        if (view?.shell) row.shell = true;
        if (expanded && view?.files) row.files = view.files;
        if (!expanded) {
          row.content = unwrap(blocks);
          const first = row.content[0];
          if (view?.shell && first?.type === "text" && first.text) {
            const { start, end } = view.shell;
            row.content = [
              { type: "text", text: first.text.slice(start, end).trimEnd() },
              ...row.content.slice(1),
            ];
          } else if (!range.isError && (batch || view?.summary)) {
            const text = row.content.length === 1 && row.content[0]?.text?.trim();
            if (!row.summary && text && !text.includes("\n")) row.summary = line(text);
            row.content = row.content.filter((block) => block.type !== "text");
          }
        }
        rows.push(row);
      }
      if (typeof data.cancelled === "string")
        rows.push({ title: data.cancelled, isError: true, content: [] });
      return rows.concat(updates(content.slice(end), details, expanded));
    }
    case "remote_sessions": {
      if (!Array.isArray(data.sessions) || !Array.isArray(data.devices)) return [{ content }];
      const devices = Map.groupBy(data.devices.map(fields), (d) => d.name);
      const sessions = Map.groupBy(data.sessions.map(fields), (s) => s.device);
      if (!expanded) {
        const count = (n: number, label: string) => `${n} ${label}${n === 1 ? "" : "s"}`;
        add(`${count(data.devices.length, "device")}, ${count(data.sessions.length, "workspace")}`);
      }
      for (const name of new Set([...devices.keys(), ...sessions.keys()])) {
        add(line(name));
        if (expanded)
          for (const device of devices.get(name) ?? [])
            add(`  ${line(device.platform, device.id)}`);
        for (const session of sessions.get(name) ?? []) {
          const activity = fields(session.activity);
          const status = line(activity.type, list(activity.tools ?? activity.kinds));
          const label = line(session.agent, session.name);
          const time = line(session.lastActive);
          add(
            `  ${label}  ${line(session.cwd)}${status ? `  (${status})` : ""}${time ? `  ${time}` : ""}${session.online === false ? "  offline" : ""}`,
          );
          if (expanded) add(`    ${line(session.id, session.model)}`);
        }
      }
      if (Array.isArray(data.errors)) for (const error of data.errors) add(line(error));
      if (expanded) add(line("self:", data.self));
      break;
    }
    case "remote_tools": {
      if (!Array.isArray(data.tools)) return [{ content }];
      const tools = data.tools.map(fields);
      const session = fields(data.session);
      if (expanded) {
        add(line(session.agent, session.cwd, session.model, workspace(session)));
        if (!tools.length) add("No tools");
        for (const { name, description, parameters, ...extra } of tools) {
          add([name, description, JSON.stringify(parameters, null, 2)].join("\n"));
          if (Object.keys(extra).length) add(JSON.stringify(extra, null, 2));
        }
        if (Array.isArray(data.skills) && data.skills.length)
          add(JSON.stringify(data.skills, null, 2));
      } else if (tools.length && Array.isArray(fields(args).names)) {
        if (session.device) add(workspace(session));
        for (const tool of tools) add(line(tool.name, String(tool.description).split("\n", 1)[0]));
      } else {
        add(line(list(tools.map((tool) => tool.name)) || "No tools", workspace(session)));
      }
      const path = fields(data.globalAgents).path;
      if (typeof path === "string") add(path);
      break;
    }
    case "remote_launch": {
      const session = fields(data.session);
      if (typeof session.id !== "string") return [{ content }];
      const input = fields(args);
      add(
        line(
          input.agent !== session.agent && session.agent,
          input.cwd !== session.cwd && session.cwd,
          workspace(session),
        ),
      );
      if (expanded) add(line(session.id, session.model));
      break;
    }
    case "remote_chat":
    case "remote_exit":
      if (typeof data.sessionId !== "string") return [{ content }];
      if (typeof data.cancelled === "string") add(data.cancelled);
      break;
    default:
      return [{ content }];
  }
  return rows.concat(updates(rest, details, expanded));
}
