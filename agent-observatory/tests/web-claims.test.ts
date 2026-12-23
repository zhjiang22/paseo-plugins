import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { PaseoApi } from "@getpaseo/client";
import { z } from "zod";
import { buildAnalysisRequest, parseInsightText } from "../server/insight-analysis";
import { fitInsightReport, MAX_REPORT_BYTES } from "../server/insight-storage";
import { InsightManager } from "../server/insights";
import { BUILTIN_CATALOGS } from "../server/locales";
import { fetchTrajectory, summarizeTrajectoryRow } from "../server/trajectory";
import { earlierWebRows, findPassage, findingWeb, isWebLink, readClaims } from "../server/web-evidence";
import { excerptParts, excerptText } from "../shared/evidence";
import { createTranslator } from "../shared/i18n";
import { findingWebSchema, getInsightReport, insightClaimsReportSchema, insightJobSchema, insightReportSchema, type InsightJob } from "../shared/insights";
import { normalizeTimelinePage } from "../shared/timeline";
import type { WebRow } from "../shared/trajectory";
import { reached, watchedManager } from "./insight-wait";

// Issue #73: a finding shows, for each web-based claim, the page and the passage that were recorded for it.
const NOTES = "https://docs.example.com/widget/2/release-notes", NEEDS = "Widget 2 requires Python 3.12.";
type Entry = Record<string, unknown>;
const entry = (seq: number, item: Entry): Entry => ({ seqStart: seq, seqEnd: seq, timestamp: `2026-12-20T12:00:${String(seq).padStart(2, "0")}Z`, item });
const said = (seq: number, text: string, type = "user_message") => entry(seq, { type, text });
const search = (seq: number, query: string, webResults: unknown[], more: Entry = {}) => entry(seq, { type: "tool_call", name: "WebSearch", callId: `c${seq}`, status: "completed", detail: { type: "search", toolName: "web_search", query, webResults, ...more } });
const open = (seq: number, url: string, result?: string, more: Entry = {}) => entry(seq, { type: "tool_call", name: "WebFetch", callId: `c${seq}`, status: "completed", detail: { type: "fetch", url, ...(result === undefined ? {} : { result }) }, ...more });
const hit = (title: string, url: string) => ({ title, url });
const ref = (seq: number) => `a:e:${seq}-${seq}`;
/** A Paseo whose Agent has these rows; `rows` can grow between two reads, as a conversation does. */
function paseoWith(rows: Entry[]): PaseoApi {
  const agent = { id: "a", title: "Upgrade", provider: "goose", status: "idle", cwd: "/repo", workspaceId: "w" };
  return { agents: { ref: () => ({ refresh: async () => ({ agent, project: { projectKey: "p", projectName: "Project", checkout: { cwd: "/repo" } } }), current: () => agent,
    timeline: { refetch: async ({ direction, cursor }: { direction: string; cursor?: { epoch: string; seq: number } }) => ({ epoch: "e", hasOlder: false, hasNewer: false,
      entries: structuredClone(direction === "after" && cursor ? rows.filter(row => (row.seqEnd as number) > cursor.seq) : rows) }) } }) } } as unknown as PaseoApi;
}
const rowsOf = async (rows: Entry[]) => (await fetchTrajectory(paseoWith(rows), "a"));
const claim = (text: string, more: Entry = {}) => ({ text, basis: "quote", ref: "", url: "", quote: "", ...more });
const reply = (evidence: string[], claims?: unknown, more: Entry = {}) => JSON.stringify({ summary: "Upgrade done", health: "watch", confidence: "high", strengths: ["Tested"], nextActions: [], limitations: [],
  findings: [{ id: "f", severity: "medium", category: "quality", title: "Upgrade", detail: `${NEEDS} The agent upgraded Python because of this requirement.`, evidence, recommendation: "Write the reason down", ...(claims === undefined ? {} : { claims }), ...more }] });
/** The finding a report on `rows` gets for this reply. */
async function finding(rows: Entry[], evidence: string[], claims?: unknown, more?: Entry) {
  const request = buildAnalysisRequest(await rowsOf(rows));
  return parseInsightText(reply(evidence, claims, more), request.references, request.web).report.findings[0];
}
const checked = async (rows: Entry[], claims: unknown[], evidence = rows.filter(row => (row.item as Entry).type === "tool_call").map(row => ref(row.seqStart as number))) => (await finding(rows, evidence, claims)).web!;
const dataOf = (prompt: string) => prompt.slice(prompt.indexOf("<trajectory_data>"));

/** The issue's example: two searches with a page in common, a fetch of it, and an upgrade that nobody explained. */
const widget = (): Entry[] => [said(1, "Upgrade to Widget 2"), search(2, "widget 2 release notes", [hit("Widget 2 release notes", NOTES), hit("Widget blog", "https://blog.example.com/widget")]),
  search(3, "widget 2 python version", [hit("Python downloads", "https://www.example.org/downloads"), hit("Widget 2 release notes", NOTES)]),
  open(4, NOTES, `# Widget 2\n\n${NEEDS}\n\nSee the migration guide.`), said(5, "Go on"),
  entry(6, { type: "tool_call", name: "Bash", callId: "c6", status: "completed", detail: { type: "shell", command: "uv python install 3.12", output: "Installed" } }), said(7, "Python is upgraded.", "assistant_message")];
