# 调试与修复知识库（gotchas）

来源：paseo-im 验收期（2026-11-06/07）真实故障与修复。每条含 现象/根因/修复/验证，可复用于后续渠道联调与本插件维护。
关联：`docs/design.md`（架构）、`docs/archive/plan.md`（历史验收标准）、`docs/acceptance-log.md`（实机验收流水）、`docs/webui-acceptance.md`（验收清单）、QQ 实机闭环修复提交链（按序：验收修复 → 归档轮换幂等键 → updateJob 落盘 → 随机键重建 → 模型 ID 切分 → 入站不预填，详见 docs/status.md 修复索引）。
编号约定：§1–§4、§6–§9 为跨渠道/流程；§5.x 为渠道与平台专项（§5 为 QQ 专项，§5.5–§5.13 为网络/端差异/微信/飞书/钉钉/Discord 等实机坑）。

---

## 1. Paseo daemon 插件包运行时约束 ⭐ 最高频

**现象**：装依赖即崩 `ReferenceError: __dirname is not defined`；或 `createRequire(import.meta.url)` 报 "The argument 'filename' must be a file URL object… Received undefined"。

**根因**：daemon（0.15.2）用 esbuild 把插件 server 入口打成 **CJS**，再经 `wrapCommonJsBundle` 包成 `(function(require){…})` 在普通函数作用域内 eval——`__dirname` / `__filename` / `import.meta` 全部不可用。任何被静态 import 的依赖只要源码引用裸 `__dirname` 就会加载即炸（实测：`@larksuiteoapi/node-sdk` 顶层读自身 package.json；`@whiskeysockets/baileys` 拖进 pino/thread-stream/protobufjs）。

**修复**：重 SDK 走运行时装载（`server/channels/runtime-loader.ts`），specifier 收进运行时字符串（esbuild 保持不透明）：

```ts
export async function loadPackage<T>(name: string): Promise<T> {
  const entry = createRequire(join(pluginDirectory(), "package.json")).resolve(name);
  return import(pathToFileURL(entry).href) as T;  // CJS/ESM 通吃
}
```

**Paseo 0.19+ 追加约束**：daemon 改为用共享的 `plugin-process.js` 子进程加载所有插件，`process.argv[1]` 指向 `app.asar/.../plugins/plugin-process.js` 而非插件目录；仍用 argv 锚点会报 `Cannot find module '@larksuiteoapi/node-sdk'`（Require stack 指向 `app.asar/.../plugins/package.json`）。`pluginDirectory()` 按优先级取 `PASEO_PLUGIN_DIR` → `$PASEO_HOME/config.json` 的 `plugins.<id>.path`（daemon 记录的编译目录，跟随更新）→ `$PASEO_HOME/plugins/<id>/*/checkout` 扫描 → 旧版 `process.argv[1]` 回退。验证：`paseo plugin reload paseo-im` 后日志出现 SDK 的 `event-dispatch is ready`，`im.list` 返回 `running: true / ready: true / lastError: null`。

类型侧用 `import type` + `typeof import("pkg")` 别名（擦除，不影响打包）。ws/marked/entities 等干净包可静态 import。

**其余同族约束**：
- daemon 日志**按行**捕获插件 console 输出——多行 stack 被拆成独立日志条目，取帧要按时间窗抓连续 sequence；跨 RPC 重建的 Error 无 stack（`stack ?? message` 记日志可兜底）。
- `features.webUi.enabled` 属 `restartRequiredPaths`：改了必须 `paseo daemon restart`（会杀掉以该 daemon 为宿主的 agent 会话）。
- 双实例验收：`PASEO_HOME=~/.paseo-webui`（独立 home + 端口 + WebUI 开 + `pluginsEnabled`）起第二 daemon，Playwright headless 对真实 WebUI 断言，不动生产。

## 2. Node 24 strip-only 直跑 TS + zod v4

- **禁 TS 参数属性** `constructor(private readonly x)`（strip-only 不支持）→ 显式字段 + 构造器赋值。
- tsconfig `lib` 需含 **ES2024**（`Promise.withResolvers`）；注意脚本改 tsconfig 会写出重复顶层键（第一个生效）。
- zod v4：`z.string().hex()` 不存在 → regex；顶层 `z.literal(1)` 解析空文档需 `.default(1)`；绕过 `parse` 的内存写会在后续 parse 时炸。
- `.mjs` 文件（非 TS）不能写 `!` 非空断言。

## 3. provider/model 斜杠约定与长列表选择器

**现象**：选完模型显示"未选择"；模型下拉无法滚动，后方选项点不到。

