import { defineTranslations, useTranslation } from "@getpaseo/plugin/client";
import { createContext, useContext } from "react";
import type { ChannelId } from "../shared/model.ts";

/**
 * Plugin UI copy. The host resolves the presenting app's language through
 * `useTranslation`; English is the required fallback resource. Channel display
 * metadata is kept here so the structural specs in shared/channels.ts stay
 * server-safe without pulling React into the server bundle.
 */
const en = {
  nav: {
    title: "IM",
    pageTitle: "IM bots",
    pageSubtitle: "Connect IM channels to Paseo agents.",
    commandTitle: "IM bots",
    pluginSettings: "Plugin settings",
    summaryNone: "No channels connected yet. Pick a channel below to add one.",
    summaryConnected: "{{connections}} connections across {{channels}} channels",
  },
  common: {
    back: "Back",
    backToChannels: "‹ Back to channels",
    backToChannel: "‹ Back to {{channel}}",
    retry: "Retry",
    cancel: "Cancel",
    save: "Save",
    saving: "Saving…",
    loading: "Loading…",
    status: "Status",
    approve: "Approve",
    reject: "Reject",
    remove: "Remove",
    hide: "Hide",
    showPlaintext: "Show plaintext",
    showPassword: "Show {{label}}",
    hidePassword: "Hide {{label}}",
    requiredLabel: "{{label}} *",
    requiredField: "This field is required.",
    unknownReason: "Unknown reason",
    default: "Default",
    notSelected: "Not selected",
    noOptions: "No options available",
    actionFailed: "{{action}} failed: {{error}}",
  },
  status: {
    paused: "Paused",
    attention: "Needs attention",
    pendingGroups: "Groups pending approval",
    noDestination: "Destination not set",
    connecting: "Connecting…",
    ready: "Ready",
  },
  channel: {
    listLoading: "Loading channel status…",
    listError: "Could not load connections: {{error}}",
    online: "{{online}}/{{total}} online",
    notConnected: "Not connected",
    rowLabel: "{{channel}}, {{status}}",
    choicesLoading: "Loading destinations…",
    choicesError: "Could not load destinations: {{error}}",
  },
  connect: {
    sectionTitle: "Connect {{channel}}",
    name: "Connection name",
    namePlaceholder: "e.g. My {{channel}}",
    defaultName: "{{channel}} connection",
    actionLabel: "Connect",
    connect: "Connect",
    connecting: "Connecting…",
    pairingStatus: "Pairing status",
    pairingHint: "If the QR code expires or fails, tap \"Rescan\".",
    pairing: "QR pairing",
    pairingStart: "Start QR pairing",
    repair: "Rescan",
  },
  pairing: {
    sectionTitle: "QR pairing",
    status: "Status",
    none: "Not started",
    notStarted: "Not started",
    preparing: "Preparing…",
    pending: "Waiting for scan…",
    scanned: "Scanned — confirm on your phone",
    ok: "Paired",
    expired: "Expired",
    failed: "Failed",
    qrAlt: "Pairing QR code",
    action: "Pairing",
    start: "Start pairing",
    repair: "Rescan",
  },
  detail: {
    connection: "Connection",
    name: "Name",
    receiveMessages: "Receive messages",
    test: "Test",
    testConnection: "Test connection",
    remove: "Remove",
    deleteConnection: "Delete connection",
    destination: "Message destination",
    scope: "Scope",
    defaultScope: "Default destination",
    policy: "Access policy",
    pendingGroups: "Pending groups",
    joinedGroups: "Joined groups",
    linkedConversations: "Linked conversations",
    saved: "Saved",
    save: "Save settings",
    saving: "Saving…",
    discard: "Discard changes",
    unsaved: "Unsaved changes",
    confirmDelete: "Delete \"{{name}}\"? This cannot be undone.",
    confirmRevoke: "Remove \"{{name}}\" from joined groups?",
    confirmLeave: "You have unsaved changes. Leave and discard them?",
    leaveDiscard: "Discard and go back",
    testPassed: "Connection test passed",
    testFailed: "Connection test failed: {{detail}}",
  },
  route: {
    destinationType: "Destination type",
    none: "Not set (do not respond)",
    agent: "Existing Paseo chat",
    workspaceDestination: "Workspace (new chat per conversation)",
    paseoChat: "Paseo chat",
    sharedHistory: "Share chat history across conversations",
    sharedHistoryHint: "By default each IM conversation owns its chat; when enabled, multiple conversations write to the same history.",
    agentNote: "Chats not in the list can be opened in Paseo first, then selected here.",
    workspace: "Workspace",
    provider: "Provider",
    model: "Model",
    mode: "Mode",
    thinking: "Thinking level",
    systemPrompt: "System prompt",
    systemPromptHint: "Optional; applies only to newly created conversations.",
    optional: "Optional",
    workspaceNote: "Each IM conversation creates its own chat and history in this workspace.",
  },
  policy: {
    directMessages: "Direct messages",
    operatorsOnly: "Listed users only",
    everyone: "Everyone",
    groupTrigger: "Group trigger",
    mentions: "When mentioned or replied to",
    allMessages: "All messages",
    groupRequesters: "Who may request in groups",
    groupRequestersHint: "Group admins require channel admin lookup (not supported on QQ/DingTalk/WeCom self-built app/iMessage; falls back to listed users).",
    groupAdmins: "Group admins",
    allMembers: "All group members",
    groupAdmission: "Group admission",
    admissionApproval: "Approval required",
    admissionOperators: "Listed users (still require approval)",
    admissionEveryone: "Admit automatically",
    operators: "User list",
    operatorsHint: "Comma-separated user IDs; used when \"Listed users only\" is selected for direct messages or groups.",
    operatorsPlaceholder: "e.g. 10086, ou_abc123, @user:example.org",
  },
  language: {
    title: "Language",
    label: "Interface language",
    hint: "Auto follows the Paseo app language. Changes apply immediately and are stored on this device.",
    auto: "Auto (follow app)",
    en: "English",
    zh: "简体中文",
  },
  settings: {
    title: "Bot settings",
    loading: "Loading settings…",
    unavailable: "Settings unavailable",
    imagesTitle: "Images & attachments",
    flowTitle: "Message handling",
    imageMaxDownloadMb: "Image download limit (MB)",
    imageMaxDownloadMbHint: "Largest inbound image downloaded from a channel.",
    imageMaxSingleMb: "Per-image model input limit (MB)",
    imageMaxSingleMbHint: "Largest single image sent to the model.",
    imageMaxTotalMb: "Total model input limit (MB)",
    imageMaxTotalMbHint: "Combined image size sent to the model per message.",
    imageMaxCount: "Images per message",
    imageMaxCountHint: "Maximum number of images accepted in one inbound message.",
    attachmentTtlHours: "Attachment retention",
    attachmentTtlHoursHint: "Reserved retention setting in hours; automatic cleanup is not implemented yet. Use -1 for unlimited.",
    deferTimeoutMinutes: "Delayed result wait (minutes)",
    deferTimeoutMinutesHint: "How long to wait for the agent's answer before deferring result delivery (5–720 minutes).",
    busyBehavior: "When a task is busy",
    busyBehaviorHint: "What happens when a new message arrives while the agent is running.",
    busyQueue: "Queue",
    busySteer: "Steer",
    invalidNumber: "Enter a number.",
    outOfRange: "Must be between {{min}} and {{max}}.",
    notInteger: "Must be a whole number.",
    saveFailed: "Could not save settings: {{error}}",
    conflict: "Settings were changed in another client. Reload latest settings to continue.",
    reloadLatest: "Reload latest",
    saved: "Saved",
    unsaved: "Unsaved changes",
    discard: "Discard changes",
  },
  errors: {
    connectionNotFound: "Connection not found.",
    connectionNotFoundOrMismatch: "Connection not found or channel mismatch.",
    connectionDisabledTest: "Connection is disabled. Enable it before testing.",
    connectionStartFailed: "Connection failed to start. Check the error details.",
    adapterNotReady: "Adapter is not ready yet.",
    channelUnsupported: "Unsupported channel: {{channel}}",
    pluginStopping: "The plugin is stopping and cannot connect to the local Paseo daemon.",
    daemonConnectFailed: "Could not connect to the local Paseo daemon: {{reason}}",
    timeout: "timeout",
    duplicateConnection: "An enabled connection with the same channel and name already exists: {{name}} ({{id}}). Multiple instances of one channel and name race for the same channel session; rename or disable the existing one first.",
    maxConnections: "At most {{max}} connections are supported.",
    connectionExists: "Connection already exists.",
    revisionConflict: "Settings were changed in another client. Refresh and try again.",
    missingField: "Missing required field: {{field}}",
    pairingNotNeeded: "This channel does not need QR pairing; enter credentials directly.",
    noEnabledConnection: "This channel has no enabled connection. Enter credentials and connect first.",
    multipleConnections: "This channel has multiple connections; pass connectionId before pairing.",
    connectionNotRunningPairing: "Connection is not running. Enable it before pairing.",
    connectionNotRunningReview: "Connection is not running; cannot approve.",
    destinationNotConfigured: "No message destination configured. Choose a chat or workspace for this conversation in Paseo → IM.",
    linkedChatUnavailable: "The selected Paseo chat is currently unavailable (it may be archived).",
    linkedChatUnavailableShort: "The linked Paseo chat is currently unavailable.",
    linkedChatRestoreFailed: "Could not restore the linked Paseo chat. Check its provider and workspace in Paseo: {{reason}}",
    chatAlreadyBound: "This Paseo chat is already linked to another IM conversation. Enable shared history in routing settings, or pick another chat.",
    workspaceUnavailable: "The selected workspace is unavailable (it may be archived).",
    workspaceCreateArchived: "Could not create a new IM conversation chat in this workspace (an archived instance was returned). Check the workspace and try again.",
    deliveryUnconfirmed: "Could not confirm the reply was delivered. Check that chat in Paseo.",
    emptyReply: "The task completed without a text reply.",
    awaitingPermission: "The task is waiting for permission approval in Paseo.",
    taskFailed: "Task failed: {{detail}}",
    taskFailedGeneric: "Task failed. See details in Paseo.",
    taskIncomplete: "The task did not complete. See details in Paseo.",
    taskNeedsAttention: "This task needs attention in Paseo. Open Paseo to view details.",
  },
  channels: {
    telegram: {
      title: "Telegram",
      hint: "Connect with a Bot Token from @BotFather. Direct messages are answered directly; in groups it responds when mentioned or replied to.",
      fields: { botToken: { label: "Bot Token", placeholder: "123456:ABC-DEF..." } },
    },
    slack: {
      title: "Slack",
      hint: "Create an app from the preset App Manifest and enable Socket Mode, then enter the Bot Token and App Token.",
      fields: {
        botToken: { label: "Bot Token (xoxb-)", placeholder: "xoxb-..." },
        appToken: { label: "App Token (xapp-)", placeholder: "xapp-..." },
      },
    },
    discord: {
      title: "Discord",
      hint: "Use a Bot Token from the Developer Portal; enable the Message Content Intent.",
      fields: { token: { label: "Bot Token", placeholder: "" } },
    },
    feishu: {
      title: "Feishu",
      hint: "Enter the App ID and App Secret of a Feishu Open Platform app; requires im:message read and im:resource upload permissions.",
      fields: {
        appId: { label: "App ID", placeholder: "" },
        appSecret: { label: "App Secret", placeholder: "" },
        domain: { label: "Domain", placeholder: "feishu or lark, defaults to feishu" },
      },
    },
    dingtalk: {
      title: "DingTalk",
      hint: "Enter the Client ID and Client Secret of a DingTalk Open Platform internal app and enable bot capability.",
      fields: {
        clientId: { label: "Client ID", placeholder: "" },
        clientSecret: { label: "Client Secret", placeholder: "" },
      },
    },
    qq: {
      title: "QQ",
      hint: "Enter the AppID and AppSecret of a QQ Open Platform bot; uses a WebSocket long connection.",
      fields: {
        appId: { label: "AppID", placeholder: "" },
        appSecret: { label: "AppSecret", placeholder: "" },
      },
    },
    wecom: {
      title: "WeCom",
      hint: "Enter the Bot ID and Secret of a WeCom bot, or use QR pairing to fetch them automatically.",
      fields: {
        botId: { label: "Bot ID", placeholder: "" },
        secret: { label: "Secret", placeholder: "" },
      },
    },
    wecom_app: {
      title: "WeCom app",
      hint: "Enter credentials for a WeCom self-built app; the callback requires a public callbackBaseUrl.",
      fields: {
        corpId: { label: "Corp ID", placeholder: "" },
        agentId: { label: "AgentId", placeholder: "" },
        secret: { label: "App Secret", placeholder: "" },
        token: { label: "Callback Token", placeholder: "" },
        encodingAESKey: { label: "EncodingAESKey", placeholder: "" },
        callbackBaseUrl: { label: "Callback base URL (public URL)", placeholder: "" },
        apiBaseUrl: { label: "API proxy URL", placeholder: "" },
      },
    },
    whatsapp: {
      title: "WhatsApp",
      hint: "Link a device by scanning a QR code with WhatsApp on your phone; only self-chat is answered by default.",
      fields: {},
    },
    weixin: {
      title: "WeChat",
      hint: "Scan a QR code to log in and pair the bot; direct messages only. Uses an undocumented API and may be unstable.",
      fields: {},
    },
    imessage: {
      title: "iMessage",
      hint: "macOS only: sign in to Messages.app and grant Full Disk Access and Automation permissions; unavailable on Linux.",
      fields: {},
    },
    matrix: {
      title: "Matrix",
      hint: "Enter a homeserver with an access token, or a user ID and password. E2EE is not supported yet.",
      fields: {
        homeserver: { label: "Homeserver", placeholder: "https://matrix.example.org" },
        userId: { label: "User ID", placeholder: "@bot:example.org" },
        accessToken: { label: "Access Token", placeholder: "syt_..." },
        password: { label: "Password", placeholder: "" },
      },
    },
  },
};