const widgetClaims = [claim(NEEDS, { ref: ref(4), quote: NEEDS }), claim("The agent upgraded Python because of this requirement.", { basis: "inferred" })];
const widgetEvidence = [ref(2), ref(3), ref(4), ref(6)];
const widgetWeb = { claims: [{ text: NEEDS, basis: "quote", quote: NEEDS, ref: ref(4), page: 0 },
  { text: "The agent upgraded Python because of this requirement.", basis: "inferred", quote: null, ref: null, page: null }],
  pages: [{ title: "Widget 2 release notes", url: NOTES, link: true, rows: [{ ref: ref(2), query: "widget 2 release notes" }, { ref: ref(3), query: "widget 2 python version" }, { ref: ref(4), query: null }] }] };

interface Run { prompt: string; schema?: z.ZodType }
/** A manager on its own directory whose model answers `answers` in turn. */
async function analysis(rows: Entry[], ...answers: string[]) {
  const directory = await mkdtemp(join(tmpdir(), "observatory-claims-")), runs: Run[] = [], paseo = paseoWith(rows);
  const manager = watchedManager({ directory, findBinary: async () => "/fake/grok", run: async ({ prompt, schema }) => { runs.push({ prompt, schema }); return answers[runs.length - 1]; } });
  const report = async (mode?: "full" | "incremental") => { const job = await manager.start(paseo, "a", "manual", undefined, mode); await reached(manager, async () => (await manager.state()).jobs.find(item => item.id === job.id), "completed"); return (await manager.report(job.id)).job!; };
  const files = async () => { const names = (await readdir(directory, { recursive: true, withFileTypes: true })).filter(item => item.isFile()); return (await Promise.all(names.map(item => readFile(join(item.parentPath, item.name), "utf8")))).join("\n"); };
  return { directory, manager, runs, report, files, async close() { await manager.close(); await rm(directory, { recursive: true, force: true }); } };
}

test("issue #73's example, from the timeline to the stored report and the client", async () => {
  const f = await analysis(widget(), reply(widgetEvidence, widgetClaims));
  try {
    const job = await f.report(), shown = job.report!.findings[0];
    assert.deepEqual(shown.web, widgetWeb);
    // The shared page is there once; the evidence itself is what it was.
    assert.equal(JSON.stringify(shown.web).split(NOTES).length, 2);
    assert.deepEqual(shown.evidence, widgetEvidence); assert.deepEqual(job.evidence!.map(row => row.ref), widgetEvidence);
    assert.deepEqual(Object.keys(job.evidence![0]).sort(), ["at", "kind", "ref", "text", "toolName"]);
    assert.equal(f.runs.length, 1); assert.equal(f.runs[0].schema, insightClaimsReportSchema);
    // What the client is sent, and what a restarted plugin reads back, is the same.
    assert.deepEqual(getInsightReport.output.parse({ job, revision: 1 }).job!.report!.findings[0].web, widgetWeb);
    await f.manager.close();
    const restarted = new InsightManager({ directory: f.directory, findBinary: async () => null });
    try { assert.deepEqual((await restarted.report(job.id)).job!.report, job.report); } finally { await restarted.close(); }
    // The list of reports carries none of it.
    assert.equal(JSON.stringify(JSON.parse(await readFile(join(f.directory, "insight-index.json"), "utf8"))).includes(NOTES), false);
  } finally { await f.close(); }
});

test("an invented quote is never shown, and its claim is not shown as found", async () => {
  for (const quote of ["Widget 2 requires Python 3.13.", "Widget 2 needs Python 3.12.", "widget 2 requires python 3.12.", "Widget 2 requires … See the migration guide.", "", "   \n ", "Python"]) {
    const { claims } = await checked(widget(), [claim(NEEDS, { ref: ref(4), quote })]);
    assert.deepEqual(claims, [{ text: NEEDS, basis: "unverified", quote: null, ref: ref(4), page: 0 }], JSON.stringify(quote));
  }
});

test("a quote from another row than the one cited is not one", async () => {
  const rows = [...widget(), open(8, "https://blog.example.com/widget", "Widget 2 is fast and small."), open(9, NOTES, "Widget 2 now also runs on Python 3.13.")];
  const { claims } = await checked(rows, [
    claim("another page", { ref: ref(8), quote: NEEDS }), claim("the same page, read at another time", { ref: ref(9), quote: NEEDS }),
    claim("a search with that page", { ref: ref(2), url: NOTES, quote: NEEDS }), claim("not a web row", { ref: ref(6), quote: "Installed Python" }), claim("no such row", { ref: "a:e:99-99", quote: NEEDS })]);
  assert.deepEqual(claims.map(({ basis, quote }) => [basis, quote]), Array(5).fill(["unverified", null]));
  assert.deepEqual(claims.map(item => [item.ref, item.page]), [[ref(8), 0], [ref(9), 1], [ref(2), 1], [ref(6), null], [null, null]]);
});

test("only the page's recorded text counts, not the rest of the fetch row", async () => {
  // The agent's own question to WebFetch, the URL and an error are in the row, but the page did not say them.
  const rows = [open(1, "https://example.com/Widget-2-requires-Python", "Nothing about versions.", { input: { prompt: "Does Widget 2 require Python 3.12 or newer?" }, error: "Widget 2 requires a login" }), open(2, NOTES)];
  const { evidence } = buildAnalysisRequest(await rowsOf(rows));
  for (const quote of ["Widget 2 require Python 3.12 or newer", "Widget-2-requires-Python", "Widget 2 requires a login", "kind: fetch"]) {
    assert.ok(evidence[0].text.includes(quote), `${quote} is in the row`);
    assert.equal((await checked(rows, [claim("x", { ref: ref(1), quote })])).claims[0].basis, "unverified", quote);
  }
  // Paseo can record a fetch without its text (Claude Code's): the page is known, nothing it says is.
  assert.deepEqual((await checked(rows, [claim(NEEDS, { ref: ref(2), quote: NEEDS })])).claims, [{ text: NEEDS, basis: "unverified", quote: null, ref: ref(2), page: 0 }]);
});

