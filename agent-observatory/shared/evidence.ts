import { t } from "./text";
/** Keep both setup and terminal output; never blindly keep only a giant prefix. */
export function excerptText(text: string, limit: number): { text: string; truncated: boolean } {
  const cap = Math.max(0, Math.floor(limit));
  if (text.length <= cap) return { text, truncated: false };
  if (cap < 80) return { text: text.slice(0, Math.ceil(cap * 0.6)) + text.slice(text.length - Math.floor(cap * 0.4)), truncated: true };
  const marker = t("sharedEvidence.m001", { value1: text.length });
  return { text: ends(text, cap - marker.length).join(marker), truncated: true };
}
const ends = (text: string, room: number): [string, string] => { const head = Math.ceil(room * 0.55); return [text.slice(0, head), text.slice(-(room - head))]; };
/** What excerptText keeps of `text` at a limit of 80 or more, without the marker it puts in between: a quote can only come from one of these parts. */
export function excerptParts(text: string, limit: number): string[] {
  return text.length <= limit ? [text] : ends(text, limit - t("sharedEvidence.m001", { value1: text.length }).length);
}
