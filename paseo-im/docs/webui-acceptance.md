# paseo-im WebUI 自测验收清单

前置：daemon 已重启并启用 WebUI（`features.webUi.enabled=true` 已写入 `~/.paseo/config.json`）。
浏览器打开 `https://app.paseo.sh/`（或本机 `http://127.0.0.1:6767/`）。首次访问会依次弹出插件授权，只允许 **IM (`paseo-im`)**，其余选择不允许（截图见下）。
历史实机验收与修复流水见 [acceptance-log.md](./acceptance-log.md)；根因与经验见 [gotchas.md](./gotchas.md)；安装与授权图文指南见 [publisher-guide.md](./publisher-guide.md)。

## 图文参考（2026-12-18 实拍）

| 界面 | 中文 | English |
| --- | --- | --- |
| 插件授权弹窗 | ![插件授权](../assets/screenshots/plugin-auth-zh.png) | ![Plugin auth](../assets/screenshots/plugin-auth-en.png) |
| IM 主屏 | ![IM 主屏](../assets/screenshots/im-screen-zh.png) | ![IM screen](../assets/screenshots/im-screen-en.png) |
| Bot settings | ![Bot settings](../assets/screenshots/settings-zh.png) | ![Bot settings](../assets/screenshots/settings-en.png) |
| Language | ![Language](../assets/screenshots/language-zh.png) | ![Language](../assets/screenshots/language-en.png) |
| Compact | ![Compact](../assets/screenshots/compact-zh.png) | ![Compact](../assets/screenshots/compact-en.png) |

## 自动化冒烟

```sh
# 默认面向 https://app.paseo.sh/（只读；授权弹窗只允许 paseo-im）
node docs/webui-acceptance/accept.mjs
# 本机 WebUI
WEBUI_BASE=http://127.0.0.1:6767/ node docs/webui-acceptance/accept.mjs
# 需要走 Telegram 创建无效连接的错误路径时显式开启写入
WEBUI_ALLOW_WRITE=1 node docs/webui-acceptance/accept.mjs
```

脚本会在临时浏览器上下文中以中文宿主语言运行（`@paseo:app-settings.language=zh-CN`），覆盖首屏加载、插件授权、侧栏 IM 入口、12 渠道列表、插件设置入口、Bot settings 分组、Bot settings / Language 双 tab、Save/Discard 可见、Telegram 表单、iMessage macOS 提示、compact 视口与控制台错误；截图默认输出到 `/tmp/webui-accept/shots`（可用 `WEBUI_OUT` 覆盖）。更新仓库截图时先输出到临时目录并脱敏核对，再拷贝到 `assets/screenshots/`。

## A. 插件加载与入口
1. 侧栏出现 **IM** 条目（使用内联 SVG logo，与 manifest `assets/icon.png` 同款）。
2. Settings → Plugins → paseo-im 状态 enabled、无 incompatible 提示（client bundle 编译成功才会如此）。
3. ⌘K/Ctrl+K Command Center：Paseo 0.21.5 宿主未展示插件 Command Center 项（注册保留，host-limited）；可用入口为侧栏 IM 与主屏 Plugin settings 按钮，待宿主支持后再验证搜索项。

## B. IM 屏渲染
4. 打开 IM 屏：标题行含 **插件设置 / Plugin settings** 入口；副标题显示空状态提示或 "n 个连接，覆盖 m 个渠道"；渠道列表 12 行（飞书/微信/钉钉/企微/企微应用/QQ/Slack/Telegram/Discord/WhatsApp/iMessage/Matrix），每行含渠道图标与 hover/focus 反馈，各显示 "未接入" 或 "n/m 在线"。
5. Settings → Plugins → IM 详情页渲染两个 tab「机器人设置 / Bot settings」与「语言 / Language」：Bot settings 分组为「图片与附件 / Images & attachments」与「消息处理 / Message handling」，Save/Discard 固定于内容上方，按钮最小宽度固定，中英文切换后坐标一致；Language 选择（自动跟随 / English / 简体中文）保存在本设备、切换即时生效；IM 主屏不包含这些分区。
6. 切换深色主题：文字仍用 foreground/foregroundMuted（无黑字黑底）。
7. 窄窗口（compact）：布局回退单列，无横向溢出。

