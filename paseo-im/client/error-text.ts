import { CHANNEL_LIST } from "../shared/channels.ts";
import { CHANNEL_RESOURCE_KEY, type ImTranslate, type ServerErrorKey } from "./i18n.ts";

/** Strip the host RPC wrapper so UI errors show the plugin's own message. */
export function cleanErrorMessage(raw: string): string {
  return raw
    .trim()
    .replace(/^Request failed:\s*/i, "")
    .replace(/\s+requestType=\S+(?:\s+code=\S+)?$/, "")
    .replace(/\s+code=\S+$/, "")
    .trim();
}

function rawMessage(cause: unknown): string {
  if (cause && typeof cause === "object") {
    const record = cause as { userMessage?: unknown; message?: unknown };
    if (typeof record.userMessage === "string" && record.userMessage.trim()) return record.userMessage;
    if (typeof record.message === "string") return record.message;
  }
  return String(cause);
}

export function rawErrorMessage(cause: unknown): string {
  return cleanErrorMessage(rawMessage(cause));
}

export interface MatchedServerError {
  key: ServerErrorKey;
  params?: Record<string, string | number>;
}

/**
 * Host plugin RPC forwards only the error message string (no custom fields),
 * so the canonical server messages are matched here and translated on the
 * client with a safe fallback to the original text.
 */
export const SERVER_ERROR_RULES: readonly {
  pattern: RegExp;
  match: (found: RegExpExecArray) => MatchedServerError;
}[] = [
  { pattern: /^连接不存在。$/, match: () => ({ key: "connectionNotFound" }) },
  { pattern: /^连接不存在或渠道不匹配。$/, match: () => ({ key: "connectionNotFoundOrMismatch" }) },
  { pattern: /^连接已停用，请先启用后再测试。$/, match: () => ({ key: "connectionDisabledTest" }) },
  { pattern: /^连接启动失败，请查看错误信息。$/, match: () => ({ key: "connectionStartFailed" }) },
  { pattern: /^适配器尚未就绪。$/, match: () => ({ key: "adapterNotReady" }) },
  { pattern: /^未实现的渠道：([\s\S]+)$/, match: (found) => ({ key: "channelUnsupported", params: { channel: found[1]! } }) },
  { pattern: /^插件正在停止，无法连接本地 Paseo daemon。$/, match: () => ({ key: "pluginStopping" }) },
  {
    pattern: /^无法连接本地 Paseo daemon：([\s\S]*)$/,
    match: (found) => ({ key: "daemonConnectFailed", params: { reason: found[1]!.trim() } }),
  },
  {
    pattern: /^已存在同渠道同名的启用连接「([\s\S]+?)」（([\s\S]+?)）；/,
    match: (found) => ({ key: "duplicateConnection", params: { name: found[1]!, id: found[2]! } }),
  },
  { pattern: /^最多支持 (\d+) 个连接。$/, match: (found) => ({ key: "maxConnections", params: { max: found[1]! } }) },
  { pattern: /^连接已存在。$/, match: () => ({ key: "connectionExists" }) },
  { pattern: /^设置已在其他客户端修改，请刷新后重试。$/, match: () => ({ key: "revisionConflict" }) },
  { pattern: /^缺少必填字段：([\s\S]*)$/, match: (found) => ({ key: "missingField", params: { field: found[1]!.trim() } }) },
  { pattern: /^该渠道无需扫码配对，请直接填写凭据。$/, match: () => ({ key: "pairingNotNeeded" }) },
  { pattern: /^该渠道暂无已启用的连接，请先填写凭据连接。$/, match: () => ({ key: "noEnabledConnection" }) },
  { pattern: /^该渠道有多个连接，请指定 connectionId 后再配对。$/, match: () => ({ key: "multipleConnections" }) },
  { pattern: /^连接未在运行，请先启用连接再配对。$/, match: () => ({ key: "connectionNotRunningPairing" }) },
  { pattern: /^连接未运行，无法审批。$/, match: () => ({ key: "connectionNotRunningReview" }) },
  { pattern: /^尚未配置消息去向：/, match: () => ({ key: "destinationNotConfigured" }) },
  { pattern: /^所选的 Paseo 聊天当前不可用（可能已归档）。$/, match: () => ({ key: "linkedChatUnavailable" }) },
  { pattern: /^关联的 Paseo 聊天当前不可用。$/, match: () => ({ key: "linkedChatUnavailableShort" }) },
  {
    pattern: /^关联的 Paseo 聊天无法恢复，请先在 Paseo 中检查其提供方与工作区：([\s\S]*)$/,
    match: (found) => ({ key: "linkedChatRestoreFailed", params: { reason: found[1]!.trim() } }),
  },
  { pattern: /^该 Paseo 聊天已绑定其他 IM 会话。/ , match: () => ({ key: "chatAlreadyBound" }) },
  { pattern: /^所选工作区不可用（可能已归档）。$/, match: () => ({ key: "workspaceUnavailable" }) },
  { pattern: /^无法在该工作区创建新的 IM 会话聊天/, match: () => ({ key: "workspaceCreateArchived" }) },
  { pattern: /^回答未能确认送达，请在 Paseo 中检查该聊天。$/, match: () => ({ key: "deliveryUnconfirmed" }) },
  { pattern: /^任务已完成，但没有产生文本回复。$/, match: () => ({ key: "emptyReply" }) },
  { pattern: /^任务正在等待权限确认，请在 Paseo 中处理。$/, match: () => ({ key: "awaitingPermission" }) },
  { pattern: /^任务执行失败：([\s\S]*)$/, match: (found) => ({ key: "taskFailed", params: { detail: found[1]! } }) },
  { pattern: /^任务执行失败，请在 Paseo 中查看详情。$/, match: () => ({ key: "taskFailedGeneric" }) },
  { pattern: /^任务未能完成，请在 Paseo 中查看详情。$/, match: () => ({ key: "taskIncomplete" }) },
  { pattern: /^任务需要在 Paseo 中处理，请打开 Paseo 查看详情。$/, match: () => ({ key: "taskNeedsAttention" }) },
];