**根因/修复**：
- `config.provider` 约定 `"provider/model…"`，**model 本身可含斜杠**（`omp/acme-inc/model-x`、`omp/other-provider/deep-model-v2`；daemon 解析：首段=provider，其余=model）。拆分只能按**第一个斜杠**（`indexOf('/')` + slice）——`split("/")` 解构两段会截断 model。
- 宿主 SettingsSelect（自适应菜单）选项超出可视高度时**不可滚动**、后方项点不到（菜单背景拦截）。≥5 项的长列表用屏内自绘 `OptionPicker`（`client/route-editor.tsx`：Pressable 行 + maxHeight 260 ScrollView，`nestedScrollEnabled`，web 滚轮/触屏均可滚）；短菜单（<5 项）保留 SettingsSelect。
- choices 必须过滤不可用 provider（`status:"unavailable"`/`models:[]`）——否则用户随机选到不可用项。providers.snapshot：omp=ready+167 模型；models[].id 已含子前缀，choices 直接用。
- providers.snapshot 字段形状：models 元素 `{provider,id,label,thinkingOptions}`、modes `{id,label}`——用运行时探针（node 直连 SDK 打印）核对，勿靠文档猜。

**Playwright 驱动宿主菜单的坑**：菜单选项无 role（`role=menuitem` 计 0）；选项文本与页面文本同名（"默认去向"既是菜单项又是行值），必须 `page.locator('#overlay-root').getByText(...)` 限定作用域；首启向导遮罩（`aria-label="关闭"` ×2 层叠）拦截一切点击——点「跳过设置」文本按钮关闭（waitFor visible → click → waitFor hidden），点 X 层叠不可靠。

## 4. agent 绑定生命周期：幂等键、归档轮换、状态落盘

**现象（QQ 实机）**：绑定 workspace 后每条消息必败"关联的 Paseo 聊天当前不可用。"

**根因链**（三个独立缺陷叠加）：
1. `workspace.agents.create({idempotencyKey})` 的幂等映射**长于 agent 生命**：agent 归档后同 key 创建返回的仍是归档实例（labels 不参与去重；实测同 labels + 新 key → 全新 agent）。
2. 入站 `handle()` 从 conversation 绑定**预填 job.agentId** → `answer()` 里 `if (!job.agentId)` 为假 → **跳过 prepare** → 归档轮换逻辑永远不执行。
3. 归档 agent 的 `refresh()` 返回**空值快照**（archivedAt/status 均 undefined）——判活不能 `!archivedAt` 反推。

**修复**：
- prepare 的 known 分支刷新判死（空快照即死）→ 删 conversation 绑定 → **轮换幂等键**（`…-r<archivedAt.getTime()>`，undefined 时 `-r1`——键稳定，跨重试仍确定）。
- create 返回后**验活**（同判据），死则随机键 `-g<Date.now36>` 重建一次，再失败才报错（`routing.ts` isAlive/retry）。
- `handle()` 不预填 agentId（置 null），prepare 成为唯一解析点。
- `updateJob` 细粒度变更**内存改后立即异步落盘**（`void chain.run(() => atomicWrite(path, state))`）——只改内存会让 dispatch/failure 标记永不写盘，崩溃恢复 receipt 链路失效。

## 5. QQ 渠道专项（实机已验证）

- 传输：QQ 官方 bot WebSocket（`@tencent-connect` 协议自实现），断线 RESUME 会话恢复、4004 鉴权失败停连。
- 回复：c2c 被动回复窗口 60min / 群 5min，msg_id 每条上限 4/5 片，markdown msg_type=2 被拒（40034090）回退纯文本。
- 入站：C2C_MESSAGE_CREATE / GROUP_AT_MESSAGE_CREATE（群 @ 天然 addressed）；msgId seen 环去重落盘重启有效。
- 端到端验收通过记录：`docs/acceptance-log.md` QQ 节。

## 5.5 出站网络：双栈域名 IPv6 黑洞（WSL2 实机踩坑）

**症状**：连接报「无法连接 XX API（网络错误）」自动重试，但 `curl` 同机直连正常。

**根因链**（api.telegram.org 实测）：
1. 双栈域名（A + AAAA 都有）；本机 WSL2 的 IPv6 路由黑洞——`curl -6` 超时、`curl -4` 秒通。
2. node（v24 实测）按主机名拨号时命中 AAAA：happy-eyeballs 竞速里 v6 SYN 被黑洞吞掉后 ~400ms 内以 ETIMEDOUT **整体失败，不回退 v4**；`fetch(域名)` 必挂。
3. 关键鉴别：`net.connect` 裸 IP v4 秒通、`fetch(https://IP)` TLS 完整走完（报证书名不符是预期）——网络通，只有「域名→选址」坏。