## C. 连接流程（用 Telegram 做冒烟，凭据无效也能走通错误路径）
8. 点开 Telegram → 填连接名称 + 任意非法 token → "连接" → 出现中文可执行错误（如 getMe 校验失败提示），不白屏。
9. 连接卡片状态点为 "需要关注"（红），lastError 文案可见。
10. iMessage：点开渠道 → 尝试连接 → Linux 上报 "仅 macOS 支持" 类错误（平台门禁生效）。
11. WhatsApp/微信/企微机器人：详情页出现 "扫码配对" 分区（按钮可点，无凭据渠道字段为空）。

## D. 持久化与往返
12. 用 `paseo plugin logs paseo-im` 确认无未捕获异常；RPC 错误只出现在业务错误行。
13. `curl`/CLI 环回：`im.list` 返回 12 渠道（见下命令）。

```sh run
# 重启 daemon 以启用 WebUI（会终止当前 agent 会话）
paseo daemon restart --home "$PASEO_HOME"
```

## E. RPC 环回（不依赖浏览器）
```sh run
# 环回验证 im.list / im.choices（插件运行即通）
cd "$(git rev-parse --show-toplevel)" && timeout 60 node --input-type=module -e "
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { readFileSync } from 'node:fs';
import { execSync } from 'node:child_process';
import os from 'node:os';
const bin = execSync('command -v paseo').toString().trim();
const require_ = createRequire(bin);
const { DaemonClient } = await import(pathToFileURL(require_.resolve('@getpaseo/client/internal/daemon-client')).href);
const { createPaseoApi } = await import(pathToFileURL(require_.resolve('@getpaseo/client')).href);
const home = process.env.PASEO_HOME ?? (os.homedir() + '/.paseo');
const lock = JSON.parse(readFileSync(home + '/paseo.pid', 'utf8'));
const url = 'ws://127.0.0.1:' + lock.listen.split(':').pop() + '/ws';
const appVersion = execSync('paseo --version').toString().trim();
const client = new DaemonClient({ url, clientId: 'paseo-im-verify', clientType: 'cli', appVersion, connectTimeoutMs: 8000,
  localCredential: () => readFileSync(home + '/local-credential', 'utf8').trim(),
  logger: { debug(){}, info(){}, warn(){}, error(){} } });
await client.connect();
const api = createPaseoApi(client);
const list = await client.invokePluginRpc('paseo-im', 'im.list', {});
console.log('im.list channels:', list.channels.length);
const choices = await client.invokePluginRpc('paseo-im', 'im.choices', {});
console.log('im.choices agents:', choices.agents.length, 'providers:', choices.providers.length);
await api.dispose(); await client.close();
"
```

说明：`appVersion` 取 `paseo --version` 的真实值，client 也从 `paseo` 安装解析——不要用仓库里 devDependency 的固定副本，否则又会回到「宿主升级即握手不匹配」。插件自身的 `server/daemon.ts` 用的是同一套解析方式。

## F. 全新安装（issue #1 回归项 + 版本兼容）

前置：干净副本（无 `node_modules`），Paseo **0.16.0 或更新**（manifest `requirements.paseo: ">=0.16.0"`）。

14. 干净副本执行 `npm ci --omit=dev --ignore-scripts` 后，生产树**不含** `@getpaseo/client`：
    `node -e "try{require.resolve('@getpaseo/client/package.json');process.exit(1)}catch{console.log('ok: no client')}"`。
15. 目录源安装前，先在副本内执行 `npm ci --omit=dev --ignore-scripts`（目录源原地构建，不会自动跑 manifest 的 `build`；Git/registry 安装会自动执行）。
16. `paseo plugin add <干净副本路径>`（或 registry `clarephang/im`）构建通过，日志无 `Could not resolve type dependency`。
17. `paseo plugin ls` 为 `running / enabled`，`plugin logs` 见 `[paseo] Plugin ready`；`im.list` 返回 12 渠道，`im.choices` 正常返回（该调用会走插件自建的宿主 client 连接）。
18. `paseo-plugin.json` 的 `icon` 指向 512×512 PNG；`npm run check:package` 通过（含 icon 尺寸守卫）。

历史验收、修复流水与各版本实机记录（WebUI 执行记录、QQ/TG 实机、版本兼容、飞书/Discord 修复、依赖装载）已迁至 [acceptance-log.md](./acceptance-log.md)。