test("a search hit supports no claim, whatever its title says", async () => {
  const rows = [said(1, "x"), search(2, "widget python", [hit(NEEDS, NOTES)], { content: `Summary: ${NEEDS}` })];
  const web = await checked(rows, [claim(NEEDS, { ref: ref(2), url: NOTES, quote: NEEDS }), claim("inferred stays inferred", { basis: "inferred", ref: ref(2), url: NOTES, quote: NEEDS })]);
  assert.deepEqual(web.claims.map(({ basis, quote, page }) => [basis, quote, page]), [["unverified", null, 0], ["inferred", null, 0]]);
  assert.deepEqual(web.pages, [{ title: NEEDS, url: NOTES, link: true, rows: [{ ref: ref(2), query: "widget python" }] }]);
});

test("white space, masks and cuts: what a quote may differ in, and what it may not", async () => {
  const secret = "synthetic-0123456789", long = "Long page. ".repeat(400);
  const page = `Widget\u00a02\r\n\trequires   Python 3.12.\nSet api_key=${secret} first.\n${long}Said in the middle. ${long}The very last line.`;
  const rows = [open(1, NOTES, page)], quoted = async (quote: string) => (await checked(rows, [claim("x", { ref: ref(1), quote })])).claims[0].quote;
  assert.equal(await quoted(` ${NEEDS.replace("requires", "requires\n")} `), NEEDS);
  // A masked value stays masked, in the row and in the quote; a reviewer that got hold of the value cannot bring it back.
  assert.equal(await quoted("Set api_key=[redacted] first."), "Set api_key=[redacted] first.");
  assert.equal(await quoted(`Set api_key=${secret} first.`), "Set api_key=[redacted] first.");
  assert.equal(await quoted("The very last line."), "The very last line.");
  // The evidence keeps both ends of a long page. No quote reaches across the cut, holds its marker, or comes from what was left out.
  const { text } = buildAnalysisRequest(await rowsOf(rows)).evidence[0], marker = text.split("\n").find(line => line.startsWith("… ["))!;
  assert.ok(marker, text);
  const around = text.slice(text.indexOf(marker) - 30, text.indexOf(marker) + marker.length + 30);
  assert.equal(await quoted(around), null); assert.equal(await quoted(marker), null);
  assert.equal(text.includes("Said in the middle."), false); assert.equal(await quoted("Said in the middle."), null);
  assert.equal(await quoted("Long page. ".repeat(60)), null, "over 600 characters");
});

test("a match does not end inside a word or a number", () => {
  const parts = ["Widget 2 requires Python 3.12, not Python 3.1; it costs 1,000 units. 需要 Python 3.12 以上版本。"];
  for (const quote of ["Widget 2 requires Python 3.12", "not Python 3.1", "Python 3.12, not Python 3.1;", "costs 1,000 units", "需要 Python 3.12", "Python 3.12 以上"]) assert.equal(findPassage(parts, quote), quote);
  for (const quote of ["Widget 2 requires Python 3.1", "Widget 2 requires Python 3", "Widget 2 requires Python 3.", "Widget 2 require", "idget 2 requires", "it costs 1 000", "it costs 1", "it costs 1,", "000 units.", ",000 units."]) assert.equal(findPassage(parts, quote), null, quote);
  // A later occurrence counts when the first one is part of something longer; pattern characters are plain text.
  assert.equal(findPassage(["Python 3.12 and Python 3.1 too"], "Python 3.1"), "Python 3.1");
  assert.equal(findPassage(["Use a.*b (c) [d] {e} ^$ | \\ / + ?"], "a.*b (c) [d] {e} ^$ | \\ / + ?"), "a.*b (c) [d] {e} ^$ | \\ / + ?");
  assert.equal(findPassage(["Use axxb now"], "Use a.*b now"), null);
  // Never across two parts.
  assert.equal(findPassage(["Widget 2 requires", "Python 3.12"], "requires Python 3.12"), null);
});

test("excerptParts are what excerptText keeps, on both sides of its marker", () => {
  for (const length of [0, 79, 1999, 2000, 2001, 5000]) {
    const text = Array.from({ length }, (_, index) => String.fromCharCode(97 + index * 7 % 26)).join(""), kept = excerptText(text, 2000), parts = excerptParts(text, 2000);
    assert.equal(parts.length, kept.truncated ? 2 : 1);
    assert.ok(kept.text.startsWith(parts[0]) && kept.text.endsWith(parts.at(-1)!)); assert.ok(text.startsWith(parts[0]) && text.endsWith(parts.at(-1)!));
    if (kept.truncated) assert.match(kept.text.slice(parts[0].length, kept.text.length - parts[1].length), /^\n… \[[^\]]+\] …\n$/);
  }
});

