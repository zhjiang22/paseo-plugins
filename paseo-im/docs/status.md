# paseo-im 当前状态手册（Status Handbook）

> EN summary: all three flagship channels (QQ / Telegram / WeChat) are live-verified and bridged to one agent session. This file is the living handbook — channel states, defect fix index with commit map, no-human acceptance commands, backlog. Pitfall details live in `docs/gotchas.md`.

> 三通道实机在线的活文档：通道状态、缺陷修复索引（commit 对照）、自测/验收命令、待办清单。
> 变更后更新本文件；踩坑细节一律沉淀到 `docs/gotchas.md`，本文只放「是什么/怎么验/还欠什么」。

## 1. 通道状态（本机在线状态，更新至 2026-12-18）

| 渠道 | 连接 | 状态 | 绑定去向 | 备注 |
| --- | --- | --- | --- | --- |
| QQ | PaseoImQqBot | ✅ 在线 | 共同对话 agent | 官方 WS 长连接，断线 RESUME；实机收发/去重/准入/去向全通过 |
| Telegram | PaseoImTgBot | ✅ 在线 | 共同对话 agent（共享历史） | IPv6 黑洞修复后长轮询稳定；偶发 fetch failed 为瞬时抖动自动重试 |
| 微信 | PaseoWeChatBot | ✅ 在线 | 共同对话 agent（共享历史） | iLink 扫码配对实机闭环；二维码本地 PNG 生成；仅私聊 |
| 其余 9 渠道 | — | 适配器/单测齐备 | — | 实机联调待凭据，按 `docs/channel-test-matrix.md` K 清单逐渠道验收 |

说明：本表只记录本机持续在线的连接。飞书（进度卡片）、Discord（线程收信）等已有社区实机验证记录，见 [acceptance-log.md](./acceptance-log.md)；其余渠道凭据到位后按矩阵 K 清单验收。

会话绑定现状（`connections/<id>/state.json` 的 conversations）：QQ/TG/微信 DM 均指向共同对话 agent（target-agent）。修改去向请走 App「连接详情 → 消息去向」保存——save 时自动把跟随旧 agent 的会话绑定迁移/矫正（gotchas §5.8），无需手动清理。

## 2. 缺陷修复索引（实机调试全记录，按主题）

