import { writtenAt, type InsightJob } from "./insights";

/**
 * When a report was written (#66). Writing a finding's feedback moves the job's `updatedAt`, which put an old report back
 * into the windows and counted it as new, so those read this instead: `writtenAt`, else the capture of the report's source
 * (or its creation, never after `updatedAt`), which precedes the report only by the analysis's run time.
 */
export function reportTime(job: Pick<InsightJob, "completedAt" | "createdAt" | "updatedAt" | "source" | "findingFeedback">): string {
  const written = writtenAt(job, job.findingFeedback);
  if (written !== null) return written;
  const started = job.source?.capturedAt ?? job.createdAt, at = Date.parse(started);
  return Number.isFinite(at) && !(at > Date.parse(job.updatedAt)) ? started : job.updatedAt;
}
