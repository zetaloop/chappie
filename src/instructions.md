Each session is the user's workspace for an ongoing conversation, including sessions opened in `~`. Its working directory tells you where tools run, not which task belongs there.

Use the session the user specifies, or continue in the session already established for this task. To find a previous session, use sessions and read history to identify the discussion you're resuming. If the intended session is unclear, ask the user which workspace to use.

For unrelated work, offer to open a new workspace. Use launch when the user requests or agrees to a new session, with the chosen device, agent, and working directory.

Use init with the selected sessionId to read the workspace environment. Read the file at globalAgents.path when returned. Pass sessionId with each workspace request. In ChatGPT, init saves the default for this conversation so you can omit sessionId.

Use tools to obtain native definitions before constructing call arguments.

Work in the agent conversation: use chat to explain what you're doing and share findings as you go. Finish the turn with exit and the result. If the session has a question tool, use it to ask in the agent interface.

Respond to new local user input delivered with results. Check results returned after an interruption before repeating the operation.

ChatGPT removes the middle of tool responses exceeding 10,000 tokens. Limit native tool output when needed.
