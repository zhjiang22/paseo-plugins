import { randomUUID } from "node:crypto";
import type { PaseoApi } from "./paseo-types";
import { ownClient } from "./own-client";
import { contentRevision } from "./revision";

/** The sessions of a caller who may not see all of them. `key` is the same for the same sessions. */
export interface Scope { has(agentId: string): boolean; readonly key: string }
/** What one caller may hear about. Each rejects when the caller's client could not be asked: then nothing is known to be theirs. */
export interface Viewer {
  /** Those of `ids` (open sessions the plugin knows) the caller can see. */
  sessions(ids: readonly string[]): Promise<ReadonlySet<string>>;
  /** The workspaces the caller can see a session in. */
  workspaces(): Promise<ReadonlySet<string>>;
  /** The schedules the caller can see. */
  schedules(): Promise<ReadonlySet<string>>;
  /**
   * For what the plugin keeps about sessions, open or not (the statistics): null when nothing is hidden from the caller, whose is then
   * also what belongs to no listed session (deleted ones, runs outside Paseo). Otherwise every session their client lists, archived
   * ones included; `ids`: sessions to ask about again when that list, up to a minute old, does not have them.
   */
  scope(ids?: readonly string[]): Promise<Scope | null>;
}
interface View {
  at: number; whole: boolean; archive: Promise<void> | null; all: boolean | undefined; sessions: Map<string, boolean>; workspaces: Set<string>;
  schedules: ReadonlySet<string> | null; scope: (Scope & { size: number }) | null; turn: Promise<unknown>;
}

