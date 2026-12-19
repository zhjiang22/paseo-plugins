# paseo-im 实机验收与修复记录

> 按时间追加的实机验收、修复流水与证据。检查清单见 [webui-acceptance.md](./webui-acceptance.md)，根因/沉淀见 [gotchas.md](./gotchas.md)；当前状态以 [status.md](./status.md) 为准。

## 验收执行记录（2026-11-07，Playwright headless + Chromium 158，第二 daemon 实例 :6768）

驱动：`docs/webui-acceptance/accept.mjs`（复跑方式见脚本注释，依赖 playwright 1.65）。

| # | 检查项 | 结果 |
| --- | --- | --- |
| 1 | WebUI 首屏加载（daemon 托管 Expo 应用） | PASS |
| 2 | 侧栏 IM 入口（client 侧栏贡献渲染） | PASS |
| 3 | 渠道列表 12 渠道全部渲染（未接入 状态） | PASS |
| 4 | 通用设置分区 + 忙时行为（宿主 settings） | PASS |
| 5 | Telegram 非法凭据 → schema 拒绝文案「Bot Token 格式不正确…请从 @BotFather 重新复制完整 Token」 | PASS |
| 6 | 逐级返回渠道列表 | PASS |
| 7 | iMessage 渠道入口 + macOS 平台提示 | PASS |
| 8 | compact 视口（420px）渲染 | PASS |
| 9 | 无未捕获控制台错误 | PASS |

截图：`assets/screenshots/`（boot / im-screen / telegram-error / compact）。

### 验收期真实修复
1. **telegram 网络层错误文案中文化**（`server/channels/telegram/index.ts`）：`fetch failed` 等 DNS/网络错误现为「无法连接 Telegram API（网络错误）。请检查本机网络对 api.telegram.org 的可达性，连接将自动重试。」
2. **lark/baileys 运行时装载**（`server/channels/runtime-loader.ts`）：daemon 以裸函数作用域执行 CJS 包，`__dirname`/`import.meta` 皆不可用——两个 SDK 改为 `import(pathToFileURL(require.resolve(...)))` 运行时装载（当时锚定 `process.argv[1]` 所在插件目录；Paseo 0.19+ 的共享 plugin-process 修正见 gotchas §1 / 下文 2026-12-07 记录）。

### 环境说明
- 第二 daemon：`PASEO_HOME=~/.paseo-webui`，端口 **http://127.0.0.1:6768**（WebUI 已开、插件已装、可直接浏览器打开复核）；停止：`PASEO_HOME="$HOME/.paseo-webui" paseo daemon stop`。
- 生产 daemon（:6767）未重启；其 WebUI 需 `paseo daemon restart --home "$PASEO_HOME"` 后在同地址生效。
- app.paseo.sh 托管路径：daemon relay 已启用（`relay.paseo.sh:443`），登录托管应用并配对目标 daemon 实例（serverId/主机名见 `paseo daemon status`）后验收面相同。

---

## QQ 实机验收记录（2026-11-07，生产 daemon :6767，真实凭据）

| 项 | 结果 |
| --- | --- |
| 网关连接（WS 会话恢复） | ✅ 日志「QQ 网关连接就绪」「会话已恢复」 |
| `im.test` / running / ready | ✅ RPC 实测 `{ok:true}` |
| 实机入站：规范化 + msgId 去重 + 落盘 | ✅ state.json job「hi」 |
| 准入（dm=everyone） | ✅ |
| 未绑定去向 → 中文提示回发 QQ | ✅ 用户端可见 |
| 绑定 workspace → 自动建 agent → 回复发回 QQ | ✅ **用户确认对话正常** |

### 实机调试修复（验收期）
1. 归档绑定轮换幂等键：死 agent 复用导致派发必败
2. 入站不预填 agentId：预填会绕过 prepare 轮换
3. `updateJob` 异步落盘：dispatch/failure 标记此前不写盘
4. 会话错误回复带真实 detail + 失败日志打原始堆栈
5. 幂等返回归档实例时随机键重建一次 + Router 全程日志
6. 多段模型 ID 按首斜杠切分：选完模型显示"未选择"

WebUI 侧两处界面级修复见上节（OptionPicker 滚动、choices 过滤）。可复用经验已整理至 `docs/gotchas.md`（daemon 打包约束 / 斜杠约定与选择器 / agent 绑定生命周期 / 调试工作法）。

---

## Telegram 实机验收记录（2026-11-07，生产 daemon :6767，真实凭据）

