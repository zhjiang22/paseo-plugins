import type { FindingFeedback, InsightJob, InsightReport } from "./insights";

/**
 * The ids of one report's findings (#98). The model writes them and the schema only asks for a string, so until the server made
 * them unique two findings of a report could have the same id, and with it one feedback entry and one suggestion ref for both.
 * Those reports stay on disk as they are; everything that reads an id asks here.
 */

/** Whether several findings of the report have this id: what is stored under it may then be about any of them. */
export function sharedFindingId(report: Pick<InsightReport, "findings"> | null | undefined, id: string): boolean {
  return (report?.findings ?? []).filter(finding => finding.id === id).length > 1;
}
/** What the user said about the finding with this id; nothing when several have it. */
export function feedbackOn(job: Pick<InsightJob, "report" | "findingFeedback">, id: string): FindingFeedback | undefined {
  return sharedFindingId(job.report, id) ? undefined : job.findingFeedback?.[id];
}
/** All the feedback that is about one finding each, for a copy that somebody else will read beside the report. */
export function certainFeedback(job: Pick<InsightJob, "report" | "findingFeedback">): InsightJob["findingFeedback"] {
  return job.findingFeedback && Object.fromEntries(Object.entries(job.findingFeedback).filter(([id]) => !sharedFindingId(job.report, id)));
}
/**
 * One id per finding, in order, none blank and none twice. A finding keeps its own, without white space around it. When that is
 * blank, or several have it, each of them gets a numbered one: none keeps the id they had in common, so whatever still names
 * that id matches no finding instead of the wrong one. The same findings always get the same ids.
 */
export function uniqueFindingIds(findings: readonly { id: string }[]): string[] {
  const own = findings.map(finding => finding.id.trim()), taken = new Set(own);
  return own.map(id => {
    if (id && own.indexOf(id) === own.lastIndexOf(id)) return id;
    for (let number = 1; ; number++) {
      const suffix = `-${number}`, next = (id || "finding").slice(0, 80 - suffix.length) + suffix;
      if (!taken.has(next)) { taken.add(next); return next; }
    }
  });
}
