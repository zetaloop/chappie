# Chappie

Control your coding agents from ChatGPT, Gemini, or another agent. Follow the conversation, watch commands run, and see file changes in the agent's own interface.

## Setup

On the computer that will run the broker, install Chappie with Node.js 26 or later:

```sh
pnpm add -g @zetaloop/chappie --config.minimum-release-age=0
```

Install the plugin in each agent you want to use:

| Agent                                                               | Install                                             |
| ------------------------------------------------------------------- | --------------------------------------------------- |
| [Pi](https://github.com/earendil-works/pi)                          | `pi install npm:@zetaloop/chappie`                  |
| [Oh My Pi](https://github.com/can1357/oh-my-pi)                     | `omp plugin install @zetaloop/chappie`              |
| [OpenCode](https://github.com/anomalyco/opencode)                   | `opencode plugin add @zetaloop/chappie`             |
| [Codex](https://github.com/openai/codex)                            | [Plugin and provider setup](docs/setup.md#codex)    |
| [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) | [Desktop setup](docs/setup.md#deepseek-harness)     |
| [Antigravity](https://antigravity.google/)                          | [Control other agents](docs/setup.md#antigravity)   |
| [Claude Code](https://code.claude.com/)                             | [Plugin and model setup](docs/setup.md#claude-code) |

Open your project in the agent you want to control and select Chappie's **Remote** model. You can also ask your assistant to start a new session or reopen a saved Remote conversation on any [connected device](docs/setup.md#multiple-devices).

## With ChatGPT

Run the broker through [otunnel](https://github.com/zetaloop/otunnel) with this MCP configuration:

```yaml
mcp:
  commands:
    - channel: main
      command: chappie
```

Add the tunnel as an app in ChatGPT's developer mode. Then try:

> Use \@Chappie to review the latest changes in my Pi session named Website and find out why the build failed.

You can send files in either direction. Attach a screenshot in ChatGPT, for example, or ask for a copy of the build log.

Messages you type in the agent reach ChatGPT with the next tool results. To continue from another chat or branch, ask ChatGPT to reconnect to the same agent session.

## With Gemini

[Enable Streamable HTTP](docs/setup.md#streamable-http) on the broker and add the HTTPS endpoint as a [custom app in Gemini](https://support.google.com/gemini/answer/17209137). You can share the broker that otunnel runs for ChatGPT.

In a new chat, select `@Chappie` in your first message.

## Between agents

Agents can work together on one computer or [across devices](docs/setup.md#multiple-devices). Here's how to run a Windows build from your Mac.

Start `chappie` in a terminal if the broker isn't already running. On the Mac, enable local tools in `~/.chappie/config.json` before starting your agent:

```json
{ "localTools": true }
```

Select **Remote** in the Windows session. On your Mac, keep your usual model and ask:

> Use the Pi session named Atlas on my Windows PC to build the release executable and copy it to `dist/` on this Mac.

## Other MCP clients

Use `chappie` as the stdio server command, or connect to an existing broker over [Streamable HTTP](docs/setup.md#streamable-http). See the [tool guide](docs/tools.md) for examples.