| 项 | 结果 |
| --- | --- |
| long-poll 连接建立 | ✅ 插件进程与 `149.154.166.110:443`（api.telegram.org IPv4）ESTABLISHED，getUpdates 轮询静默（无错误即健康） |
| 实机入站：bot 私信 | ✅ 用户 DM「hi」→ normalize → 桥接至绑定 agent 会话（sharedHistory）|
| 双通道汇合同一会话 | ✅ QQ 与 Telegram 消息进同一 agent，各自原生回复 |

### 实机调试修复：出站网络 IPv6 黑洞（核心价值记录）

**症状**：连接创建成功但持续「无法连接 Telegram API（网络错误）」自动重试；同机 `curl https://api.telegram.org` 正常——极易误判为凭据或代码问题。

**根因**（完整证据链）：
1. `api.telegram.org` 双栈（A + AAAA）；WSL2 宿主 **IPv6 路由黑洞**：`curl -6` 超时、`curl -4` 0.9s 通。
2. node v24 域名拨号命中 AAAA 后，happy-eyeballs 竞速 ~400ms 即以 ETIMEDOUT **整体失败、不回退 v4**——`fetch(域名)` 必挂。
3. 鉴别实验序列：`curl -4`/`curl -6` 分家族 → `node net.connect(裸 IP)` 通 → `fetch(IP)` TLS 走完（证书名不符为预期）→ 定位「域名→选址」层，非网络非凭据。

**修复**（`index.server.ts` 引导期两行，进程级覆盖全部渠道）：

```ts
dns.setDefaultResultOrder("ipv4first");
net.setDefaultAutoSelectFamily(false);
```

仅有 AAAA 的域名仍走 IPv6，无副作用；slack/matrix 等双栈渠道同机部署一并免疫。完整排查顺序沉淀于 `docs/gotchas.md` §5.5。

### 配对渠道自动进入修复（同日）

微信/WhatsApp/企微创建连接后自动拉起扫码配对（二维码直出）；接入表单「扫码配对」行提示改为准确描述。微信 iLink 配对会话已实测：`start()`→`poll()` 返回 `pending` + 二维码 dataURL（30s 长轮询为协议设计）。

---

## 本机记录（2026-11-21，Paseo 0.16.2）——依赖形状部分已被 2026-12-05 方案取代

- 构建级（隔离副本，无 daemon）：修复前 `npm ci --omit=dev` 后 `node_modules/@getpaseo` 不存在，构建器逐字报 `Could not resolve type dependency "@getpaseo/client" imported by .../server/manager.ts`；当时的修复把 client 移入生产依赖，构建通过。
- 实机安装（独立 `PASEO_HOME` + 独立端口 + `pluginsEnabled=true`）：`paseo plugin add <repo>` 成功，`running / enabled`，`[paseo] Plugin ready`；`im.list` 12 渠道、`im.choices` 正常。
- 未覆盖：真实 IM 渠道收发（无渠道凭据）。

## 本机记录（2026-12-05，Paseo 0.19.1）——版本兼容

- 版本兼容：`server/daemon.ts` 运行时解析宿主 `@getpaseo/client`，`appVersion` 取真实版本；`requirements.paseo` 放宽为 `>=0.16.0`；`@getpaseo/client` 回到 `devDependencies`。
- 隔离 daemon：干净副本 `npm ci --omit=dev`（无 `@getpaseo/*`）→ `paseo plugin add <dir>` → `running / Plugin ready` → `im.list` 12 渠道 → `im.choices` 返回 agents/workspaces/providers（证明宿主 client 握手成功）。
- 主 daemon：同一目录源 `remove + add` 后 `running / enabled`，`plugin ls` 输出 `icon: assets/icon.png`，RPC 同上。
- 未覆盖：真实 IM 渠道收发（无渠道凭据）；registry 源待重审后复验。

## 本机记录（2026-12-07，Paseo 0.19.3）——运行时依赖装载修复

- 现象：飞书连接启动报 `Cannot find module '@larksuiteoapi/node-sdk'`，Require stack 指向 `app.asar/.../plugins/package.json`；依赖实际已装在插件 checkout 的 `node_modules`。
- 根因：0.19 用共享 `plugin-process.js` 加载插件，`process.argv[1]` 不再位于插件目录。
- 修复后：`paseo plugin reload paseo-im` → 日志出现 SDK `event-dispatch is ready`；`im.list` 返回 `running: true / ready: true / lastError: null`；`im.test` 返回 `{ok:true}`（凭据有效）。
- 未覆盖：真实消息收发（本次只验证连接与凭据）。

## 本机记录（2026-12-16，Paseo 0.21.3）——飞书进度卡片修复

