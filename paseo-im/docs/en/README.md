# Documentation map (English)

This page is the English entry point to the docs. Deep engineering docs under `docs/` are Chinese-canonical; this map summarizes them and links to the source.

## Language policy

- **English-first public surface**: root `README.md`, `CONTRIBUTING.md`, `SECURITY.md`, `CODE_OF_CONDUCT.md`, `OVERVIEW.md`, and the issue/PR templates. Chinese README: [README.zh-CN.md](../../README.zh-CN.md); Chinese marketplace overview: [OVERVIEW.zh-CN.md](../../OVERVIEW.zh-CN.md).
- **Chinese-canonical deep docs**: the `docs/` files below keep Chinese as their authoritative text (log excerpts, exact error strings, and contributor conventions are written there).
- **English entries are welcome** in append-only records ([acceptance-log.md](../acceptance-log.md) and [gotchas.md](../gotchas.md)); maintainers may lightly harmonize style after merge.

## Documentation map

| Doc | Status | What it covers |
| --- | --- | --- |
| [docs/publisher-guide.md](../publisher-guide.md) | living | 插件发布 / 安装 / app.paseo.sh 授权 / 发布检查清单（中文图文） |
| [publisher-guide.md](../en/publisher-guide.md) | living | Illustrated plugin publishing, installation, and authorization guide (English) |
| [OVERVIEW.zh-CN.md](../../OVERVIEW.zh-CN.md) | living | Chinese marketplace overview (registry listing) |
| [docs/README.md](../README.md) | living | Chinese documentation map, audience/status table, single-source-of-truth rules |
| [status.md](../status.md) | living | Current channel states, defect fix index (with commits), no-human acceptance commands, backlog |
| [gotchas.md](../gotchas.md) | living | Debugging knowledge base: runtime constraints, protocol traps, channel-specific sections §5.x, forensics, dependency/install rules |
| [acceptance-log.md](../acceptance-log.md) | append-only | Dated live acceptance and fix records with evidence and uncovered items |
| [webui-acceptance.md](../webui-acceptance.md) | living | WebUI / install / version-compatibility acceptance checklist (A–F) |
| [channel-test-matrix.md](../channel-test-matrix.md) | living | 12 channels × 11 credential-free test categories: coverage and gaps |
| [design.md](../design.md) | living | Architecture, contracts, dependency strategy, client UI, brand assets, risk register |
| [archive/plan.md](../archive/plan.md) | archived | Initial implementation plan (2026-11-07, no longer updated) |
| [archive/channel-icons-plan.md](../archive/channel-icons-plan.md) | archived | Channel brand icon plan (2026-12-18, implemented) |

Repository-level docs: [README.md](../../README.md), [OVERVIEW.md](../../OVERVIEW.md) (registry listing), [CONTRIBUTING.md](../../CONTRIBUTING.md), [AGENTS.md](../../AGENTS.md) (agent collaborator rules, Chinese), [SECURITY.md](../../SECURITY.md), [CODE_OF_CONDUCT.md](../../CODE_OF_CONDUCT.md).

## Single source of truth

- **Version requirement**: `paseo-plugin.json` → `requirements.paseo`; root READMEs and OVERVIEW must reference the same string (`npm run check:docs` enforces this).
- **Channel status**: [status.md](../status.md) §1; root READMEs only summarize and link.
- **Live acceptance records**: append to [acceptance-log.md](../acceptance-log.md); [gotchas.md](../gotchas.md) holds root cause / fix / verification without duplicating the dated log.
- **Test counts**: not hard-coded in docs; `npm test` is the source of truth.
- **Brand icon**: manifest `assets/icon.png` (512×512) for plugin lists/settings; inline SVG in `client/logo.ts` for the sidebar and Command Center; update procedure in [design.md](../design.md) §6.

## Checking docs

Run `npm run check:docs` (version references, gotchas section refs, nav coverage, gate parity) and `npm test` (includes redaction and docs-link guards). When adding or renaming a doc, update both maps (`docs/README.md` and this page) — `check:docs` verifies both cover every doc.
