import { WEB_CLAIMS, type FindingWeb, type InsightReport } from "../shared/insights";
import { object, string } from "../shared/timeline";
import type { TrajectoryRow, WebRow } from "../shared/trajectory";

/**
 * Web-based claims of a finding (#73). A reviewer names a row and quotes it; what a report then shows is decided here, from
 * the rows' recorded text and pages: a quote is one only when the fetched page's text has it, and rows share a page only when
 * Paseo recorded the exact same URL for both.
 */

/** Whether a URL that is shown whole may be opened: http(s), no user name in front of the host, no blanks or invisible characters. */
export function isWebLink(url: string): boolean {
  if (/[\s\p{C}]/u.test(url)) return false;
  try { const { protocol, username, password } = new URL(url); return /^https?:$/.test(protocol) && !username && !password; }
  catch { return false; }
}

const WORD = String.raw`[\p{Script=Latin}\p{Script=Cyrillic}\p{Script=Greek}\p{N}]`;
const flat = (text: string) => text.replace(/[\s\p{Cc}]+/gu, " ").trim();
/**
 * The passage when one of `parts` has `quote`, else null. A run of white space or control characters counts as one space;
 * everything else must be the same character. `parts` are masked and hold no cut marker, so a quote with a masked value has the
 * mask in it, and none reaches across a cut. A match never ends inside a word or a number: "Python 3.1" is not in "Python 3.12".
 */
export function findPassage(parts: readonly string[], quote: string): string | null {
  const passage = flat(quote), has = (pattern: string) => new RegExp(pattern, "u").test(passage);
  // Shorter ones ("Python", "3.12") are in many texts by chance; longer ones than asked for are no single passage.
  if (passage.length < 8 || passage.length > WEB_CLAIMS.quote) return null;
  const pattern = new RegExp([
    has(`^${WORD}`) ? `(?<!${WORD})` : "", has(String.raw`^[.,]?\p{N}`) ? String.raw`(?<!\p{N}[.,]?)` : "",
    passage.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&"),
    has(`${WORD}$`) ? `(?!${WORD})` : "", has(String.raw`\p{N}[.,]?$`) ? String.raw`(?![.,]?\p{N})` : "",
  ].join(""), "u");
  return parts.some(part => pattern.test(flat(part))) ? passage : null;
}

export interface Claim { text: string; basis: string; ref: string | null; url: string; quote: string }
/** The claims of a reply's finding that can be read; anything else in the field is left out, whatever it is. */
export function readClaims(replied: unknown, references: ReadonlySet<string>): Claim[] {
  return (Array.isArray(replied) ? replied : []).map(object).filter(claim => string(claim.text).trim()).slice(0, WEB_CLAIMS.count).map(claim => {
    const text = string(claim.text).trim(), ref = string(claim.ref);
    return { text: text.length > WEB_CLAIMS.text ? `${text.slice(0, WEB_CLAIMS.text - 1)}…` : text, basis: string(claim.basis),
      ref: references.has(ref) ? ref : null, url: string(claim.url).trim(), quote: string(claim.quote) };
  });
}

/** What a finding shows of its claims; undefined when it lists none, or when neither it nor they cite a web row. */
export function findingWeb(evidence: readonly string[], claims: readonly Claim[], web: ReadonlyMap<string, WebRow>): FindingWeb | undefined {
  const cited = new Set([...evidence, ...claims.map(claim => claim.ref)]), rows = [...web].filter(([ref]) => cited.has(ref));
  if (!claims.length || !rows.length) return undefined;
  const checked = claims.map(({ text, basis, ref, url, quote }) => {
    const row = ref === null ? undefined : web.get(ref), fetched = row?.query === null;
    // Only a fetched page has text; a search hit is a title and a URL, and can support nothing about the page.
    const passage = fetched ? findPassage(row.text, quote) : null;
    // A search's page is named by the URL its line shows. When two of its pages show the same one, neither is meant for sure.
    const named = fetched ? row.pages : row?.pages.filter(page => page.url === url) ?? [];
    // The reviewer can only lower a claim: "quote" is what the server found, never what the reply says.
    const shown: FindingWeb["claims"][number]["basis"] = basis === "inferred" || basis === "unverified" ? basis : passage ? "quote" : "unverified";
    return { text, basis: shown, quote: shown === "unverified" ? null : passage, ref, id: named.length === 1 ? named[0].page : null };
  });
  const ids = [...new Set(checked.flatMap(claim => claim.id ?? []))];
  const pages = ids.map(id => {
    const seen = rows.flatMap(([ref, { query, pages }]) => pages.filter(({ page }) => page === id).map(page => ({ ref, query, page })));
    // One row can show a URL whole that another had to cut.
    const { url, link } = (seen.find(({ page }) => page.link) ?? seen[0]).page;
    return { title: seen.find(({ page }) => page.title)?.page.title ?? "", url, link, rows: seen.map(({ ref, query }) => ({ ref, query })) };
  });
  return { claims: checked.map(({ id, ...claim }) => ({ ...claim, page: id === null ? null : ids.indexOf(id) })), pages };
}

/**
 * The web rows of the last report that a follow-up gives the model again. That report kept the pages its claims name and the
 * passages it had found, not a page's text or an unmasked URL. So a claim can only repeat one of those passages, and a page is
 * taken for one of the new `rows`' pages only when both show the URL whole; the numbers given here are negative, new ones never are.
 */
export function earlierWebRows(findings: InsightReport["findings"], rows: readonly TrajectoryRow[]): Map<string, WebRow> {
  const whole = new Map(rows.flatMap(row => row.web?.pages ?? []).filter(page => page.link).map(page => [page.url, page.page]));
  const earlier = new Map<string, WebRow>();
  let last = 0;
  for (const { web } of findings) for (const { title, url, link, rows: on } of web?.pages ?? []) {
    const page = link ? whole.get(url) ?? --last : --last;
    if (link) whole.set(url, page);
    for (const { ref, query } of on) {
      const row = earlier.get(ref) ?? { query, pages: [], text: [] };
      if (!row.pages.some(other => other.page === page)) row.pages.push({ page, title, url, link });
      row.text.push(...web!.claims.flatMap(claim => claim.ref === ref && claim.quote ? [claim.quote] : []));
      earlier.set(ref, row);
    }
  }
  return earlier;
}