- 现象：飞书回复日志报 `230001 invalid msg_type: card`，卡片实体创建成功后发送失败，最终回复降级为纯文本。
- 根因：`streamStart()` 发送 cardkit 卡片实体时 `msg_type` 误用 `"card"`，飞书要求为 `"interactive"`。
- 修复后实机验证（飞书私聊）：进度卡片创建并显示 `⏳ 正在处理…`；长任务运行中每 8 秒原地刷新计时（观察到 `⏳ 24s`）；完成后同一张卡片原地更新为最终回复并按 Markdown 渲染。
- 未覆盖：群聊、媒体收发、超长回复分条与卡片权限缺失降级（均走单测覆盖）。

## 本机记录（2026-12-16，Paseo 0.21.3）——关联 closed 聊天恢复修复

- 现象：绑定已有 Paseo 聊天后，IM 投递报 `所选的 Paseo 聊天当前不可用（可能已归档）。`；该 agent `archivedAt` 为空，仅处于 `closed`（空闲超过 1 小时被 idle runtime cleanup 回收）。
- 根因：`refreshLinkedAgent()` 用 `timeline.refetch()` 恢复 closed 会话；Paseo 0.19+ 读历史不再加载 runtime，改为调用 `agent.reload()`。
- 验证：直连 daemon API 对 closed agent 调用 `reload()` 后状态变为 `idle`；插件重载后日志出现 `event-dispatch is ready`。回归测试覆盖 closed→reload、idle/archived 不 reload、失败带原因。
- 未覆盖：真实 IM 渠道再次投递验收。

## Discord 线程收信修复（2026-12-16，实机对照实验）

现象：生产 daemon 上 Discord bot 对频道首条 mention 有响应，线程内消息（mention 与否）一律无响应；DM 正常。

实机取证（<daemon-host> 生产 daemon，逐层排除）：

- Discord API 直查：用户消息是正规 user mention（排除 role mention / 消息形状问题）；bot 的 guild/thread member 与权限正常。
- adapter 的 gateway 帧日志：READY/GUILD_CREATE/CHANNEL_CREATE/heartbeat 全部到达，**MESSAGE_CREATE 一帧未到**——事件在到达插件前就已缺失（非内部处理丢失）。
- 对照实验：同 token 同 intents 的裸 websocket，连接 URL 带 `?v=10&encoding=json` 时同一线程的 MESSAGE_CREATE **正常到达**；插件的裸连（无版本参数）收不到。由此定位 `/gateway/bot` 返回的无版本 URL 被 Discord 按旧版（线程概念之前）对待。
- 修复后验证：插件 reload 后于 09:49:58 在线程内首次收到 MESSAGE_CREATE（bot 自发 probe，正常通过 bot 过滤链路）；随后真实用户线程消息恢复收发。

回归：`tests/channels/discord.test.ts` 含三变体（无版本/尾斜杠/既有 query）归一化用例。细节 [gotchas.md](./gotchas.md) §5.13。

## app.paseo.sh 自测验收（2026-12-17，本机主 daemon 0.21.5）

- 环境：本机主 daemon `0.21.5`，插件目录源安装并 reload（`status: running / enabled`，日志 `[paseo] Plugin ready`）；使用无头 Chromium（Playwright）打开 `https://app.paseo.sh/` 做只读验收（临时浏览器上下文仅允许 `paseo-im` 插件，其余 18 个插件弹窗选择拒绝，未写回生产配置）。
- 结果：首屏 HTTP 200 并连接本机 daemon（URL 带匹配的 `serverId`）；授权弹窗出现 `IM (paseo-im)` 并允许；侧栏出现 IM 入口且渲染内联 SVG logo（`paseoImTile` 渐变 id 出现在 DOM）；IM 屏标题「IM 机器人」、12 渠道列表、通用设置分区正常；Command Center 搜索 `IM` 可见「IM 机器人」入口；无未捕获 console error。
- RPC 环回（主 daemon）：`im.list` 返回 12 渠道 / 0 连接；`im.choices` 正常返回 agents/workspaces/providers。
- 未覆盖：真实渠道连接/收发与配对（主 daemon 无凭据，本次未新增连接）；托管应用的账户登录与多设备同步路径。

## 设置页 P0 + 客户端双语（2026-12-17，Paseo 0.21.5 + app.paseo.sh）

