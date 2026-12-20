import type { ToolOrigin } from "@zetaloop/born-native/display";

import type { Activity } from "./activity.ts";
import type { ConnectionLabel } from "./connection.ts";
import type { FileMutation } from "./files.ts";
import type { SessionDescription, SessionInput } from "./ipc.ts";
import type { ToolInput } from "./tools.ts";

export interface TextContent {
  type: "text";
  text: string;
}

export interface ImageContent {
  type: "image";
  data: string;
  mimeType: string;
}

export type Content = TextContent | ImageContent;

export interface ToolCall extends ToolInput {
  type: "toolCall";
  id: string;
}

export interface ToolResultMessage {
  toolCallId: string;
  toolName: string;
  origin?: ToolOrigin;
  content: Content[];
  contentOffset?: number;
  isError: boolean;
  details?: unknown;
}

export interface UserMessage {
  role: "user";
  content: string | Content[];
  timestamp: number;
}

export interface AssistantMessage {
  role: "assistant";
  responseId?: string;
  errorMessage?: string;
  content: (Content | ToolCall | { type: "thinking"; thinking: string })[];
}

export interface ToolInfo {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  sourceInfo?: unknown;
}

export interface SkillInfo {
  name: string;
  description?: string;
  sourceInfo?: unknown;
}

export interface Environment {
  skills: SkillInfo[];
  globalAgents?: { path: string };
}

export interface Output {
  readonly message: AssistantMessage;
  readonly finished: Promise<void>;
  readonly closed: boolean;
  begin(): void;
  text(text: string, phase?: "commentary" | "final_answer"): void;
  toolCalls(calls: ToolCall[]): void;
  done(reason?: "stop" | "toolUse"): void;
  fail(error: unknown, aborted?: boolean): void;
}

export interface Host {
  describe(): Omit<SessionDescription, "activity">;
  lastActiveAt?(): number | undefined | Promise<number | undefined>;
  active(): boolean;
  isIdle(): boolean;
  environment(signal: AbortSignal): Promise<Environment>;
  history(signal: AbortSignal): Promise<string>;
  inputs(): SessionInput[];
  resetInputs(): void;
  wake(signal: AbortSignal): void | Promise<void>;
  abort(): void | Promise<void>;
  status?(label: ConnectionLabel | undefined): void;
  notify?(message: string, type: "info" | "warning" | "error", activity: Activity): void;
  mutate?: FileMutation;
}
