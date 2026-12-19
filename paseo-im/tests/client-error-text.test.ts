import assert from "node:assert/strict";
import { test } from "node:test";
import { imMessages, type ImTranslate } from "../client/i18n.ts";
import { cleanErrorMessage, localizedError, matchServerError, rawErrorMessage, SERVER_ERROR_RULES, translateErrorMessage, type MatchedServerError } from "../client/error-text.ts";

function flatten(value: unknown, prefix = "", out = new Map<string, string>()): Map<string, string> {
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (typeof entry === "string") out.set(path, entry);
    else flatten(entry, path, out);
  }
  return out;
}

function translator(locale: "en" | "zh-CN"): ImTranslate {
  const catalog = flatten((imMessages.resources as Record<string, unknown>)[locale]);
  return ((key: string, options: Record<string, string | number> = {}) => {
    const template = catalog.get(key);
    assert.ok(template, `missing translation key: ${key}`);
    return template.replace(/\{\{\s*([^},\s]+)[^}]*\}\}/g, (_match, name: string) => String(options[name] ?? `{{${name}}}`));
  }) as unknown as ImTranslate;
}

test("错误文本清洗：剥离宿主 RPC 包装与元数据后缀", () => {
  const wrapped = "Request failed: 连接不存在。 requestType=plugin.rpc.invoke.request code=handler_error";
  assert.equal(cleanErrorMessage(wrapped), "连接不存在。");
  assert.equal(rawErrorMessage({ userMessage: wrapped }), "连接不存在。");
  assert.equal(rawErrorMessage({ message: "Request failed: boom code=handler_error" }), "boom");
  assert.equal(rawErrorMessage(new Error("连接不存在。")), "连接不存在。");
  assert.equal(rawErrorMessage("plain failure"), "plain failure");
  assert.equal(cleanErrorMessage("Request failed: msg requestType=plugin.rpc.invoke.request"), "msg");
  assert.equal(cleanErrorMessage("msg code=handler_error"), "msg");
  assert.equal(cleanErrorMessage("Request failed: msg requestType=x code=y"), "msg");
});

test("服务端错误匹配：核心 UserFacingError 与参数", () => {
  assert.deepEqual(matchServerError("连接不存在。"), { key: "connectionNotFound" });
  assert.deepEqual(matchServerError("连接不存在或渠道不匹配。"), { key: "connectionNotFoundOrMismatch" });
  assert.deepEqual(matchServerError("未实现的渠道：wecom"), { key: "channelUnsupported", params: { channel: "wecom" } });
  assert.deepEqual(matchServerError("最多支持 50 个连接。"), { key: "maxConnections", params: { max: "50" } });
  assert.deepEqual(matchServerError("缺少必填字段：App Secret"), { key: "missingField", params: { field: "App Secret" } });
  assert.deepEqual(matchServerError("设置已在其他客户端修改，请刷新后重试。"), { key: "revisionConflict" });
  assert.deepEqual(matchServerError("尚未配置消息去向：请在 Paseo → IM 中为该会话选择聊天或工作区。"), {
    key: "destinationNotConfigured",
  });
  assert.deepEqual(matchServerError("无法在该工作区创建新的 IM 会话聊天（重复返回已归档实例），请检查工作区后重试。"), {
    key: "workspaceCreateArchived",
  });
  assert.deepEqual(matchServerError("任务执行失败：provider unavailable"), {
    key: "taskFailed",
    params: { detail: "provider unavailable" },
  });
  const dup = "已存在同渠道同名的启用连接「TG」（9a1b2c3d）；同渠道同名多实例会竞速同一渠道会话，请先改名或停用原连接。";
  assert.deepEqual(matchServerError(dup), { key: "duplicateConnection", params: { name: "TG", id: "9a1b2c3d" } });
  assert.equal(matchServerError("飞书发送消息失败（错误码 230001）"), null);
});