- 设置页 P0：连接详情改为底部固定「保存/放弃」栏 + 未保存离开确认 + 删除/移出二次确认；测试/审批/移出错误进入可见反馈区（含 live region）；列表/choices 补加载/错误/重试态；渠道接入必填校验为字段行内错误；通用设置改本地草稿 + 范围/整数校验 + 显式保存 + 保存成功/失败反馈；渠道行使用渠道图标、可访问 button/aria-label（实测高 44px）；返回控件高 44px；配对二维码带无障碍标签；配对状态枚举本地化。
- 客户端双语：`client/i18n.ts`（SDK `defineTranslations`，`en` + `zh-CN`）；侧栏/屏幕/Command Center 标题用 `PluginText`；`screen.tsx` / `route-editor.tsx` 文案全部走 `t()`；跟随宿主 app 语言切换。
- 实机验证（`app.paseo.sh`，主 daemon 0.21.5）：英文宿主 13/13 通过（标题 `IM bots`、Command Center 搜索 `IM` 出现 `IM bots`、渠道英文名、状态/设置/控件英文、无中文残留；渠道行 `role=button` + `aria-label` 高 44px；飞书表单必填校验显示 2 处行内错误）；中文宿主（临时浏览器 `@paseo:app-settings.language=zh-CN`）7/7 通过（`IM 机器人`、飞书/微信等、`未接入`/`通用设置`/`保存`/`放弃修改`、无英文残留）；均无 console error。
- 测试：串行全量测试通过（新增 `tests/client-i18n.test.ts`）。
- 未覆盖：服务端 `UserFacingError` 文案仍为中文（Phase 2 错误码化）；连接详情保存/确认流程未在真实连接上操作（主 daemon 无生产连接，避免写入数据）；手机 compact 布局待补测。

## 设置页结构重组：全局设置独立为插件设置页（2026-12-17，app.paseo.sh）

- 全局设置（图片限制/附件保留/忙时行为/补发等待）从 IM 主屏迁到 SDK `addSettingsScreen` 独立页（`client/settings-screen.tsx`，id `im-settings`）；IM 主屏专注渠道与连接；主屏/渠道页/连接详情/设置页内容限宽 960px 居中。
- 实机验证（app.paseo.sh，主 daemon 0.21.5 英文宿主）：IM 主屏不再出现 Global settings；Paseo Settings → Plugins → IM 详情页出现 Global settings 区块、全部字段提示与 Save/Discard 按钮，无中文残留、无 console error（5/5 PASS）。

## i18n Phase 2：服务端核心错误消息英文化（2026-12-17）

- 实测宿主 RPC 只传递错误 message（`DaemonRpcError.userMessage = "Request failed: <msg> requestType=plugin.rpc.invoke.request code=handler_error"`，自定义字段不保留），因此采用客户端规范消息匹配 + 参数提取（`client/error-text.ts`），未知消息回落清洗后的原文，并同步剥离宿主包装噪声。
- 覆盖核心 `UserFacingError` 30 类（`client/i18n.ts` 的 `errors.*`）：连接不存在/已停用/启动失败、配对前置条件、去向未配置、聊天/工作区不可用、修订冲突、必填字段、任务失败/待确认等；`view.lastError`、testConnection detail、列表/choices 错误统一走 `translateErrorMessage`。
- 测试：新增 `tests/client-error-text.test.ts`（清洗、匹配、参数、英/中输出、未知回落）；串行全量测试通过；typecheck 与全部守卫通过；插件 reload 后 `running / Plugin ready`。
- 未覆盖：各渠道适配器的细分业务错误（发送失败细节、平台业务码等）仍回落原文；后续可按需扩展匹配规则或等待宿主支持结构化错误字段。

## 渠道图标修复 + 设置页语言选择（2026-12-17，Paseo 0.21.5 + app.paseo.sh）

- 问题：Slack 渠道行图标缺失。根因：Paseo 0.21.5 宿主 Lucide 图标集不含品牌图标名 `Slack`（`docs/gotchas.md` 未见同类记录）。修复：`shared/channels.ts` 中 slack 图标改为宿主可解析的 `Hash`；新增单测校验全部渠道图标名在宿主可用集合内。
- 新增设置页「语言 / Language」分区：选项 自动（跟随应用） / English / 简体中文，偏好存 `localStorage`（`paseo-im:locale`）并由 `ImI18nProvider` 注入 `useImI18n`；覆盖时用本地目录解析（`translateForLocale`），宿主贡献标题（`PluginText`）仍随宿主 app 语言。
- 实机验证（app.paseo.sh，主 daemon 0.21.5 英文宿主，7/7 PASS）：IM 主屏 12 渠道行均渲染图标（Slack `svg=1`）；插件设置页显示语言选择；切换简体中文后设置页即时变为「语言 / 界面语言 / 通用设置」；偏好写入 `paseo-im:locale=zh-CN`；IM 主屏显示中文（飞书/未接入）；刷新后保持；无 console error。
- 测试：`tests/client-i18n.test.ts` 新增语言覆盖解析与图标集合用例（客户端相关测试通过）。

