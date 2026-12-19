# paseo-im

<img src="assets/icon.png" width="96" height="96" alt="paseo-im logo">

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](./LICENSE)
[![CI](https://github.com/ClarePhang/paseo-im/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/ClarePhang/paseo-im/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/ClarePhang/paseo-im)](https://github.com/ClarePhang/paseo-im/releases)
![Channels](https://img.shields.io/badge/IM%20channels-12-blue)
![Paseo](https://img.shields.io/badge/Paseo-%3E%3D0.16.0-green)

**Connect 12 IM channels to Paseo agents.** Send a message from Feishu (Lark), WeChat, DingTalk, WeCom (bot), WeCom (self-built app), QQ, Slack, Telegram, Discord, WhatsApp, iMessage, or Matrix; the bound Paseo agent replies in the channel's native form — edited message, streaming card, typing indicator, or chunked text.

[中文 / Chinese](./README.zh-CN.md)

- **12 channels in one plugin** — credential fields or QR pairing per channel, with branded channel icons.
- **Native progress replies** — streaming cards/messages, message edits, and typing indicators per platform.
- **Routing and safety** — existing chat or per-conversation workspace agent, access allowlists, group admission, optimistic revision locking, replay protection, and timeout re-delivery.
- **Bilingual settings** — separate **Bot settings** and **Language** tabs; the language preference (Auto / English / 简体中文) is stored per device.

## Quick start

Requires Paseo **0.16.0 or newer** (manifest `requirements.paseo: ">=0.16.0"`; the plugin loads the host's own `@getpaseo/client` at runtime instead of bundling a fixed copy).

```sh
paseo plugin add clarephang/im
```

1. Install the plugin (published as TypeScript source; `npm ci --omit=dev --ignore-scripts` runs and builds at install).
2. Open **IM** in the Paseo sidebar and choose a channel.
3. Enter that platform's bot credentials or complete QR pairing, then choose a message destination (an existing Paseo chat or a workspace).

For a local directory checkout, run `npm ci --omit=dev --ignore-scripts` inside it first (a directory source is built in place and does not run the manifest `build`), then:

```sh
paseo plugin add /absolute/path/to/paseo-im
```

An **IM** entry appears in the sidebar after install (the sidebar row and Command Center use the same inline SVG logo), and the plugin list/settings show `assets/icon.png`. Full walkthrough — local install, `app.paseo.sh` plugin authorization, settings tabs, and the registry pre-publish checklist: [Paseo plugin publishing & installation](./docs/en/publisher-guide.md) · [中文图文指南](./docs/publisher-guide.md). Marketplace overview: [OVERVIEW.md](./OVERVIEW.md) · [OVERVIEW.zh-CN.md](./OVERVIEW.zh-CN.md).

## Screenshots

![IM sidebar screen: 12 channels and plugin settings](assets/screenshots/im-screen-en.png)

| Bot settings | Language |
| --- | --- |
| ![Bot settings](assets/screenshots/settings-en.png) | ![Language preference](assets/screenshots/language-en.png) |

## How it works

```mermaid
flowchart LR
  IM[IM channel] --> Adapter[Channel adapter]
  Adapter --> Bridge[Bridge: policy, routing, queue]
  Bridge --> Agent[Paseo agent]
  Agent --> Progress[Native progress reply]
  Progress --> IM
```

Each connection runs a channel adapter in the plugin's daemon process: it holds the transport (long polling, WebSocket, Socket Mode, HTTP callback, or local Messages database), normalizes inbound messages, and sends replies through the platform API. A channel-agnostic bridge handles access policy, routing, per-conversation serialization, progress display, clarification questions, and timeout recovery.

## Who it is for

- **Personal multi-IM assistant** — talk to one Paseo agent from whichever messaging app is open.
- **Per-conversation workspaces** — give each IM conversation its own agent with a selected provider, model, mode, thinking level, and system prompt.
- **Group access control** — approve pending group joins and choose whether group messages need an @/reply mention or all messages are accepted.

## Channels

| Channel | Credentials | Progress display | Notes |
| --- | --- | --- | --- |
| Telegram | Bot Token from @BotFather | edit-in-place + typing | DM direct reply; group @/reply trigger; native topic threads |
| Slack | Bot Token (xoxb) + App Token (xapp), Socket Mode required | native streaming | needs `connections:write` scopes |
| Discord | Developer Portal Bot Token | edit-in-place + typing | enable Message Content Intent; first @ in a guild auto-creates a thread |
| Feishu (Lark) | App ID + App Secret (feishu/lark domain) | cardkit streaming card (falls back to plain send) | needs `im:message` read + `im:resource` upload |
| DingTalk | Client ID + Client Secret | AI Card streaming | bot capability must be enabled; expired sessionWebhook falls back to bot API |
| QQ | AppID + AppSecret | typing | markdown rejection falls back to plain text; passive reply window limits |
| WeCom (bot) | Bot ID + Secret, or QR pairing | official streaming replyStream | — |
| WeCom (self-built app) | corpId / agentId / secret / token / AESKey | encrypted reply + proactive send | **needs a publicly reachable callback base URL** |
| WhatsApp | QR pairing (Baileys multi-device) | edit + composing + read receipt | unofficial protocol, ban risk; self-chat default can be relaxed in policy |
| WeChat | QR login + pairing code (iLink bot API) | typing (sendtyping) | private chat only; unofficial protocol, stability risk |
| iMessage | none (macOS permissions) | direct final reply | macOS daemon only: Full Disk Access + Messages automation; unsupported on Linux |
| Matrix | homeserver + accessToken, or password | m.replace edit + typing | E2EE not yet supported |

Live verification status is tracked in [docs/status.md](./docs/status.md) (single source of truth): QQ / Telegram / WeChat are live on this host, Feishu / Discord are community live-verified, and the remaining adapters have unit tests pending credentials. Dated records are in [docs/acceptance-log.md](./docs/acceptance-log.md).

## Routing (message destination)

Each connection picks a default destination, overridable per conversation:

- **Existing Paseo chat**: messages enter the same agent and history (multi-session sharing optional).
- **Workspace**: each IM conversation spawns its own agent in the workspace (provider/model/mode/thinking/system prompt configurable).

Saving a new destination automatically migrates per-conversation bindings that followed the previous agent — see gotchas §5.8.

## Access & security

- Direct messages: everyone, or an allowlist (channel-specific sender id shape).
- Group trigger: @/reply or all messages; admission: allowlist / group admin / everyone.
- Group joining: auto, or approve-first (approve/remove from the settings page).
- Secrets (token/secret) stored at `$PASEO_HOME/plugin-data/paseo-im/secrets/<id>.json` (0600); connection config contains no secrets; writes use optimistic locking.
- Dispatch replay protection: deterministic id per inbound message, verified against the agent timeline after recovery — never sent twice.
- Timeout re-delivery: on wait timeout the task keeps running and the result is re-delivered to the original conversation (explicit failures retry at most three times; ambiguous outcomes are never retried).
- Agent clarification questions are forwarded to the IM chat; reply with an option number to answer on the user's behalf.

## Bot settings

Image input limits (original size cap / per-image model cap / total cap / count), attachment retention (reserved setting; automatic cleanup is not yet implemented), busy behavior (queue or steer), delayed re-delivery wait window.

Edit them in **Settings → Plugins → IM** (tabs **Bot settings** / **Language**), or open the same settings with the **Plugin settings** button on the IM sidebar screen. The sidebar screen is focused on channels and connections; Language is a per-device preference (Auto / English / 简体中文) that applies immediately to plugin-rendered content; host-rendered title labels still follow the Paseo app language.

## Docs

| Doc | Content |
| --- | --- |
| [OVERVIEW.md](./OVERVIEW.md) / [OVERVIEW.zh-CN.md](./OVERVIEW.zh-CN.md) | Marketplace overview (English / Chinese) |
| [docs/README.md](./docs/README.md) | Documentation map: audience, living vs historical, single-source rules |
| [docs/en/README.md](./docs/en/README.md) | English documentation map and language policy (deep docs are Chinese-canonical) |
| [docs/en/publisher-guide.md](./docs/en/publisher-guide.md) | Illustrated plugin publishing, installation, authorization, and verification guide |
| [docs/publisher-guide.md](./docs/publisher-guide.md) | 插件发布与安装图文指南（中文） |
| [docs/status.md](./docs/status.md) | Current status handbook: channel states, defect fix index (commit map), no-human acceptance commands, backlog |
| [docs/gotchas.md](./docs/gotchas.md) | Pitfalls/experience/debugging knowledge base (runtime constraints, protocol traps, channel-specific items, forensics, version/install acceptance) |
| [docs/acceptance-log.md](./docs/acceptance-log.md) | Dated live acceptance and fix records (appended over time) |
| [docs/channel-test-matrix.md](./docs/channel-test-matrix.md) | 12 channels × 11 categories credential-free test matrix |
| [docs/design.md](./docs/design.md) | Architecture design |
| [docs/webui-acceptance.md](./docs/webui-acceptance.md) | WebUI / install / version-compatibility acceptance checklist |
| [docs/archive/plan.md](./docs/archive/plan.md) | Historical implementation plan (archived) |

## Contributing

Human and agent contributors are equally welcome:

- [CONTRIBUTING.md](./CONTRIBUTING.md): setup, gates, commit conventions, PR checklist, maintainer conventions
- [AGENTS.md](./AGENTS.md): agent collaborator operating rules (gate iron rules / boundaries / knowledge loop / collaboration boundaries / disclosure)
- [SECURITY.md](./SECURITY.md): private vulnerability reporting
- [CODE_OF_CONDUCT.md](./CODE_OF_CONDUCT.md): code of conduct
- PRs with agent involvement must disclose participation level and model per the PR template (Harness Model format)

## Development

```sh
npm install
npm run typecheck   # dual tsconfig (server + client)
npm test            # node --test (runs TS natively, Node 22.18+) + redaction/docs-link guards
npm run check:package
npm run check:runtime
npm run check:docs  # documentation consistency guard (version/cross-refs/nav)
npm run check:all   # run all gates above (required before PR)
paseo plugin install /absolute/path/to/paseo-im   # or reload during local development
```

Layout: `server/channels/<channel>/` per-channel adapter (transport + normalize + send + pairing); `server/` bridging engine (policy/routing/queue/progress/questions/deferred/bridge/manager); `shared/` contracts (model/config/RPC, shared by client+server); `client/` settings UI (RN primitives); `tests/` node:test unit tests (all fake transports, no real network).

## License

MIT — see [LICENSE](./LICENSE). Third-party attribution and dependency license audit: [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md). Channel protocol facts ported from xmanrui/dsh-im (MIT), with provenance noted in file headers. The WeChat and iMessage channels use unpublished or unofficial protocols; stability and account risk apply, and use implies acknowledgement and acceptance.

Reference implementations: [dsh-im](https://github.com/xmanrui/dsh-im) (channel protocol facts, MIT) and [paseo-telegram](https://github.com/Daaaaave/paseo-telegram) (plugin layout template, MIT).