test("错误翻译：英文/中文输出与未知错误回落", () => {
  const en = translator("en");
  const zh = translator("zh-CN");
  const wrapped = "Request failed: 连接不存在。 requestType=plugin.rpc.invoke.request code=handler_error";
  assert.equal(translateErrorMessage(en, wrapped), "Connection not found.");
  assert.equal(translateErrorMessage(zh, wrapped), "连接不存在。");
  assert.equal(
    translateErrorMessage(en, "已存在同渠道同名的启用连接「TG」（9a1b2c3d）；同渠道同名多实例会竞速同一渠道会话，请先改名或停用原连接。"),
    "An enabled connection with the same channel and name already exists: TG (9a1b2c3d). Multiple instances of one channel and name race for the same channel session; rename or disable the existing one first.",
  );
  assert.equal(translateErrorMessage(en, "缺少必填字段：App Secret"), "Missing required field: App Secret");
  assert.equal(translateErrorMessage(en, "无法连接本地 Paseo daemon：超时"), "Could not connect to the local Paseo daemon: timeout");
  assert.equal(translateErrorMessage(en, "任务执行失败：boom"), "Task failed: boom");
  assert.equal(translateErrorMessage(zh, "任务执行失败：boom"), "任务执行失败：boom");
  assert.equal(
    translateErrorMessage(en, "关联的 Paseo 聊天无法恢复，请先在 Paseo 中检查其提供方与工作区：provider unavailable"),
    "Could not restore the linked Paseo chat. Check its provider and workspace in Paseo: provider unavailable",
  );
  assert.equal(translateErrorMessage(en, "缺少必填字段：企业 ID"), "Missing required field: Corp ID");
  assert.equal(translateErrorMessage(en, "缺少必填字段：密码"), "Missing required field: Password");
  assert.equal(translateErrorMessage(en, "缺少必填字段：App Secret"), "Missing required field: App Secret");
  assert.equal(translateErrorMessage(zh, "缺少必填字段：企业 ID"), "缺少必填字段：企业 ID");
  assert.equal(translateErrorMessage(zh, "缺少必填字段：App Secret"), "缺少必填字段：App Secret");
  assert.equal(localizedError(en, { userMessage: wrapped }), "Connection not found.");
  // Unknown server messages keep the cleaned original text as fallback.
  assert.equal(
    translateErrorMessage(en, "Request failed: 飞书发送消息失败（错误码 230001） requestType=plugin.rpc.invoke.request code=handler_error"),
    "飞书发送消息失败（错误码 230001）",
  );
});