**修复**（`index.server.ts` 引导期，进程级）：

```ts
dns.setDefaultResultOrder("ipv4first");
net.setDefaultAutoSelectFamily(false);
```

只影响解析顺序偏好，仅有 AAAA 的域名仍走 IPv6，无副作用。覆盖所有渠道出站（telegram/slack/matrix 等同理会撞）。

**排查顺序**：`curl -4`/`curl -6` 分家族测 → `node -e net.connect(裸IP)` 与 `fetch(域名)` 对比 → 定位在选址层再改 node 默认，不要先怀疑凭据/库。

## 5.6 插件 UI：labelAccessory 仅 web host 渲染（手机端不可见）⭐ 端差异

**症状**：web 预览正常的「label 旁按钮」，手机 App 同位置什么都不渲染。

**根因**：宿主 `SettingsInput` 把自有 FormTextInput 作为 row children 注入（插件传入的 `children` 被覆盖），唯一可用插槽是 `labelAccessory`——它存在于 web bundle 的行包装器实现里，但**手机端 host 不渲染**，且 SDK 类型从未声明该 prop（依赖它是赌宿主版本）。

**修复**：只用 SDK 公开契约组件拼装（`SettingsInput` + 输入框下方 `Pressable`+`Icon`）。凭证揭示按钮因此从 label 旁移到输入框下方。。**通用规则**：插件 UI 只依赖 `@getpaseo/plugin/client/ui` 的 .d.ts 声明面；未声明即不可依赖，哪怕 web 端实测可见。

## 5.7 微信扫码配对三坑合一（实机全修）

1. **qrUrl 是落地页不是图片**：iLink `get_bot_qrcode` 返回的 `qrcode_img_content` 实为 `liteapp.weixin.qq.com/q/...` 链接（HTTP 200 + `text/html`，1362 字节落地页）。旧 `defaultMakeQr` fetch 该 URL 把整页 HTML base64 成 `data:text/html` 塞给 `<Image>` → 手机端渲染空白、配对永远无码。修复：本地 `qrcode.toDataURL(qrUrl)` 生成标准 PNG（同 WhatsApp 适配器模式，零网络依赖）。
2. **pollLogin 是 30s 长轮询**：在 `poll()` 里同步 `await` 它，首个二维码要 30s 后才交付，且客户端 1s 轮询会在服务端堆几十个并发长轮询。修复：`poll()` 快照化（立即返回当前状态+缓存二维码），pollLogin 转**后台单飞**（同会话永不多飞）；`need_verifycode` 时暂停后台（空转会触发 verify_code_blocked 锁死），`submitVerification` 后恢复。
3. **配对渠道创建表单鸡生蛋死锁**：微信 token 只能由配对产生，但接入表单走 `connectRpc` → `configure({})` 空字段抛「缺少微信登录凭据」→ 创建必败。修复：配对渠道表单直连 `pairingStartRpc`（服务端无 connectionId 时自动建连接，配对成功自动激活回传 connectionId）；表单内嵌二维码直出。

**验证基线**：`scripts/verify-pairing.mjs`（RPC 环回，无人工）：断言自动建连、PNG 魔数级可渲染二维码（曾回归出 HTML 冒充图片）、15s 内交付、重复执行不堆僵尸行（`pairingStart` 复用最近孤儿连接）。

**测试竞态附坑**：会话 `stop()` 必须 `await backgroundLogin` 等后台单飞静止再返回——否则测试清理 `rm` 与幽灵 `persist()` 竞态（`ENOTEMPTY`，间歇 1/N 概率，8 连跑验证修复）。

## 5.8 会话绑定压过 target + save 双实例 StateStore 竞态（实机全修）

**症状 1**：App 里把连接「消息去向」改到新 agent，实际对话仍进旧 agent。
**根因**：`routing.prepare` 的 `conversations[key].agentId`（会话绑定）只要旧 agent 活着就**永远优先于 target**——改连接去向对已绑定会话不生效。

**修复（save 时对齐 reconcile）**：显式保存 target 时把全会话绑定对齐 routing 期望值 `bindings[key]?.kind==='agent' ? bindings[key].agentId : (target.kind==='agent' ? target.agentId : null)`：跟随旧 agent 的绑定随 target 迁移（agent→agent）或解除（agent→workspace）；历史漂移绑定一次性矫正。迁移规则纯函数在 `routing.ts`（`migrateConversationTargets/migrateBindingTargets`，有单测）。

