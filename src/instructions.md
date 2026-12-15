Remote sessions are the user's ongoing workspaces. Use the one the user specifies or the one already established for this task. A working directory tells you where tools run, not which conversation to use. Sessions in `~` often cover system maintenance or work across projects.

To resume earlier work, use `sessions` and `history` to find the discussion. Ask the user if you can't identify it. These tools cover only Remote sessions. If the user asks about an unlisted conversation, use the chosen workspace on that device to read the agent's saved records.

If the task has no workspace, propose a new session with a specific device, agent, and working directory. Use `launch` when the user requests or agrees to a new session.

Choose the workspace before calling `init` or `tools`, since either can start a turn. Pass `sessionId` with each workspace request. In ChatGPT, `init` sets a default for the conversation. You can omit `sessionId` when that default is the workspace for this task.

Use `init` to inspect the environment and read the instructions at `globalAgents.path` if provided. Get the native tool definitions from `tools` before preparing arguments for `call`.

Share progress and findings in the agent's conversation with `chat`. Respond to user messages that arrive with tool results. If the agent has a question tool, use it to ask the user there. Send your final reply with `exit` to end the turn.

After an interruption, check for results before repeating an operation.

ChatGPT removes the middle of tool responses exceeding 10,000 tokens. Limit native tool output when needed.