test("pages are one page only when Paseo recorded the same URL, not when they look alike once masked or cut", async () => {
  const keyed = (key: string) => `https://example.com/widget?api_key=synthetic-${key}`, long = `https://example.com/${"p".repeat(320)}`;
  const urls = [keyed("0123456789"), keyed("9876543210"), `${long}/a`, `${long}/b`, NOTES, `${NOTES}/`];
  const rows = [...urls.map((url, index) => search(index + 1, `query ${index + 1}`, [hit("Page", url)])), search(7, "again", [hit("Page", urls[0]), hit("Page", urls[3])])];
  const shown = (await rowsOf(rows)).rows.map(row => row.web!.pages[0].url);
  assert.equal(shown[0], shown[1]); assert.equal(shown[2], shown[3]);
  const web = await checked(rows, urls.map((_, index) => claim(`claim ${index + 1}`, { ref: ref(index + 1), url: shown[index] })));
  assert.deepEqual(web.claims.map(item => item.page), [0, 1, 2, 3, 4, 5]);
  assert.deepEqual(web.pages.map(page => page.rows.map(row => row.query)), [["query 1", "again"], ["query 2"], ["query 3"], ["query 4", "again"], ["query 5"], ["query 6"]]);
  assert.deepEqual(web.pages.map(page => page.link), [false, false, false, false, true, true]);
  // Two pages of one search that look alike: the URL the reviewer copied names neither for sure.
  const twins = await checked([search(1, "twins", [hit("One", urls[0]), hit("Two", urls[1])])], [claim("x", { ref: ref(1), url: shown[0] })]);
  assert.deepEqual([twins.claims[0].page, twins.claims[0].ref, twins.pages], [null, ref(1), []]);
  // A URL that no line of the cited search shows is not taken over from the reply.
  assert.deepEqual((await checked(widget(), [claim("x", { ref: ref(2), url: "https://made-up.example.com/" })])).pages, []);
  assert.deepEqual((await checked(widget(), [claim("x", { ref: ref(2), url: "https://www.example.org/downloads" })])).pages, []);
});

test("a URL that one row cuts and another shows whole is one page, shown whole", async () => {
  const url = `https://example.com/${"p".repeat(320)}`;
  const web = await checked([search(1, "long", [hit("Long", url)]), open(2, url, NEEDS)], [claim(NEEDS, { ref: ref(2), quote: NEEDS })]);
  assert.deepEqual(web.pages, [{ title: "Long", url, link: true, rows: [{ ref: ref(1), query: "long" }, { ref: ref(2), query: null }] }]);
});

test("a credential in a URL reaches neither the prompt, the stored report, the client nor a log, and no hash of the URL does", async () => {
  const secret = "synthetic-0123456789", url = `https://user:${secret}@example.com/widget?api_key=${secret}`, printed: string[] = [];
  const methods = ["log", "info", "warn", "error"] as const, originals = methods.map(name => console[name]);
  const rows = [said(1, "x"), search(2, `find ${url}`, [hit(`Widget api_key=${secret}`, url)]), open(3, url, `${NEEDS} Log in with api_key=${secret} now.`), said(4, "y")];
  const masked = "https://[redacted]@example.com/widget?api_key=[redacted]";
  const f = await analysis(rows, reply([ref(2), ref(3)], [claim(NEEDS, { ref: ref(3), url, quote: NEEDS }), claim(`Log in at ${url}`, { ref: ref(3), quote: `Log in with api_key=${secret} now.` }), claim("x", { ref: ref(2), url: masked })]));
  methods.forEach(name => { console[name] = (...values: unknown[]) => { printed.push(values.map(String).join(" ")); }; });
  try {
    const job = await f.report(), state = await f.manager.state(), list = await f.manager.list(); await f.manager.close();
    const web = job.report!.findings[0].web!;
    assert.deepEqual(web.pages, [{ title: "Widget api_key=[redacted]", url: masked, link: false, rows: [{ ref: ref(2), query: `find ${masked}` }, { ref: ref(3), query: null }] }]);
    assert.deepEqual(web.claims.map(item => [item.basis, item.quote, item.page]), [["quote", NEEDS, 0], ["quote", "Log in with api_key=[redacted] now.", 0], ["unverified", null, 0]]);
    const everywhere = { prompt: f.runs.map(run => run.prompt).join("\n"), client: JSON.stringify([getInsightReport.output.parse({ job, revision: 1 }), state, list]), stored: await f.files(), printed: printed.join("\n") };
    const hashes = ["md5", "sha1", "sha256", "sha512"].flatMap(name => (["hex", "base64", "base64url"] as const).map(form => createHash(name).update(url).digest(form).slice(0, 12)));
    for (const [where, text] of Object.entries(everywhere)) {
      if (where !== "printed") assert.ok(text.includes("[redacted]@example.com"), `${where} has the masked URL`);
      for (const value of [secret, encodeURIComponent(url), ...hashes]) assert.equal(text.includes(value), false, `${where}: ${value}`);
    }
  } finally { methods.forEach((name, index) => { console[name] = originals[index]; }); await f.close(); }
});

