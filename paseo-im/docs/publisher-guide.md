# Paseo 插件发布与安装（图文指南）

[English version](./en/publisher-guide.md)

本文面向发布者与维护者，整理 `paseo-im` 在 Paseo 中的安装、授权、验收与发布流程。Paseo CLI 没有独立的 `paseo plugin register` 子命令；插件市场展示页由仓库根目录的 `OVERVIEW.md` / `OVERVIEW.zh-CN.md` 和 `paseo-plugin.json` 的 `media` 提供。图文对应 Paseo 0.21.x 与 `app.paseo.sh` / 本地 WebUI（`http://127.0.0.1:6767/`）。

![IM 主屏：12 渠道入口与插件设置](../assets/screenshots/im-screen-zh.png)

## 1. 前置条件

- Paseo **0.16.0 或更新**（以 `paseo-plugin.json` 的 `requirements.paseo` 为准，README / OVERVIEW 引用同一字符串）。
- `paseo-plugin.json` 包含 `id`、`name`、`description`、`icon`、`requirements.paseo`、`build` 与 `media`；版本号放在 `package.json` 的 `version`，入口遵循 `index.client.tsx` / `index.server.ts` 文件约定。
- 已安装的插件使用宿主运行时的 `@getpaseo/client`，不随插件打包固定副本。
- 仓库根目录已提交 `assets/icon.png` 与 `client/logo.ts`（侧栏内联 SVG logo）。

## 2. 注册并安装到本机

### 2.1 从 registry / npm / Git 安装

```sh
paseo plugin add clarephang/im
```

`source` 支持 registry 的 `owner/slug`、`host/owner/slug`、`git:owner/repo`、Git URL 或 `npm:` 源；可用 `--ref` 固定分支/标签/提交，`--id` 指定运行时插件 ID。

### 2.2 从本地目录安装（开发/验收）

目录源会在原地构建，不会自动执行 manifest 的 `build`，先安装生产依赖：

```sh
cd /absolute/path/to/paseo-im
npm ci --omit=dev --ignore-scripts
paseo plugin add /absolute/path/to/paseo-im
```

本地开发改动后重载插件（不重启 daemon）：

```sh
paseo plugin reload paseo-im
```

## 3. 在 app.paseo.sh / WebUI 授权插件

1. 浏览器打开 `https://app.paseo.sh/`（或本机 WebUI `http://127.0.0.1:6767/`）。
2. 首次连接会逐个弹出「允许在此应用中运行此插件？」/「Allow plugin in this app?」。
3. 只允许 **IM (`paseo-im`)**，其余插件选择「不允许」/「Don't allow」。插件以无隔离方式运行，仅授权你信任的插件。

![插件授权弹窗：仅允许 IM (paseo-im)](../assets/screenshots/plugin-auth-zh.png)

## 4. 验证安装

```sh
paseo plugin ls paseo-im
paseo plugin logs paseo-im
```

期望看到 `running / enabled`，日志末尾出现 `[paseo] Plugin ready`。侧栏随后出现 **IM** 入口；点开后是 12 渠道主屏：

![IM 主屏（中文）](../assets/screenshots/im-screen-zh.png)

英文宿主界面使用 [`im-screen-en.png`](../assets/screenshots/im-screen-en.png)。

## 5. 设置页与语言偏好

IM 主屏右上角「插件设置」进入两个宿主 tab：**机器人设置 / Bot settings** 与 **语言 / Language**。

| Bot settings | Language |
| --- | --- |
| ![机器人设置](../assets/screenshots/settings-zh.png) | ![语言偏好](../assets/screenshots/language-zh.png) |

- Bot settings：图片与附件限制、忙时行为、延迟结果补发等待；操作栏固定在内容上方。
- Language：自动跟随 Paseo 应用语言 / English / 简体中文；偏好保存在本设备，只对插件渲染内容立即生效，宿主标题仍跟随 Paseo 应用语言。
- 英文截图：[`settings-en.png`](../assets/screenshots/settings-en.png)、[`language-en.png`](../assets/screenshots/language-en.png)。

## 6. 发布到 registry 前的检查清单

1. `paseo-plugin.json` 的 `id`、`name`、`description`、`icon`、`requirements.paseo`、`build`、`media` 完整；`OVERVIEW.md` 与 `OVERVIEW.zh-CN.md` 存在且引用同一 `requirements.paseo` 字符串；`package.json` 的 `version` 已递增，`files` 包含 `OVERVIEW.*.md` 与截图目录；`npm pack --dry-run` 能看到双语 overview 和截图。
2. `npm run check:all` 全绿（typecheck、全量测试、`check:package`、`check:runtime`、`check:docs`、脱敏/链接守卫）。
3. 在干净副本上验证 `paseo plugin add <source>` → `paseo plugin ls` 为 `running / enabled`，且 `paseo plugin logs` 出现 `Plugin ready`。
4. 用 `app.paseo.sh` 或本地 WebUI 复跑：`node docs/webui-acceptance/accept.mjs`（默认只读；需要创建测试连接时设置 `WEBUI_ALLOW_WRITE=1`）。
5. 图文素材使用占位符或脱敏截图：不得出现真实 server ID、本机路径、私有主机名或凭据；截图输出到临时目录后人工核对再拷贝到 `assets/screenshots/`；`OVERVIEW*.md` 内图片使用绝对 HTTPS URL（registry 不解析相对路径）。
6. 在 release notes / PR 中披露 agent 参与程度与模型（见仓库 PR 模板）。

## 7. 常见问题

- **侧栏没有 IM**：先看 `paseo plugin ls paseo-im` 与 `paseo plugin logs paseo-im`；出现 `Could not resolve type dependency` 时检查是否在干净副本执行过 `npm ci --omit=dev --ignore-scripts` 并从正确源安装（见 `docs/gotchas.md` §8）。
- **有 IM 但没有设置 tab**：确认插件版本包含 `im-settings` / `im-language` 两个 settings screen，且宿主版本在兼容范围内。
- **需要刷新文档截图**：运行 `node docs/webui-acceptance/accept.mjs`（可用 `WEBUI_BASE` 指定本地 WebUI，`WEBUI_OUT` 指定输出目录），按上方清单脱敏后替换。