**症状 2（矫正后回滚复发）**：矫正写盘成功，下一条消息又派回旧 agent。
**根因**：矫正用**独立 StateStore 实例**只写盘；运行中 bridge 持有**另一个内存实例**（旧值），其下一次 mutate 把整个 state 文件覆盖回去。
**修复**：矫正必须优先改写 `active.get(id)?.state`（bridge 正在用的实例），连接未运行才 fallback 独立实例（c57355c）。**通用规则**：凡「读改写共享持久状态」，必须先找运行中组件持有的同一实例；独立实例只适用于确认无人持有的场景。

**存量矫正**：修复只覆盖未来 save；历史漂移绑定需显式触发一次 `im.save`（target 传现值即可）——`scripts/verify-pairing.mjs` 的 RPC 环回模式可直接复用。

## 5.9 微信三连显示判定（出站链路干净证明法）

「一条回复微信显示三条」的取证顺序（勿直接怀疑平台）：
1. agent 会话观测（ai-memory `read_session_observations`）：每条入站应恰好一次 user-prompt + 一次 stop；
2. `connections/<id>/state.json`：单 job 单 `answer`、`delivery=done`；
3. `sendTextChunk` mock HTTP 计数：`sendmessage` 恰 1 次（scripts/selftest-weixin-send.ts）；
4. 生产加观测日志 `sendmessage ok client=<id> bytes=<n>`，真实消息后数行数。
四层各 1 次 → 重复在 iLink 平台显示层，拿第 4 步日志可直接反馈平台。`target-agent` 实测终判：出站 1 次 = 微信显示 1 遍（历史三连为旧缺陷时期遗留显示）。

## 5.10 关联 closed 聊天被误判为“可能已归档”（Paseo 0.19+ 行为变化）

**现象**：IM 连接绑定已有 Paseo 聊天时，发消息报 `所选的 Paseo 聊天当前不可用（可能已归档）。`；目标 agent 的 `archivedAt` 为空、并未归档。在 Paseo 中打开该聊天后重试恢复正常。

**根因**：Paseo 0.14.0 起，空闲超过 1 小时的 `idle` agent 会被 idle runtime cleanup 回收为 `closed`（0.21.0 起也回收 settled `error` 状态，见 Paseo PR #12842）；无 live runtime，记录/历史/会话句柄保留，可恢复。插件 `server/agents.ts` 的 `refreshLinkedAgent()` 遇到 `closed` 调用 `agent.timeline.refetch()` 期望触发恢复：Paseo 0.15–0.18 的 timeline 请求会调用 `ensureAgentLoaded()` 拉起 runtime；0.19+ 改为只读持久化历史（`loadAgentHistoryPayload()`），不再恢复，`closed` 状态保留后被 `Router.prepare` 判为不可用，和归档混成同一错误。

**修复**：`refreshLinkedAgent()` 改为 `agent.reload()`（`refresh_agent_request`）恢复 closed 会话并直接使用其返回快照；归档会话不尝试恢复；reload 失败时抛出带原始原因的用户错误。回归测试 `tests/agents.test.ts` 锁定 closed→reload、idle/archived 不 reload、失败带原因。

**验证**：Paseo 0.21.3 上对 closed agent 直连 daemon 调用 `reload()` 后状态变为 `idle`；插件重载后日志正常出现 `event-dispatch is ready`。

## 5.11 飞书 cardkit 进度卡片发送失败：invalid msg_type: card（230001）

**现象**：飞书连接回复时日志告警 `飞书进度卡片创建失败，将直接发送最终回复：飞书发送消息失败（错误码 230001）… ext=invalid msg_type: card`；卡实体创建成功，但最终回复退化为纯文本，没有进度卡片。

**根因**：`server/channels/feishu/index.ts` 的 `streamStart()` 调 `#deliver()` 发送 cardkit 卡片实体时把 `msg_type` 写成 `"card"`。飞书「发送消息」接口要求用 `card_id` 发送卡片时 `msg_type` 为 `"interactive"`，`content` 为 `{"type":"card","data":{"card_id":"<card-id>"}}`。

**修复**：`streamStart()` 发送卡片消息的 `msg_type` 改为 `"interactive"`，同步更新 `tests/channels/feishu.test.ts` 断言。

**验证**：Paseo 0.21.3 实机飞书私聊验证进度卡片显示 `⏳ 正在处理…`，运行中每 8 秒原地刷新计时（如 `⏳ 24s`），完成后同一张卡片原地更新为最终回复并按 Markdown 渲染。

## 5.12 钉钉退避重连期间 stop/删连接导致未处理拒绝（插件进程退出）

