/**
 * The rehearsal's stand-in for the Workflow service: `start` runs a workflow function as a plain promise, `sleep` parks it until the next tick, and a hook resolves when
 * `resumeHook` is called. A workflow counts as blocked while it has a pending sleep or hook, so `settle` returns when every live workflow is waiting for time or for one of the two.
 */
import { AsyncLocalStorage } from "node:async_hooks";

interface Run {
  id: number;
  name: string;
  args: unknown;
  sleeps: Array<() => void>;
  /** Hooks it is waiting on. */
  held: number;
  done: boolean;
  result?: unknown;
  error?: unknown;
}

export function createScheduler() {
  const context = new AsyncLocalStorage<Run>();
  const runs: Run[] = [];
  const hooks = new Map<string, (payload: unknown) => void>();

  return {
    runs,
    async start(fn: (...args: never[]) => Promise<unknown>, args: unknown[]): Promise<{ runId: string }> {
      const run: Run = { id: runs.length, name: fn.name, args, sleeps: [], held: 0, done: false };
      runs.push(run);
      context.run(run, () => {
        void (fn as unknown as (...a: unknown[]) => Promise<unknown>)(...args).then(
          (result) => Object.assign(run, { done: true, result }),
          (error) => Object.assign(run, { done: true, error }),
        );
      });
      return { runId: `rehearsal-${run.id}` };
    },
    sleep(): Promise<void> {
      const run = context.getStore();
      if (!run) return Promise.resolve();
      return new Promise((resolve) => run.sleeps.push(resolve));
    },
    createHook<T>({ token }: { token: string }): Promise<T> {
      const run = context.getStore();
      if (run) run.held += 1;
      return new Promise((resolve) =>
        hooks.set(token, (payload) => {
          if (run) run.held -= 1;
          resolve(payload as T);
        }),
      );
    },
    async resumeHook(token: string, payload: unknown): Promise<void> {
      const resolve = hooks.get(token);
      if (!resolve) throw new Error("hook not registered");
      hooks.delete(token);
      resolve(payload);
    },
    /** Waits until no live workflow is doing anything. */
    async settle(limitMs = 20_000): Promise<void> {
      const end = Date.now() + limitMs;
      let quiet = 0;
      while (quiet < 3) {
        const busy = runs.filter((r) => !r.done && r.sleeps.length === 0 && r.held === 0);
        quiet = busy.length === 0 ? quiet + 1 : 0;
        if (Date.now() > end) throw new Error(`a workflow is busy and never waits: ${busy.map((r) => r.name).join(", ")}`);
        await new Promise((r) => setTimeout(r, 10));
      }
    },
    /** Time passes: every sleeping workflow goes on. */
    wake(): void {
      for (const run of runs) for (const resolve of run.sleeps.splice(0)) resolve();
    },
    live: () => runs.filter((r) => !r.done),
  };
}

export type Scheduler = ReturnType<typeof createScheduler>;
