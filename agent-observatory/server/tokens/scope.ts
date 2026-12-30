import { addTokenCounts, emptyTokenCounts, type TokenSource } from "../../shared/tokens";
import { t } from "../../shared/text";
import type { Scope } from "../caller-access";
import type { StatsDirectory } from "../stats-directory";
import type { StatsDirectoryAgent } from "../stats-types";
import { bucketKey, emptyData, projectHourKey, rootSession, sessionKey, type TokenData } from "./data";

export type TokenDirectory = Pick<StatsDirectory, "agents" | "loaded">;

/**
 * The ledger for a caller who may see only the sessions of `scope`: what their calls add up to, and the directory with their Agents.
 * A provider session is theirs when its Agent is (of several Agents with one provider session the newest has it, as on the page). Runs
 * outside Paseo and those of deleted Agents have none and are left out. So is what the ledger does not keep per session: calls older
 * than 91 days, and the fastest and longest ones. `since`: only hours from then on (the live view needs today's). Fails while the Agents
 * have not been listed yet: no call could be told to be theirs, which is not the same as none.
 */
export function tokensInScope(data: TokenData, directory: TokenDirectory, scope: Scope, since = -Infinity): { data: TokenData; directory: TokenDirectory } {
  if (!directory.loaded) throw new Error(t("serverStatsDirectory.m002"));
  const agents = new Map<string, StatsDirectoryAgent>(), known = new Map<string, boolean>();
  for (const agent of directory.agents) if (agent.sessionId) {
    const prior = agents.get(agent.sessionId);
    if (!prior || agent.createdAt > prior.createdAt || agent.createdAt === prior.createdAt && agent.id < prior.id) agents.set(agent.sessionId, agent);
  }
  const theirs = ({ source, sessionId }: { source: TokenSource; sessionId: string }): boolean => {
    const key = sessionKey(source, sessionId);
    let result = known.get(key);
    if (result === undefined) { const agent = agents.get(rootSession(data, source, sessionId)); result = !!agent && scope.has(agent.id); known.set(key, result); }
    return result;
  };
  const cut = emptyData();
  cut.threads = data.threads;
  for (const [key, row] of data.sessionHours) {
    if (row.at < since || !theirs(row)) continue;
    cut.sessionHours.set(key, row);
    const { at, source, model, cwd, firstAt, lastAt } = row, hourKey = bucketKey(at, source, model), projectKey = projectHourKey({ ...row, at, cwd });
    const hour = cut.hours.get(hourKey) ?? { at, source, model, firstAt, lastAt, ...emptyTokenCounts() }, project = cut.projectHours.get(projectKey) ?? { at, cwd, lastAt, ...emptyTokenCounts() };
    addTokenCounts(hour, row); hour.firstAt = Math.min(hour.firstAt ?? firstAt, firstAt); hour.lastAt = Math.max(hour.lastAt, lastAt); cut.hours.set(hourKey, hour);
    addTokenCounts(project, row); project.lastAt = Math.max(project.lastAt, lastAt); cut.projectHours.set(projectKey, project);
    cut.earliestAt = Math.min(cut.earliestAt ?? firstAt, firstAt); cut.latestAt = Math.max(cut.latestAt ?? lastAt, lastAt);
  }
  for (const [key, row] of data.sessions) if (theirs(row)) cut.sessions.set(key, row);
  for (const [key, call] of data.recent) if (theirs(call)) cut.recent.set(key, call);
  return { data: cut, directory: { agents: directory.agents.filter(agent => scope.has(agent.id)), loaded: directory.loaded } };
}