**现象**：钉钉连接首次连接失败或断线进入退避重连后，在退避等待期间删除连接（或停用/重载）：IM 侧栏消失，宿主报 `Plugin process exited: paseo-im`，同插件其他连接一起中断。

**根因**：`start()`/`monitorTick()` 以 `void this.ensureConnected()` 启动重连循环；`ensureConnected()` 的 catch 里 `await sleep(delay, this.internal.signal)`，`stop()` 调 `this.internal.abort(...)` 后 `sleep` reject（`server/files.ts`），该拒绝从无 catch 的后台 promise 逃逸为 unhandledRejection，Node 默认直接终止插件进程。

**修复**：`ensureConnected()` 的退避 `sleep` 加 `try/catch`，abort 时安静 return；`start()`/`monitorTick()` 改经 `kickEnsureConnected()` 统一 `.catch` 兜底（仅非 abort 才走 `ctx.onError`）。回归测试 `tests/channels/dingtalk.test.ts`「退避等待期间 stop 不产生未处理拒绝」。

**验证**：回归测试在修复前代码稳定失败（28/29，unhandledRejection 被捕获），修复后 `tests/channels/dingtalk.test.ts` 29/29 通过，`npm run typecheck` 通过。

## 6. 调试工作法（本次沉淀的流程）

1. **失败详情优先**：deliver catch 同时打 `error.stack ?? message`（原始）与 `userMessage(error)`（用户文案）两行——原始行给定位，文案行给回显核对。
2. **时间过滤读日志**：daemon.log 条目带 timestamp（UTC），对比最后一次 "Plugin ready" 时间判断消息是否跑在新代码上；`grep | python json` 按时间窗过滤，避免旧行误导。
3. **状态直读**：`$PASEO_HOME/plugin-data/paseo-im/connections/<id>/state.json` 即真相（updateJob 持久化修复后文件≈内存）。
4. **RPC 环回**：CLI/脚本直连 daemon `invokePluginRpc('paseo-im', …)` 验证管理面（见 `docs/webui-acceptance.md` E 节脚本）。
5. **复现优先于猜测**：SDK 调用（create/refresh/send）逐个直连复现拿真实报错，再改代码；跨进程/打包边界的错误会丢 stack，纯靠推理容易走偏。

## 7. 插件重载丢失在途回复（孤儿 job）——实机复现并修复

**现象**：wechat test 3（23:25:14Z 派发）后恰逢 23:26:12Z 插件重载，agent 回复产出（23:33Z）但微信侧**静默丢失**，无任何 投递失败 日志。

**根因**：`deliver` 的在途等待是纯内存态，只有超时（DeferredTimeoutError）后才 `deadlineAt`+`deferred.track`；重载 abort（`signal.aborted`）时 catch **提前 return 不标 failure**，且内存队列（会话级 + agent 级 `agent:${id}` 串行链）整体蒸发——job 冻结在 `delivery:null && failure:null`，dispatch 三形态皆可能：`null`（队列中未起跑，实证 TG `/status` 15:39Z 排在 peer agent 长任务后、`test 3` 23:24Z）、`sending`（打断在标记间隙）、`sent`（已派发未答复，实证 weixin `test 3`）。`sweepDeferred` 只遍历 deferred registry，启动路径无任何孤儿扫描。

**修复**（初版落地，后经 TG test 3 实证扩为统一重放）：`StateStore.resumableJobs()` 选出全部冻结态（`!delivery && !failure && !question`，dispatch 三形态通吃；**每会话只取最新一条**，平局按插入序；`question` 非空 = 等用户回复，排除）；`manager.activate` 在 `adapter.start()` **之前**逐条 `bridge.rerunQueued` 重放完整 deliver 管道——`findDispatch` 按 message_id 幂等去重（`sending` 不会重复派发），`dispatch:null` 且非问题回复的 job 重置 agentId 交 prepare 按当前绑定重解析（归档轮换本就是 prepare 的职责）。

**验证**：重载后日志 `恢复 1 条中断的在途回复。`（weixin/qq 各一）→ 补发走完 `sendmessage ok`（bytes=274，恰好 1 次 HTTP）→ 用户截图确认微信侧恰好显示 1 遍。1 发 = 1 显，出站链路干净；历史「三连显示」若再现即为 iLink 平台显示层。

**附带坑**：并行全量 `npm test` 下 whatsapp 配对测试（二维码→scanned→ok）会时序 flake（10ms 级断言），单独跑必过（HEAD 与改动侧均验证）——判「我的改动弄坏的」之前先单跑该文件。

## 8. 全新安装构建失败：宿主 SDK 被当成 devDependency（issue #1）