## 本机安装 app.paseo.sh Web 全量自测验收（2026-12-18，Paseo 0.21.5）

- 环境：主 daemon Paseo 0.21.5（`0.0.0.0:6767`，relay 开启）；目录源插件已 reload → `running / enabled`，日志 `Plugin ready`；`app.paseo.sh` HTTP 200 并自动连接本机 daemon（`serverId` 匹配）。
- 英文宿主（无头 Chromium，临时上下文仅允许 `IM (paseo-im)`，其余 18 个插件弹窗拒绝，不写回生产配置）：
  - 侧栏 IM 入口 + 内联 SVG logo（`svg=1`、`paseoImTile`）；IM 主屏标题/副标题；主屏不含 Global settings。
  - 12 渠道列表与渠道图标全部渲染（含 Slack `Hash` 图标 `svg=1`）。
  - 飞书连接表单英文渲染；返回控件 `BUTTON` 高 44px；空提交必填校验显示 2 处行内错误。
  - Command Center 搜 `IM` 出现 `IM bots`。
  - 插件设置页渲染 Language + Global settings + Save/Discard；语言菜单含 Auto/English/简体中文；切换简体中文即时生效并写入 `paseo-im:locale=zh-CN`；切回自动恢复英文。
- 中文宿主上下文（`@paseo:app-settings.language=zh-CN`）：自动显示中文 UI（`IM 机器人`/`飞书`/`未接入`），无英文残留。
- 全程英文/中文上下文均无 console error；截图存于本机临时目录（未入库）。
- RPC 环回（只读，未新增连接）：`im.list` 12 渠道 / 0 连接；`im.choices` 返回 agents/workspaces/providers。
- 结果：Playwright 自测 **22/22 PASS**。

## 设置页信息架构优化：Bot settings / Language 双 tab（2026-12-18，Paseo 0.21.5 + app.paseo.sh）

- 历史结论确认：`8f61326` 为主屏内嵌全局设置；`c2ba129` 迁至 `addSettingsScreen`（id=`im-settings`）。宿主只在插件贡献 ≥2 个 settings screen 时显示顶部 tab；本轮拆为 `im-settings`（Bot settings）+ `im-language`（Language），宿主渲染双 tab，解决 `title`/`icon` 不可见与单页混合保存模型。
- 主屏：标题行新增「插件设置」入口（`client.openSettings("im-settings")`）；副标题按连接数据显示空状态/连接摘要；已接入渠道优先排序；渠道行补 hover/focus 边框反馈。Command Center 增加 `im-settings` 快捷项（宿主 0.21.5 搜索未展示插件项，保留注册）。
- Bot settings：分组「Images & attachments」（5 个图片/附件字段）与「Message handling」（忙时行为、延迟结果补发等待）；文案清理：`Attachment retention` 的 `-1` 说明移入 hint，`Delayed result wait (minutes)`；显式 Save/Discard，footer `position: sticky; bottom: 0` 常驻视口底部，内容底部留白避免遮挡。
- 实机验证（app.paseo.sh，主 daemon 0.21.5，Playwright 18/18 PASS）：
  - 英文宿主：主屏空状态摘要 + Plugin settings 入口；12 渠道行图标/高度 44px/hover/focus；设置页出现 `Bot settings` / `Language` 双 tab；分组与 sticky Save/Discard（首屏 saveBottom=890 < vh 900）可见；文案清理生效；Language tab 切换简体中文立即生效并写入 `paseo-im:locale=zh-CN` 本地偏好；切回 Bot settings 显示中文分组与文案；无 console error。
  - 中文宿主：主屏中文摘要与「插件设置」入口；tab 标题翻译为「机器人设置」「语言」；中文分组正常；无 console error。
- 测试与守卫：typecheck、串行全量测试、check:package、check:runtime、check:docs、脱敏/文档链接守卫全部通过；插件 reload 后 `running / Plugin ready`。

## 双语切换底部操作栏位置修复（2026-12-18，app.paseo.sh）

- 现象：Bot settings 底部 Save / Discard changes 在中文下变为 保存 / 放弃修改 后横向位置不一致（EN Save x=1104 w=68、Discard x=1180 w=160；ZH Save x=1188 w=58、Discard x=1254 w=86；y/高度一致）。
- 根因：`PushButton` 宽度由文本内容 + padding 决定，footer 按钮组右对齐（space-between + feedback `flexGrow:1`），翻译后总宽度变化导致整组左移。
- 修复：`PushButton` 支持 `minWidth`；footer 按钮组 `flexShrink: 0`，Save `minWidth: 88`、Discard `minWidth: 160`。
- 复测（app.paseo.sh 1440×900）：EN 与 ZH 均为 Save `{x:1084,y:846,w:88,h:44,bottom:890}`、Discard `{x:1180,y:846,w:160,h:44,bottom:890}`、按钮组 `{x:1084,w:256}`，完全一致；无 console error。

