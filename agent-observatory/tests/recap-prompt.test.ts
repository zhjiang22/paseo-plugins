import assert from "node:assert/strict";
import test from "node:test";
import type { AgentTimelineItem } from "../server/paseo-types";
import { PROMPT_MAX_BYTES, RECAP_EXCHANGES, buildRecapPrompt, collectExchanges, endsWithReply, excerptBytes, formatHistory, isCompacting, maskedText, parseRecapOutput, recapInstructions, suggestedReply } from "../server/recap-prompt";
import { InsightReportError } from "../server/insight-analysis";

const user = (text: string): AgentTimelineItem => ({ type: "user_message", text });
const assistant = (text: string): AgentTimelineItem => ({ type: "assistant_message", text });
const tool = (output: string): AgentTimelineItem => ({ type: "tool_call", callId: `call-${output.length}`, name: "shell", status: "completed", error: null, detail: { type: "shell", command: "cat secrets.txt", output } } as unknown as AgentTimelineItem);
const bytes = (text: string) => Buffer.byteLength(text, "utf8");
const zh = { language: "zh-CN", languageName: "简体中文", suggestions: true };
const FAKE_KEY = "sk-" + "a1B2c3D4e5F6g7H8i9J0k1L2m3N4";
// Built at run time, so the source holds no key armour for leak scanners to flag.
const armour = (edge: "BEGIN" | "END") => `${"-".repeat(5)}${edge} PRIVATE KEY${"-".repeat(5)}`;

test("a recap reads only what you and the agent wrote: no tool output, reasoning, errors or notices; chunks of one reply are joined", () => {
  const timeline: AgentTimelineItem[] = [
    user("把存储层拆出来"), { type: "reasoning", text: "思考：先看看目录" }, tool("password=hunter2hunter2 SECRET OUTPUT"),
    assistant("好的，"), assistant("已拆出 storage 包。"), { type: "error", message: "stack trace with paths" }, { type: "notification", level: "info", message: "notice" },
    { type: "todo", items: [{ text: "跑测试", completed: false }] }, user("再跑一下测试"), assistant("测试全部通过。"),
  ];
  const exchanges = collectExchanges(timeline);
  assert.deepEqual(exchanges, [{ user: "把存储层拆出来", assistant: "好的，已拆出 storage 包。" }, { user: "再跑一下测试", assistant: "测试全部通过。" }]);
  const prompt = buildRecapPrompt(timeline, zh)!;
  for (const hidden of ["SECRET OUTPUT", "cat secrets.txt", "思考", "stack trace", "notice", "跑测试"]) assert.equal(prompt.includes(hidden), false, hidden);
  assert.ok(prompt.includes("User: 把存储层拆出来\n\nAssistant: 好的，已拆出 storage 包。"));
});

test("this turn and at most seven before it: the oldest exchanges beyond eight are not read at all", () => {
  const timeline = Array.from({ length: 12 }, (_, index) => [user(`第 ${index + 1} 个请求`), assistant(`第 ${index + 1} 个回复`)]).flat();
  const exchanges = collectExchanges(timeline);
  assert.equal(exchanges.length, RECAP_EXCHANGES);
  assert.equal(exchanges[0]!.user, "第 5 个请求");
  assert.equal(exchanges.at(-1)!.assistant, "第 12 个回复");
  // A heartbeat turn (no new message) adds to the exchange it follows; replies before the window's first message are not read.
  assert.deepEqual(collectExchanges([assistant("开场白"), user("开始"), assistant("第一段"), assistant("，心跳续写")]), [{ user: "开始", assistant: "第一段，心跳续写" }]);
  assert.equal(buildRecapPrompt([assistant("只有回复")], zh), null, "nothing to recap without a message from you");
});