type Resource = typeof en;

const zh: Resource = {
  nav: {
    title: "IM",
    pageTitle: "IM 机器人",
    pageSubtitle: "把 IM 渠道接入 Paseo agent。",
    commandTitle: "IM 机器人",
    pluginSettings: "插件设置",
    summaryNone: "尚未接入渠道，从下方选择渠道开始接入。",
    summaryConnected: "{{connections}} 个连接，覆盖 {{channels}} 个渠道",
  },
  common: {
    back: "返回",
    backToChannels: "‹ 返回渠道列表",
    backToChannel: "‹ 返回 {{channel}}",
    retry: "重试",
    cancel: "取消",
    save: "保存",
    saving: "保存中…",
    loading: "加载中…",
    status: "状态",
    approve: "通过",
    reject: "拒绝",
    remove: "移出",
    hide: "隐藏",
    showPlaintext: "显示明文",
    showPassword: "显示{{label}}",
    hidePassword: "隐藏{{label}}",
    requiredLabel: "{{label}} *",
    requiredField: "此项为必填。",
    unknownReason: "未知原因",
    default: "默认",
    notSelected: "未选择",
    noOptions: "暂无可选项",
    actionFailed: "{{action}}失败：{{error}}",
  },
  status: {
    paused: "已暂停",
    attention: "需要关注",
    pendingGroups: "有群待审批",
    noDestination: "待选择去向",
    connecting: "连接中…",
    ready: "就绪",
  },
  channel: {
    listLoading: "正在加载渠道状态…",
    listError: "无法加载连接列表：{{error}}",
    online: "{{online}}/{{total}} 在线",
    notConnected: "未接入",
    rowLabel: "{{channel}}，{{status}}",
    choicesLoading: "正在加载去向选项…",
    choicesError: "无法加载去向选项：{{error}}",
  },
  connect: {
    sectionTitle: "接入 {{channel}}",
    name: "连接名称",
    namePlaceholder: "如 我的{{channel}}",
    defaultName: "{{channel}} 连接",
    actionLabel: "接入",
    connect: "连接",
    connecting: "连接中…",
    pairingStatus: "配对状态",
    pairingHint: "二维码过期或失败时点「重新扫码」",
    pairing: "扫码配对",
    pairingStart: "开始扫码配对",
    repair: "重新扫码",
  },
  pairing: {
    sectionTitle: "扫码配对",
    status: "状态",
    none: "未开始配对",
    notStarted: "未开始",
    preparing: "准备中…",
    pending: "等待扫码…",
    scanned: "已扫码，请在手机上确认",
    ok: "已配对",
    expired: "已过期",
    failed: "失败",
    qrAlt: "配对二维码",
    action: "配对",
    start: "开始配对",
    repair: "重新扫码",
  },
  detail: {
    connection: "连接",
    name: "名称",
    receiveMessages: "接收消息",
    test: "测试",
    testConnection: "测试连接",
    remove: "移出",
    deleteConnection: "删除连接",
    destination: "消息去向",
    scope: "配置范围",
    defaultScope: "默认去向",
    policy: "访问策略",
    pendingGroups: "待审批群组",
    joinedGroups: "已接入群组",
    linkedConversations: "已关联会话",
    saved: "已保存",
    save: "保存设置",
    saving: "保存中…",
    discard: "放弃修改",
    unsaved: "有未保存的修改",
    confirmDelete: "删除连接「{{name}}」？此操作不可撤销。",
    confirmRevoke: "将「{{name}}」移出已接入群组？",
    confirmLeave: "有未保存的修改，确定放弃并返回？",
    leaveDiscard: "放弃并返回",
    testPassed: "连接测试通过",
    testFailed: "连接测试失败：{{detail}}",
  },
  route: {
    destinationType: "去向类型",
    none: "未设置（不响应）",
    agent: "已有 Paseo 聊天",
    workspaceDestination: "工作区（每会话新建聊天）",
    paseoChat: "Paseo 聊天",
    sharedHistory: "多会话共享此聊天历史",
    sharedHistoryHint: "默认一个 IM 会话独占一个聊天；开启后多个 IM 会话写入同一历史。",
    agentNote: "未在列表中的聊天可先在 Paseo 中打开后再选择。",
    workspace: "工作区",
    provider: "提供方",
    model: "模型",
    mode: "模式",
    thinking: "思考等级",
    systemPrompt: "系统提示词",
    systemPromptHint: "可选；仅用于新创建的会话。",
    optional: "可选",
    workspaceNote: "每个 IM 会话在该工作区创建独立聊天与历史。",
  },
  policy: {
    directMessages: "私聊权限",
    operatorsOnly: "仅名单用户",
    everyone: "所有人",
    groupTrigger: "群聊触发",
    mentions: "被 @ 或回复时",
    allMessages: "全部消息",
    groupRequesters: "群聊请求权限",
    groupRequestersHint: "「群管理员」需渠道支持管理员查询（QQ/钉钉/企业微信应用/iMessage 不支持，按名单用户处理）",
    groupAdmins: "群管理员",
    allMembers: "所有群成员",
    groupAdmission: "群接入方式",
    admissionApproval: "接入需审批",
    admissionOperators: "名单用户可接入（仍需审批）",
    admissionEveryone: "自动接入",
    operators: "用户名单",
    operatorsHint: "逗号分隔的用户 ID；私聊/群聊选中“名单用户”时生效",
    operatorsPlaceholder: "如 10086, ou_abc123, @user:example.org",
  },
  language: {
    title: "语言",
    label: "界面语言",
    hint: "自动跟随 Paseo 应用语言；修改后立即生效，仅保存在本设备。",
    auto: "自动（跟随应用）",
    en: "English",
    zh: "简体中文",
  },
  settings: {
    title: "机器人设置",
    loading: "设置加载中…",
    unavailable: "设置不可用",
    imagesTitle: "图片与附件",
    flowTitle: "消息处理",
    imageMaxDownloadMb: "图片原图上限 (MB)",
    imageMaxDownloadMbHint: "从渠道下载入站图片的最大体积。",
    imageMaxSingleMb: "模型输入单张上限 (MB)",
    imageMaxSingleMbHint: "单张图片送入模型的最大体积。",
    imageMaxTotalMb: "模型输入总计上限 (MB)",
    imageMaxTotalMbHint: "每条消息图片送入模型的总上限。",
    imageMaxCount: "每条消息图片数上限",
    imageMaxCountHint: "单条入站消息允许的最大图片数量。",
    attachmentTtlHours: "附件保留",
    attachmentTtlHoursHint: "预留的附件保留小时数；自动清理尚未实现，-1 表示永久保留。",
    deferTimeoutMinutes: "延迟结果补发等待 (分钟)",
    deferTimeoutMinutesHint: "等待 agent 回答的最长时间，超时后转入延迟结果补发（5–720 分钟）。",
    busyBehavior: "忙时行为",
    busyBehaviorHint: "新消息在任务运行中到达时的处理",
    busyQueue: "排队",
    busySteer: "插话",
    invalidNumber: "请输入数字。",
    outOfRange: "需在 {{min}} 到 {{max}} 之间。",
    notInteger: "需为整数。",
    saveFailed: "保存设置失败：{{error}}",
    conflict: "设置已在其他客户端修改，请重载最新设置后再继续。",
    reloadLatest: "重载最新设置",
    saved: "已保存",
    unsaved: "有未保存的修改",
    discard: "放弃修改",
  },
  errors: {
    connectionNotFound: "连接不存在。",
    connectionNotFoundOrMismatch: "连接不存在或渠道不匹配。",
    connectionDisabledTest: "连接已停用，请先启用后再测试。",
    connectionStartFailed: "连接启动失败，请查看错误信息。",
    adapterNotReady: "适配器尚未就绪。",
    channelUnsupported: "未实现的渠道：{{channel}}",
    pluginStopping: "插件正在停止，无法连接本地 Paseo daemon。",
    daemonConnectFailed: "无法连接本地 Paseo daemon：{{reason}}",
    timeout: "超时",
    duplicateConnection: "已存在同渠道同名的启用连接「{{name}}」（{{id}}）；同渠道同名多实例会竞速同一渠道会话，请先改名或停用原连接。",
    maxConnections: "最多支持 {{max}} 个连接。",
    connectionExists: "连接已存在。",
    revisionConflict: "设置已在其他客户端修改，请刷新后重试。",
    missingField: "缺少必填字段：{{field}}",
    pairingNotNeeded: "该渠道无需扫码配对，请直接填写凭据。",
    noEnabledConnection: "该渠道暂无已启用的连接，请先填写凭据连接。",
    multipleConnections: "该渠道有多个连接，请指定 connectionId 后再配对。",
    connectionNotRunningPairing: "连接未在运行，请先启用连接再配对。",
    connectionNotRunningReview: "连接未运行，无法审批。",
    destinationNotConfigured: "尚未配置消息去向：请在 Paseo → IM 中为该会话选择聊天或工作区。",
    linkedChatUnavailable: "所选的 Paseo 聊天当前不可用（可能已归档）。",
    linkedChatUnavailableShort: "关联的 Paseo 聊天当前不可用。",
    linkedChatRestoreFailed: "关联的 Paseo 聊天无法恢复，请先在 Paseo 中检查其提供方与工作区：{{reason}}",
    chatAlreadyBound: "该 Paseo 聊天已绑定其他 IM 会话。如需共享历史请在路由设置中显式开启，或另选聊天。",
    workspaceUnavailable: "所选工作区不可用（可能已归档）。",
    workspaceCreateArchived: "无法在该工作区创建新的 IM 会话聊天（重复返回已归档实例），请检查工作区后重试。",
    deliveryUnconfirmed: "回答未能确认送达，请在 Paseo 中检查该聊天。",
    emptyReply: "任务已完成，但没有产生文本回复。",
    awaitingPermission: "任务正在等待权限确认，请在 Paseo 中处理。",
    taskFailed: "任务执行失败：{{detail}}",
    taskFailedGeneric: "任务执行失败，请在 Paseo 中查看详情。",
    taskIncomplete: "任务未能完成，请在 Paseo 中查看详情。",
    taskNeedsAttention: "任务需要在 Paseo 中处理，请打开 Paseo 查看详情。",
  },
  channels: {
    telegram: {
      title: "Telegram",
      hint: "使用 @BotFather 生成的 Bot Token 接入；私聊直接响应，群聊被提及或回复时响应。",
      fields: { botToken: { label: "Bot Token", placeholder: "123456:ABC-DEF..." } },
    },
    slack: {
      title: "Slack",
      hint: "使用预置 App Manifest 创建应用并开启 Socket Mode，然后填写 Bot Token 与 App Token。",
      fields: {
        botToken: { label: "Bot Token (xoxb-)", placeholder: "xoxb-..." },
        appToken: { label: "App Token (xapp-)", placeholder: "xapp-..." },
      },
    },
    discord: {
      title: "Discord",
      hint: "使用 Developer Portal 生成的 Bot Token；需开启 Message Content Intent。",
      fields: { token: { label: "Bot Token", placeholder: "" } },
    },
    feishu: {
      title: "飞书",
      hint: "填写飞书开放平台应用的 App ID 与 App Secret，需要 im:message 读取与 im:resource 上传权限。",
      fields: {
        appId: { label: "App ID", placeholder: "" },
        appSecret: { label: "App Secret", placeholder: "" },
        domain: { label: "域名", placeholder: "feishu 或 lark，默认 feishu" },
      },
    },
    dingtalk: {
      title: "钉钉",
      hint: "填写钉钉开放平台企业内部应用的 Client ID 与 Client Secret，开通机器人能力。",
      fields: {
        clientId: { label: "Client ID", placeholder: "" },
        clientSecret: { label: "Client Secret", placeholder: "" },
      },
    },
    qq: {
      title: "QQ",
      hint: "填写 QQ 开放平台机器人的 AppID 与 AppSecret，使用 WebSocket 长连接。",
      fields: {
        appId: { label: "AppID", placeholder: "" },
        appSecret: { label: "AppSecret", placeholder: "" },
      },
    },
    wecom: {
      title: "企业微信",
      hint: "填写企业微信智能机器人的 Bot ID 与 Secret，或使用扫码配对自动获取。",
      fields: {
        botId: { label: "Bot ID", placeholder: "" },
        secret: { label: "Secret", placeholder: "" },
      },
    },
    wecom_app: {
      title: "企业微信应用",
      hint: "填写企业微信自建应用凭据；回调需要公网可达的 callbackBaseUrl。",
      fields: {
        corpId: { label: "企业 ID", placeholder: "" },
        agentId: { label: "AgentId", placeholder: "" },
        secret: { label: "应用 Secret", placeholder: "" },
        token: { label: "回调 Token", placeholder: "" },
        encodingAESKey: { label: "EncodingAESKey", placeholder: "" },
        callbackBaseUrl: { label: "回调基址 (公网 URL)", placeholder: "" },
        apiBaseUrl: { label: "API 代理地址", placeholder: "" },
      },
    },
    whatsapp: {
      title: "WhatsApp",
      hint: "使用手机 WhatsApp 扫码关联设备；默认仅响应账号自聊。",
      fields: {},
    },
    weixin: {
      title: "微信",
      hint: "使用微信扫码登录机器人并配对；仅支持私聊。协议为未公开接口，存在稳定性风险。",
      fields: {},
    },
    imessage: {
      title: "iMessage",
      hint: "仅 macOS：需要本机 Messages.app 登录并授予完全磁盘访问与自动化权限；Linux 不可用。",
      fields: {},
    },
    matrix: {
      title: "Matrix",
      hint: "填写 homeserver 与访问令牌，或用户 ID 与密码二选一。E2EE 暂不支持。",
      fields: {
        homeserver: { label: "Homeserver", placeholder: "https://matrix.example.org" },
        userId: { label: "用户 ID", placeholder: "@bot:example.org" },
        accessToken: { label: "Access Token", placeholder: "syt_..." },
        password: { label: "密码", placeholder: "" },
      },
    },
  },
};