test("服务端错误规则全覆盖：所有 catalog errors key 均能匹配并翻译", () => {
  const en = translator("en");
  const zh = translator("zh-CN");
  const duplicateMessage =
    "已存在同渠道同名的启用连接「TG」（9a1b2c3d）；同渠道同名多实例会竞速同一渠道会话，请先改名或停用原连接。";
  const fixtures: Array<{ message: string; expected: MatchedServerError | null }> = [
    { message: "连接不存在。", expected: { key: "connectionNotFound" } },
    { message: "连接不存在或渠道不匹配。", expected: { key: "connectionNotFoundOrMismatch" } },
    { message: "连接已停用，请先启用后再测试。", expected: { key: "connectionDisabledTest" } },
    { message: "连接启动失败，请查看错误信息。", expected: { key: "connectionStartFailed" } },
    { message: "适配器尚未就绪。", expected: { key: "adapterNotReady" } },
    { message: "未实现的渠道：wecom", expected: { key: "channelUnsupported", params: { channel: "wecom" } } },
    { message: "插件正在停止，无法连接本地 Paseo daemon。", expected: { key: "pluginStopping" } },
    { message: "无法连接本地 Paseo daemon：超时", expected: { key: "daemonConnectFailed", params: { reason: "超时" } } },
    { message: duplicateMessage, expected: { key: "duplicateConnection", params: { name: "TG", id: "9a1b2c3d" } } },
    { message: "最多支持 50 个连接。", expected: { key: "maxConnections", params: { max: "50" } } },
    { message: "连接已存在。", expected: { key: "connectionExists" } },
    { message: "设置已在其他客户端修改，请刷新后重试。", expected: { key: "revisionConflict" } },
    { message: "缺少必填字段：App Secret", expected: { key: "missingField", params: { field: "App Secret" } } },
    { message: "缺少必填字段：企业 ID", expected: { key: "missingField", params: { field: "企业 ID" } } },
    { message: "该渠道无需扫码配对，请直接填写凭据。", expected: { key: "pairingNotNeeded" } },
    { message: "该渠道暂无已启用的连接，请先填写凭据连接。", expected: { key: "noEnabledConnection" } },
    { message: "该渠道有多个连接，请指定 connectionId 后再配对。", expected: { key: "multipleConnections" } },
    { message: "连接未在运行，请先启用连接再配对。", expected: { key: "connectionNotRunningPairing" } },
    { message: "连接未运行，无法审批。", expected: { key: "connectionNotRunningReview" } },
    {
      message: "尚未配置消息去向：请在 Paseo → IM 中为该会话选择聊天或工作区。",
      expected: { key: "destinationNotConfigured" },
    },
    { message: "所选的 Paseo 聊天当前不可用（可能已归档）。", expected: { key: "linkedChatUnavailable" } },
    { message: "关联的 Paseo 聊天当前不可用。", expected: { key: "linkedChatUnavailableShort" } },
    {
      message: "关联的 Paseo 聊天无法恢复，请先在 Paseo 中检查其提供方与工作区：provider unavailable",
      expected: { key: "linkedChatRestoreFailed", params: { reason: "provider unavailable" } },
    },
    {
      message: "该 Paseo 聊天已绑定其他 IM 会话。如需共享历史请在路由设置中显式开启，或另选聊天。",
      expected: { key: "chatAlreadyBound" },
    },
    { message: "所选工作区不可用（可能已归档）。", expected: { key: "workspaceUnavailable" } },
    {
      message: "无法在该工作区创建新的 IM 会话聊天（重复返回已归档实例），请检查工作区后重试。",
      expected: { key: "workspaceCreateArchived" },
    },
    { message: "回答未能确认送达，请在 Paseo 中检查该聊天。", expected: { key: "deliveryUnconfirmed" } },
    { message: "任务已完成，但没有产生文本回复。", expected: { key: "emptyReply" } },
    { message: "任务正在等待权限确认，请在 Paseo 中处理。", expected: { key: "awaitingPermission" } },
    { message: "任务执行失败：boom", expected: { key: "taskFailed", params: { detail: "boom" } } },
    { message: "任务执行失败，请在 Paseo 中查看详情。", expected: { key: "taskFailedGeneric" } },
    { message: "任务未能完成，请在 Paseo 中查看详情。", expected: { key: "taskIncomplete" } },
    { message: "任务需要在 Paseo 中处理，请打开 Paseo 查看详情。", expected: { key: "taskNeedsAttention" } },
  ];

  const seenKeys = new Set<string>();
  for (const { message, expected } of fixtures) {
    assert.deepEqual(matchServerError(message), expected, message);
    seenKeys.add(expected!.key);
    const enText = translateErrorMessage(en, message);
    const zhText = translateErrorMessage(zh, message);
    assert.ok(enText && !enText.includes("{{"), `en translation for ${expected!.key}: ${enText}`);
    assert.ok(zhText && !zhText.includes("{{"), `zh translation for ${expected!.key}: ${zhText}`);
  }
  const catalogKeys = [...flatten(imMessages.resources.en).keys()]
    .filter((key) => key.startsWith("errors.") && key !== "errors.timeout")
    .map((key) => key.slice("errors.".length))
    .sort();
  assert.deepEqual([...seenKeys].sort(), catalogKeys);
  assert.equal(SERVER_ERROR_RULES.length, catalogKeys.length, "every server error rule must map to a catalog key");
});