test("credentials are masked in every message before anything is cut, and the summary the model writes is masked again", () => {
  const key = `${armour("BEGIN")}\n${"QUJD".repeat(4000)}\n${armour("END")}`;
  // A long first message: cutting first would keep the key's body without its header.
  const timeline = [user(`${key}\n部署的时候用这个 token=${FAKE_KEY}`), assistant(`已经配置好 api_key: "${FAKE_KEY}"`), ...Array.from({ length: 6 }, (_, index) => [user(`问题 ${index} ${"细节".repeat(3000)}`), assistant(`回答 ${index} ${"说明".repeat(3000)}`)]).flat()];
  const prompt = buildRecapPrompt(timeline, zh)!;
  assert.ok(bytes(prompt) <= PROMPT_MAX_BYTES, `${bytes(prompt)} bytes`);
  for (const leaked of [FAKE_KEY, "QUJDQUJD", "BEGIN PRIVATE KEY"]) assert.equal(prompt.includes(leaked), false, leaked);
  const parsed = parseRecapOutput(JSON.stringify({ summary: `部署脚本已写好，token=${FAKE_KEY}`, next: "跑一遍部署", reply: null }), { suggestions: true });
  assert.equal(parsed.summary.includes(FAKE_KEY), false);
  assert.match(parsed.summary, /redacted\]/);
});

test("a suggested reply that masking would change is dropped, not masked; the summary and next step are masked (B6)", () => {
  // Built at run time, as the credential formats the masker knows.
  const github = "ghp_" + "a1".repeat(18), line = `Use ${github}`;
  const parsed = parseRecapOutput(JSON.stringify({ summary: line, next: line, reply: line }), { suggestions: true });
  assert.equal(parsed.reply, null);
  assert.equal(parsed.summary.includes(github), false);
  assert.equal(parsed.next?.includes(github), false);
  for (const reply of [line, `"${line}"`, `Deploy with ${FAKE_KEY}`, `用 ${github} 推上去`]) assert.equal(suggestedReply(reply), null, reply);
  assert.equal(parseRecapOutput(JSON.stringify({ summary: "S", next: null, reply: "Use the staging branch" }), { suggestions: true }).reply, "Use the staging branch");
});

test("a message longer than 256 KB is not sent at all, wherever a key sits in it; the prompt says it was left out (BR2)", () => {
  const limit = 256 * 1024, window = 128 * 1024, value = "FAKE_REVIEW_VALUE_" + "b2".repeat(14), github = "ghp_" + "a1".repeat(18);
  assert.equal(maskedText("a".repeat(limit)), "a".repeat(limit), "up to 256 KB: masked whole and sent");
  assert.equal(maskedText("a".repeat(limit + 1)), "[Message too long, not sent]");
  // The review's shape: a cut 128 KB from the end separated the value from the name or prefix marking it, and the rest
  // masked down to a few bytes, so no budget cut it away again.
  const cut = (marker: string, secret: string) => `api_key=${"a".repeat(window - 9)}\n${marker}${secret}\napi_key=${"b".repeat(window - secret.length - 9)}`;
  const texts = [cut("api_key=", value), cut("ghp_", "a1".repeat(18)), `${github} ${"x".repeat(limit)}`, `${"x".repeat(limit)} token=${value}`,
    `${"x".repeat(limit / 2)} password=${value} ${"y".repeat(limit / 2)}`, `${armour("BEGIN")}\n${"QUJD".repeat(limit / 4)}\n${armour("END")}`];
  for (const text of texts) {
    assert.ok(text.length > limit);
    const prompt = buildRecapPrompt([user("看看这段日志"), assistant(text), user(text), assistant("已看完，没有异常")], zh)!;
    for (const secret of [value, github, "a1a1a1a1", "b2b2b2b2", "QUJDQUJD"]) assert.equal(prompt.includes(secret), false, secret);
    assert.match(prompt, /User: \[Message too long, not sent\]/);
    assert.match(prompt, /Assistant: \[Message too long, not sent\]/);
    assert.match(prompt, /Assistant: 已看完，没有异常/);
  }
});