> 状态：本节记录的「把 `@getpaseo/client` 移入 dependencies」已被 2026-12-05 的运行时宿主 client 方案取代（见本节末「版本耦合」）。现在 client 是 devDependency，生产树**不应**包含它；下面的旧验证命令保留作历史对照。

**现象**：`paseo plugin add clarephang/im`（或 `github:ClarePhang/paseo-im`）在 server 构建阶段失败，IM 侧栏永不出现：

```
ERROR: [plugin: paseo-plugin-server-runtime-boundary] Could not resolve type dependency
"@getpaseo/client" imported by .../checkout/server/manager.ts
```

报错文件可能落在任一 `server/*.ts`；偶发只在 `manager.ts`，因为那是遍历到的第一个。

**根因**：`@getpaseo/client` 只声明在 `devDependencies`，而 manifest 的安装命令是 `npm ci --omit=dev --ignore-scripts`，生产树里根本没有这个包。宿主构建器（`@getpaseo/server` 的 `compiler-build.js`）有两条约束叠加：

1. `external` 只含宿主注入的 `PLUGIN_SDK_SPECIFIERS`（`@getpaseo/plugin/*`）与 `zod`——`@getpaseo/client` **不在**其中，会被 esbuild 内联，必须先装下来才能解析；
2. boundary 插件对 `import type` 也做**类型依赖解析**（`Could not resolve type dependency`），所以把导入改成 `import type` 并不能绕过。`server/daemon.ts` 还真实调用 `createPaseoApi` / `DaemonClient`，本来就无法擦除。

**修复**（历史，已被 2026-12-05 方案取代）：`@getpaseo/client` 移入 `dependencies`（`@getpaseo/plugin` 仍留 devDependencies，它是宿主注入的构建期 SDK）；重新生成 `npm-shrinkwrap.json` 使其为 `dev: false`（连同 `@getpaseo/relay`、`@getpaseo/protocol`）。`scripts/check-package.mjs` 增加守卫：扫描 `index.server.ts`/`server/`/`shared/` 的 `@getpaseo/*` 导入（含 `type`），除宿主注入的 `@getpaseo/plugin` 与擦除的 `@getpaseo/protocol` 类型外，必须在 `dependencies` 中。后续改为运行时加载宿主副本后，client 回到 `devDependencies`，守卫目标变成「源码不得静态导入 `@getpaseo/client`」。

**锁文件坑**：`npm install --package-lock-only` 只更新 `npm-shrinkwrap.json`，`package-lock.json` 仍保持旧的 `dev: true`；npm 只认 shrinkwrap，两份共存必然漂移——已删除 `package-lock.json`，发布形态只保留 shrinkwrap。

**验证**（本机 Paseo 0.16.2 内置构建器，隔离副本，无需 daemon）：

```sh run
# 1) 干净副本按 manifest 安装 → 生产树不应含 @getpaseo/client
cd "$(git rev-parse --show-toplevel)" && npm run check:package
# 2) 与 daemon 等价的全新安装（当前期望：无 client 也能构建）
T=$(mktemp -d) && git archive HEAD | tar -x -C "$T" && (cd "$T" && npm ci --omit=dev --ignore-scripts && node -e "try{require.resolve('@getpaseo/client/package.json');throw new Error('client leaked')}catch(e){if(/leaked/.test(e.message))throw e;console.log('ok: no @getpaseo/client')}")
```

实测结果（历史，依赖形状已过时）：修复前干净副本 `node_modules/@getpaseo` 整个不存在，宿主构建器逐字复现上述报错；当时的修复后 `npm ci --omit=dev` 装出 `client`/`protocol`/`relay`，构建通过（server bundle 11.4 MB、client 47 KB），把 bundle 按 daemon 语义包成 `(function(require){…})` 在函数作用域执行可正常 load（未触发 §1 的 `__dirname` 类崩溃），`tsc` 双侧 + 457 测试全绿。实机安装用独立 `PASEO_HOME`+独立端口（`pluginsEnabled=true`）复跑 `paseo plugin add <repo>`：安装成功、状态 `running/enabled`、日志 `[paseo] Plugin ready` 无未捕获异常、RPC `im.list` 返回 12 渠道/`im.choices` 正常。真实 IM 收发与 0.15.4 环境仍待实机补验。当前方案的生产树不含 `@getpaseo/client`，见下方「版本耦合」。