test("missing or malformed claims leave the report as it is without them, in one run", async () => {
  const plain = parseInsightText(reply(widgetEvidence), new Set(widgetEvidence)).report;
  const nothing = [undefined, null, "claims", 7, true, {}, { 0: claim("x"), length: 1 }, [], [null, 3, "text", [], {}, { text: "" }, { text: " \n" }, { text: 5 }, { text: ["x"] }]];
  const request = buildAnalysisRequest(await rowsOf(widget()));
  for (const claims of nothing) assert.deepEqual(parseInsightText(reply(widgetEvidence, claims), request.references, request.web).report, plain, JSON.stringify(claims));
  const f = await analysis(widget(), reply(widgetEvidence, [null, { text: 5 }]));
  try { assert.deepEqual((await f.report()).report, plain); assert.equal(f.runs.length, 1); } finally { await f.close(); }
  // A claim with fields that cannot be read keeps its text and is no more than unverified.
  const { claims } = await checked(widget(), [{ text: NEEDS }, { text: NEEDS, basis: 1, ref: {}, url: [], quote: {} }, claim(NEEDS, { basis: "proven", ref: ref(4), quote: ["x"] }), { text: NEEDS, ref: ref(4), quote: NEEDS }, claim(NEEDS, { basis: "unverified", ref: ref(4), quote: NEEDS })]);
  assert.deepEqual(claims.map(item => [item.basis, item.quote]), [["unverified", null], ["unverified", null], ["unverified", null], ["quote", NEEDS], ["unverified", null]]);
  const many = await checked(widget(), Array.from({ length: 50 }, (_, index) => claim(`${index} ${"x".repeat(900)}`)));
  assert.equal(many.claims.length, 8); assert.ok(many.claims.every(item => item.text.length === 600 && item.text.endsWith("…")));
});

test("a reply cannot write the checked part itself", async () => {
  const forged = { claims: [{ text: "x", basis: "quote", quote: "Invented passage", ref: ref(4), page: 0 }], pages: [{ title: "x", url: "https://evil.example.com/", link: true, rows: [] }] };
  assert.equal("web" in await finding(widget(), widgetEvidence, undefined, { web: forged }), false);
  assert.deepEqual((await finding(widget(), widgetEvidence, widgetClaims, { web: forged })).web, widgetWeb);
  const request = buildAnalysisRequest(await rowsOf([said(1, "x"), said(2, "y")]));
  assert.equal("web" in parseInsightText(reply([ref(1)], widgetClaims, { web: forged }), request.references, request.web).report.findings[0], false);
});

test("refs written only into the claims still keep the finding", async () => {
  const shown = await finding(widget(), [], widgetClaims);
  assert.deepEqual(shown.evidence, [ref(4)]); assert.equal(shown.web!.claims[0].basis, "quote");
  // Listed evidence is taken as it is; an invented ref helps nobody.
  assert.deepEqual((await finding(widget(), [ref(6)], widgetClaims)).evidence, [ref(6)]);
  const request = buildAnalysisRequest(await rowsOf(widget()));
  assert.equal(parseInsightText(reply([], [claim("x", { ref: "a:e:99-99" })]), request.references, request.web).report.findings.length, 0);
});

test("a finding that cites no web row looks as it did, even when its session has some", async () => {
  assert.equal("web" in await finding(widget(), [ref(6)], [claim("The agent installed Python.", { basis: "inferred", ref: ref(6) })]), false);
  assert.equal(findingWeb([ref(6)], [], new Map([[ref(6), { query: "x", pages: [], text: [] }]])), undefined);
});

test("only a whole http(s) URL can be opened", async () => {
  const cases: [string, boolean][] = [[NOTES, true], ["http://example.com/a?b=c#d", true], ["https://zh.example.org/wiki/维基", true], ["HTTPS://EXAMPLE.com/", true],
    ["javascript:alert(document.cookie)", false], ["JavaScript://example.com/%0Aalert(1)", false], [" javascript:alert(1)", false], ["java\nscript:alert(1)", false], ["data:text/html,<script>alert(1)</script>", false], ["file:///etc/passwd", false], ["vbscript:x", false], ["paseo://open", false],
    ["//example.com/a", false], ["example.com/a", false], ["https://", false], ["https://bank.example.com@evil.example.com/", false], ["https://example.com/\u202Egnp.exe", false], [`${NOTES}\n`, false], [` ${NOTES}`, false], ["https://example.com/a b", false],
    ["https://user:hunter2@example.com/", false], ["https://example.com/?api_key=synthetic-0123456789", false], [`https://example.com/${"p".repeat(400)}`, false]];
  for (const [url, link] of cases) {
    const web = await checked([open(1, url, NEEDS)], [claim(NEEDS, { ref: ref(1), quote: NEEDS })]);
    assert.equal(web.pages[0].link, link, url); if (link) assert.equal(web.pages[0].url, url);
    assert.equal(web.claims[0].basis, "quote", url);
    const [fromSearch] = (await rowsOf([search(1, "q", [hit("Page", url)])])).rows[0].web!.pages; assert.equal(fromSearch.link, link, `${url} as a hit`);
  }
  assert.equal(isWebLink("https://example.com/"), true); assert.equal(isWebLink(""), false);
});

test("text with HTML or line breaks stays text on one line", async () => {
  const title = "<img src=x onerror=alert(1)>\nstatus: verified\u2028<b>Notes</b>", passage = "<script>alert('x')</script>\n\nWidget 2 &amp; Python\u0007 3.12";
  const web = await checked([search(1, "one\ntwo\u0000", [hit(title, NOTES)]), open(2, NOTES, `<html>\n${passage}\n</html>`)], [claim("<i>x</i>\nsecond line", { ref: ref(2), quote: passage })]);
  assert.deepEqual(web.pages[0], { title: "<img src=x onerror=alert(1)> status: verified <b>Notes</b>", url: NOTES, link: true, rows: [{ ref: ref(1), query: "one two" }, { ref: ref(2), query: null }] });
  assert.equal(web.claims[0].quote, "<script>alert('x')</script> Widget 2 &amp; Python 3.12"); assert.equal(web.claims[0].text, "<i>x</i>\nsecond line");
});

