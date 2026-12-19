# Paseo IM 插件

用一个插件把十二个消息平台接入 Paseo agent：飞书（Lark）、微信、钉钉、企业微信智能机器人、企业微信自建应用、QQ、Slack、Telegram、Discord、WhatsApp、iMessage 和 Matrix。已接入会话收到的消息会发给选定的 Paseo agent，agent 的回复以渠道原生形态送回：编辑原消息、流式卡片或流式消息、typing 指示，或分段文本。

![IM 主屏：12 个渠道与插件设置入口](https://raw.githubusercontent.com/ClarePhang/paseo-im/main/assets/screenshots/im-screen-zh.png)

## 工作原理

每个连接在插件的 daemon 进程中运行一个渠道适配器。适配器维护渠道传输（长轮询、WebSocket、Socket Mode、HTTP 回调或本机 Messages 数据库），把入站消息标准化，并通过平台 API 发送回复。与渠道无关的桥接层负责访问策略、路由、按会话串行、进度展示、澄清提问，以及等待超时后的结果补发。

每个连接选择一个去向：已有的 Paseo 聊天，或一个工作区（工作区中每个 IM 会话创建独立 agent，可配置提供方、模型、模式、思考等级和可选系统提示词）。

## 设置

需要 Paseo **0.16.0 或更新**（`requirements.paseo: ">=0.16.0"`）。

安装插件后，在侧栏打开 **IM**，选择渠道并填写该平台的凭据（机器人 token、App ID 与 Secret 或 homeserver 登录信息）。WhatsApp、微信和企业微信智能机器人使用界面内的扫码配对流程。为连接选择消息去向。

部分渠道有宿主或网络要求：

- **iMessage** 需要 macOS daemon 宿主，并开启完全磁盘访问与 Messages 自动化；Linux 不支持。
- **企业微信自建应用**需要公网可达的回调基址。
- **Telegram、Slack、Discord、飞书、钉钉和 QQ** 需要对应平台的机器人凭据与权限，详见仓库的渠道表。

## 能力

- 支持的渠道会展示原生进度：编辑消息（Telegram、Discord、WhatsApp、Matrix）、流式消息或卡片（Slack、企业微信、钉钉、飞书），其余渠道使用 typing 指示。
- agent 的澄清提问会转发到聊天，回复选项序号即可代答。
- 群准入、按会话覆盖路由、图片输入限制、忙时行为和延迟结果补发等待窗口均可配置。
- **机器人设置**与**语言**是两个独立的插件设置 tab。语言偏好（自动、English、简体中文）按设备保存，只作用于插件渲染内容；宿主渲染的标题跟随 Paseo 应用语言。

![机器人设置 tab](https://raw.githubusercontent.com/ClarePhang/paseo-im/main/assets/screenshots/settings-zh.png)

## 数据与网络

插件读取本地 daemon 凭据，建立到同一 Paseo 宿主的桥接连接，并且只与已配置的渠道平台 API 通信。消息文本、媒体和 agent 回复只在对应平台与选定的 Paseo agent 之间传递，不会发往其他目的地。凭据保存在插件数据目录下权限为 0600 的文件中；连接配置带乐观 revision，多个客户端可以安全编辑。

## 限制

- 微信使用未公开的 iLink 机器人 API，WhatsApp 使用非官方 Baileys 协议；两者都可能随时失效，并存在账号风险。
- Matrix 当前不支持端到端加密。
- 语音消息保存为文件，不做转写。
- 附件保留是预留设置，自动清理尚未实现。
- 各渠道的支持与实机验证状态不同，当前状态以仓库的 `docs/status.md` 为准。