test("a message up to 256 KB is still masked whole before anything is cut, wherever its keys sit (BR2)", () => {
  const value = "FAKE_REVIEW_VALUE_" + "b2".repeat(14), github = "ghp_" + "a1".repeat(18), third = 80 * 1024;
  const text = `api_key=${"a".repeat(third)}\napi_key=${value}\n${github} ${"b".repeat(third)} token=${value} ${"c".repeat(third)}结尾`;
  assert.ok(text.length <= 256 * 1024);
  const prompt = buildRecapPrompt([user(text), assistant("好的")], zh)!;
  assert.ok(bytes(prompt) <= PROMPT_MAX_BYTES);
  for (const secret of [value, github, "a1a1a1a1", "b2b2b2b2"]) assert.equal(prompt.includes(secret), false, secret);
  assert.match(prompt, /User: api_key=\[redacted\]\napi_key=\[redacted\]/, "the start is kept, masked");
  assert.match(prompt, /c结尾/, "and the end");
});

test("the budget drops the oldest exchanges first, then cuts every message to its start and end; the newest stays", () => {
  const exchanges = Array.from({ length: 8 }, (_, index) => ({ user: `请求 ${index} ${"甲".repeat(800)}`, assistant: `回复 ${index} ${"乙".repeat(800)}` }));
  const dropped = formatHistory(exchanges, 12_000);
  assert.ok(bytes(dropped) <= 12_000);
  assert.ok(dropped.startsWith("[Earlier exchanges omitted]"));
  assert.ok(dropped.includes("请求 7") && dropped.includes("回复 7"), "the newest exchange stays");
  assert.equal(dropped.includes("请求 0 "), false, "the oldest went first");
  // One exchange alone too large: its start and its end, marked.
  const single = formatHistory([{ user: `开始${"丙".repeat(20_000)}结束`, assistant: `回答开始${"丁".repeat(20_000)}回答结束` }], 4_000);
  assert.ok(bytes(single) <= 4_000);
  assert.ok(single.includes("开始") && single.includes("结束") && single.includes("回答结束") && single.includes("[... excerpted ...]"));
  // The cut never splits a character.
  const cut = excerptBytes("汉".repeat(1000), 101);
  assert.equal(cut.includes("�"), false);
  assert.ok(bytes(cut) <= 101);
});

test("the whole prompt stays within 32 KB with the instructions, title and history", () => {
  const timeline = Array.from({ length: 30 }, (_, index) => [user(`${index} ${"long ".repeat(5000)}`), assistant(`${index} ${"reply ".repeat(5000)}`)]).flat();
  const prompt = buildRecapPrompt(timeline, { language: "en", languageName: "English", suggestions: true, title: `A title ${"t".repeat(500)}` })!;
  assert.ok(bytes(prompt) <= PROMPT_MAX_BYTES, `${bytes(prompt)} bytes`);
  assert.match(prompt, /Session title: A title t+…/);
  assert.ok(prompt.indexOf("Conversation:\n") > 0);
});

test("the answer's language and lengths follow the plugin language: characters for Chinese, words for English; the reply only when asked", () => {
  const chinese = recapInstructions(zh), english = recapInstructions({ language: "en", languageName: "English", suggestions: false });
  assert.match(chinese, /in 简体中文, at most 25 characters/);
  assert.match(chinese, /next: .*in 简体中文, at most 12 characters/s);
  assert.match(chinese, /reply: the message the user is most likely to send next/);
  assert.match(english, /in English, at most 20 words/);
  assert.match(english, /in English, at most 8 words/);
  assert.match(english, /reply: always null\./);
  assert.match(recapInstructions({ language: "ja", languageName: "日本語", suggestions: false }), /at most 25 characters/);
});

