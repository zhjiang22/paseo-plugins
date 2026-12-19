# paseo-im 文档导航

本目录是插件知识库与协作约定索引。**活文档**随代码更新，**历史**仅作归档参考。

## 文档地图

| 文档 | 受众 | 状态 | 内容 |
| --- | --- | --- | --- |
| [README.md](../README.md)（English 默认）/ [README.zh-CN.md](../README.zh-CN.md) | 用户 / 贡献者 | 活文档 | 简介、安装、12 渠道能力、路由与安全、开发说明 |
| [en/README.md](./en/README.md) | English readers | 活文档 | 英文文档地图、语言分工、各文档英文摘要与链接 |
| [publisher-guide.md](./publisher-guide.md) | 发布者 / 维护者 | 活文档 | 插件发布与安装图文指南：`paseo plugin add`、app.paseo.sh 授权、设置页与发布清单 |
| [en/publisher-guide.md](./en/publisher-guide.md) | English readers | 活文档 | English illustrated plugin publishing & installation guide |
| [OVERVIEW.md](../OVERVIEW.md) / [OVERVIEW.zh-CN.md](../OVERVIEW.zh-CN.md) | registry 审查者 / 用户 | 活文档 | 插件市场双语展示页：工作原理、设置、数据与网络、能力与限制 |
| [status.md](./status.md) | 维护者 / 贡献者 | 活文档 | 通道状态、缺陷修复索引（commit 对照）、无人工验收命令集、待办 |
| [gotchas.md](./gotchas.md) | 维护者 / 贡献者 | 活文档 | 踩坑与调试知识库；每条含现象/根因/修复/验证 |
| [acceptance-log.md](./acceptance-log.md) | 维护者 / 审查者 | 追加式 | 实机验收与修复流水（按时间追加，含证据与未覆盖项） |
| [webui-acceptance.md](./webui-acceptance.md) | 维护者 / 贡献者 | 活文档 | WebUI / 安装 / 版本兼容自测验收清单 |
| [channel-test-matrix.md](./channel-test-matrix.md) | 贡献者 | 活文档 | 12 渠道 × 11 类无凭证可测项穷举矩阵与缺口 |
| [design.md](./design.md) | 贡献者 | 活文档 | 架构、契约、依赖策略、品牌资源、风险登记 |
| [archive/plan.md](./archive/plan.md) | 历史参考 | 归档 | 2026-11-07 首版实施规划（不再更新） |
| [archive/channel-icons-plan.md](./archive/channel-icons-plan.md) | 历史参考 | 归档 | 2026-12-18 渠道品牌图标方案（已实施） |

协作约定见 [CONTRIBUTING.md](../CONTRIBUTING.md)（人类）、[AGENTS.md](../AGENTS.md)（agent）、[SECURITY.md](../SECURITY.md)、[CODE_OF_CONDUCT.md](../CODE_OF_CONDUCT.md)。

## 单一事实源

- **语言分工**：对外入口（`README.md`、`CONTRIBUTING.md`、`SECURITY.md`、`OVERVIEW.md`、issue/PR 模板）英文优先；`OVERVIEW.zh-CN.md` 为中文市场展示页；`docs/` 深度文档中文母版，英文地图见 [en/README.md](./en/README.md)；append-only 记录（`acceptance-log.md` / `gotchas.md`）允许英文条目。
- **版本要求**：只维护 `paseo-plugin.json` 的 `requirements.paseo`；README / README.zh-CN / OVERVIEW 必须引用同一字符串（`npm run check:docs` 校验）。
- **通道状态**：只维护 [status.md](./status.md) §1；README / README.zh-CN 只放摘要并链接，不复述细节。
- **实机验收记录**：只追加到 [acceptance-log.md](./acceptance-log.md)；[gotchas.md](./gotchas.md) 只写根因/修复/验证，不重复流水账。
- **用例数**：文档不写死测试数量（易漂移）；以 `npm test` 为准，矩阵只描述覆盖与缺口。
- **品牌图标**：插件列表/设置页用 manifest 的 `assets/icon.png`（512×512）；侧栏与 Command Center 用 `client/logo.ts` 内联 SVG；改图流程见 [design.md](./design.md) §6 品牌资源。

## 维护检查

- 改文档后运行 `npm run check:docs`（版本一致性、gotchas 章节引用、导航覆盖、矩阵不写死用例数）与 `npm test`（含脱敏/文档链接守卫）。
- 新增或改名 `docs/*.md` 时同步本页地图（`check:docs` 会检查导航是否覆盖所有文档）。
- 日志与文档示例一律使用占位符（`<msg-id>`、`<daemon-host>`、`token-abc` 等），禁止真实 ID、本机绝对路径与私有主机名。
