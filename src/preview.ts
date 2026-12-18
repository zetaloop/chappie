import {
  callNotes,
  callSubject,
  compactSummary,
  type FileChange,
  fileChanges,
  nativeDetails,
  pathLabel,
  shellDisplay,
  toolOrigin,
} from "@zetaloop/born-native/display";
import { parsePatch, structuredPatch } from "diff";

import type { ToolResultMessage } from "./host.ts";
import type { ToolInput } from "./tools.ts";

export interface CallRange {
  end: number;
  isError: boolean;
  view?: CallPreview;
}

export interface CallPreview {
  subject?: string;
  argument?: string;
  summary?: string;
  shell?: { start: number; end: number };
  files?: FilePatch[];
  nested?: {
    device: string;
    name?: string;
    calls: CallRange[];
    updates?: number[];
    offset?: number;
  };
}

export interface FilePatch {
  path: string;
  hunks: NonNullable<FileChange["hunks"]>;
}

function changes(file: FileChange): FilePatch["hunks"] {
  if (file.hunks) return file.hunks;
  if (file.unified !== undefined) {
    try {
      return parsePatch(file.unified).flatMap((patch) => patch.hunks);
    } catch {
      // A partial patch cannot supply reliable line numbers.
      return [];
    }
  }
  return structuredPatch(file.path, file.path, file.oldText ?? "", file.newText ?? "").hunks;
}

function editPreview(files: FileChange[], cwd: string, args: ToolInput["arguments"]) {
  const patches: FilePatch[] = [];
  let added = 0;
  let removed = 0;
  for (const file of files) {
    // A write already carries the complete new file in its arguments.
    if (
      file.oldText === null &&
      file.newText !== undefined &&
      (file.newText === args.content || file.newText === args.contents)
    )
      continue;
    const hunks = changes(file);
    if (!hunks.length) return;
    const path = pathLabel(file.path, cwd);
    patches.push({
      path: file.move ? `${path} → ${pathLabel(file.move, cwd)}` : path,
      hunks,
    });
    for (const hunk of hunks) {
      for (const line of hunk.lines) {
        if (line.startsWith("+")) added++;
        if (line.startsWith("-")) removed++;
      }
    }
  }
  if (patches.length) return { files: patches, summary: `+${added} −${removed}` };
}

export function callPreview(
  call: ToolInput,
  result: ToolResultMessage,
  cwd: string,
): CallPreview | undefined {
  const args = call.arguments;
  if (Array.isArray(args.calls) && typeof args.sessionId === "string") {
    const batch = result.details as CallPreview["nested"];
    if (typeof batch?.device === "string" && Array.isArray(batch.calls)) {
      const { device, name, calls, updates } = batch;
      return {
        nested: {
          device,
          calls,
          ...(name && { name }),
          ...(Array.isArray(updates) && { updates }),
          ...(result.contentOffset && { offset: result.contentOffset }),
        },
      };
    }
  }
  const origin = result.origin ?? toolOrigin(result.details);
  if (!origin) return;
  const { nativeName, category, source } = origin;
  const data = nativeDetails(result);
  const view: CallPreview = {};
  const subject = callSubject(nativeName, args, cwd);
  if (subject) {
    const key = Object.keys(args).find((key) => args[key] === subject);
    if (key) view.argument = key;
    else view.subject = subject;
  }
  if (category === "shell") {
    const first = result.content[0];
    const raw = first?.type === "text" ? first.text : "";
    const shell = shellDisplay(nativeName, raw, data, cwd);
    const start = shell.outputPrefix?.length ?? 0;
    view.shell = { start, end: start + shell.output.length };
    const notes = callNotes(args, cwd, source);
    if (shell.note && (shell.exitCode !== 0 || shell.sessionId || shell.jobId))
      notes.push(shell.note);
    if (notes.length) view.summary = notes.join(", ");
  } else if (!result.isError) {
    if (category === "edit") {
      const edit = editPreview(fileChanges(data, args), cwd, args);
      if (edit) return { ...view, ...edit };
    }
    const summary = compactSummary(nativeName, data, args);
    if (summary) view.summary = summary;
  }
  return view;
}
