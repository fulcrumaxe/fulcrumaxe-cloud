export declare const MAX_TESTS: number;
export declare const BUDGET_MS: number;
export declare const TEST_SUPPORT: RegExp;

export interface BehaviourRunTest {
  file: string;
  name: string;
  runner: string | null;
  /** What happened with the change, or why the test was not started. */
  head: string | null;
  /** What happened without the change; null when it was not run. */
  base: string | null;
  /** The exit code of the run of the test's file, with and without the change; null where there was none. */
  headExit: number | null;
  baseExit: number | null;
  headSeconds: number | null;
  baseSeconds: number | null;
  note: string;
}

export declare function changedFiles(workdir: string, base: string, head?: string): Array<[string, string]>;
export declare function runnerFor(workdir: string, file: string): { kind: string; dir: string; command: string[] } | { why: string };
export declare function behaviourRuns(input: { workdir: string; base: string; tests: ReadonlyArray<{ file: string; name: string }>; maxTests?: number; budgetMs?: number }): Promise<{ tests: BehaviourRunTest[]; putBack: string[]; restored: boolean }>;
export declare function judgeRun(result: { head: string | null; base: string | null }, ciGreen: boolean): { verdict: string; why?: string; gap: boolean };
