# IM for Paseo

Connect twelve messaging platforms to Paseo agents from one plugin: Feishu (Lark), WeChat, DingTalk, WeCom bot, WeCom self-built app, QQ, Slack, Telegram, Discord, WhatsApp, iMessage, and Matrix. A message that arrives in a connected chat is sent to the selected Paseo agent, and the agent's answer is delivered back in the channel's native form: an edited message, a streaming card or message, a typing indicator, or chunked text.

![IM screen with twelve channels and the plugin settings entry](https://raw.githubusercontent.com/ClarePhang/paseo-im/main/assets/screenshots/im-screen-en.png)

## How it works

Each connection runs a channel adapter in the plugin's daemon process. The adapter holds the channel transport (long polling, WebSocket, Socket Mode, HTTP callback, or the local Messages database), normalizes inbound messages, and sends replies through the platform API. A channel-agnostic bridge handles access policy, routing, per-conversation serialization, progress display, clarification questions, and result re-delivery after wait timeouts.

Each connection chooses a destination: an existing Paseo chat, or a workspace where each IM conversation gets its own agent with a selected provider, model, mode, thinking level, and optional system prompt.

## Setup

Requires Paseo **0.16.0 or newer** (`requirements.paseo: ">=0.16.0"`).

After the plugin is installed, open **IM** in the sidebar, select a channel, and provide that platform's credentials (bot token, app ID and secret, or homeserver login). WhatsApp, WeChat, and the WeCom bot use a QR pairing flow inside the screen. Choose a message destination for the connection.

Some channels have host or network requirements:

- **iMessage** requires a macOS daemon host with Full Disk Access and Messages automation; it is not supported on Linux.
- **WeCom self-built app** requires a publicly reachable callback base URL.
- **Telegram, Slack, Discord, Feishu, DingTalk, and QQ** need the platform's bot credentials and the permissions noted in the repository's channel table.

## Capabilities

- Progress is shown natively per channel where supported: message editing (Telegram, Discord, WhatsApp, Matrix), streaming messages or cards (Slack, WeCom, DingTalk, Feishu), and typing indicators elsewhere.
- Agent clarification questions are relayed to the chat and answered by replying with an option number.
- Group admission, per-chat routing overrides, image input limits, busy behavior, and the delayed result wait window are configurable.
- **Bot settings** and **Language** are separate plugin settings tabs. The language preference (Auto, English, Simplified Chinese) is stored per device and applies to plugin-rendered content; host-rendered labels follow the Paseo app language.

![Bot settings tab](https://raw.githubusercontent.com/ClarePhang/paseo-im/main/assets/screenshots/settings-en.png)

## Data and network

The plugin reads the local daemon credential to open its bridge connection to the same Paseo host and talks only to the configured channel platform APIs. Message text, media, and agent replies pass between those platforms and the selected Paseo agent; no other destination is used. Credentials are stored in 0600 files under the plugin data directory, and connection settings carry an optimistic revision so several clients can edit safely.

## Limits

- WeChat runs on an undocumented iLink bot API and WhatsApp on the unofficial Baileys protocol. Both can break without notice and carry account risk.
- Matrix currently ships without end-to-end encryption.
- Voice messages are stored as files, not transcribed.
- Attachment retention is a reserved setting; automatic attachment cleanup is not implemented yet.
- Channel support and live verification status vary by platform; the repository's `docs/status.md` tracks the current state.
