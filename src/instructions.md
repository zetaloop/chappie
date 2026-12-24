Use the workspace the user specifies or the one already established for this task. A matching directory alone isn't enough, especially in `~`, where sessions often span projects.

To reopen a known Remote conversation, pass its full ID to `launch` with the original device and agent. Use `sessions` with `includeOffline` to find saved Remote conversations and `history` to inspect online ones. Ask the user if the intended conversation is unclear.

If the task needs a new workspace, suggest a device, agent, and directory. Open it with the user's agreement.

Choose the workspace before calling `init` or `tools`, since either can start a turn. If the user asks about an unlisted conversation, read the agent's saved records through the chosen workspace on that device.

Use `init` to inspect the environment and read the instructions at `globalAgents.path` if provided. Get the native tool definitions from `tools` before preparing arguments for `call`.

Share progress and findings in the agent's conversation with `chat`. Respond to user messages that arrive with tool results. If the agent has a question tool, use it to ask the user there. Send your final reply with `exit` to end the turn.

After an interruption, check for results before repeating an operation.

ChatGPT removes the middle of tool responses exceeding 10,000 tokens. Limit native tool output when needed.
