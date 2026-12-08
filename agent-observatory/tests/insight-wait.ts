import { InsightManager, type InsightManagerOptions } from "../server/insights";

/**
 * Waiting on an InsightManager by its own change events instead of the clock. The manager saves between queued jobs and a
 * save fsyncs, so how long a job takes is the disk's business: a poll that counts loop turns or milliseconds gives up on a
 * busy machine, while a wait on the manager's events only takes longer. When what a test waits for never comes, nothing is
 * left to run and node:test fails the test as still pending.
 */
const changes = new WeakMap<InsightManager, () => Promise<void>>();

/** An InsightManager whose changes `until` can wait for: it reports each one through its `onChange` option. */
export function watchedManager(options: InsightManagerOptions): InsightManager {
  let waiting: (() => void)[] = [];
  const manager = new InsightManager({
    ...options,
    onChange: () => {
      options.onChange?.();
      const woken = waiting;
      waiting = [];
      for (const wake of woken) wake();
    },
  });
  changes.set(manager, () => new Promise<void>((resolve) => { waiting.push(resolve); }));
  return manager;
}

/** The first value `read` returns that `done` accepts; read at once, then again after each change of `manager`. */
export async function until<T>(manager: InsightManager, read: () => Promise<T | null | undefined>, done: (value: T) => boolean = () => true): Promise<T> {
  const changed = changes.get(manager);
  if (!changed) throw new Error("until() waits on a manager made by watchedManager()");
  for (;;) {
    // Asked for before the read: a change that lands while reading wakes this wait too.
    const next = changed();
    const value = await read();
    if (value !== null && value !== undefined && done(value)) return value;
    await next;
  }
}

const ACTIVE = ["queued", "collecting", "analyzing"];
/**
 * The job `read` returns once it has one of `statuses`. A job that ended in another way fails here at once, with both
 * statuses in the message, instead of being waited for.
 */
export async function reached<T extends { status: string }>(manager: InsightManager, read: () => Promise<T | null | undefined>, ...statuses: string[]): Promise<T> {
  const job = await until(manager, read, current => statuses.includes(current.status) || !ACTIVE.includes(current.status));
  if (!statuses.includes(job.status)) throw new Error(`the job is ${job.status}, not ${statuses.join(" or ")}`);
  return job;
}

/** A promise resolved by hand: an event a fake raises (its runner was entered), or a gate that holds one. */
export function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}
