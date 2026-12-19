import { chromium } from "playwright";
import { mkdirSync } from "node:fs";

const BASE = process.env.WEBUI_BASE ?? "https://app.paseo.sh/";
const OUT = process.env.WEBUI_OUT ?? "/tmp/webui-accept/shots";
const ALLOW_WRITE = process.env.WEBUI_ALLOW_WRITE === "1";
mkdirSync(OUT, { recursive: true });

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  — ${detail}` : ""}`);
}

// 临时浏览器上下文：中文宿主语言（不改动服务端设置），仅允许 paseo-im 插件。
const browser = await chromium.launch({ headless: true });
const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
await context.addInitScript(() => {
  const raw = localStorage.getItem("@paseo:app-settings");
  let settings = {};
  try {
    settings = raw ? JSON.parse(raw) : {};
  } catch {
    settings = {};
  }
  settings.language = "zh-CN";
  localStorage.setItem("@paseo:app-settings", JSON.stringify(settings));
});
const page = await context.newPage();
const consoleErrors = [];
page.on("console", (msg) => {
  if (msg.type() === "error") consoleErrors.push(msg.text().slice(0, 200));
});

/** 逐一处理 app.paseo.sh 的插件授权弹窗：只允许 paseo-im，其余拒绝。 */
async function allowPlugins(target) {
  const allowed = [];
  const rejected = [];
  let misses = 0;
  for (let i = 0; i < 30 && misses < 2; i += 1) {
    const dialog = target
      .getByRole("dialog")
      .filter({ hasText: /允许在此应用中运行此插件|Allow plugin in this app/ })
      .first();
    const appeared = await dialog
      .waitFor({ state: "visible", timeout: 2000 })
      .then(() => true)
      .catch(() => false);
    if (!appeared) {
      misses += 1;
      await target.waitForTimeout(700);
      continue;
    }
    misses = 0;
    const text = await dialog.innerText();
    const pluginId = text.match(/\(([^()]+)\)/)?.[1] ?? "unknown";
    const isIm = pluginId === "paseo-im";
    const button = isIm
      ? dialog.getByRole("button", { name: /^(允许|Allow)$/ }).first()
      : dialog.getByRole("button", { name: /^(不允许|Don't allow)$/ }).first();
    await button.click({ timeout: 5000 }).catch(() => {});
    (isIm ? allowed : rejected).push(pluginId);
    await target.waitForTimeout(650);
  }
  return { allowed, rejected };
}

// 1. 加载 WebUI（跳过首启向导：两层 X 叠放不可靠，"跳过设置" 一次成功）
await page.goto(BASE, { waitUntil: "domcontentloaded", timeout: 60_000 });
await page.waitForLoadState("networkidle", { timeout: 45_000 }).catch(() => {});
await page.waitForTimeout(2500);
await page.screenshot({ path: `${OUT}/boot.png` });
check("WebUI 首屏加载", true);

try {
  const skip = page.getByText("跳过设置", { exact: true });
  await skip.waitFor({ state: "visible", timeout: 3000 });
  await skip.first().click({ timeout: 5000 });
  await skip.waitFor({ state: "hidden", timeout: 5000 }).catch(() => {});
  await page.waitForTimeout(500);
} catch {
  // 无首启向导
}

const pluginAuth = await allowPlugins(page);
check(
  "插件授权：仅允许 paseo-im",
  pluginAuth.allowed.includes("paseo-im"),
  `allowed=[${pluginAuth.allowed.join(",")}] rejected=${pluginAuth.rejected.length}`,
);
await page.waitForTimeout(1200);

// 2. 侧栏 IM 入口 → IM 屏
const sidebarIm = page.getByRole("button", { name: "IM", exact: true }).first();
const imVisible = await sidebarIm.isVisible().catch(() => false);
check("侧栏出现 IM 入口", imVisible);
if (imVisible) {
  await sidebarIm.click();
  await page.waitForTimeout(1800);
}
await page.screenshot({ path: `${OUT}/im-screen-zh.png`, fullPage: true });

const topListText = await page.evaluate(() => document.body.innerText);
const channels = ["飞书", "微信", "钉钉", "企业微信", "企业微信应用", "QQ", "Slack", "Telegram", "Discord", "WhatsApp", "iMessage", "Matrix"];
const missing = channels.filter((c) => !topListText.includes(c));
check("渠道列表 12 渠道渲染", missing.length === 0, missing.length ? `缺少: ${missing.join(",")}` : "全部命中");
// 2b. 主屏「插件设置」入口 → 两个设置页（Bot settings / Language）
const settingsEntry = page.getByRole("button", { name: "插件设置", exact: true }).first();
const settingsEntryVisible = await settingsEntry.isVisible().catch(() => false);
check("主屏插件设置入口", settingsEntryVisible);
if (settingsEntryVisible) {
  await settingsEntry.click();
  await page.waitForTimeout(1500);
  const settingsText = await page.evaluate(() => document.body.innerText);
  check("Bot settings 分组渲染", settingsText.includes("图片与附件") && settingsText.includes("忙时行为"));
  check("Bot settings / Language 双 tab", settingsText.includes("机器人设置") && settingsText.includes("语言"));
  check("Save / Discard 可见", settingsText.includes("保存") && settingsText.includes("放弃修改"));
  await page.screenshot({ path: `${OUT}/settings-zh.png`, fullPage: true });
  const backToApp = page.getByRole("button", { name: "返回", exact: true }).first();
  if (await backToApp.isVisible().catch(() => false)) {
    await backToApp.click();
    await page.waitForTimeout(1500);
  }
  const imEntry = page.getByRole("button", { name: "IM", exact: true }).first();
  if (await imEntry.isVisible().catch(() => false)) {
    await imEntry.click();
    await page.waitForTimeout(1500);
  }
}

/** 逐级点「‹ 返回 …」回到顶层渠道列表。 */
async function backToTopList() {
  for (let i = 0; i < 4; i += 1) {
    const txt = await page.evaluate(() => document.body.innerText);
    if (txt.includes("IM 机器人") && txt.includes("插件设置")) return true;
    const back = page.getByText(/^‹ 返回/).first();
    if (await back.isVisible().catch(() => false)) {
      await back.click({ timeout: 5000 });
      await page.waitForTimeout(1200);
    } else break;
  }
  const txt = await page.evaluate(() => document.body.innerText);
  return txt.includes("IM 机器人") && txt.includes("插件设置");
}

// 3. Telegram 表单（默认只读；WEBUI_ALLOW_WRITE=1 才创建无效连接走错误路径）
const tgRow = page.getByRole("button", { name: /Telegram/ }).first();
if (await tgRow.isVisible().catch(() => false)) {
  await tgRow.click();
  await page.waitForTimeout(1500);
  const tokenInput = page.locator('input[type="password"]').first();
  const formVisible = await tokenInput.isVisible().catch(() => false);
  check("Telegram 连接表单渲染", formVisible);
  await page.screenshot({ path: `${OUT}/03-telegram-form.png`, fullPage: true });
  if (ALLOW_WRITE && formVisible) {
    const nameInput = page.getByPlaceholder(/我的Telegram/).first();
    if (await nameInput.isVisible().catch(() => false)) await nameInput.fill("验收测试").catch(() => {});
    await tokenInput.fill("000000:INVALID_TOKEN").catch(() => {});
    const connectBtn = page.getByText("连接", { exact: true }).last();
    if (await connectBtn.isVisible().catch(() => false)) {
      await connectBtn.click({ timeout: 5000 }).catch(() => {});
      await page.waitForTimeout(6000);
    }
    await page.screenshot({ path: `${OUT}/telegram-error.png`, fullPage: true });
    const errText = await page.evaluate(() => document.body.innerText);
    const ok = errText.includes("需要关注") && /fetch failed|无法连接|请检查|格式不正确|缺少必填/i.test(errText);
    check(
      "Telegram 非法凭据 → 错误呈现于状态列",
      ok,
      errText.match(/[^\n]*(fetch failed|无法连接[^\n]*)/)?.[0]?.slice(0, 110) ?? "未见错误状态",
    );
  }
} else {
  check("Telegram 渠道入口", false, "未找到 Telegram 行");
}

// 4. 回到顶层 → iMessage 平台门禁
const backOk = await backToTopList();
check("逐级返回渠道列表", backOk);
if (backOk) {
  const imsgRow = page.getByRole("button", { name: /iMessage/ }).first();
  if (await imsgRow.isVisible().catch(() => false)) {
    await imsgRow.click();
    await page.waitForTimeout(1500);
    await page.screenshot({ path: `${OUT}/05-imessage.png`, fullPage: true });
    const txt = await page.evaluate(() => document.body.innerText);
    check("iMessage 渠道入口 + macOS 提示", txt.includes("macOS"));
  } else {
    check("iMessage 渠道入口", false, "返回后仍未找到行");
  }
}

// 5. compact 视口（复用同一上下文，避免重复插件授权弹窗）
await backToTopList();
await page.setViewportSize({ width: 420, height: 820 });
await page.waitForTimeout(1200);
await page.screenshot({ path: `${OUT}/compact-zh.png` });
const compactText = await page.evaluate(() => document.body.innerText);
check("compact 视口渲染", compactText.includes("IM") || compactText.length > 50);
await page.setViewportSize({ width: 1440, height: 900 });

// 6. 控制台错误面
const realErrors = consoleErrors.filter((e) => !/Download the React DevTools|Warning:/i.test(e));
check("无未捕获控制台错误", realErrors.length === 0, realErrors.slice(0, 3).join(" | "));

await browser.close();
const failed = results.filter((r) => !r.ok);
console.log(`\n==== ${results.length - failed.length}/${results.length} PASS ====`);
process.exit(failed.length === 0 ? 0 : 1);