export const imMessages = defineTranslations({
  resources: { en, "zh-CN": zh },
});

export const CHANNEL_RESOURCE_KEY: Record<ChannelId, keyof typeof en.channels> = {
  telegram: "telegram",
  slack: "slack",
  discord: "discord",
  feishu: "feishu",
  dingtalk: "dingtalk",
  qq: "qq",
  wecom: "wecom",
  "wecom-app": "wecom_app",
  whatsapp: "whatsapp",
  weixin: "weixin",
  imessage: "imessage",
  matrix: "matrix",
};

export interface ChannelCopy {
  title: string;
  hint: string;
  fields: Record<string, { label: string; placeholder: string }>;
}

/** Resolve channel/field display copy for a locale (any zh* tag uses the Chinese catalog). */
export function channelCopy(locale: string, id: ChannelId): ChannelCopy {
  const catalog = /^zh/i.test(locale) ? zh : en;
  return catalog.channels[CHANNEL_RESOURCE_KEY[id]];
}

export type LocalePreference = "auto" | "en" | "zh-CN";

/** Selected plugin UI language ("auto" follows the host app locale). */
export const LocalePreferenceContext = createContext<LocalePreference>("auto");

function flattenCatalog(value: unknown, prefix = "", out = new Map<string, string>()): Map<string, string> {
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (typeof entry === "string") out.set(path, entry);
    else if (entry && typeof entry === "object") flattenCatalog(entry, path, out);
  }
  return out;
}