**版本耦合（已解，2026-12-05）**：旧实现把 `@getpaseo/client@0.16.0` 打进 runtime，并在 `server/daemon.ts` 硬编码 `appVersion: "0.16.0"`（该字符串参与 daemon 能力门控），因此只能靠 `requirements.paseo: ">=0.16.0 <0.17.0"` 保平安，宿主一升就被拒装。现改为运行时从运行中的 Paseo 安装解析它自己的 `@getpaseo/client`：`createRequire(anchor).resolve("@getpaseo/client/node" | "@getpaseo/client")` + `pathToFileURL` 动态 import；`appVersion` 取该副本 `package.json` 的真实版本；类型改从插件 SDK 的 `PluginHandlerContext["paseo"]` 推导（`server/paseo-types.ts`），`@getpaseo/client` 退回 devDependencies。`requirements.paseo` 只保留下界 `>=0.16.0`，宿主升级不再触发拒装。守卫：`tests/runtime-deps.test.ts` 禁止静态打包 client 与硬编码 appVersion；`npm run check:package` 继续验证发布形状。验证：本机 Paseo 0.19.1 上 `createHostClient` / `createPaseoApi` 均可解析，`npm run typecheck && npm test` 全绿。

## 9. 本机安装验收：目录源与隔离 daemon

### 9.1 目录源安装不会执行 manifest 的 build

**现象**：`paseo plugin add /path/to/paseo-im` 直接失败：

```
[plugin: paseo-plugin-server-runtime-boundary] Could not resolve type dependency
"@larksuiteoapi/node-sdk" imported by .../server/channels/feishu/index.ts
```

即使 `paseo-plugin.json` 的 `build` 已写 `npm ci --omit=dev --ignore-scripts`。

**根因**：目录源是**原地构建**——宿主只跑自己的构建器，不执行 manifest 的 `build` 命令（该命令用于 git/registry 源安装）。目录里没有 `node_modules`，渠道 SDK 无法解析。

**修复**：目录源先在目录内执行 `npm ci --omit=dev --ignore-scripts`，再 `paseo plugin add <dir>`。Git/registry 源无需手动（manifest `build` 会自动跑）。

**验证**（2026-12-05，Paseo 0.19.1）：隔离 `PASEO_HOME` 与主 daemon 均按此顺序安装成功，`running / Plugin ready`。

### 9.2 `paseo daemon run` 是前台进程，不适合后台验收

**现象**：用 `paseo daemon run --home <tmp>` 起隔离 daemon，命令结束/父任务被回收后，`daemon.log` 出现 `DaemonRunner ... supervisor_exit`，`paseo.pid` 消失，随后 `paseo plugin add` 报 `DAEMON_NOT_RUNNING`。

**根因**：`daemon run` 是前台 supervisor，生命周期绑定启动它的进程；后台验收需要独立 supervisor。

**修复**：先写配置再启动：

```sh
PASEO_HOME=$T paseo daemon config set daemon.listen 127.0.0.1:$PORT
PASEO_HOME=$T paseo daemon config set pluginsEnabled true
PASEO_HOME=$T paseo daemon start --home $T --timeout 60
# …验…
PASEO_HOME=$T paseo daemon stop --home $T
```

**验证**（2026-12-05）：`daemon start` 后进程独立存活，插件安装/RPC/停止全流程通过；生产 daemon 未受影响。

## 5.13 Discord gateway 无版本号连接收不到线程消息

**现象**：Discord 频道首条 mention 可达，但线程内的消息（无论是否 mention）一律收不到；DM 与频道顶层消息正常。READY/GUILD_CREATE/CHANNEL_CREATE/heartbeat 均正常，adapter 日志里 MESSAGE_CREATE 完全缺席。

**根因**：`/gateway/bot` 返回的 URL 本身**不带版本参数**，直接连接会被 Discord 按旧版本（线程概念诞生前，v6 时代）对待——线程内的 MESSAGE_CREATE 不下发。DM 与顶层频道消息在所有版本都下发，因此恰好形成"只有线程消息缺失"的假象。重连、intents、bot 权限全部无关（已逐一排除）。

**修复**：连接前强制 `searchParams.set("v","10") + set("encoding","json")`（`new URL()` 归一化，覆盖尾斜杠与既有 query 变体）。

**验证**：对照实验——同 token 同 intents，裸 websocket 带 `?v=10&encoding=json` 连接能收到同一线程的 MESSAGE_CREATE；修复后插件 reload 于 09:49:58 首次在线程内收到 MESSAGE_CREATE（bot 自发 probe 消息，正常走完 bot 过滤）。回归用例：tests/channels/discord.test.ts「未版本化的 gateway URL 强制附加 v=10&encoding=json」「尾斜杠与既有 query 归一化」。

## 5.14 渠道图标空白：宿主 Lucide 图标集没有 `Slack` 品牌图标

