# Tools

MCP clients use these tools over stdio or [Streamable HTTP](setup.md#streamable-http). For calls from one agent to another, see [Local tools](#local-tools).

| Tool       | Purpose                                                           |
| ---------- | ----------------------------------------------------------------- |
| `sessions` | List connected devices and agent workspaces.                      |
| `launch`   | Start an agent session on a connected device.                     |
| `init`     | Read the workspace environment and tool catalog.                  |
| `tools`    | Read the selected session's native tool definitions.              |
| `call`     | Run one or more tools in the selected session.                    |
| `chat`     | Share progress or answer a model request.                         |
| `exit`     | Send a final message and end the remote turn.                     |
| `history`  | Read the conversation recorded by the agent.                      |
| `transfer` | Import attachments, export files, or copy files between sessions. |

## Sessions

`sessions` lists workspaces using Chappie's Remote model. `lastActive` shows the time since the last message or tool run. `activity` describes work in progress.

Several conversations can share a directory, and a session in `~` may span many projects. Use `history` to read the conversation and attachment metadata. Choose the workspace before calling `init` or `tools`, since either can start a turn.

Pass the workspace's `sessionId` with each request. In ChatGPT, `init` saves a default for the conversation, shown as `defaultSessionId` in `sessions`. You can then omit `sessionId` or specify a different workspace for one request. The default survives broker restarts.

## Starting a session

If the task has no workspace, suggest a device, agent, and directory. Once the user requests or agrees to a new session, call `launch` with an ID from the `devices` array returned by `sessions`:

```json
{
  "device": "<device-id>",
  "agent": "pi",
  "cwd": "/path/to/project"
}
```

Available agents are `pi`, `omp`, `opencode`, `codex`, `dsh`, and `claude`. The directory must exist. Relative paths and `~/` start at the device's home directory.

`mode` can select a DSH preset such as `cordis` (Creator), an OpenCode primary agent such as `plan`, or a Claude Code agent. Omit it to use the host's configured default.

The new session opens in DeepSeek Harness Desktop or a new terminal with Remote selected. Use the returned `session.id` as `sessionId` in subsequent requests.

## Native tools

`init` lists the workspace's tools and skills. If it returns `globalAgents.path`, read that file for the agent's instructions. Use `tools` to get the full definitions for the tools you need:

```json
{ "sessionId": "<session-id>", "names": ["read"] }
```

For example, use `call` to read two files in Pi:

```json
{
  "sessionId": "<session-id>",
  "calls": [
    { "name": "read", "arguments": { "path": "package.json" } },
    { "name": "read", "arguments": { "path": "src/index.ts" } }
  ]
}
```

The agent may run tools in the same batch concurrently. If one operation depends on another, send them in separate `call` requests. Check each tool's `isError` flag: even a failed batch can contain text, images, and file links from successful calls.

ChatGPT removes the middle of tool responses exceeding 10,000 tokens. Limit native tool output when needed.

## Messages

Use `chat` to share progress while the turn continues. Send the final message with `exit` to end the turn. In ChatGPT, exiting the default session also clears that selection. If the session is offline, `exit` reports that it couldn't deliver the message.

Messages and images entered in the agent arrive with later tool results. ChatGPT can also receive results from interrupted calls in the original conversation. After an interruption, check the returned results or the session's `history` before repeating an operation.

When the agent asks for a summary or title, the result includes its instructions and original input. Reply with `chat`, using the returned `request` ID as `replyTo`:

```json
{
  "sessionId": "<session-id>",
  "replyTo": "<request-id>",
  "text": "The Windows build passed. The executable is in dist/ and still needs to be signed."
}
```

While the agent is waiting for a reply, `call` returns `cancelled` without running the tools. Answer any further requests returned by `chat`, then issue any calls you still need.

## Files and images

`transfer` resolves relative paths in each session's working directory on its own device. It creates missing directories. Set `overwrite` to `true` to replace existing files.

### From ChatGPT

List the destination paths in the same order as the attachments:

```json
{
  "paths": ["assets/reference.png", "data/input.csv"],
  "files": ["/mnt/data/reference.png", "/mnt/data/input.csv"]
}
```

ChatGPT converts the attachment references into downloadable file objects.

### Export files

```json
{
  "sessionId": "<session-id>",
  "paths": ["build/output.zip", "renders/preview.png"]
}
```

Use `resources/read` with each returned URI to download the file. The link points to the file on the source device, so keep the session connected until the download finishes. ChatGPT handles the download and may ask for approval.

Native image results also carry `chappie://` references. Pass a reference to `transfer.paths` to retrieve those exact bytes, or use the original file path to export the source image.

### Between sessions

From the source session, send the file with `to`:

```json
{
  "sessionId": "<source-session>",
  "paths": ["build/output.zip"],
  "to": {
    "sessionId": "<destination-session>",
    "paths": ["downloads/output.zip"]
  }
}
```

From the destination session, retrieve the same file with `from`:

```json
{
  "sessionId": "<destination-session>",
  "paths": ["downloads/output.zip"],
  "from": {
    "sessionId": "<source-session>",
    "paths": ["build/output.zip"]
  }
}
```

Completed files remain available if another file fails or the transfer is cancelled.

## Local tools

Every agent has `transfer` by default. When an agent initiates a transfer, `paths` refers to its own device. Use `to` or `from` for the other session, or `files` to import attachments. An agent can use `paths` alone when returning files to the MCP client that requested the work.

Enable [`localTools`](setup.md#configuration) to control other sessions. `remote_sessions` lists Remote workspaces and identifies the calling session in `self`. Use `remote_launch` to [start a new session](#starting-a-session).

Pass the target `sessionId` to `remote_tools`, `remote_call`, `remote_chat`, and `remote_exit` each time. Read the instructions at `globalAgents.path` when `remote_tools` returns it. Answer [model requests](#messages) with `remote_chat` and `replyTo`.