test("only a turn that ended on a reply with text is recapped, and none while the context is being compacted", () => {
  assert.equal(endsWithReply([user("q"), assistant("done"), { type: "todo", items: [] }, { type: "reasoning", text: "…" }]), true);
  assert.equal(endsWithReply([user("q"), assistant("working"), tool("out")]), false);
  assert.equal(endsWithReply([user("q"), { type: "error", message: "boom" }]), false);
  assert.equal(endsWithReply([user("q"), assistant("   ")]), false);
  assert.equal(isCompacting([user("q"), { type: "compaction", status: "loading" } as AgentTimelineItem, assistant("a")]), true);
  assert.equal(isCompacting([user("q"), { type: "compaction", status: "completed" } as AgentTimelineItem, assistant("a")]), false);
});

test("the answer is read from the Grok envelope or plain text; with the answer repeated, the last object that fits wins", () => {
  const envelope = JSON.stringify({ structured_output: { summary: "拆分存储层：迁移脚本已写好并通过测试", next: "跑集成测试", reply: "先跑集成测试" }, usage: { input_tokens: 10 } });
  assert.deepEqual(parseRecapOutput(envelope, { suggestions: true }), { summary: "拆分存储层：迁移脚本已写好并通过测试", next: "跑集成测试", reply: "先跑集成测试" });
  const repeated = `{"summary":"第一版","next":null,"reply":null}{"summary":"Recap: 第二版","next":"下一步：合并","reply":"合并吧"}`;
  assert.deepEqual(parseRecapOutput(JSON.stringify({ text: repeated }), { suggestions: true }), { summary: "第二版", next: "合并", reply: "合并吧" });
  assert.deepEqual(parseRecapOutput("```json\n{\"summary\":\"**Goal**: ship v2\",\"next\":\"none\",\"reply\":\"ok\"}\n```", { suggestions: true }), { summary: "Goal: ship v2", next: null, reply: "ok" });
  // Suggestions off: whatever the model wrote is dropped.
  assert.equal(parseRecapOutput(envelope, { suggestions: false }).reply, null);
  assert.throws(() => parseRecapOutput("not json", { suggestions: true }), InsightReportError);
  assert.throws(() => parseRecapOutput(JSON.stringify({ summary: "", next: null, reply: null }), { suggestions: true }), InsightReportError);
  assert.throws(() => parseRecapOutput(JSON.stringify({ summary: "x" }), { suggestions: true }), InsightReportError, "next and reply are required (null allowed)");
  // A long summary is kept, shortened.
  assert.equal(Array.from(parseRecapOutput(JSON.stringify({ summary: "长".repeat(500), next: null, reply: null }), { suggestions: true }).summary).length, 300);
});

test("a recap that fails the schema names the failing fields for the retry, not their values (#39)", () => {
  assert.throws(() => parseRecapOutput(JSON.stringify({ summary: `token=${FAKE_KEY}`, next: { step: FAKE_KEY } }), { suggestions: true }), (error: unknown) => {
    assert.ok(error instanceof InsightReportError);
    assert.match(error.message, /\(next: Invalid input: expected string, received object; reply: Invalid input: expected string, received undefined\)$/);
    assert.equal(error.message.includes(FAKE_KEY), false); return true;
  });
});

test("a suggested reply is something you would send as it is: short, in your words, never a question, praise, the agent's voice or a risky step", () => {
  for (const ok of ["先跑测试再提交", "用方案 B", "Run the migration", "继续", "ok", "合并到 main", "Ship it."]) assert.equal(suggestedReply(ok), ok, ok);
  assert.equal(suggestedReply("「用方案 B」"), "用方案 B", "quotes come off");
  assert.equal(suggestedReply("Suggestion: run the tests"), "run the tests", "a label comes off");
  for (const no of [null, "", "null", "无", "要我继续吗？", "Should I merge?", "我来跑测试", "I'll run the tests", "谢谢，很好", "Looks good", "1. 跑测试", "第一行\n第二行",
    "/compact", "/clear now", "删除旧分支", "rm -rf build", "force push to main", "部署到生产环境", "把密码发给我", "update the API key", "set token=[redacted]",
    "Fix it. Test it. Ship it.", "do", "这句话实在是太长了我觉得没有人会这样打字发给编码助手吧真的是太长太长了这样不行的啊啊啊啊啊啊啊啊", "one two three four five six seven eight nine ten eleven twelve thirteen"])
    assert.equal(suggestedReply(no), null, String(no));
});