**现象**：IM 主屏渠道列表里 Slack 行图标位置空白；其余渠道图标正常。DOM 中该行没有 `<svg>`。

**根因**：`shared/channels.ts` 给 Slack 用了 `icon: "Slack"`，但 Paseo 0.21.5 宿主 Web UI 的 Lucide 图标集不含 `Slack`（`Icon name=...` 查不到时静默不渲染）。`Index` 的 `PluginIcon` 类型只声明字符串/Lucide 名，不提供可用名称清单，编译期无法发现。

**修复**：slack 当日先改用宿主可解析的 `Hash` 临时兜底；2026-12-18 已按 §5.16 将全部渠道替换为品牌内联 SVG，删除了 Lucide 图标名 allowlist 测试。

**验证**：`app.paseo.sh` 实机 12 渠道行均渲染图标（Slack `svg=1`）；`node --test tests/client-channel-icons.test.ts tests/client-i18n.test.ts` 通过。

## 5.15 设置页双语切换后 Save / Discard 横向位置漂移

**现象**：Bot settings 底部操作栏在英文下 `Save` x=1104 / `Discard changes` x=1180（宽 68/160）；切到简体中文后 `保存` x=1188 / `放弃修改` x=1254（宽 58/86），纵向位置一致但整组向左偏移 84px。

**根因**：`PushButton` 宽度 = 文本宽度 + 固定 padding（无 `minWidth`）；footer 内部是 `justifyContent: space-between` + 反馈文本 `flexGrow: 1`，按钮组右对齐。翻译后按钮文本宽度变化 → 按钮组总宽变化 → 右边缘固定时整组左移。

**修复**：`client/controls.tsx` 的 `PushButton` 增加可选 `minWidth`；`client/settings-screen.tsx` footer 按钮组 `flexShrink: 0`，`Save` `minWidth: 88`、`Discard` `minWidth: 160`（覆盖英文最长文案），使中英文按钮组宽度一致。2026-12-18 进一步把该操作栏从底部前置到内容上方，避免用户错过保存；`minWidth` 固定策略保留。

**验证**：2026-12-18 操作栏从底部前置到内容上方后，`app.paseo.sh` 1440×900 实测 EN/ZH 坐标完全一致：Save `{x:1084,y:270,w:88,h:44}`、Discard `{x:1180,y:270,w:160,h:44}`、按钮组 `{x:1084,w:256}`；1440×500 滚动至 scrollTop=400 后 Save 固定于 y=46；无 console error。（前置前的底部坐标为 y=846，已随布局改造失效。）

## 5.16 渠道图标升级为品牌内联 SVG

**现象**：Lucide 渠道图标（`Send`/`Hash`/`Gamepad2` 等）看起来与 IM 品牌无关，无法满足“更接近各 IM”的展示需求。

**根因**：宿主 `Icon name=` 只查 Lucide 图标集；品牌图标不在其中（§5.14）。宿主 `Icon` 同时支持 `PluginSvgIcon { svg }`，但需要自包含 SVG 并通过 `findSvgIconProblem` 校验，内联多图标时还要求避免重复 `id`。

**修复**：新增 `client/channel-icons.ts`（12 渠道品牌 SVG 映射 + `channelIcon(channel, fallback)`），`shared/channels.ts` 的 Lucide `icon` 仅保留作未知渠道 fallback；`client/screen.tsx` 改用 `<Icon icon={channelIcon(spec.id, spec.icon)} size={channelIconSize(spec.id)} color={channelIconTint(spec.id) ?? theme.colors.foregroundMuted} />`。单色品牌 SVG 用 `currentColor`，由 `CHANNEL_ICON_TINTS` 按渠道传品牌色；多色品牌保留固定品牌色、不设 tint；`CHANNEL_ICON_SIZES` 按图形留白给出 18–25px 光学尺寸；`wecom-app` 在 WeCom 图标上叠加应用角标并复用同一 SVG 常量；图标 path 参考 dsh-im `channel-logos.js`（Simple Icons CC0 / 内联识别矢量），来源写入 `THIRD_PARTY_NOTICES.md`。

**验证**：`tests/client-channel-icons.test.ts` 对每个渠道断言 `findSvgIconProblem === null`、`viewBox` 存在、无重复 `id`、单色图标必有 tint 且多色图标无 tint、每个渠道有 16–26px 光学尺寸、`wecom-app` 与 `wecom` 图标不同，并覆盖未知渠道 fallback；本地 Web UI（daemon 0.21.6）实机 12 渠道均渲染品牌 SVG、单色图标计算颜色为品牌色、尺寸按映射生效、无 console error（详见 `acceptance-log.md`）。