const EN_CATALOG = flattenCatalog(en);
const ZH_CATALOG = flattenCatalog(zh);

function lookupCatalog(locale: string, key: string): string | undefined {
  return (/^zh/i.test(locale) ? ZH_CATALOG : EN_CATALOG).get(key);
}

/** Resolve and interpolate a message for an explicit locale (used by the local override). */
export function translateForLocale(locale: string, key: string, params?: Record<string, unknown>): string {
  const template = lookupCatalog(locale, key);
  if (template === undefined) return key;
  if (!params) return template;
  return template.replace(/\{\{\s*([^},\s]+)(?:[^}]*)\}\}/g, (match, name: string) =>
    params[name] === undefined ? match : String(params[name]),
  );
}

type ExplicitTranslator = (key: string, params?: Record<string, unknown>) => string;
const EXPLICIT_TRANSLATORS = new Map<string, ExplicitTranslator>();

function explicitTranslator(locale: string): ExplicitTranslator {
  let translator = EXPLICIT_TRANSLATORS.get(locale);
  if (!translator) {
    translator = (key, params) => translateForLocale(locale, key, params);
    EXPLICIT_TRANSLATORS.set(locale, translator);
  }
  return translator;
}

export function useImI18n() {
  const host = useTranslation(imMessages);
  const preference = useContext(LocalePreferenceContext);
  if (preference === "auto") return host;
  const locale = preference;
  const t = explicitTranslator(locale) as typeof host.t;
  return { locale, t };
}

export type ImTranslate = ReturnType<typeof useImI18n>["t"];
export type ServerErrorKey = keyof typeof en.errors;
