OpenCode 多账号用量（OpenCode Multi Usage）在 Paseo 的 Usage 页面和侧栏摘要里，把多个 OpenCode Go API Key 的额度分别显示为独立账号。每个账号卡片包含 Rolling、Weekly、Monthly 三个窗口，可以像其他 Paseo 用量卡片一样排列；插件在「设置 → 插件 → OpenCode Multi Usage」里提供账号设置页和图文使用教程页。两个页面和页签标题支持英文与简体中文，跟随 Paseo 的界面语言。

## 安装与设置

需要 Paseo 0.22.4 或更新版本（daemon 与 App 都要满足）。daemon 主机支持 Windows、macOS 和 Linux；不需要单独的构建或运行时安装步骤。

在 OpenCode Console 里创建一个或多个 OpenCode Go API Key，然后在「设置 → 插件 → OpenCode Multi Usage → Accounts（账号）」里逐个添加。名称可留空，仅用于界面区分。设置保存在 daemon 主机的 Paseo 插件设置里。修改会立即保存并生效，无需重启 Paseo；要立即拉取新账号，在 Usage 里点 Refresh，或运行 `paseo usage ls --refresh`。

## 内置 OpenCode Go 卡片与本地 OpenCode 开关

Paseo 自带「OpenCode Go」用量来源，会显示本机 OpenCode 当前登录；插件无法停用这个内置来源。如果 Usage 里仍显示内置卡片，请在 Usage 右上角的设置（齿轮）菜单中隐藏它。Paseo 的 OpenCode 供应商停用时，内置卡片默认隐藏；刷新 Usage 后会应用当前可见性。

「Do not read local OpenCode accounts（不读取本地 OpenCode 账号）」默认开启。开启时，插件完全不读取本地 OpenCode，插件里配置的 API Key 为准：所有配置的 Key 都会显示在 OpenCode Go Keys 下，同一个 API Key 不能添加两次；如果已保存设置里存在重复条目，只保留第一条。若 Paseo 的内置来源已启用，内置 OpenCode Go 卡片仍可能出现，插件无法移除它。

关闭该开关后，插件只读取本机 OpenCode 当前登录，用来与已配置的 Key 比对；匹配的 Key 会在本插件隐藏，因为 Paseo 内置卡片已经显示该登录。此时不再以已配置的 Key 为准。若本机 OpenCode 登录存储读不到，插件仍会显示全部已配置的 Key，不报错。

关闭开关时的本地读取方式：`opencode` 命令可用时执行 `opencode auth export --standalone`（10 秒超时），并回退读取 OpenCode 数据目录下的 `auth.json`（`$XDG_DATA_HOME/opencode/auth.json`，否则 `~/.local/share/opencode/auth.json`），与 Paseo 自带 OpenCode 用量来源一致。本地凭据只在内存中用于比对，不会保存或写入日志。

比对只基于完全相同的凭据。如果本机登录是 Console OAuth 账号，而手动填写的是同一个 Console 工作区的其他 API Key，插件无法判断它们是同一个账号，可能仍会显示两张卡片。

## 数据与网络

- API Key 保存在 daemon 主机的插件设置文件 `$PASEO_HOME/plugin-settings/opencode-multi-usage/accounts.json` 中。设置界面会掩码显示，最多显示最后四位；Key 不写入用量报告或日志。用量报告的 input 只包含插件账号 ID 和 12 位 SHA-256 Key 指纹。
- 插件使用每个配置的 Key 请求 `https://opencode.ai/console/api/go/status`（3 秒预算，优先获取 Console 精确额度），失败后回退到 `https://opencode.ai/zen/go/v1/usage`（15 秒超时）。Key 只作为 Authorization Bearer 头发送给这两个 opencode.ai 地址。
- 本地 OpenCode 开关开启（默认）时，不读取任何本地 OpenCode 存储。关闭且至少配置了一个 Key 时，按上文读取本地 OpenCode；不会读取其他文件，也不会向其他地址发送数据。

## 刷新节奏

Paseo 客户端在侧栏用量摘要可见时约每 5 分钟轮询一次。本插件对成功结果缓存 1 分钟，因此在缓存过期后重新打开 Usage 或点击 Refresh，会比等待 5 分钟轮询更早拿到新数据。Usage → Refresh 和 `paseo usage ls --refresh` 总是强制请求。

## 限制

- 插件不导入本地 OpenCode 账号；只有设置里填写的 Key 会成为插件账号。
- Paseo 内置的 OpenCode Go 卡片无法由插件停用或移除。默认开启「不读取本地 OpenCode 账号」可让本插件配置的 Key 为准。
- 关闭去重开关后的本地比对只识别完全相同的凭据，无法识别同一 Console 工作区的不同凭据。
- opencode.ai 上游统计本身可能滞后于最近的请求；插件和 Paseo 除 1 分钟缓存外不会额外拖延。
- 无效的 Key 显示为 rejected；Console 工作区没有可用 OpenCode Go 订阅的 Key 显示为 no quota。
- 界面和教程目前只翻译为英文与简体中文。