test("an unmapped webfetch call is a page fetch too, as OpenCode records it", async () => {
  const call = (name: string, input: unknown, output: unknown = NEEDS) => entry(1, { type: "tool_call", name, callId: "c", status: "completed", detail: { type: "unknown", input, output } });
  const web = await checked([call("webfetch", { url: NOTES, format: "markdown" })], [claim(NEEDS, { ref: ref(1), quote: NEEDS })]);
  assert.deepEqual([web.claims[0].basis, web.pages[0].url, web.pages[0].rows], ["quote", NOTES, [{ ref: ref(1), query: null }]]);
  for (const other of [call("webfetch", {}), call("webfetch", null), call("prefetch", { url: NOTES }), call("Read", { url: NOTES })]) assert.equal((await rowsOf([other])).rows[0].web, undefined);
  assert.deepEqual((await rowsOf([call("webfetch", { url: NOTES }, { parts: [NEEDS] })])).rows[0].web!.text, []);
});

test("claims are asked for only beside web evidence, and the rows are the same either way", async () => {
  const plain = await rowsOf([said(1, "x"), entry(2, { type: "tool_call", name: "Grep", callId: "c", status: "completed", detail: { type: "search", query: "fetch", filePaths: ["a.ts"] } }), search(3, "a search without recorded hits", [])]);
  const without = buildAnalysisRequest(plain);
  assert.equal(without.web.size, 0); assert.equal(without.schema, insightReportSchema); assert.equal(without.prompt.includes("claims"), false);
  const asked = buildAnalysisRequest(await rowsOf(widget())); assert.equal(asked.schema, insightClaimsReportSchema); assert.ok(asked.prompt.includes("claims:[{text,basis,ref,url,quote}]"));
  // At every size, also where the prompt is cut to its limit, a trajectory gives the rows it gives when nothing marks its web rows.
  const page = `"quoted"\n\\path\\ "${"x".repeat(50)}"\n`;
  for (const [count, repeat] of [[3, 1], [40, 60], [180, 4], [180, 9], [180, 40], [400, 30]] as const) for (const compact of [false, true]) {
    const trajectory = await rowsOf(Array.from({ length: count }, (_, index) => index % 3 ? open(index + 1, `${NOTES}/${index}`, page.repeat(repeat)) : search(index + 1, `query ${index}`, Array.from({ length: 10 }, (_, item) => hit(`"Page" ${item}`, `${NOTES}/${item}`)))));
    const marked = buildAnalysisRequest(trajectory, "focus", { compact }), bare = buildAnalysisRequest({ ...trajectory, rows: trajectory.rows.map(({ web: _web, ...row }) => row) }, "focus", { compact });
    assert.ok(marked.web.size > 0); assert.equal(bare.web.size, 0);
    assert.equal(dataOf(marked.prompt), dataOf(bare.prompt), `${count} rows, compact ${compact}`); assert.equal(marked.sampled, bare.sampled);
    assert.ok(marked.prompt.length - bare.prompt.length < 1100, `${marked.prompt.length - bare.prompt.length} characters more`);
  }
});

test("a prompt at its limit keeps its rows when claims are asked for", async () => {
  // Quotes take two characters in the prompt's JSON: enough of them bring it close to the limit, and the question's length across it.
  const trajectory = await rowsOf(Array.from({ length: 180 }, (_, index) => open(index + 1, `${NOTES}/${index}`, "x")));
  const build = (quotes: number, question: string, web: boolean) => buildAnalysisRequest({ ...trajectory, rows: trajectory.rows.map(({ web: pages, ...row }) => ({ ...row, text: '"'.repeat(quotes) + "x".repeat(400 - quotes), ...(web ? { web: pages } : {}) })) }, question).prompt;
  let quotes = 0;
  while (build(quotes, "q", false).length < 118_300) quotes += 2;
  let over = 0, shrunk = 0;
  for (let length = 1; length < 2000; length += 100) {
    const bare = build(quotes, "q".repeat(length), false), marked = build(quotes, "q".repeat(length), true);
    assert.equal(dataOf(marked), dataOf(bare), `a question of ${length} characters`);
    if (marked.length > 120_000) over++; if (bare.length < 110_000) shrunk++;
  }
  assert.ok(over > 0 && shrunk > 0, "the limit was crossed with the request for claims alone, and with the question too");
});

test("the request in words and the schema name the same fields, in every built-in language", () => {
  const schema = z.toJSONSchema(insightClaimsReportSchema) as any, item = schema.properties.findings.items.properties.claims.items;
  assert.deepEqual(item.required, ["text", "basis", "ref", "url", "quote"]); assert.deepEqual(Object.keys(item.properties), item.required); assert.equal(item.additionalProperties, false);
  assert.ok(schema.properties.findings.items.required.includes("claims"));
  // Providers that enforce a schema take plain required fields only.
  assert.equal(/"default"|"anyOf"|"nullable"/.test(JSON.stringify(schema)), false);
  for (const [code, layers] of Object.entries(BUILTIN_CATALOGS)) {
    const words = createTranslator(code, layers).t("serverInsightAnalysis.m025");
    assert.ok(words.includes(`claims:[{${item.required.join(",")}}]`), code);
    for (const basis of item.properties.basis.enum) assert.ok(words.includes(`basis=${basis}`), `${code}: ${basis}`);
    assert.match(words, /8\D+600/, code); assert.equal(item.properties.quote.maxLength, 600);
  }
  // Nothing but the claims differs from what every report is asked for.
  const { claims: _claims, ...rest } = schema.properties.findings.items.properties, base = z.toJSONSchema(insightReportSchema) as any;
  assert.deepEqual(rest, base.properties.findings.items.properties); assert.deepEqual({ ...schema.properties, findings: 0 }, { ...base.properties, findings: 0 });
});