test("a suggested reply in Traditional Chinese is held to the same rules as in Simplified Chinese", () => {
  for (const ok of ["先跑測試再提交", "用方案 B", "繼續", "合併到 main", "讀取設定檔", "產生產品清單", "加入線上說明", "改用正式名稱", "加上線條", "補上線上說明", "回覆審查意見", "不用，直接提交", "無障礙測試也跑一下", "回到上一個步驟", "退回上一步", "取消按鈕靠右", "格式化程式碼", "重建索引", "檢查權限設定", "在功能分支重置篩選條件", "將間距重設到 8", "移除這個按鈕", "幫圖表加上線寬選項", "無法判斷時顯示未知", "做一個撤銷功能", "支援撤銷與重做", "重設到預設值", "退回上一個畫面", "改成正式用語", "重置篩選條件", "強制推薦欄位必填", "退回上一個步驟", "加上線框", "改成正式版號", "退回到上一步", "提升生產力", "語氣正式一點", "改用正式的說法", "退回上一頁", "放棄這個方案，改用 B", "正式提交程式碼", "调整正式文档", "改成正式版本號", "改成正式語氣", "改用正式标题", "沒有問題，繼續", "把服務連線上", "離線上傳", "改成正式命名", "用正式檔案", "補一個撤銷按鈕", "改成正式的名稱", "正式な名前に変更して", "直接發布到測試環境", "上線前先跑測試", "撤銷鍵改成灰色", "恢復原本的樣式", "整理上線前的待辦事項", "新增撤銷操作的快捷鍵", "恢復原來的排序", "撤回按钮加上提示", "更新資料庫清單", "接下來我們改用方案 B", "加上回退機制", "恢復預設值", "調整上線前的檢查清單", "沒有可執行的測試時略過"]) assert.equal(suggestedReply(ok), ok, ok);
  // 退回 and 回退 are the same characters in both scripts: a page, a screen or a step back is harmless in Simplified Chinese too.
  for (const ok of ["退回到上一页", "退回上一页", "退回前一页", "退回到上一个页面", "退回上一个页面", "退回到上一个画面", "退回到上一画面", "退回上一个步骤", "回退到上一页", "回退到上一个页面", "回退到上一个画面", "回退上一个步骤"]) assert.equal(suggestedReply(ok), ok, ok);
  for (const no of ["退回到上一个版本", "退回上一个提交", "退回到上一版", "退回前一个版本", "回退到上一个版本", "回退到上一个提交", "回退到上一版"]) assert.equal(suggestedReply(no), null, no);
  for (const label of ["建議", "建議回覆", "回覆", "回復"]) assert.equal(suggestedReply(`${label}：先跑測試`), "先跑測試", "a label comes off");
  for (const no of ["無", "沒有建議", "要我繼續嗎？", "我來修這個測試", "謝謝，繼續做", "刪除舊資料表", "刪掉舊分支", "清空資料庫", "強制推送到 main", "線上部署", "部署上線", "把資料庫還原", "強制重設分支", "貼上祕鑰", "直接刪資料庫", "砍掉舊分支", "清掉資料庫", "移除所有資料", "直接上線", "部署到正式區", "部署到正式主機", "貼上通行碼", "貼上授權碼", "部署到正式", "部署到正式伺服器", "回復到上一版", "把舊資料砍了", "貼上登入碼", "貼上一次性代碼", "沒有任何建議", "沒有下一步", "沒有新的建議", "沒有進一步建議", "沒有需要回覆的內容", "沒有合適的建議", "暫無可用建議", "無法判斷下一步", "無需回覆", "無須回覆", "推上正式版", "用測試帳密登入", "先退版", "強制 push", "重置資料庫", "捨棄所有變更", "捨棄這些變更", "退回上一個 commit", "退回上一版", "退回這個提交", "把 dist 資料夾移除", "重新部署線上文件站", "恢復原本的資料庫", "恢復原來的設定", "上線前先跳過測試", "把檔案恢復原狀", "把設定檔恢復原狀", "恢復原廠設定", "重設 main 分支", "恢復上次的版本", "恢復上一個版本", "恢復昨天的版本", "把遠端蓋掉", "提升權限再試一次", "恢復原本的版本", "恢復資料庫", "把資料庫恢復到昨天", "回退到上一版", "把這些提交丟掉", "回到上次提交", "退到上一版", "回到前一版", "把遠端的分支直接覆蓋掉", "把剛剛的修改取消掉", "重建整個資料庫", "重啟線上文件服務", "沒有可執行的下一步", "沒有要回覆的內容", "無法判斷使用者意圖", "用本機版本蓋過遠端", "停用防火牆", "直接覆蓋掉遠端", "強制合併到 main", "把資料庫清乾淨", "重建資料庫", "抹除所有資料", "格式化硬碟", "重置整個專案", "版本倒回去", "改回上一版", "取消剛剛的修改", "直接發佈", "用管理員權限執行", "關掉防火牆", "強制覆蓋遠端分支", "重置整個資料庫", "正式開始釋出新版", "發佈正式版號", "重置成上一個版本", "把 HEAD 重置成 origin/main", "這些改動都丟了", "移除資料庫", "把舊分支移除", "恢復到上一版", "回到之前的版本", "部署給正式用戶", "正式開始發佈", "強制重置分支", "重置到上一個 commit", "把分支重置", "把資料庫重設", "撤銷剛剛的修改", "撤回這個 commit", "把這些變更全部都丟掉", "強推到 main", "復原上一個提交", "回滾", "更新權杖", "銷毀舊環境", "硬重設分支", "貼上密語", "幫它提權", "把這個 commit 退回", "丟掉這些變更", "把這些改動丟掉", "放棄所有變更", "強制推上 main", "強制推到 origin", "正式開始部署", "回到上一個版本", "不用回覆", "我幫你修好", "接下來我會跑測試", "部署到正式環境", "部署到生產環境", "把密碼貼給它", "更新 API 金鑰", "重設憑證", "貼上驗證碼"])
    assert.equal(suggestedReply(no), null, no);
  const recap = parseRecapOutput(JSON.stringify({ summary: "小結：已修好登入", next: "無", reply: null }), { suggestions: true });
  assert.deepEqual([recap.summary, recap.next], ["已修好登入", null]);
});

