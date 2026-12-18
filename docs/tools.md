# Tools

Chappie provides these tools over stdio and [Streamable HTTP](setup.md#streamable-http). Agent sessions also provide [local tools](#local-tools).

| Tool       | Purpose                                                           |
| ---------- | ----------------------------------------------------------------- |
| `sessions` | List connected devices and agent workspaces.                      |
| `launch`   | Start an agent session on a connected device.                     |
| `init`     | Read the workspace environment and tool catalog.                  |
| `tools`    | Read the selected session's native tool definitions.              |
| `call`     | Execute a native tool batch.                                      |
| `chat`     | Send an assistant message or answer a model request.              |
| `exit`     | Send a final message and end the remote turn.                     |
| `history`  | Read a session's native records to identify its project and task. |
| `transfer` | Import attachments, export files, or copy files between sessions. |

## Sessions

Use `sessions` and `history` to find the conversation you're continuing. `history` returns native conversation records as text, with attachment metadata.

Several workspaces can share a directory, and a session in `~` may span many projects. Choose the workspace before calling `init` or `tools`: reading the tool catalog can start a turn.

Pass the workspace's `sessionId` with each request, including `init`. In ChatGPT, `init` also saves the default session for that conversation. You can then omit `sessionId` or specify another target for a single request. Saved defaults survive broker restarts.

The list contains sessions using Chappie's Remote model. The `devices` array lists connected devices on which new sessions can be launched. In ChatGPT, `defaultSessionId` identifies the conversation's saved target.

The optional `activity` describes the current request: a `call` lists its tool names, `chat` sends an assistant message, and `generation` lists the kinds of text requested by the agent.

## Starting a session

If the task has no workspace, propose a device, agent and working directory. Use `launch` when the user requests or agrees to a new session:

```json
{
  "device": "<device-id>",
  "agent": "pi",
  "cwd": "/path/to/project"
}
```

Choose `device` from the returned `devices` array. `agent` selects `pi`, `omp`, `opencode`, `codex`, `dsh`, or `claude`. The working directory must exist; relative paths and `~/` start at the device's home directory.

`mode` can select a DSH preset such as `cordis` (Creator), an OpenCode primary agent such as `plan`, or a Claude Code agent. Omit it to use the host's configured default.

DSH opens the session in Desktop; terminal agents open in a new terminal. The session uses Chappie's Remote model. Use the returned `session.id` as `sessionId` in subsequent requests.

## Native tools

`init` includes a short tool catalog. When `globalAgents.path` is returned, read that file for the agent's instructions. Use `tools` for full definitions:

```json
{ "sessionId": "<session-id>", "names": ["read", "bash"] }
```

Names and parameters come from the selected agent. For example, a Pi session accepts this batch:

```json
{
  "sessionId": "<session-id>",
  "calls": [
    { "name": "read", "arguments": { "path": "package.json" } },
    { "name": "read", "arguments": { "path": "src/index.ts" } }
  ]
}
```

The agent schedules the tools within each batch. Separate requests are ordered within a session; different sessions can execute independently.

ChatGPT removes the middle of tool responses exceeding 10,000 tokens. Limit native tool output when needed.

## Messages

`chat` shows progress in the selected session while the turn continues:

```json
{
  "sessionId": "<session-id>",
  "text": "The parser accepts the input. I'm checking how its caller handles the result."
}
```

Messages and images entered in the agent arrive with later tool results. ChatGPT can also receive results from interrupted calls in the original conversation. After an interruption, check the returned results or the session's `history` before repeating an operation.

Send the final message with `exit` to finish the turn. This clears the conversation's default if it points to that session. If the target is offline, `exit` reports that the message was not delivered.

When the agent requests a summary or title, the result includes its instructions and original input. Reply with `chat`, using the returned `request` ID as `replyTo`:

```json
{
  "sessionId": "<session-id>",
  "replyTo": "<request-id>",
  "text": "The requested summary."
}
```

A `call` made while a model request is pending returns `cancelled` without running. Reply to the request, then issue any calls still needed. The response to `chat` may include another request.

## Files and images

Local paths resolve on the selected session's device, relative to its working directory.

### From ChatGPT

Pair destination paths with ChatGPT attachments:

```json
{
  "paths": ["assets/reference.png", "data/input.csv"],
  "files": ["/mnt/data/reference.png", "/mnt/data/input.csv"]
}
```

ChatGPT converts the attachment references into downloadable file objects. Chappie creates parent directories.

### Export files

Export files from the selected session:

```json
{
  "sessionId": "<session-id>",
  "paths": ["build/output.zip", "renders/preview.png"]
}
```

Use `resources/read` with each returned link's URI to download the file. ChatGPT handles the download and may ask for approval.

Native image results also carry `chappie://` references. Pass a reference to `transfer.paths` to retrieve those exact bytes, or use the original file path to export the source image.

### Between sessions

Send files using `to`:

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

Retrieve files using `from`:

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

Each side resolves paths on its own device. Completed files remain available if another file fails or the transfer is cancelled.

## Local tools

Every agent session provides `transfer`. Enable `localTools` in Chappie's configuration for the complete tool set:

| Tool              | Purpose                                                                     |
| ----------------- | --------------------------------------------------------------------------- |
| `remote_sessions` | List connected devices and target sessions, with the caller's ID in `self`. |
| `remote_launch`   | Open a new agent session on a connected device.                             |
| `remote_tools`    | Read the target session's native tool definitions.                          |
| `remote_call`     | Execute a native tool batch in the target session.                          |
| `remote_chat`     | Share progress or answer a model request in the target session.             |
| `remote_exit`     | Send a final message and end the target session's current turn.             |
| `transfer`        | Exchange files and attachments.                                             |

Agent-to-agent calls take an explicit `sessionId`. Select Chappie's Remote model in the target, or [launch a new session](#starting-a-session). Read `globalAgents.path` when `remote_tools` returns it. Use `remote_chat` with `replyTo` for a [generation request](#messages).
