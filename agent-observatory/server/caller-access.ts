import type { PaseoApi } from "./paseo-types";
import { ownClient } from "./own-client";

/** What one caller may hear about. Each rejects when the caller's client could not be asked: then nothing is known to be theirs. */
export interface Viewer {
  /** Those of `ids` (sessions the plugin knows) the caller can see. */
  sessions(ids: readonly string[]): Promise<ReadonlySet<string>>;
  /** The workspaces the caller can see a session in. */
  workspaces(): Promise<ReadonlySet<string>>;
  /** The schedules the caller can see. */
  schedules(): Promise<ReadonlySet<string>>;
}
interface View { at: number; whole: boolean; sessions: Map<string, boolean>; workspaces: Set<string>; schedules: ReadonlySet<string> | null; turn: Promise<unknown> }

/** How long an answer of the host stands: a limit changed while the session is connected holds here within a minute. */
export const CALLER_KEEP_MS = 60_000;
const PAGE = 200, PAGES = 10, RECENT = 50;

/**
 * What the plugin's own client found (server/own-client.ts), cut to what the RPC's caller may see. From Paseo 0.23 a session can be
 * limited to some projects, workspaces or folders and still call the plugin, and nothing in the handler's context says so; only what
 * its own client lists differs. So that list decides, session by session: the host's own rule, which also covers sessions without
 * a workspace and those in background workspaces. A list rather than a read per session: the host logs every refused read.
 *
 * The app polls, so a caller's list is kept for a minute (per host session). A session it has no word on (new, restored) costs one
 * page of the most recently updated ones.
 */
export class CallerAccess {
  private readonly own: PaseoApi | undefined;
  private readonly views = new Map<string, View>();
  constructor(server: object, private readonly now: () => number = Date.now) { this.own = ownClient(server); }

  /** Undefined when there is nothing to cut: an older host, where no caller is limited, or a call on the plugin's own client. */
  of(context: { paseo: PaseoApi }): Viewer | undefined {
    const { paseo } = context;
    if (!this.own || paseo === this.own) return undefined;
    const view = this.view((context as { origin?: { sessionId?: string } }).origin?.sessionId);
    // One at a time, each with its own client: polls that arrive together share the first one's answer.
    const inTurn = <T>(work: () => Promise<T>): Promise<T> => { const turn = view.turn.then(work); view.turn = turn.catch(() => {}); return turn; };
    const whole = async (): Promise<boolean> => {
      if (view.whole) return false;
      // By creation, so that a session updated meanwhile does not move between pages.
      await this.list(paseo, view, "created_at", PAGE, PAGES);
      return view.whole = true;
    };
    return {
      sessions: ids => ids.length ? inTurn(async () => {
        const read = await whole(), unknown = ids.filter(id => !view.sessions.has(id));
        if (unknown.length && !read) await this.list(paseo, view, "updated_at", Math.min(PAGE, unknown.length + RECENT), 1);
        for (const id of unknown) if (!view.sessions.has(id)) view.sessions.set(id, false);
        return new Set(ids.filter(id => view.sessions.get(id)));
      }) : Promise.resolve(new Set<string>()),
      workspaces: () => inTurn(async () => { await whole(); return view.workspaces; }),
      schedules: () => inTurn(async () => view.schedules ??= new Set((await (paseo as unknown as { schedules: { list(): Promise<Array<{ id: string }>> } }).schedules.list()).map(schedule => schedule.id))),
    };
  }

  private view(sessionId: string | undefined): View {
    const now = this.now(), kept = sessionId ? this.views.get(sessionId) : undefined;
    if (kept && now - kept.at < CALLER_KEEP_MS) return kept;
    for (const [id, view] of this.views) if (now - view.at >= CALLER_KEEP_MS) this.views.delete(id);
    const view: View = { at: now, whole: false, sessions: new Map(), workspaces: new Set(), schedules: null, turn: Promise.resolve() };
    if (sessionId) this.views.set(sessionId, view);
    return view;
  }

  private async list(paseo: PaseoApi, view: View, key: "created_at" | "updated_at", limit: number, pages: number): Promise<void> {
    let cursor: string | undefined;
    for (let page = 0; page < pages; page++) {
      const result = await paseo.agents.list({ filter: { includeArchived: false, includeBackground: true }, sort: [{ key, direction: "desc" }],
        page: { limit, ...(cursor ? { cursor } : {}) }, timeout: 12_000 } as Parameters<PaseoApi["agents"]["list"]>[0]);
      for (const { agent } of result.entries) { view.sessions.set(agent.id, true); if (agent.workspaceId) view.workspaces.add(agent.workspaceId); }
      const next = result.pageInfo.hasMore ? result.pageInfo.nextCursor : null;
      if (!next || next === cursor) return;
      cursor = next;
    }
  }
}