## 审查修复 P0+P1：知识回路、设置保存反馈/冲突、Discard 重置、保存响应核对（2026-12-18）

- P0 知识回路：`docs/gotchas.md` 新增 §5.14（Slack 图标缺失：宿主 Lucide 无 `Slack` → `Hash`）与 §5.15（双语底部操作栏位置漂移 → `PushButton` `minWidth`）；`docs/status.md` 修复索引补充设置页/双语/Slack/操作栏记录。
- M1 设置保存失败反馈：改为基于最新 `saveError` prop 渲染，错误经 `translateErrorMessage` 清洗/翻译；保存失败时显示真实原因（含 revision 冲突中文→英文映射），不再固定 `Unknown reason`。
- M3 设置并发冲突：提交使用加载时 `base.revision` 且只发送本地编辑字段（`client/settings-diff.ts`）；外部 `values/revision` 变化时若本地无改动自动同步，若本地有草稿则保留草稿并显示冲突提示 +「重载最新设置」按钮（禁用保存）。
- M2 非受控输入重置：`ConnectionDetail` 以 key 重置 `RouteEditor` / `PolicyEditor`（按 nameResetKey + scope/target），Discard 后 system prompt / operators 输入框恢复基线。
- M4 保存响应核对：`im.save` 返回的 `connection` 经 `client/connection-state.ts` 核对后更新本地 name/target/bindings/policy、baseline 与 revision；外部 revision 变化且本地 clean 时同步本地状态。
- 测试：新增 `tests/client-state.test.ts`（settings diff/仅覆盖编辑字段、stableStringify、保存响应核对）；`tests/client-i18n.test.ts` 新 key 占位符校验通过。
- 实机验证（app.paseo.sh，主 daemon 0.21.5）：Bot settings 渲染、sticky Save 可见、编辑后显示 Unsaved changes、Discard 重置输入并清除未保存状态、语言切换中文立即生效且 Bot settings 中文分组正常、无 console error（8/8 PASS）。
- 未覆盖实机路径：设置保存失败/跨客户端冲突提示与连接详情 Discard/保存响应流程需真实连接或并发客户端，本轮由单测（纯逻辑）与代码路径验证覆盖。

## 审查修复 P2：设置校验/错误文本/语言偏好/状态测试补强（2026-12-18）

- 设置校验抽纯函数：`client/settings-diff.ts` 导出 `NUMERIC_FIELDS`、`validateSettingsDrafts`、`dirtySettingsFields`、`applySettingsDraft`；`client/settings-screen.tsx` 使用 helper，错误码映射保留在 UI 层。
- schema 同步守卫：`tests/client-state.test.ts` 对每个 numeric 字段校验 min/max 边界的接受与越界拒绝、integer 字段小数拒绝，确保客户端 `NUMERIC_FIELDS` 与 `shared/settings.ts` 边界一致。
- 错误文本规则全覆盖：`tests/client-error-text.test.ts` 为全部服务端错误规则补 fixture（规则数量等于 catalog errors key 数量），并校验 fixture 命中的 `errors.*` key 集合等于 `imMessages.resources.en.errors`（排除 helper `timeout`），覆盖英/中翻译；补 `cleanErrorMessage` 无 `code=`/单独 `code=` 等分支。
- 其他纯函数测试：
  - `client/channel-list.ts`（连接摘要、已接入优先排序、必填校验）并接入 `screen.tsx`；
  - `client/status.ts`（`PAIRING_KEYS`/`pairingStatusLabel` 移入并测试，bindings-only/paused+pending 优先级补用例）；
  - `client/locale-preference.ts` 导出 `parseLocalePreference`/存储读写 helper，`tests/client-locale.test.ts` 覆盖非法值、storage 抛错 fallback 与写入；
  - `tests/client-state.test.ts` 补 settings validation/dirty 与 schema parity。
- 验证：typecheck、串行全量测试通过，check:package / check:runtime / check:docs / 脱敏 / 文档链接守卫通过；插件 reload 后 `running / Plugin ready`；app.paseo.sh 冒烟 8/8 PASS（主屏摘要/入口、Bot settings 分组、行内校验、Unsaved、Discard 重置、Language tab、无 console error）。

## 审查修复 P3：低优先级交互与文档清理（2026-12-18）