| 主题 | 现象 | 根因 | 细节 |
| --- | --- | --- | --- |
| Telegram 出站全网失败 | 连接报「网络错误」自动重试，同机 curl 正常 | WSL2 双栈域名 IPv6 路由黑洞，node 拨号卡 v6 不回退 v4 | gotchas §5.5 |
| 插件重载丢在途回复 | 重载窗口内的 agent 回复静默丢失 | 内存队列蒸发，job 冻结 dispatch null/sent | gotchas §7 |
| 微信配对无二维码 | 点击扫码配对无响应/白卡 | qrUrl 是 text/html 落地页 + pollLogin 30s 阻塞 + configure 鸡生蛋死锁 | gotchas §5.7 |
| 凭证输入无显示/切换 | 手机端无眼睛按钮 | labelAccessory 仅 web host 渲染 | gotchas §5.6 |
| 改去向不生效 | 换新 agent 后消息仍进旧会话 | 会话绑定压过 target + save 双实例竞态回滚 | gotchas §5.8 |
| 钉钉卡片无令牌（P0） | 整渠道进度流必坏 | 审查发现 | channel-test-matrix |
| P1×10 / P2×30 | 各渠道审查项 | 四组并行深审 | 审查修复提交线（36 文件 +1993/-295） | 同上 |
| 全新安装构建失败（issue #1） | `paseo plugin add` 报 `Could not resolve type dependency "@getpaseo/client"`，侧栏无 IM 入口 | `@getpaseo/client` 只在 devDependencies，`npm ci --omit=dev` 后生产树无包，宿主构建器连 `import type` 也要解析 | gotchas §8（依赖位置已被 2026-12-05 运行时宿主 client 方案取代，见 §8「版本耦合」） |
| Paseo 升级即拒装（0.17+） | 宿主升级后 `paseo plugin add` 被兼容范围拒绝 | runtime 打包固定 `@getpaseo/client` + 硬编码 appVersion，只能靠窄上界保平安 | gotchas §8「版本耦合」/ `tests/runtime-deps.test.ts` |
| 飞书进度卡片降级纯文本（issue #11） | 日志报 `230001 invalid msg_type: card`，卡片实体创建成功但发送失败 | 发送 cardkit 卡片消息 `msg_type` 必须是 `interactive`，插件传了 `card` | gotchas §5.11 / `tests/channels/feishu.test.ts` |
| 关联 closed 聊天不可用（issue #9） | 发消息报“所选的 Paseo 聊天当前不可用（可能已归档）”，目标 agent 实际只处于 `closed` | 0.14.0 起空闲 1 小时回收为 `closed`（0.21.0 起也含 settled error）；插件 `refreshLinkedAgent` 用 `timeline.refetch()` 期望恢复，但 0.19+ 读历史不再加载 runtime，应调用 `reload()` | gotchas §5.10 / `tests/agents.test.ts` |
| Paseo 0.19 飞书启动失败 | 连接详情报 `Cannot find module '@larksuiteoapi/node-sdk'` | 0.19 用共享 `plugin-process.js` 加载插件，`process.argv[1]` 指向 app.asar，运行时装载锚点失效 | gotchas §1「Paseo 0.19+ 追加约束」/ `tests/runtime-loader.test.ts` |
| 钉钉退避期间删连接插件崩溃（issue #7） | 删除连接后 IM 入口消失，宿主报 `Plugin process exited: paseo-im` | `void ensureConnected()` 的后台 promise 在 stop abort `sleep` 时逃逸为 unhandledRejection | gotchas §5.12 / `tests/channels/dingtalk.test.ts` |
| Discord 线程消息全缺 | 频道首条 mention 可达，线程内消息一律收不到，DM 正常 | `/gateway/bot` URL 无版本参数被按旧版对待，线程 MESSAGE_CREATE 不下发 | gotchas §5.13 |
| 设置页 P0 + 客户端双语 | 保存/反馈分散、双语缺失、错误明文包装噪声 | 表单混用保存模型、无 i18n 目录、宿主 RPC 只传 message | `cf1077f` / `9c86354` / gotchas §5.15 |
| 设置页信息架构（Bot settings / Language） | 全局设置挤在主屏底部；语言偏好无入口 | 单屏堆叠、宿主单 settings screen 无 tab | `c2ba129` / `313a8af` / gotchas §5.15 |
| Slack 渠道行图标缺失 | Slack 行空白，其余渠道正常 | Paseo 0.21.5 宿主 Lucide 无 `Slack` 图标名 | `069e9e2` / gotchas §5.14 |
| 双语底部操作栏位置漂移 | 中文下 Save/Discard 横向偏移 84px | PushButton 宽度随文案变化 + 右对齐 | `313a8af` / gotchas §5.15 |
| 渠道图标品牌化 | 渠道图标为通用 Lucide，与各 IM 品牌不一致 | 宿主品牌图标不在 Lucide 集，改用自建内联品牌 SVG + 单色渠道品牌 tint | `4d4750a` / gotchas §5.16 / `client/channel-icons.ts` |
| 设置页 Save/Discard 注意力 | 保存/放弃栏在页面底部，用户可能错过 | 操作栏移至内容上方固定显示，中英文坐标仍一致 | `e3757da` / gotchas §5.15 / [acceptance-log](./acceptance-log.md) |
| WebUI 审查修复与图文验收 | 设置保存回滚、草稿跨 host、错误翻译缺口等 | 审查 H1+M+L1–L7 修复；app.paseo.sh 13/13 验收与截图刷新 | `83d581d` / [acceptance-log](./acceptance-log.md) / `docs/webui-acceptance/accept.mjs` |

## 3. 自测 / 验收命令集（全部无人工可跑）

```sh run
# 全量门禁：双侧 tsc + 全量测试（提交前必跑）
cd "$(git rev-parse --show-toplevel)" && npm run typecheck && npm test
```

```sh run
# 发布形状自检：清单字段 + icon 尺寸 + 生产依赖可解析性（含 @getpaseo/* 导入守卫，issue #1）
cd "$(git rev-parse --show-toplevel)" && npm run check:package
```

```sh run
# 版本兼容守卫：client 不进生产树、源码不静态打包、appVersion 不硬编码
cd "$(git rev-parse --show-toplevel)" && node --test tests/runtime-deps.test.ts
```

```sh run
# 微信扫码配对环回自测（连生产 daemon，无人工）：自动建连复用 + PNG 魔数二维码 + 15s 交付时限 + 孤儿复用
cd "$(git rev-parse --show-toplevel)" && node scripts/verify-pairing.mjs
```

```sh run
# 通道绑定对齐自检：三条连接 im.save 一次（reconcile 会话绑定到 routing 期望值）
cd "$(git rev-parse --show-toplevel)" && timeout 60 node --input-type=module -e "
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { readFileSync } from 'node:fs';
import { execSync } from 'node:child_process';
import os from 'node:os';
const bin = execSync('command -v paseo').toString().trim();
const require_ = createRequire(bin);
const { DaemonClient } = await import(pathToFileURL(require_.resolve('@getpaseo/client/internal/daemon-client')).href);
const home = process.env.PASEO_HOME ?? (os.homedir() + '/.paseo');
const lock = JSON.parse(readFileSync(home + '/paseo.pid', 'utf8'));
const client = new DaemonClient({ url: 'ws://127.0.0.1:' + lock.listen.split(':').pop() + '/ws', clientId: 'paseo-im-selftest', clientType: 'cli', appVersion: execSync('paseo --version').toString().trim(), connectTimeoutMs: 8000,
  localCredential: () => readFileSync(home + '/local-credential', 'utf8').trim(),
  logger: { debug(){}, info(){}, warn(){}, error(){} } });
await client.connect();
const list = await client.invokePluginRpc('paseo-im', 'im.list', {});
for (const bucket of list.channels) for (const view of bucket.connections) {
  const saved = await client.invokePluginRpc('paseo-im', 'im.save', { id: view.config.id, revision: view.config.revision, target: view.config.target, enabled: view.config.enabled });
  console.log(bucket.channel, 'reconciled');
}
await client.close();
"
```