/** How long an answer of the host stands: a limit changed while the session is connected holds here within a minute. */
export const CALLER_KEEP_MS = 60_000;
/** 4,000 sessions, as far as the shared walk goes (server/stats-directory.ts). */
const PAGE = 200, PAGES = 20, RECENT = 50;
/** Errors of the listing itself: it got past the host's check. */
const PAST_CHECK = new Set<unknown>(["handler_error", "terminal_worker_incompatible"]);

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
  private reading: Promise<ReadonlySet<string>> | null = null;
  constructor(server: object, private readonly now: () => number = Date.now) { this.own = ownClient(server); }

  /** `Viewer.scope` of the caller; null as well where no caller is limited. */
  async scope(context: { paseo: PaseoApi }, ids?: readonly string[]): Promise<Scope | null> { return await this.of(context)?.scope(ids) ?? null; }

  /** Tells callers apart where an answer read with a caller's client is kept, or still under way, for others who ask the same. */
  key(context: object): string { return this.own ? (context as { origin?: { sessionId?: string } }).origin?.sessionId ?? randomUUID() : ""; }

  /** Undefined when there is nothing to cut: an older host, where no caller is limited, or a call on the plugin's own client. */
  of(context: { paseo: PaseoApi }): Viewer | undefined {
    const { paseo } = context, own = this.own;
    if (!own || paseo === own) return undefined;
    const view = this.view((context as { origin?: { sessionId?: string } }).origin?.sessionId);
    // One at a time, each with its own client: polls that arrive together share the first one's answer.
    const inTurn = <T>(work: () => Promise<T>): Promise<T> => { const turn = view.turn.then(work); view.turn = turn.catch(() => {}); return turn; };
    const whole = async (): Promise<boolean> => {
      if (view.whole) return false;
      // By creation, so that a session updated meanwhile does not move between pages.
      await this.list(paseo, view, "created_at", PAGE, PAGES);
      return view.whole = true;
    };
    /** `read`: the list was read just now. */
    const settle = async (ids: readonly string[], read: boolean, archived = false) => {
      const unknown = ids.filter(id => !view.sessions.has(id));
      if (unknown.length && !read) await this.list(paseo, view, "updated_at", Math.min(PAGE, unknown.length + RECENT), 1, archived);
      for (const id of unknown) if (!view.sessions.has(id)) view.sessions.set(id, false);
    };
    return {
      sessions: ids => ids.length ? inTurn(async () => {
        await settle(ids, await whole());
        return new Set(ids.filter(id => view.sessions.get(id)));
      }) : Promise.resolve(new Set<string>()),
      workspaces: () => inTurn(async () => { await whole(); return view.workspaces; }),
      schedules: () => inTurn(async () => view.schedules ??= new Set((await (paseo as unknown as { schedules: { list(): Promise<Array<{ id: string }>> } }).schedules.list()).map(schedule => schedule.id))),
      scope: async (ids = []) => {
        // Not in turn, like the archive below: the badge's reads do not wait for either.
        const open = view.all === undefined ? await this.openShared(own) : null;
        if (await inTurn(async () => view.all ??= await this.seesAll(own, paseo, view, open!, whole))) return null;
        // The archive can take long: one read for all polls that come meanwhile. The call it belongs to waits too, so its client stays.
        const read = !view.archive;
        await (view.archive ??= this.list(paseo, view, "created_at", PAGE, PAGES, true).catch(error => { view.archive = null; throw error; }));
        return inTurn(async () => { await settle(ids, read, true); return this.scopeOf(view); });
      },
    };
  }

  /**
   * Whether nothing is hidden from the caller. Two questions, as either alone lets some limited callers through:
   * - Does their own list have every session in `open`, the plugin's own list? With no other session open, any limit does.
   * - May they ask about the root folder? Listing its terminals only asks: it is the host's check of a folder, and starts nothing. Any
   *   limit is refused there, unless it takes in the root itself (a workspace or project opened at `/`).
   * So a caller limited to such a workspace while no session outside it is open is taken for one who sees everything. Its files are the
   * whole host's anyway.
   *
   * The two lists are read at different times. A session theirs lacks is looked up in one read after the plugin's, which must have it if
   * it is not hidden, and then in the plugin's again: it may have been archived or deleted. So neither makes an owner look limited.
   *
   * Not from the shared walk (server/stats-directory.ts): that reads the archive too, which can take long or fail on a large host, and
   * the owner's answers must not depend on it.
   */
  private async seesAll(own: PaseoApi, paseo: PaseoApi, view: View, open: ReadonlySet<string>, whole: () => Promise<boolean>): Promise<boolean> {
    const read = await whole(), missing = () => [...open].filter(id => !view.sessions.get(id));
    if (!read && missing().length) await this.list(paseo, view, "created_at", PAGE, PAGES);
    const hidden = missing();
    if (hidden.length) {
      const still = await this.open(own);
      if (hidden.some(id => still.has(id))) return false;
    }
    try { await (paseo as unknown as { terminals: { list(options: { cwd: string }): Promise<unknown> } }).terminals.list({ cwd: "/" }); return true; }
    catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      if (code === "access_denied") return false;
      if (PAST_CHECK.has(code)) return true;
      throw error;
    }
  }

  /** Every open session, as the plugin's own client lists them. */
  private async open(own: PaseoApi): Promise<ReadonlySet<string>> {
    const view = this.blank();
    await this.list(own, view, "created_at", PAGE, PAGES);
    return new Set(view.sessions.keys());
  }
  /** The same, one read for all who ask while it is under way. */
  private openShared(own: PaseoApi): Promise<ReadonlySet<string>> { return this.reading ??= this.open(own).finally(() => { this.reading = null; }); }

  private scopeOf(view: View): Scope {
    const ids = new Set([...view.sessions].filter(([, theirs]) => theirs).map(([id]) => id));
    // A list only grows until it is read again.
    if (view.scope?.size !== ids.size) view.scope = { has: id => ids.has(id), key: contentRevision([...ids].sort()), size: ids.size };
    return view.scope;
  }

  private blank(): View { return { at: this.now(), whole: false, archive: null, all: undefined, sessions: new Map(), workspaces: new Set(), schedules: null, scope: null, turn: Promise.resolve() }; }

  private view(sessionId: string | undefined): View {
    const now = this.now(), kept = sessionId ? this.views.get(sessionId) : undefined;
    if (kept && now - kept.at < CALLER_KEEP_MS) return kept;
    for (const [id, view] of this.views) if (now - view.at >= CALLER_KEEP_MS) this.views.delete(id);
    const view = this.blank();
    if (sessionId) this.views.set(sessionId, view);
    return view;
  }

  private async list(paseo: PaseoApi, view: View, key: "created_at" | "updated_at", limit: number, pages: number, includeArchived = false): Promise<void> {
    let cursor: string | undefined;
    for (let page = 0; page < pages; page++) {
      const result = await paseo.agents.list({ filter: { includeArchived, includeBackground: true }, sort: [{ key, direction: "desc" }],
        page: { limit, ...(cursor ? { cursor } : {}) }, timeout: 12_000 } as Parameters<PaseoApi["agents"]["list"]>[0]);
      for (const { agent } of result.entries) { view.sessions.set(agent.id, true); if (agent.workspaceId && !agent.archivedAt) view.workspaces.add(agent.workspaceId); }
      const next = result.pageInfo.hasMore ? result.pageInfo.nextCursor : null;
      if (!next || next === cursor) return;
      cursor = next;
    }
  }
}