- L1 连接详情旧反馈：`client/screen.tsx` 在名称/开关/去向/策略/范围编辑时清空旧 `feedback`，避免继续编辑仍显示「Saved」。
- L2 设置草稿保持：新增 `client/settings-draft-store.ts`，Bot settings 在本地有 dirty 草稿或冲突时把 `base/drafts/busyMode/conflict` 保存在模块内存；切换 Language tab 或离开/返回插件设置页后草稿恢复（初始值取草稿），保存/放弃/重载清除草稿。
- L3 README（中/英）明确语言偏好只对插件渲染内容立即生效，宿主渲染标题仍跟随 Paseo 应用语言。
- L4 `docs/design.md` / `docs/webui-acceptance.md` 将 Command Center `im-settings` 项标记为 host-limited（Paseo 0.21.5 不展示插件 Command Center 项），已验证入口为侧栏与主屏 Plugin settings。
- L5 `docs/acceptance-log.md` 去掉 478/481/483 套件级用例数，改为定性「串行全量测试通过」。
- 验证（app.paseo.sh 冒烟 6/6 PASS）：编辑 Bot settings 显示 Unsaved changes；切到 Language tab 再返回草稿 `31` 与未保存状态保留；离开设置页重新进入仍保留；Discard 重置为 `30` 并清除草稿；行内校验正常；无 console error。

## 渠道图标品牌化：12 渠道内联 SVG（2026-12-18）

- 方案归档：`docs/archive/channel-icons-plan.md`；新增 `client/channel-icons.ts`（12 渠道品牌 SVG + `channelIcon(channel, fallback)`），`client/screen.tsx` 改用 `<Icon icon={channelIcon(spec.id, spec.icon)} />`；`shared/channels.ts` 的 Lucide `icon` 保留为未知渠道 fallback。
- 图标来源与声明：Simple Icons CC0（微信、QQ、Telegram、Discord、WhatsApp）；飞书、钉钉、企业微信、Slack、iMessage、Matrix 为内联识别矢量；来源与商标说明写入 `THIRD_PARTY_NOTICES.md`。单色用 `currentColor` 跟随宿主 `Icon color`，多色保留品牌色。
- 测试：新增 `tests/client-channel-icons.test.ts`，对每个渠道断言宿主 `findSvgIconProblem` 通过、`viewBox` 存在、多图标无重复 `id`，并覆盖未知渠道 fallback；旧 Lucide 图标名 allowlist 测试删除。
- 验证：`npm run check:all` 全绿（typecheck / 并行全量测试 `npm test` / check:package / check:runtime / check:docs / 脱敏 / 文档链接守卫）；插件目录源 reload 后 `running / enabled`。
- 实机验证（本机 daemon 0.21.6 本地 Web UI，1440×900 无头 Chromium，仅允许 `paseo-im` 插件）：IM 主屏 12 渠道行均渲染 1 个品牌 SVG（viewBox 与 12 渠道映射一致，无空白/回落）；多色图标计算填充为品牌色（飞书 `rgb(0, 214, 185)`、Slack `rgb(54, 197, 240)` 等）；单色图标 `currentColor` 计算填充与宿主 `color` 一致（`rgb(113, 113, 122)`）；截图目视 12 行均有图标；无 console error。
- 未覆盖：未在真实连接行上复验（主 daemon 无连接，未写入数据）；深色/浅色主题切换由 `currentColor` 计算值覆盖，未单独做明暗主题截图对比；`wecom` 与 `wecom-app` 共用同一企业微信标识。

## 渠道图标优化：单色渠道补品牌色 tint（2026-12-18）

- 新增 `CHANNEL_ICON_TINTS` / `channelIconTint()`：微信 `#07C160`、钉钉 `#1677FF`、QQ `#12B7F5`、Telegram `#229ED9`、Discord `#5865F2`、WhatsApp `#25D366`、iMessage `#3478F6`、Matrix `#1A8F6F`；多色品牌（飞书、企业微信、Slack）保持固定品牌色，不传 tint。
- `client/screen.tsx` 传 `color={channelIconTint(spec.id) ?? theme.colors.foregroundMuted}`；测试增加单色/多色 tint 策略断言。
- 验证：`npm run check:all` 全绿；本地 Web UI 实测 12 渠道 SVG 全部渲染，单色图标计算填充与品牌 tint 一致，多色图标保持原品牌色，无 console error。

## 渠道图标优化二：光学尺寸与 wecom-app 角标（2026-12-18）