/** Map shared field labels (which server validation inserts into errors) to i18n keys. */
const SHARED_FIELD_LABEL_KEYS = new Map<string, string>();
for (const spec of CHANNEL_LIST) {
  for (const field of spec.fields) {
    if (!SHARED_FIELD_LABEL_KEYS.has(field.label)) {
      SHARED_FIELD_LABEL_KEYS.set(field.label, `channels.${CHANNEL_RESOURCE_KEY[spec.id]}.fields.${field.key}.label`);
    }
  }
}

export function matchServerError(message: string): MatchedServerError | null {
  const cleaned = cleanErrorMessage(message);
  for (const rule of SERVER_ERROR_RULES) {
    const found = rule.pattern.exec(cleaned);
    if (found) return rule.match(found);
  }
  return null;
}

export function translateErrorMessage(t: ImTranslate, message: string): string {
  const cleaned = cleanErrorMessage(message);
  const matched = matchServerError(cleaned);
  if (!matched) return cleaned;
  const tr = t as unknown as (key: string, options?: Record<string, string | number>) => string;
  const key = `errors.${matched.key}`;
  if (!matched.params) return tr(key);
  const params = { ...matched.params };
  if (matched.key === "daemonConnectFailed" && params.reason === "超时") params.reason = tr("errors.timeout");
  if (matched.key === "missingField" && typeof params.field === "string") {
    const labelKey = SHARED_FIELD_LABEL_KEYS.get(params.field);
    if (labelKey) params.field = tr(labelKey);
  }
  return tr(key, params);
}

export function localizedError(t: ImTranslate, cause: unknown): string {
  return translateErrorMessage(t, rawErrorMessage(cause));
}