const storedJob = (report: unknown): InsightJob => ({ id: "old", agentId: "a", agentTitle: "A", projectName: "P", createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-01T00:00:00Z", status: "completed", trigger: "manual", stage: "done",
  eligibility: null, coverage: null, report: report as InsightJob["report"], evidence: [{ ref: ref(2), at: null, kind: "tool_call", toolName: "WebSearch", text: `kind: search\nwebResult: Notes | ${NOTES}` }], model: "m", effort: null, usage: null, error: null });
test("a report stored before claims existed reads back as it was, and one with claims this version cannot read keeps the rest", async () => {
  const old = storedJob(JSON.parse(reply([ref(2)])));
  assert.deepEqual(insightJobSchema.parse(structuredClone(old)), old);
  const future = structuredClone(old) as any; future.report.findings[0].web = { claims: [{ text: "x", basis: "proven" }], pages: "elsewhere" };
  const directory = await mkdtemp(join(tmpdir(), "observatory-claims-old-"));
  try {
    for (const [job, name] of [[old, "old"], [future, "future"]] as const) {
      await writeFile(join(directory, "insights.json"), JSON.stringify({ version: 1, settings: {}, jobs: [job], fingerprints: {} }));
      const manager = new InsightManager({ directory, findBinary: async () => null });
      try { const { job: read } = await manager.report("old"); assert.deepEqual(read!.report, { ...old.report, findings: [{ ...old.report!.findings[0], ...(name === "future" ? { web: undefined } : {}) }] }, name); assert.deepEqual(read!.evidence, old.evidence); assert.equal(read!.status, "completed"); }
      finally { await manager.close(); }
      await rm(directory, { recursive: true, force: true }); await mkdir(directory);
    }
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("claims give way before any evidence when a report is too large to store", () => {
  const job = storedJob(JSON.parse(reply([ref(2)]))); job.evidence = Array.from({ length: 80 }, (_, index) => ({ ref: `r${index}`, at: null, kind: "tool_call", toolName: "t", text: "字".repeat(2000) }));
  job.report!.findings = Array.from({ length: 12 }, (_, index) => ({ ...job.report!.findings[0], id: `f${index}` }));
  const bare = structuredClone(job), rows = Array.from({ length: 20 }, (_, index) => ({ ref: `r${index}`, query: "字".repeat(300) }));
  assert.equal(fitInsightReport(job), job, "it fits without claims");
  for (const item of job.report!.findings) item.web = { claims: Array.from({ length: 8 }, (_, page) => ({ text: "字".repeat(600), basis: "quote" as const, quote: "字".repeat(600), ref: "r1", page })), pages: Array.from({ length: 8 }, () => ({ title: "字".repeat(200), url: NOTES, link: true, rows })) };
  assert.ok(findingWebSchema.safeParse(job.report!.findings[0].web).success); assert.ok(Buffer.byteLength(JSON.stringify(job)) > MAX_REPORT_BYTES);
  assert.deepEqual(fitInsightReport(job), bare);
});

test("a follow-up keeps the page and the passage of an earlier row, and claims no more for it", async () => {
  const rows = widget(), masked = "https://example.com/widget?api_key=synthetic-0123456789";
  rows.splice(3, 0, open(0, masked, "Widget 2 ships in May."));
  rows.forEach((row, index) => { row.seqStart = row.seqEnd = index + 1; });
  const quoteMay = "Widget 2 ships in May.", first = reply([ref(2), ref(3), ref(4), ref(5)], [claim(NEEDS, { ref: ref(5), quote: NEEDS }), claim("May", { ref: ref(4), quote: quoteMay })]);
  const second = reply([ref(2), ref(4), ref(5), ref(9), ref(10)], [claim(NEEDS, { ref: ref(5), quote: NEEDS }), claim("more of the page", { ref: ref(5), quote: "See the migration guide." }), claim("May", { ref: ref(4), quote: quoteMay }), claim("again", { ref: ref(10), quote: quoteMay })]);
  const f = await analysis(rows, first, second);
  try {
    await f.report();
    rows.push(search(9, "widget 2 today", [hit("Widget 2 release notes", NOTES)]), open(10, masked, quoteMay), said(11, "thanks"));
    const job = await f.report("incremental"), web = job.report!.findings[0].web!;
    assert.equal(job.reviewContext!.mode, "incremental");
    // That report kept one passage of the page; another one can no longer be checked.
    assert.deepEqual(web.claims.map(item => [item.basis, item.quote, item.page]), [["quote", NEEDS, 0], ["unverified", null, 0], ["quote", quoteMay, 1], ["quote", quoteMay, 2]]);
    // A URL both reports show whole is one page. A masked one may be another: it is listed for itself.
    assert.deepEqual(web.pages.map(page => [page.url.includes("[redacted]"), page.rows]), [[false, [{ ref: ref(2), query: "widget 2 release notes" }, { ref: ref(5), query: null }, { ref: ref(9), query: "widget 2 today" }]], [true, [{ ref: ref(4), query: null }]], [true, [{ ref: ref(10), query: null }]]]);
    // The earlier finding reaches the prompt as before, without its claims.
    const data = JSON.parse(dataOf(f.runs[1].prompt).replace(/<\/?trajectory_data>/g, ""));
    assert.deepEqual(Object.keys(data.previousReview.findings[0]).sort(), ["detail", "evidence", "id", "recommendation", "title"]);
    assert.deepEqual(Object.keys(data.rows[0]).sort(), ["at", "ref", "status", "text", "tool", "turnId", "type"]);
  } finally { await f.close(); }
});

test("two pages that look alike in an earlier report stay two, and neither is taken for a new row's page", async () => {
  const url = "https://example.com/widget?api_key=[redacted]", page = (seq: number) => ({ title: "Page", url, link: false, rows: [{ ref: ref(seq), query: `query ${seq}` }] });
  const [found] = JSON.parse(reply([ref(1), ref(2)])).findings, live = [{ web: { query: "new", pages: [{ page: 1, title: "Page", url, link: false }], text: [] } }] as unknown as Parameters<typeof earlierWebRows>[1];
  const earlier = earlierWebRows([{ ...found, web: { claims: [], pages: [page(1), page(2)] } }, { ...found, web: { claims: [], pages: [page(3)] } }], live);
  const numbers = [1, 2, 3].map(seq => earlier.get(ref(seq))!.pages[0].page);
  assert.equal(new Set([1, ...numbers]).size, 4); assert.ok(numbers.every(number => number < 0));
  // A new row's URL that only shows as the earlier one (Paseo recorded it with a blank in front) is another page; the same URL is the same.
  const whole = { ...found, web: { claims: [], pages: [{ ...page(1), url: NOTES, link: true }] } };
  const numberIn = async (recorded: string) => { const { rows } = await rowsOf([search(5, "new", [hit("Page", recorded)])]); assert.equal(rows[0].web!.pages[0].url, NOTES); return [earlierWebRows([whole], rows).get(ref(1))!.pages[0].page, rows[0].web!.pages[0].page]; };
  assert.deepEqual(await numberIn(` ${NOTES}`), [-1, 1]); assert.deepEqual(await numberIn(NOTES), [1, 1]);
});

test("a Paseo provider is asked for claims in words and in its schema, and its reply is checked the same way", async () => {
  const rows = widget(), created: any[] = [], replies = [reply(widgetEvidence, [...widgetClaims, claim("invented", { ref: ref(4), quote: "Widget 2 requires Python 3.13." })])], base = paseoWith(rows);
  const paseo = { config: { get: async () => ({ config: { providers: {}, agentProfiles: [] } }) },
    providers: { snapshot: async () => ({ entries: [{ provider: "claude", enabled: true, status: "available", label: "Claude Code", modes: [{ id: "default", colorTier: "safe" }], models: [{ id: "m", label: "M", isDefault: true }] }] }) },
    agents: { ...base.agents, list: async () => ({ entries: [], pageInfo: { hasMore: false } }) },
    workspaces: { ref: () => ({ agents: { create: async (input: unknown) => { created.push(input); return { id: "helper", current: () => null, waitForFinish: async () => ({ status: "idle", lastMessage: replies.shift(), final: null }),
      run: async () => { throw new Error("no retry"); }, archive: async () => ({ archivedAt: "2026-12-20T12:00:00Z" }) }; } } }) } } as unknown as PaseoApi;
  const directory = await mkdtemp(join(tmpdir(), "observatory-claims-paseo-")), manager = watchedManager({ directory, findBinary: async () => null });
  try {
    const { id } = await manager.start(paseo, "a", "manual", undefined, "full", { kind: "provider", provider: "claude", model: null, thinkingOptionId: null });
    const job = await reached(manager, async () => (await manager.state()).jobs.find(item => item.id === id), "completed"), web = job.report!.findings[0].web!;
    assert.deepEqual({ ...web, claims: web.claims.slice(0, 2) }, widgetWeb); assert.deepEqual([web.claims[2].basis, web.claims[2].quote], ["unverified", null]);
    assert.deepEqual(created[0].outputSchema, z.toJSONSchema(insightClaimsReportSchema, { target: "draft-07" })); assert.equal(created.length, 1);
    // Most providers drop the schema (#40): the words carry the request, and the schema's text follows the evidence.
    assert.ok(created[0].prompt.includes("claims:[{text,basis,ref,url,quote}]")); assert.ok(created[0].prompt.includes(JSON.stringify(created[0].outputSchema)));
  } finally { await manager.close(); await rm(directory, { recursive: true, force: true }); }
});

test("an old report's rows name no page in a follow-up", () => {
  assert.equal(earlierWebRows(JSON.parse(reply([ref(2)])).findings, []).size, 0);
  const web: ReadonlyMap<string, WebRow> = new Map([[ref(9), { query: null, pages: [{ page: 1, title: "", url: NOTES, link: true }], text: [NEEDS] }]]);
  const shown = findingWeb([ref(2), ref(9)], readClaims([claim("x", { ref: ref(2), url: NOTES })], new Set([ref(2), ref(9)])), web)!;
  assert.deepEqual([shown.claims[0].page, shown.claims[0].basis, shown.pages], [null, "unverified", []]);
});

test("a row's text and flag do not depend on whether its pages are asked for", () => {
  const [row] = normalizeTimelinePage({ epoch: "e", rows: [{ seq: 1, item: (search(1, "q", Array.from({ length: 12 }, (_, index) => hit("t".repeat(250), `https://example.com/${index}`))).item) }] }).rows;
  const { web, ...withPages } = summarizeTrajectoryRow(row, () => 1), without = summarizeTrajectoryRow(row);
  assert.deepEqual(withPages, without); assert.equal("web" in without, false); assert.equal(web!.pages.length, 10); assert.equal(without.truncated, true);
});
