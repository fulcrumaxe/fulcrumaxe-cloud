import type { BehaviourRunTest } from "./behaviour-runs.mjs";

export declare const DEFAULT_REPO: string;
export declare const FETCH_POLICY: Readonly<{ allow: string[] }>;

export interface Case {
  kind: string;
  commit: string;
  file: string;
  name: string;
  expect: string;
}
export declare const CASES: ReadonlyArray<Case>;

export interface Measured {
  entry: Case;
  seconds: Record<string, number>;
  test?: BehaviourRunTest;
  putBack?: string[];
  restored?: boolean;
  verdict?: string;
  error?: string;
  stopError?: string;
  skipped?: boolean;
  networkClosed?: boolean;
}

export interface Signals {
  once: (name: string, handler: () => void) => unknown;
  removeListener: (name: string, handler: () => void) => unknown;
  exit: (code: number) => unknown;
}

export declare function measureCase(input: { Sandbox: { create: (params: unknown) => Promise<unknown> }; entry: Case; repo: string; script: string; env?: Record<string, string | undefined>; now?: () => number; signals?: Signals }): Promise<Measured>;
export declare function report(results: readonly Measured[]): string;