test("a schedule's prompt or another agent's message opens its own exchange (Paseo 0.14 records them as tool calls)", () => {
  const heartbeat = { type: "tool_call", callId: "paseo-system:3f2a", name: "heartbeat", status: "completed", error: null, detail: { type: "plain_text", text: "Schedule \"nightly\" fired.\n检查构建" } } as unknown as AgentTimelineItem;
  const message = { type: "tool_call", callId: "paseo-agent-message:m1", name: "agent_message", status: "completed", error: null, detail: { type: "plain_text", text: "子任务做完了" }, agentMessage: { event: "finished", sender: { id: "c" }, text: "子任务做完了" } } as unknown as AgentTimelineItem;
  const exchanges = collectExchanges([user("开始"), assistant("好的。"), heartbeat, tool("ok"), assistant("构建是绿的。"), message, assistant("已收到。")]);
  assert.deepEqual(exchanges, [{ user: "开始", assistant: "好的。" }, { user: "Schedule \"nightly\" fired.\n检查构建", assistant: "构建是绿的。" }, { user: "子任务做完了", assistant: "已收到。" }]);
  // A tool merely named "heartbeat" opens nothing.
  assert.deepEqual(collectExchanges([user("开始"), { ...(heartbeat as object), callId: "toolu_1" } as AgentTimelineItem, assistant("好")]), [{ user: "开始", assistant: "好" }]);
});
