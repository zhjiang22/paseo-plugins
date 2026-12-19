# Security Policy

## Reporting a vulnerability

Report privately via **GitHub Security Advisories** (repository Security tab → Report a vulnerability). Do **not** disclose details in public issues, PRs, or IM chats.

Include: affected version (commit/tag), channel, reproduction steps or PoC, impact assessment.

## Commitment

- Acknowledge receipt within 48 hours and provide an initial assessment and fix plan within 7 days.
- Details remain private until a fix is released; reporters are credited after release if they agree.

## High-sensitivity areas

This project connects to multiple IM platforms. Report issues privately first for:

- Credential storage and reading (`$PASEO_HOME/plugin-data/paseo-im/secrets/`, `server/secret-store.ts`)
- Trust boundary for third-party IM input (treat all inbound content as untrusted: `server/bridge.ts`, each channel's `normalize.ts`)
- Undocumented-protocol channels (WeChat / iMessage: `server/channels/weixin/`, `imessage/`)
- Redaction guard bypasses (gaps in `scripts/check-redaction.mjs` rules)

## Out of scope

- Platform-side account risk for unofficial protocol channels (WeChat / WhatsApp / iMessage bans, rate limits) is not a security vulnerability.
- Dependency vulnerabilities: notify upstream as well; a heads-up is welcome so we can upgrade.

## 中文摘要

请通过 GitHub Security Advisories 私下报告，不要在公开 issue/PR/IM 会话中披露细节；48 小时内确认、7 天内给出初步评估；凭据存储、入站信任边界、非公开协议通道、脱敏守卫绕过属高敏区域；平台封号/限流与依赖自身漏洞不在本政策范围内。