微信回发观测眼：`sendTextChunk` 成功即打 `sendmessage ok to=… client=… bytes=…`（`paseo plugin logs paseo-im` 数行数）——真实发送次数与微信显示数不一致即为 iLink 平台显示层（gotchas §5.9 四层取证法）。

## 4. 协同分工记录（两 agent + 桥接会话）

- `audit-agent`（已完成并归档）：多角度全量审查线——四组并行深审 11 渠道，1×P0+10×P1+30×P2 全修（审查修复提交线），产出测试矩阵与 54 个回归用例。
- `bridge-agent`（桥接会话，QQ/TG/微信汇合）：实机联调修复线——TG IPv6 黑洞、微信配对三坑、凭证 UI 端差异、改去向 reconcile（§5.5–§5.8）。
- `target-agent`（当前三通道共同去向）：在途回复恢复线——重载孤儿 job 统一重放（§7）、三通道补发验收闭环、微信三连终判。
- 协同事实：两个 agent 在同一 repo 各自提交（审查修复线 / 实机联调修复线 / 重载恢复线三条提交线），互不冲突；本文档为其信息合并产物。

## 5. 待办

1. 其余 9 渠道实机联调（凭据到位后按矩阵 K 清单逐渠道验收；TG/微信/QQ 已闭环）。
2. 微信三连若再现：按 gotchas §5.9 四层取证，`sendmessage ok` 行数为唯一判据，超 1 行先查本链路，1 行则反馈 iLink 平台。
3. ~~`state-store` 测试 tmp 清理竞态（ENOTEMPTY，间歇 1/N）~~ **已根修**（写链 `drain()` 静止模式：`withStore` 先排空 fire-and-forget 持久化再 `rm`；`manager.deactivate` 同步获得排空语义，顺带消除重载截断最后一次 `updateJob` 持久化的窗口。state-store 单文件 30 连跑 + 全量 6 连跑验证）。余下 whatsapp 配对/并行全量的时序 flake 为另一类（负载相关，诊断法见 gotchas §7 附带坑），独立跟踪。2026-11-21 复跑 5 轮补充观测：失败分别为 whatsapp 配对 10ms 断言、`bots-contract` loader 2s 轮询等待、slack harness tmp 清理 ENOTEMPTY；单跑均必过，`/tmp` 已累积数百个 `paseo-*` 测试目录（多轮复跑残留）。判定：与本轮依赖声明改动无关（改动未触及 `tests/`、`server/`，且无测试读取 package.json/manifest）。
4. Telegram 偶发 `fetch failed`（IPv6 修复后残余瞬时抖动）：自动重试已覆盖，若频率上升按 §5.5 排查序列复核宿主 v6 路由。
5. 全新安装修复（issue #1）：**已闭环**（2026-11-25）——registry pin 切到 `v0.1.4`（`bfc4fd2`），干净 `PASEO_HOME` + Paseo 0.16.2 实机 `paseo plugin add clarephang/im` 成功（`running` / `Plugin ready` / `im.list` 12 渠道），issue 已回帖关闭。兼容下界 `>=0.16.0`：0.15.4 报告者需先升级宿主。
6. Paseo 0.17+ 支持：**已解并本机验收**（2026-12-05）——原先 `>=0.16.0 <0.17.0` 把宿主升级直接拒装。现改为运行时从运行中的 Paseo 解析其自带 `@getpaseo/client`，`appVersion` 取真实版本，类型从插件 SDK 推导，`@getpaseo/client` 退回 devDependencies；`requirements.paseo` 只留 `>=0.16.0`。验收：本机 Paseo 0.19.1 + 隔离 `PASEO_HOME`/独立端口，`npm ci --omit=dev` 后生产树无 `@getpaseo/*`，`paseo plugin add <dir>` 结果为 `status: running`、日志 `[paseo] Plugin ready`、`im.list` 返回 12 渠道、`im.choices` 触发运行中宿主 client 握手并返回 agents/workspaces/providers；主 daemon（0.19.1，目录安装）同样 `running` 且 `im.choices` 正常；`npm run check:all` 全绿。已通过 registry 审核：`getpaseo/plugins#4496`（issue #4495 已关闭），固定 `v0.1.5` / commit `591747d`，review `passed_with_notes`（score 3；备注：依赖宿主安装暴露 `@getpaseo/client`）。
7. bots+ 插件关联暂缓：当前不对外宣传 owner pairing / bots+ fallback，OVERVIEW 不写该能力；恢复时再补契约路由说明。