- `CHANNEL_ICON_SIZES` / `channelIconSize()`：按图形内部留白给 18–25px 光学尺寸（飞书 25、钉钉 21、企业微信 20、微信 19、iMessage 19、其余 18），修正 Feishu 等图标视觉偏小；`client/screen.tsx` 改用该尺寸。
- `wecom-app`：在 WeCom SVG 基础上叠加蓝底应用网格角标，区分企业微信与企业微信应用；WeCom SVG 提取为共享常量，去掉重复字符串。
- 测试补充：每个渠道尺寸在 16–26px、未知渠道尺寸 fallback、`wecom-app` 与 `wecom` SVG 不同且仍通过 `findSvgIconProblem`。
- 验证：`npm run check:all` 全绿；本地 Web UI 实测 12 渠道渲染宽度与尺寸映射一致（Feishu 25、DingTalk 21、WeCom app 20 且含 5 个角标 rect、其余 18/19），无 console error；截图目视无裁切/重叠，wecom-app 与 wecom 可区分。

## 设置页 Save/Discard 前置（2026-12-18）

- `client/settings-screen.tsx`：Global settings 操作栏从底部 `position: sticky; bottom: 0` 移到内容上方 `position: sticky; top: 0` 固定栏（位于 `ScrollView` 之前），Save/Discard 进入页面即见且滚动时固定在顶部；内容底部 `paddingBottom` 从 110 降为 24（compact 20）。
- 保留 `PushButton` `minWidth`（Save 88 / Discard 160）与按钮组 `flexShrink: 0`，中英文坐标一致性不回退；feedback 文本仍在操作栏左侧。
- 验证（本地 Web UI daemon 0.21.6，无头 Chromium 1440×900 / 1440×500）：
  - 1440×900：EN 与 ZH 操作栏均位于内容上方，Save `{x:1084,y:270,w:88,h:44}`、Discard `{x:1180,y:270,w:160,h:44}` 完全一致；分区标题 y=345、首个输入 y=395（EN）/400.5（ZH），操作栏高于内容。
  - 1440×500：`settings-detail-scroll-body` 滚动至 scrollTop=400 时 Save 仍停留在 y=46（容器 y=36 + 10px padding），分区标题已滚出（y=-55），前置操作栏保持可见。
  - 交互：编辑后显示 Unsaved changes / 未保存且 Save 可用；Discard 重置输入并清除未保存状态，无草稿时 Save 禁用；无 console error。

## 审查修复 H1+M+L1–L7 与 app.paseo.sh WebUI 图文验收（2026-12-18，Paseo 0.21.6 + app.paseo.sh）

- 审查修复 `83d581d`：H1 保存连接后旧 `config` prop 回滚已核对保存结果；M1 自身保存提示被 revision 同步清空；M2 保存中表单仍可编辑导致响应覆盖；M3 保存中卸载残留草稿；M4 草稿 store 按 `host.id` 隔离；M5 名称输入重挂载使用已核对 `name`；M6 补齐「关联的 Paseo 聊天无法恢复」文案规则与测试；L1 配对状态补 `none` 与 `Object.hasOwn`；L2 `missingField` 字段标签本地化；L3 附件保留/延迟补发文案对齐现状；L4 catalog 预扁平化 + translator 缓存；L6/L7 gotchas、status 与验收/设计文档对齐。
- 验收脚本 `docs/webui-acceptance/accept.mjs` 默认面向 `https://app.paseo.sh/`，临时浏览器上下文使用中文宿主语言并逐个处理插件授权（仅允许 `paseo-im`，其余 18 个拒绝）；默认只读，`WEBUI_ALLOW_WRITE=1` 才创建无效 Telegram 连接走错误路径。
- 实机结果（app.paseo.sh，Playwright）：13/13 PASS — 首屏加载、仅允许 paseo-im、侧栏 IM 入口、12 渠道列表、插件设置入口、Bot settings 分组、Bot settings / Language 双 tab、Save/Discard 可见、Telegram 表单、逐级返回渠道列表、iMessage macOS 提示、compact 视口、无未捕获控制台错误。随后加固授权弹窗等待逻辑，本地 WebUI（`http://127.0.0.1:6767/`）复跑 13/13 PASS；app.paseo.sh 二次复跑因代理连接中断未完成。
- 截图：刷新 `assets/screenshots/im-screen*.png`、`settings*.png`、`language*.png`、`compact*.png`，新增 `plugin-auth*.png`；截图裁掉宿主侧栏与本机来源路径，授权弹窗 Host 值使用掩码。
- 文档：新增中英双语图文指南 `docs/publisher-guide.md` / `docs/en/publisher-guide.md`；中英文 README 增加界面预览与推广图文入口；同步 `webui-acceptance.md`、`design.md`、`docs/README.md`、`docs/en/README.md` 图文与导航。
- 未覆盖：默认只读验收未在真实连接上验证保存/冲突/Discard；WebUI 写入错误路径仅在设置 `WEBUI_ALLOW_WRITE=1` 时执行。
